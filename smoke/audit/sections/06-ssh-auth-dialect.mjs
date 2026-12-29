// Split from smoke/audit.test.mjs (6125-6925).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  join,
  lib,
  libUrl,
  gitBashTool,
  wslBashTool,
  shellDescription,
  SHELL_EXIT_STATUS_SECTION,
  SHELL_BACKGROUND_SECTION,
  SHELL_ESCALATION_SECTION,
  shellFamilySectionText,
  volatilePaths,
  unionOptions,
  boot,
  test,
  testAsync,
  timed,
} from '../shared.mjs'

console.log('\n[A] unit: the ssh session authorization gate (S12)')
{
  // The gate is pure: fake sessions/agents and a fake request cover every path with no
  // boot and no network. Grants are per Session object and per host fingerprint, in
  // memory only, and a request is only ever made under a REAL agent.
  const { ApprovalError, createApprovalGate, fingerprintOf, markApprovalScope, consumeApprovalScope, clearApprovalScope, ONE_SHOT_TTL_MS, ONE_SHOT_MAX } = await import(libUrl('ssh-shell', 'approval.js'))

  const hostEntry = (over = {}) => ({
    alias: 'prod', host: '10.0.0.9', port: 22, user: 'deploy',
    keyPath: '/home/me/.ssh/id_prod', passphraseEnv: 'PROD_KEY_PASSPHRASE',
    approval: 'session', ...over,
  })
  let sessionCounter = 0
  const fakeSession = () => ({ id: ++sessionCounter })
  const fakeAgent = (session) => ({ id: 'agent-' + session.id, session })
  /** A gate whose request answers from a queue and records every call. */
  const makeGate = (outcomes = [], { policyFor } = {}) => {
    const calls = []
    const lines = []
    let cursor = 0
    const gate = createApprovalGate({
      request: async (request) => {
        calls.push(request)
        const outcome = outcomes[cursor]
        cursor += 1
        return outcome ?? 'allowed-once'
      },
      logger: { info: (text) => lines.push(text), warn: (text) => lines.push(text) },
      ...(policyFor === undefined ? {} : { policy: policyFor }),
    })
    return { gate, calls, lines }
  }
  /** Catch one authorize() refusal. */
  const refusalOf = async (run) => {
    try { await run() } catch (error) { return error }
    throw new Error('expected the gate to refuse')
  }

  await testAsync('a trusted host bypasses the gate without asking or needing an agent', async () => {
    const { gate, calls } = makeGate([])
    const result = await gate.authorize({ session: fakeSession(), host: hostEntry({ approval: 'trusted' }), toolName: 'ssh_shell', callId: 'c1' })
    assert.deepEqual(result, { granted: true, trusted: true })
    assert.equal(calls.length, 0, 'a trusted host never prompts')
  })

  test('the scope registry: strict values, TTL, cap, and consume only its own key', () => {
    const now = 1_000_000
    assert.equal(markApprovalScope('', 'once'), false, 'a callId is required')
    assert.equal(markApprovalScope('x'.repeat(257), 'once'), false, 'the callId is bounded')
    assert.equal(markApprovalScope('scope-bad', 'always'), false, 'only once|session')
    assert.equal(markApprovalScope('scope-once', 'once', now), true)
    assert.equal(markApprovalScope('scope-session', 'session', now), true)
    assert.equal(consumeApprovalScope('scope-once', now), 'once')
    assert.equal(consumeApprovalScope('scope-once', now), undefined, 'a mark is consumed once')
    assert.equal(consumeApprovalScope('scope-session', now), 'session')
    // A miss does not prune or consume anything else.
    assert.equal(markApprovalScope('scope-keep', 'once', now), true)
    assert.equal(consumeApprovalScope('not-there', now + ONE_SHOT_TTL_MS + 1), undefined)
    assert.equal(consumeApprovalScope('scope-keep', now + 1), 'once', 'an unrelated miss left the live mark alone')
    // TTL: an expired mark is gone (and does not come back).
    assert.equal(markApprovalScope('scope-ttl', 'once', now), true)
    assert.equal(consumeApprovalScope('scope-ttl', now + ONE_SHOT_TTL_MS + 1), undefined)
    // Cap: after ONE_SHOT_MAX more marks, the oldest is evicted; the newest survives.
    for (let index = 0; index < ONE_SHOT_MAX + 44; index += 1) markApprovalScope('cap-' + index, 'once', now)
    assert.equal(consumeApprovalScope('cap-0', now), undefined, 'the oldest mark was evicted')
    assert.equal(consumeApprovalScope('cap-' + (ONE_SHOT_MAX + 43), now), 'once', 'the newest mark survived')
  })

  await testAsync('a session-marked answer is cached; a once-marked or UNMARKED answer is not', async () => {
    const { gate, calls, lines } = makeGate(['allowed-once', 'allowed-once', 'allowed-once', 'allowed-once'])
    const session = fakeSession()
    const agent = fakeAgent(session)
    markApprovalScope('call-session', 'session')
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-session' })
    assert.equal(calls.length, 1)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-after-session' })
    assert.equal(calls.length, 1, 'the session scope was cached')
    const other = fakeSession()
    const otherAgent = fakeAgent(other)
    markApprovalScope('call-once', 'once')
    await gate.authorize({ session: other, agent: otherAgent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-once' })
    assert.equal(calls.length, 2)
    await gate.authorize({ session: other, agent: otherAgent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-after-once' })
    assert.equal(calls.length, 3, 'a once scope is never cached')
    // Unmarked (the old fail-open hole): the answer is treated as one-shot.
    const third = fakeSession()
    const thirdAgent = fakeAgent(third)
    await gate.authorize({ session: third, agent: thirdAgent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-unmarked' })
    assert.equal(calls.length, 4)
    await gate.authorize({ session: third, agent: thirdAgent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-unmarked-2' })
    assert.equal(calls.length, 5, 'an unmarked grant is one-shot (fail closed)')
    assert.ok(lines.some((line) => /allowed ONCE \(marked, not cached\)/.test(line)))
    assert.ok(lines.some((line) => /allowed ONCE \(unmarked, not cached\)/.test(line)))
  })

  await testAsync('CONCURRENT calls do not over-grant a one-shot: the waiter asks again', async () => {
    const session = fakeSession()
    const agent = fakeAgent(session)
    const calls = []
    const answers = []
    const gate = createApprovalGate({
      request: (request) => {
        calls.push(request)
        return new Promise((resolve) => { answers.push(resolve) })
      },
      logger: { info: () => {}, warn: () => {} },
    })
    markApprovalScope('call-A', 'once')
    const first = gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-A' })
    const second = gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-B' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls.length, 1, 'the two calls share one in-flight request')
    answers[0]('allowed-once')
    await first
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls.length, 2, 'the waiter behind a ONCE scope issues its OWN approval')
    assert.deepEqual(calls.map((call) => call.callId), ['call-A', 'call-B'])
    answers[1]('allowed-once')
    assert.deepEqual(await second, { granted: true }, 'the waiter only proceeds after its own approval')
  })

  await testAsync('a stale once mark cannot downgrade a later session retry', async () => {
    const { gate, calls } = makeGate(['rejected', 'allowed-once', 'allowed-once'])
    const session = fakeSession()
    const agent = fakeAgent(session)
    markApprovalScope('call-retry', 'once')
    const failure = await refusalOf(() => gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-retry' }))
    assert.equal(failure.outcome, 'rejected')
    assert.equal(calls.length, 1)
    // The human now picks the session action: it must OVERWRITE the stale once mark.
    markApprovalScope('call-retry', 'session')
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-retry' })
    assert.equal(calls.length, 2)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-later' })
    assert.equal(calls.length, 2, 'the session retry was cached')
  })
  await testAsync('an approval prompt times out: exact sentence, abort, no cache, no re-ask waiter', async () => {
    const scheduled = []
    const cleared = []
    let fire
    const calls = []
    const signals = []
    const gate = createApprovalGate({
      request: (request) => { calls.push(request); signals.push(request.signal); return new Promise(() => {}) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback, ms) => { scheduled.push(ms); fire = callback; return 'timer-' + scheduled.length },
      clearTimeout: (id) => cleared.push(id),
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 2500 })
    const first = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'timeout-1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1)
    assert.deepEqual(scheduled, [2500], 'the host approvalTimeoutMs is the timer')
    fire()
    await assert.rejects(first, (error) => {
      assert.equal(error.name, 'ApprovalError')
      assert.equal(error.phase, 'approval')
      assert.equal(error.outcome, 'timeout')
      assert.equal(error.message, 'ssh: host "prod" (deploy@10.0.0.9:22) is not authorized for this session: approval timed out after 2500 ms')
      return true
    })
    assert.equal(signals[0].aborted, true, 'the pending request was aborted so the card is withdrawn')
    assert.deepEqual(cleared, ['timer-1'], 'the timer is cleared on settle')
    // No cache: the next call asks again (and can time out again).
    const second = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'timeout-2' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 2, 'a timed-out approval is never cached')
    fire()
    await assert.rejects(second, /approval timed out after 2500 ms/)
  })

  await testAsync('a concurrent waiter behind a timed-out owner gets the same timeout, not a new prompt', async () => {
    let fire
    let timers = 0
    const calls = []
    const gate = createApprovalGate({
      request: (request) => { calls.push(request); return new Promise(() => {}) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { timers += 1; fire = callback; return timers },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 3000 })
    const first = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'wait-a' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'wait-b' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1, 'the waiter joins the same in-flight prompt')
    fire()
    const settled = await Promise.allSettled([first, second])
    for (const result of settled) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.outcome, 'timeout')
      assert.match(result.reason.message, /approval timed out after 3000 ms/)
    }
    assert.equal(calls.length, 1, 'a timeout does NOT loop the waiter into a second prompt')
    assert.equal(timers, 1, 'only the owner scheduled a timer')
  })

  await testAsync('approvalTimeoutMs 0 waits forever: no timer is scheduled and the grant settles', async () => {
    let timers = 0
    const gate = createApprovalGate({
      request: async () => 'allowed-once',
      logger: { info: () => {}, warn: () => {} },
      setTimeout: () => { timers += 1; return 1 },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const result = await gate.authorize({ session, agent: fakeAgent(session), host: hostEntry({ approvalTimeoutMs: 0 }), toolName: 'ssh_shell', callId: 'forever-1' })
    assert.deepEqual(result, { granted: true })
    assert.equal(timers, 0, '0 disables the approval timer')
  })

  await testAsync('TIMEOUT WINS over a request that settles cancelled on abort', async () => {
    let fire
    const calls = []
    const gate = createApprovalGate({
      request: (request) => {
        calls.push(request)
        return new Promise((resolve) => { request.signal?.addEventListener?.('abort', () => resolve('cancelled'), { once: true }) })
      },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { fire = callback; return 'timer-cancel' },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 2000 })
    const first = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'cancel-abort' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1)
    fire()
    await assert.rejects(first, (error) => {
      assert.equal(error.phase, 'approval')
      assert.equal(error.outcome, 'timeout', 'the request\'s cancelled outcome must NOT win')
      assert.match(error.message, /approval timed out after 2000 ms/)
      return true
    })
    // Nothing cached: the next call asks again.
    const second = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'cancel-abort-2' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 2, 'a timed-out approval leaves no grant')
    fire()
    await assert.rejects(second, /approval timed out after 2000 ms/)
  })

  await testAsync('TIMEOUT WINS over a request that settles allowed-once on abort: no grant, no consume', async () => {
    let fire
    const gate = createApprovalGate({
      request: (request) => new Promise((resolve) => { request.signal?.addEventListener?.('abort', () => resolve('allowed-once'), { once: true }) }),
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { fire = callback; return 'timer-grant' },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 1500 })
    markApprovalScope('abort-grant', 'once')
    const run = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'abort-grant' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    fire()
    await assert.rejects(run, (error) => {
      assert.equal(error.outcome, 'timeout')
      assert.match(error.message, /approval timed out after 1500 ms/)
      return true
    })
    assert.equal(consumeApprovalScope('abort-grant'), 'once', 'the scope was NOT consumed by the aborted grant')
  })

  await testAsync('a waiter behind a cancel-on-abort owner gets timeout too, with ONE prompt', async () => {
    let fire
    const calls = []
    const gate = createApprovalGate({
      request: (request) => {
        calls.push(request)
        return new Promise((resolve) => { request.signal?.addEventListener?.('abort', () => resolve('cancelled'), { once: true }) })
      },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { fire = callback; return 'timer-w' },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 2500 })
    const first = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'cancel-wa' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'cancel-wb' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1)
    fire()
    const settled = await Promise.allSettled([first, second])
    for (const result of settled) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.outcome, 'timeout')
      assert.match(result.reason.message, /approval timed out after 2500 ms/)
    }
    assert.equal(calls.length, 1, 'no second prompt for the waiter')
  })

  await testAsync('an aborted WAITER fails cancelled without removing the owner\'s in-flight ask', async () => {
    let resolveRequest
    const calls = []
    const gate = createApprovalGate({
      request: (request) => { calls.push(request); return new Promise((resolve) => { resolveRequest = resolve }) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: () => { throw new Error('0 must not schedule a timer') },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 0 })
    const owner = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'waiter-owner' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const controller = new AbortController()
    const waiter = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'waiter-abort', signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1)
    controller.abort()
    await assert.rejects(waiter, (error) => {
      assert.equal(error.phase, 'approval')
      assert.equal(error.outcome, 'cancelled')
      return true
    })
    assert.equal(calls.length, 1, 'the aborted waiter neither re-prompts nor drops the owner')
    resolveRequest('allowed-once')
    assert.deepEqual(await owner, { granted: true }, 'the owner still settles normally')
  })

  await testAsync('an owner CANCELLED answer is not <mine>: the waiter asks for itself', async () => {
    const resolvers = []
    const calls = []
    const gate = createApprovalGate({
      request: (request) => { calls.push(request); return new Promise((resolve) => resolvers.push(resolve)) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: () => { throw new Error('no timer expected') },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 0 })
    const owner = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'owner-cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const waiter = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'waiter-asks' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1, 'one in-flight ask first')
    resolvers[0]('cancelled')
    await assert.rejects(owner, (error) => error.outcome === 'cancelled' && error.phase === 'approval')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 2, 'the owner\'s cancellation does NOT cancel the waiter: it asks its OWN approval')
    resolvers[1]('allowed-once')
    assert.deepEqual(await waiter, { granted: true }, 'the waiter settles by its own answer')
  })

  await testAsync('an abort racing an owner cancellation still returns cancelled and starts no new ask', async () => {
    const resolvers = []
    const calls = []
    const gate = createApprovalGate({
      request: (request) => { calls.push(request); return new Promise((resolve) => resolvers.push(resolve)) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: () => { throw new Error('no timer expected') },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 0 })
    const owner = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'race-owner' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const controller = new AbortController()
    const waiter = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'race-waiter', signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1, 'one in-flight ask first')
    // Same tick: the owner settles cancelled AND the waiter's signal aborts.
    resolvers[0]('cancelled')
    controller.abort()
    await assert.rejects(owner, (error) => error.outcome === 'cancelled')
    await assert.rejects(waiter, (error) => error.outcome === 'cancelled' && error.phase === 'approval')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1, 'the aborted waiter starts NO new approval')
  })
  await testAsync('a waiter behind an allowed-once-on-abort owner still times out with ONE prompt', async () => {
    let fire
    const calls = []
    const gate = createApprovalGate({
      request: (request) => {
        calls.push(request)
        return new Promise((resolve) => { request.signal?.addEventListener?.('abort', () => resolve('allowed-once'), { once: true }) })
      },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { fire = callback; return 'timer-grant-w' },
      clearTimeout: () => {},
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 1800 })
    const first = gate.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'grant-abort-a' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = gate.authorize({ session, agent, host, toolName: 'ssh_scp', callId: 'grant-abort-b' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 1)
    fire()
    const settled = await Promise.allSettled([first, second])
    for (const result of settled) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.outcome, 'timeout')
      assert.match(result.reason.message, /approval timed out after 1800 ms/)
    }
    assert.equal(calls.length, 1, 'the waiter never gets a second prompt after a timeout')
  })
  await testAsync('the timeout timer is cleared on success and on a non-timeout rejection', async () => {
    const clears = []
    let nextId = 0
    const makeGateWith = (request) => createApprovalGate({
      request,
      logger: { info: () => {}, warn: () => {} },
      setTimeout: () => 'timer-' + (++nextId),
      clearTimeout: (id) => clears.push(id),
    })
    const session = fakeSession()
    const agent = fakeAgent(session)
    const host = hostEntry({ approvalTimeoutMs: 1000 })
    const success = makeGateWith(async () => 'allowed-once')
    await success.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'clear-success' })
    assert.deepEqual(clears, ['timer-1'], 'cleared when the answer settles')
    const failing = makeGateWith(async () => { throw new Error('channel closed') })
    await assert.rejects(failing.authorize({ session, agent, host, toolName: 'ssh_shell', callId: 'clear-fail' }), /approval request failed/)
    assert.deepEqual(clears, ['timer-1', 'timer-2'], 'cleared on a non-timeout rejection too')
  })

  await testAsync('the timeout fallback still aborts the request when AbortSignal.any is absent', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    let seenSignal
    let fire
    const gate = createApprovalGate({
      request: (request) => { seenSignal = request.signal; return new Promise(() => {}) },
      logger: { info: () => {}, warn: () => {} },
      setTimeout: (callback) => { fire = callback; return 'timer-fallback' },
      clearTimeout: () => {},
    })
    try {
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true })
      const session = fakeSession()
      const run = gate.authorize({ session, agent: fakeAgent(session), host: hostEntry({ approvalTimeoutMs: 1200 }), toolName: 'ssh_shell', callId: 'fallback' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      fire()
      await assert.rejects(run, /approval timed out after 1200 ms/)
      assert.equal(seenSignal.aborted, true, 'the fallback combined controller aborted the request')
    } finally {
      if (descriptor !== undefined) Object.defineProperty(AbortSignal, 'any', descriptor)
      else delete AbortSignal.any
    }
  })

  await testAsync('undefined and invalid approvalTimeoutMs fall back to the 120000 timer', async () => {
    for (const value of [undefined, -1, 500, 3_600_001, 1.5]) {
      let fire
      const scheduled = []
      const gate = createApprovalGate({
        request: () => new Promise(() => {}),
        logger: { info: () => {}, warn: () => {} },
        setTimeout: (callback, ms) => { scheduled.push(ms); fire = callback; return 'timer-default' },
        clearTimeout: () => {},
      })
      const host = hostEntry(value === undefined ? {} : { approvalTimeoutMs: value })
      const session = fakeSession()
      const run = gate.authorize({ session, agent: fakeAgent(session), host, toolName: 'ssh_shell', callId: 'default-' + String(value) })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.deepEqual(scheduled, [120000], 'value ' + String(value) + ' uses the default')
      fire()
      await assert.rejects(run, /approval timed out after 120000 ms/)
    }
  })
  await testAsync('clearing a stale session mark stops a later standard-card answer from caching', async () => {
    const { gate, calls } = makeGate(['rejected', 'allowed-once', 'allowed-once'])
    const session = fakeSession()
    const agent = fakeAgent(session)
    markApprovalScope('call-stale-session', 'session')
    const failure = await refusalOf(() => gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-stale-session' }))
    assert.equal(failure.outcome, 'rejected')
    assert.equal(calls.length, 1)
    // The card clears the mark when its answer failed; without the clear the session mark
    // would survive and the next UNMARKED standard-card answer would be cached.
    assert.equal(clearApprovalScope('call-stale-session'), true)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-standard' })
    assert.equal(calls.length, 2)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-standard-2' })
    assert.equal(calls.length, 3, 'an unmarked standard-card answer is one-shot and cannot grant a session')
  })
  await testAsync('a first miss asks ONCE under the caller agent, then remembers for the session', async () => {
    const { gate, calls } = makeGate([])
    const session = fakeSession()
    const agent = fakeAgent(session)
    markApprovalScope('call-1', 'session')
    assert.deepEqual(await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'call-1' }), { granted: true })
    assert.equal(calls.length, 1)
    const request = calls[0]
    assert.equal(request.agent, agent, 'the REAL agent is passed through, never a fabricated one')
    assert.equal(request.toolName, 'ssh_shell')
    assert.equal(request.callId, 'call-1')
    assert.match(request.reason, /host "prod" \(deploy@10\.0\.0\.9:22\)/)
    assert.match(request.reason, /THIS session only/)
    assert.match(request.displayReason.en, /allow this session to use/, 'displayReason is the localized record the platform card resolves')
    assert.notEqual(request.reason, request.displayReason.en, 'the human sentence is its own field')
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_scp', callId: 'call-2' })
    assert.equal(calls.length, 1, 'the second call on the same session and host never asks again')
  })

  await testAsync('a second session asks again: grants are per Session object', async () => {
    const { gate, calls } = makeGate([])
    const first = fakeSession()
    const second = fakeSession()
    await gate.authorize({ session: first, agent: fakeAgent(first), host: hostEntry(), toolName: 'ssh_shell', callId: 'a' })
    await gate.authorize({ session: second, agent: fakeAgent(second), host: hostEntry(), toolName: 'ssh_shell', callId: 'b' })
    assert.equal(calls.length, 2, 'a new session has no grant')
  })

  await testAsync('rejected fails closed with phase approval, and a later call may ask again', async () => {
    const { gate, calls, lines } = makeGate(['rejected', 'allowed-once'])
    const session = fakeSession()
    const agent = fakeAgent(session)
    const failure = await refusalOf(() => gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'x' }))
    assert.ok(failure instanceof ApprovalError)
    assert.equal(failure.phase, 'approval')
    assert.equal(failure.alias, 'prod')
    assert.equal(failure.outcome, 'rejected')
    assert.match(failure.message, /not authorized for this session/)
    assert.match(failure.message, /rejected/)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'y' })
    assert.equal(calls.length, 2, 'a rejection is not cached as a grant')
    assert.ok(lines.some((line) => /rejected/.test(line)), 'the outcome is on the log')
  })

  await testAsync('cancelled fails closed with its own wording', async () => {
    const { gate } = makeGate(['cancelled'])
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_scp' }))
    assert.equal(failure.outcome, 'cancelled')
    assert.match(failure.message, /cancelled before it was answered/)
  })

  await testAsync('unavailable fails closed naming the answerer and the trusted escape hatch', async () => {
    const { gate } = makeGate(['unavailable'])
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /no approval answerer is available/)
    assert.match(failure.message, /approval: trusted/)
  })

  await testAsync('a request that throws is unavailable, never a grant', async () => {
    const gate = createApprovalGate({ request: async () => { throw new Error('no open turn') }, logger: { warn: () => {} } })
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /no open turn/, 'the underlying reason is kept')
  })

  await testAsync('a missing AGENT fails closed without a request (never a fabricated principal)', async () => {
    const { gate, calls } = makeGate([])
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, host: hostEntry(), toolName: 'ssh_shell', callId: 'no-agent' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /no agent context is available/)
    assert.match(failure.message, /not authorized for this session/)
    assert.equal(calls.length, 0, 'no request is made without the agent that would own it')
  })

  await testAsync('a cached grant needs no agent (nothing to ask)', async () => {
    const { gate, calls } = makeGate([])
    const session = fakeSession()
    markApprovalScope('a', 'session')
    await gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_shell', callId: 'a' })
    assert.deepEqual(await gate.authorize({ session, host: hostEntry(), toolName: 'ssh_scp', callId: 'b' }), { granted: true })
    assert.equal(calls.length, 1)
  })

  await testAsync('a "never" session policy rejects deterministically, without asking', async () => {
    const { gate, calls } = makeGate([], { policyFor: () => 'never' })
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'rejected')
    assert.match(failure.message, /policy is "never"/)
    assert.equal(calls.length, 0, 'policy never has no request to answer')
  })

  await testAsync('a THROWING policy reader fails closed instead of escaping raw', async () => {
    const { gate } = makeGate([], { policyFor: () => { throw new Error('policy store unavailable') } })
    const session = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(session), host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /session approval policy could not be read: policy store unavailable/)
    assert.equal(failure.name, 'ApprovalError')
  })

  await testAsync('editing a connection field invalidates the grant (fingerprint change)', async () => {
    const { gate, calls } = makeGate([])
    const session = fakeSession()
    const agent = fakeAgent(session)
    await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'a' })
    assert.notEqual(fingerprintOf(hostEntry({ keyPath: '/x' })), fingerprintOf(hostEntry()))
    await gate.authorize({ session, agent, host: hostEntry({ keyPath: '/x' }), toolName: 'ssh_shell', callId: 'b' })
    assert.equal(calls.length, 2, 'a changed key path asks again')
    await gate.authorize({ session, agent, host: hostEntry({ port: 2222 }), toolName: 'ssh_shell', callId: 'c' })
    assert.equal(calls.length, 3, 'a changed port asks again')
    await gate.authorize({ session, agent, host: hostEntry({ passphraseEnv: 'OTHER_PASS' }), toolName: 'ssh_shell', callId: 'd' })
    assert.equal(calls.length, 4, 'a changed passphrase variable asks again')
  })

  await testAsync('concurrent waiters behind a SESSION scope share ONE request and both proceed', async () => {
    const session = fakeSession()
    const agent = fakeAgent(session)
    let resolveRequest
    const calls = []
    const gate = createApprovalGate({
      request: (request) => {
        calls.push(request)
        return new Promise((resolve) => { resolveRequest = resolve })
      },
      logger: { info: () => {}, warn: () => {} },
    })
    markApprovalScope('one', 'session')
    const both = Promise.all([
      gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId: 'one' }),
      gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_scp', callId: 'two' }),
    ])
    await new Promise((resolve) => setTimeout(resolve, 20))
    resolveRequest('allowed-once')
    assert.deepEqual(await both, [{ granted: true }, { granted: true }])
    assert.equal(calls.length, 1, 'one flight, two waiters: a session scope is shared, no extra prompt')
  })

  await testAsync('a call with no session fails closed with the SESSION sentence', async () => {
    const { gate, calls } = makeGate([])
    const agent = { id: 'agent-nosession', session: fakeSession() }
    const failure = await refusalOf(() => gate.authorize({ agent, host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /no session context is available/)
    assert.doesNotMatch(failure.message, /no approval answerer/)
    assert.equal(calls.length, 0)
  })

  await testAsync('a PRIMITIVE session fails closed instead of throwing a TypeError', async () => {
    const { gate, calls } = makeGate([])
    const failure = await refusalOf(() => gate.authorize({ session: 'not-a-session', agent: { id: 'a', session: fakeSession() }, host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.name, 'ApprovalError')
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /no session context is available/)
    assert.equal(calls.length, 0)
  })

  await testAsync('a mismatched agent/session pair fails closed with no request', async () => {
    const { gate, calls } = makeGate([])
    const session = fakeSession()
    const other = fakeSession()
    const failure = await refusalOf(() => gate.authorize({ session, agent: fakeAgent(other), host: hostEntry(), toolName: 'ssh_shell' }))
    assert.equal(failure.outcome, 'unavailable')
    assert.match(failure.message, /the agent and the session disagree/)
    assert.equal(calls.length, 0, 'a wiring mistake never asks')
  })
  await testAsync('the gate never logs key material', async () => {
    const { gate, lines } = makeGate(['rejected', 'unavailable'])
    const session = fakeSession()
    const agent = fakeAgent(session)
    for (const callId of ['a', 'b']) {
      try { await gate.authorize({ session, agent, host: hostEntry(), toolName: 'ssh_shell', callId }) } catch {}
    }
    assert.ok(lines.length >= 2)
    const all = lines.join('\n')
    assert.doesNotMatch(all, /id_prod/, 'the key path is not logged')
    assert.doesNotMatch(all, /PROD_KEY_PASSPHRASE/, 'the passphrase variable is not logged')
    assert.doesNotMatch(all, /PRIVATE KEY/, 'no key material is logged')
  })
}
console.log('\n[A] unit: shared shell prompt section (one copy, gated facts)')
{
  // One section carries everything the shell family shares, so it must hold
  // both halves of the composition trap — the exit-marker instruction and the
  // gating rule — and it must not repeat a fact inside itself.
  test('prompt section keeps the [exit code: N] marker instruction', () => {
    assert.match(SHELL_EXIT_STATUS_SECTION, /\[exit code: N\] marker/)
  })
  test('prompt section warns that `;` never stops and a pipe hides the failure', () => {
    assert.match(SHELL_EXIT_STATUS_SECTION, /Chain dependent steps with `&&` or `set -o pipefail`/)
    assert.match(SHELL_EXIT_STATUS_SECTION, /`;` never stops on failure/)
    assert.match(SHELL_EXIT_STATUS_SECTION, /`cmd \| tail` returns the status of `tail`/)
  })
  test('family text states each shared fact exactly once', () => {
    const text = shellFamilySectionText({ background: true, escalation: true })
    const sentences = text.split(/(?<=\.)\s+/).map((s) => s.trim()).filter((s) => s.length > 15)
    const seen = new Map()
    for (const s of sentences) seen.set(s, (seen.get(s) ?? 0) + 1)
    const repeated = [...seen.entries()].filter(([, n]) => n > 1).map(([s]) => s)
    assert.deepEqual(repeated, [], `family text repeats itself: ${repeated.join(' | ')}`)
    // Every shared fact the tool descriptions used to carry is still delivered.
    for (const fact of [
      /fresh shell/,
      /pass `workdir` instead of using `cd`/,
      /\[exit code: N\] marker/,
      /\$DSH_\*` variables/,
      /\[sandbox: file access denied under <mode> mode\]/,
      /truncated to its tail/,
      /never run it against a computed path you have not checked/,
      /\$\{VAR:\?\}/,
      /run_in_background/,
      /retry the exact same command once with `sandbox_permissions`/,
    ]) assert.match(text, fact)
  })
  test('family text drops the facts this composition does not advertise', () => {
    const bare = shellFamilySectionText({ background: false, escalation: false })
    assert.ok(!bare.includes(SHELL_BACKGROUND_SECTION), 'no background guidance without the parameter')
    assert.ok(!bare.includes(SHELL_ESCALATION_SECTION), 'no escalation contract without the parameter')
    assert.ok(!bare.includes('run_in_background'), 'the parameter is not named either')
    assert.ok(!bare.includes('sandbox_permissions'), 'the parameter is not named either')
    const onlyEscalation = shellFamilySectionText({ background: false, escalation: true })
    assert.ok(onlyEscalation.includes(SHELL_ESCALATION_SECTION))
    assert.ok(!onlyEscalation.includes(SHELL_BACKGROUND_SECTION))
  })
}

console.log('\n[A] unit: tool descriptions carry only their dialect')
{
  const git = shellDescription('msys')
  const wsl = shellDescription('wsl')
  test('git_bash description states the MSYS facts and its dialect note', () => {
    assert.match(git, /^Execute a Git Bash \(MSYS2\) command \(bash -c\) and return its stdout\/stderr\./)
    assert.match(git, /Paths use MSYS form \(`\/d\/WorkSpace` or `C:\\\.\.\.`\)/)
    assert.match(git, /read environment variables with \$VAR/)
    assert.match(git, /MSYS paths work inside Git Bash only/)
  })
  test('wsl_bash description states the WSL facts', () => {
    assert.match(wsl, /^Execute a WSL Linux command \(bash -c\) and return its stdout\/stderr\./)
    assert.match(wsl, /Paths use Linux paths \(`\/mnt\/c\/\.\.\.`\)/)
  })
  test('no shared boilerplate survives in a tool description', () => {
    const SHARED = [
      'fresh shell', 'persists between calls', '[exit code: N]', '$DSH_*', '[sandbox: file access denied',
      'truncated to its tail', 'Before any delete or move', '${VAR:?}', 'run_in_background',
      'sandbox_permissions', 'Attempting a command the sandbox may deny',
    ]
    for (const [name, description] of [['git_bash', git], ['wsl_bash', wsl]])
      for (const phrase of SHARED)
        assert.ok(!description.includes(phrase), `${name} description still repeats shared text: ${phrase}`)
  })
  test('the two descriptions share no sentence — the family section owns every common fact', () => {
    const sentences = (s) => s.split(/(?<=\.)\s+/).map((x) => x.trim()).filter((x) => x.length > 15)
    const shared = sentences(git).filter((s) => wsl.includes(s))
    assert.deepEqual(shared, [], `descriptions still overlap: ${shared.join(' | ')}`)
  })
  test('an unknown dialect fails loud instead of describing nothing', () => {
    assert.throws(() => shellDescription('posix'), /unknown shell dialect "posix"/)
  })
}

console.log('\n[A] unit: runtime-editable config surface (the volatile projection)')
{
  // The Plugins page's row form edits exactly what dsh-settings projects from an
  // entry's Config, and that projection (dsh-settings/lib/index.js
  // `volatileForm`) is: a node whose own meta is volatile contributes its whole
  // subtree, an object node recurses, anything else is ordinary configuration
  // the page never shows. The projected set is therefore the plugin's
  // configurable-option list, and it is pinned here so a field added to a
  // backend without `.volatile()` cannot silently stay YAML-only.
  test('the git_bash row exposes the background switch and every executor knob', () => {
    // No guardSandboxTemp here: the deployment-wide switch is listed ONCE, on the
    // package row, and a row copy is exactly the repetition this pins against.
    assert.deepEqual(volatilePaths(gitBashTool.Config), [
      'enableRunInBackground', 'promoteOnTimeout',
      'gitBash.cwd', 'gitBash.timeoutMs', 'gitBash.maxTimeoutMs', 'gitBash.maxOutputBytes',
      'gitBash.maxSpillBytes', 'gitBash.graceMs',
      'gitBash.bashPath', 'gitBash.sandbox', 'gitBash.probeTimeoutMs', 'gitBash.requireSandbox', 'gitBash.sandboxNotice',
    ])
  })
  test('the wsl_bash row exposes the background switch and every executor knob', () => {
    assert.deepEqual(volatilePaths(wslBashTool.Config), [
      'enableRunInBackground', 'promoteOnTimeout',
      'wslBash.cwd', 'wslBash.timeoutMs', 'wslBash.maxTimeoutMs', 'wslBash.maxOutputBytes',
      'wslBash.maxSpillBytes', 'wslBash.graceMs',
      'wslBash.wslPath', 'wslBash.wslDistro', 'wslBash.sandbox', 'wslBash.probeTimeoutMs', 'wslBash.requireSandbox', 'wslBash.sandboxNotice',
    ])
  })
  test('each sandbox stance offers exactly the values its backend accepts', () => {
    const gitSandbox = gitBashTool.Config.dict.gitBash.dict.sandbox
    const wslSandbox = wslBashTool.Config.dict.wslBash.dict.sandbox
    assert.deepEqual(unionOptions(gitSandbox), ['auto', 'none'], 'git-bash accepts no bwrap stance')
    assert.deepEqual(unionOptions(wslSandbox), ['auto', 'none', 'bwrap'])
  })
  test('the editable knobs are defaults, so an untouched row still resolves', () => {
    const git = gitBashTool.Config({})
    const wsl = wslBashTool.Config({})
    assert.equal(git.enableRunInBackground.get(), true)
    assert.equal(git.gitBash.probeTimeoutMs.get(), 4000)
    assert.equal(git.gitBash.sandbox.get(), 'auto')
    assert.equal(git.gitBash.requireSandbox.get(), false)
    assert.equal(git.gitBash.sandboxNotice.get(), 'once', 'the row explains an unwrapped run once by default')
    assert.equal(wsl.wslBash.probeTimeoutMs.get(), 8000)
    assert.equal(wsl.wslBash.sandbox.get(), 'auto')
  })
}

