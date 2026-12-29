// Split from smoke/audit.test.mjs (8064-9941).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  spawnSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  removeFixtureDir,
  dirname,
  join,
  pathToFileURL,
  lib,
  libUrl,
  GitBashExecutor,
  WslBashExecutor,
  PATCH_ROWS,
  fakeAgentFiber,
  GIT_BASH,
  volatilePaths,
  boot,
  ToolCallId,
  toolSchemas,
  bootFixture,
  CORE_ROW_ONLY,
  callTool,
  sleep,
  withBootFixture,
  test,
  testAsync,
  skip,
  timed,
} from '../shared.mjs'

console.log('\n[A] unit: the interactive terminal row (registry-derived backends, session mechanism)')
{
  // The registry is the single source for WHICH shells may host a session; the
  // session mechanism's boundaries are pinned here against a fake PTY, so a real
  // shell is only needed for the state-persistence boot test further down.
  const { TERMINAL_BACKENDS, TERMINAL_ROWS: TERMINAL_FORM_ROWS, CLIENT_ROWS: TERMINAL_CLIENT_ROWS,
    EXPORT_SUBPATHS: TERMINAL_EXPORTS, PATCH_ROWS: TERMINAL_PATCHES, TERMINAL_ROW, SHELL_DIALECTS: TERMINAL_DIALECTS } =
    await import(libUrl('tool-bash', 'types', 'registry.js'))
  const terminalTool = await import(libUrl('tool-bash', 'types', 'terminal.js'))
  const { ShellExecutorBase } = await import(libUrl('shell-executor.js'))
  const { Msys2BashExecutor } = await import(libUrl('bash-msys2', 'index.js'))
  const {
    OutputRing, TerminalSanitizer, createTerminalSessions, TERMINAL_SIGNALS, normalizeTerminalText,
  } = await import(libUrl('terminal-session.js'))
  const { PassThrough } = await import('node:stream')
  /** A prototype-only instance: enough to exercise the argv hooks without a ctx. */
  const bare = (Executor, patch) => Object.assign(Object.create(Executor.prototype), patch)

  test('the shell argument is exactly the dialects that declare terminal capability', () => {
    const declared = TERMINAL_DIALECTS.filter((dialect) => dialect.terminal === true).map((dialect) => dialect.toolName)
    assert.deepEqual(TERMINAL_BACKENDS.map((backend) => backend.toolName), declared)
    assert.ok(declared.length >= 2, 'a terminal that could host only one shell would not need a registry')
    for (const dialect of TERMINAL_DIALECTS)
      if (dialect.terminal !== true) assert.ok(!declared.includes(dialect.toolName), dialect.id + ' must not be offered')
  })

  test('the terminal row is wired like every other row, and its form is derived from the capability set', () => {
    const patch = TERMINAL_PATCHES.find((row) => row.id === TERMINAL_ROW.rowId)
    assert.equal(patch?.name, 'dsh-win-multi-bash/' + TERMINAL_ROW.specifier)
    assert.equal(patch?.win32Only, true)
    assert.equal(patch?.disabledByDefault, false, 'a capability nobody mounts is not a capability')
    assert.equal(TERMINAL_EXPORTS['./' + TERMINAL_ROW.specifier], './lib/tool-bash/types/' + TERMINAL_ROW.entry + '.js')
    // Last on the page on purpose: the dialect rows keep their positions, so a
    // reader that already depends on ROWS[0]/ROWS[1] cannot be renumbered.
    const ids = TERMINAL_CLIENT_ROWS.map((row) => row.rowId)
    assert.equal(ids[ids.length - 1], TERMINAL_ROW.rowId)
    assert.equal(TERMINAL_FORM_ROWS.length, 1)
    assert.deepEqual(TERMINAL_FORM_ROWS[0].fields.map((knob) => knob.key),
      TERMINAL_CLIENT_ROWS[TERMINAL_CLIENT_ROWS.length - 1].fields.map((knob) => knob.key))
    assert.deepEqual(TERMINAL_FORM_ROWS[0].fields[0].options, TERMINAL_BACKENDS.map((backend) => backend.toolName))
    // Terminal edits only its own knobs. Each shell's executable and distro are
    // edited once on that shell's own page; no backend partition may reappear here.
    for (const knob of TERMINAL_FORM_ROWS[0].fields)
      assert.equal(knob.path[0], TERMINAL_ROW.configKey, knob.key + ' must belong to the terminal partition')
    for (const backend of TERMINAL_BACKENDS)
      assert.ok(!TERMINAL_FORM_ROWS[0].fields.some((knob) => knob.path[0] === backend.configKey),
        backend.configKey + ' must not be duplicated on the terminal row')
  })

  test('a state-transition notice only fires for an idle loop, and may open a turn', () => {
    const calls = []
    const idle = { status: 'idle', followup: (message) => calls.push(['followup', message]) }
    assert.equal(terminalTool.deliverTransitionNotice(idle, { tag: 'quiet' }), 'followup', 'an idle loop is woken: these transitions are the news it cannot discover')
    const busy = { status: 'running', followup: () => calls.push(['busy']), inject: () => calls.push(['busy-inject']) }
    assert.equal(terminalTool.deliverTransitionNotice(busy, { tag: 'quiet' }), 'none', 'a busy loop gets nothing: the bytes are in its next tool result')
    assert.deepEqual(calls, [['followup', { tag: 'quiet' }]], 'and it was never touched')
    const noFollow = { status: 'idle', inject: (message) => calls.push(['inject', message]) }
    assert.equal(terminalTool.deliverTransitionNotice(noFollow, { tag: 'burst' }), 'inject', 'a host without followup still hears it, without a turn')
  })

  test('an end-of-session notice is queued for the next turn, never a new turn', () => {
    // The notice reaches the owner through `inject` (next-turn inbox); `followup`
    // would wake an idle loop with a turn of its own. Only a host without `inject`
    // keeps the old path.
    const calls = []
    const owner = { status: 'idle', inject: (message) => calls.push(['inject', message]), followup: (message) => calls.push(['followup', message]) }
    assert.equal(terminalTool.deliverNotice(owner, { tag: 'notice' }), 'inject', 'inject wins even when the loop is idle')
    assert.deepEqual(calls, [['inject', { tag: 'notice' }]], 'and followup was never called')
    const legacy = { followup: (message) => calls.push(['legacy', message]) }
    assert.equal(terminalTool.deliverNotice(legacy, { tag: 'notice' }), 'followup', 'a host without inject still gets the notice')
    const broken = { inject: () => { throw new Error('no inbox') }, followup: (message) => calls.push(['fallback', message]) }
    assert.equal(terminalTool.deliverNotice(broken, { tag: 'notice' }), 'followup', 'a throwing inject falls back instead of dropping the notice')
    assert.equal(terminalTool.deliverNotice(undefined, { tag: 'notice' }), 'none', 'a gone owner is not an error')
  })

  test('the row schema and its Plugins page address one and the same set, in one order', () => {
    assert.deepEqual(volatilePaths(terminalTool.Config), TERMINAL_FORM_ROWS[0].fields.map((knob) => knob.path.join('.')))
    const schema = terminalTool.Config({})
    assert.equal(schema.terminal.defaultShell.get(), TERMINAL_BACKENDS[0].toolName, 'the default is the first capable dialect')
    // 0 is the documented way to turn idle reclamation off, so the schema must accept it.
    assert.equal(terminalTool.Config({ terminal: { idleMs: 0 } }).terminal.idleMs.get(), 0, 'a stored 0 survives the schema')
    assert.equal(schema.terminal.allowUnconfined.get(), true)
    assert.equal(schema.terminal.notices.get(), false, 'automatic notices stay off until the row turns them on')
    for (const backend of TERMINAL_BACKENDS) {
      assert.ok(schema[backend.configKey] !== undefined, backend.configKey + ': the old pin partition is still accepted for an old profile')
      assert.deepEqual(Object.keys(schema[backend.configKey]), [], 'the empty old partition is not a second editable setting')
    }
    const legacy = terminalTool.Config({ gitBash: { bashPath: 'C:/legacy/bash.exe' } })
    assert.equal(legacy.gitBash.bashPath, 'C:/legacy/bash.exe', 'an old value is readable only so apply can name it in the migration warning')
    assert.equal(typeof legacy.gitBash.bashPath?.get, 'undefined', 'an old pin must not become a live terminal setting again')
  })

  test('shellRowPins reads the shell own row live and falls back to its saved options when disabled', () => {
    const git = TERMINAL_DIALECTS.find((dialect) => dialect.toolName === 'git_bash')
    assert.ok(git?.fields?.some((field) => field.leaf === 'bashPath'), 'git declares its executable on its own row')
    const rowName = 'dsh-win-multi-bash/' + git.specifier
    const liveCtx = { get: (name) => name === 'loader' ? { entries: () => [{
      options: { name: rowName, config: { [git.configKey]: { bashPath: 'C:/raw/bash.exe' } } },
      fiber: { effectiveConfig: { [git.configKey]: { bashPath: { get: () => 'C:/live/bash.exe' } } } },
    }] } : undefined }
    assert.deepEqual(terminalTool.shellRowPins(liveCtx, git), { bashPath: 'C:/live/bash.exe' }, 'the live row wins')
    const rawCtx = { get: () => ({ entries: () => [{
      options: { name: rowName, config: { [git.configKey]: { bashPath: 'C:/saved/bash.exe' } } },
    }] }) }
    assert.deepEqual(terminalTool.shellRowPins(rawCtx, git), { bashPath: 'C:/saved/bash.exe' }, 'a disabled/missing fiber keeps its saved path')
    assert.deepEqual(terminalTool.shellRowPins({}, git), {}, 'no Loader means executor-default discovery')
    assert.deepEqual(terminalTool.shellRowPins({ get: () => { throw new Error('loader is not injected') } }, git), {}, 'a probe-safe getter never breaks opening')
    assert.deepEqual(terminalTool.shellRowPins({ loader: { entries: () => [] } }, git), {}, 'a missing shell row means defaults')
  })

  await testAsync('the lazy backend cache is single-flight per dialect and retries after a failed build', async () => {
    assert.equal(typeof terminalTool.createTerminalBackendCache, 'function', 'the coordinator is exported for a deterministic race test')
    const dialect = TERMINAL_BACKENDS[0]
    let pins = { bashPath: 'C:/first/bash.exe' }
    let release
    let builds = 0
    const disposed = []
    const gate = new Promise((resolve) => { release = resolve })
    const cache = terminalTool.createTerminalBackendCache({
      readPins: () => pins,
      build: async () => {
        builds += 1
        const number = builds
        if (number === 1) await gate
        return { toolName: dialect.toolName, executor: { number }, fiber: { dispose: () => { disposed.push(number) } } }
      },
      warn: () => {},
    })
    const one = cache.get(dialect)
    const two = cache.get(dialect)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(builds, 1, 'two concurrent first uses share one backend build')
    release()
    const [first, second] = await Promise.all([one, two])
    assert.equal(first, second, 'both first callers own the same backend')
    assert.equal(builds, 1)
    pins = { bashPath: 'C:/second/bash.exe' }
    const [third, fourth] = await Promise.all([cache.get(dialect), cache.get(dialect)])
    assert.equal(third, fourth, 'concurrent reads of a changed pin set share one replacement')
    assert.equal(third.executor.number, 2)
    assert.equal(builds, 2, 'the pin change rebuilds exactly once')
    assert.deepEqual(disposed, [1], 'the superseded fiber is disposed once')
    assert.equal((await cache.get(dialect)).executor.number, 2, 'a matching read reuses the replacement')
    assert.equal(builds, 2, 'reusing the current backend does not build again')
    await cache.disposeAll()
    assert.deepEqual(disposed, [1, 2], 'cache cleanup disposes the last backend exactly once')

    let attempts = 0
    const flaky = terminalTool.createTerminalBackendCache({
      readPins: () => ({}),
      build: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('module is temporarily unavailable')
        return { toolName: dialect.toolName, executor: { retry: true }, fiber: { dispose: () => {} } }
      },
      warn: () => {},
    })
    await assert.rejects(() => flaky.get(dialect), /module is temporarily unavailable/)
    assert.equal((await flaky.get(dialect)).executor.retry, true, 'a failed build does not stay cached')
    assert.equal(attempts, 2)
    await flaky.disposeAll()
  })

  test('every capable dialect supplies the interactive argv its substrate needs', () => {
    assert.throws(() => ShellExecutorBase.prototype.terminalArgv.call({ constructor: { logName: 'bash-x' } }),
      /does not implement interactive terminal sessions/,
      'a dialect without a session must refuse, never inherit a plausible argv')
    const git = bare(GitBashExecutor, { bashPath: () => 'C:/Git/bin/bash.exe' })
    assert.deepEqual(git.terminalArgv(), ['C:/Git/bin/bash.exe', '-i'])
    assert.ok(!Object.hasOwn(Msys2BashExecutor.prototype, 'terminalArgv'), 'msys2 inherits the MSYS argv rather than copying it')
    const wsl = bare(WslBashExecutor, { wslPath: () => 'wsl.exe', distro: () => 'Ubuntu-24.04' })
    assert.deepEqual(wsl.terminalArgv({ workdir: 'C:\\ws' }), ['wsl.exe', '--cd', 'C:\\ws', '-d', 'Ubuntu-24.04', '--', 'bash', '-i'])
    const wslBare = bare(WslBashExecutor, { wslPath: () => 'wsl.exe', distro: () => undefined })
    assert.deepEqual(wslBare.terminalArgv({}), ['wsl.exe', '--', 'bash', '-i'], 'an unlisted distro adds no -d')
  })

  test('the ring reports truncation and a slid offset separately, and never splits a pair', () => {
    const ring = new OutputRing(8)
    ring.append('0123456789')
    const whole = ring.readFrom(0)
    assert.equal(whole.lossy, true)
    assert.equal(whole.truncated, true)
    assert.equal(ring.readFrom(whole.nextOffset - 3).lossy, false)
    assert.equal(ring.readFrom(whole.nextOffset - 3).truncated, true, 'the latch still reports earlier loss')
    const pair = new OutputRing(64 * 1024)
    const source = 'x'.repeat(8191) + '\u{1f600}' + 'y'.repeat(4)
    pair.append(source)
    assert.equal(pair.readFrom(0).text, source, 'byte-identical across the 8192-unit chunk boundary')
  })

  test('the sanitizer strips escapes across chunk boundaries and normalizes line endings', () => {
    const sanitizer = new TerminalSanitizer()
    assert.equal(sanitizer.push('a\u001b[').text, 'a')
    assert.equal(sanitizer.push('32mb\u0007').text, 'b')
    assert.equal(normalizeTerminalText('x\r\ny\rz'), 'x\ny\nz')
    const bounded = new TerminalSanitizer(16)
    assert.equal(bounded.push('k\u001b[' + '9'.repeat(40)).text, 'k')
    assert.equal(bounded.flush().text, '', 'a runaway carry never resurfaces as text')
  })

  /** A fake PTY service, so the registry's boundaries need no real shell. */
  const fakePty = () => {
    const spawned = []
    const handles = []
    const service = {
      spawnTerminal: async (spec) => {
        spawned.push(spec)
        const output = new PassThrough()
        let settle
        const done = new Promise((resolve) => { settle = resolve })
        const handle = {
          pid: 7, output, done, writes: [], signals: [], terminated: 0,
          write: async (data) => { handle.writes.push(data) },
          signalForeground: async (signal) => { handle.signals.push(signal); return 3 },
          inspectActivity: async () => ({ state: 'unknown', revision: 1 }),
          resize: async () => {},
          terminate: async () => { handle.terminated += 1; output.end() },
        }
        handle.exit = (outcome) => settle(outcome)
        handles.push(handle)
        return handle
      },
    }
    return { spawned, handles, service }
  }
  const sessionRequest = (ownerKey, over = {}) => ({
    ownerKey, shell: 'git_bash', argv: ['bash', '-i'], cwd: 'C:/ws', env: {}, name: undefined, signal: undefined,
    maxSessions: 2, idleMs: 0, rows: 30, cols: 110, maxBufferBytes: 4096, waitMs: 300, quietMs: 60, graceMs: 1000, ...over,
  })
  await testAsync('the session cap, owner fence, signal set and disposal are enforced', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('agent-a'))
    await sessions.open(sessionRequest('agent-a'))
    await assert.rejects(() => sessions.open(sessionRequest('agent-a')), (error) => error.code === 'SESSION_LIMIT')
    assert.equal(fake.spawned.length, 2, 'the refused open spawned nothing')
    await assert.rejects(() => sessions.read({ ownerKey: 'agent-b', sessionId: opened.session.id }),
      (error) => error.code === 'FOREIGN_SESSION', 'another agent')
    assert.equal(sessions.list('agent-b').length, 0)
    // Three of the five declared signals can reach this platform's provider at all; the
    // other two are refused by name (see the zero-pid case below).
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGKILL'])
      assert.equal((await sessions.signal({ ownerKey: 'agent-a', sessionId: opened.session.id, signal, waitMs: 60, quietMs: 20 })).delivered, 3)
    assert.deepEqual(fake.handles[0].signals, ['SIGINT', 'SIGTERM', 'SIGKILL'])
    for (const signal of ['SIGTSTP', 'SIGHUP'])
      await assert.rejects(() => sessions.signal({ ownerKey: 'agent-a', sessionId: opened.session.id, signal, waitMs: 60, quietMs: 20 }),
        (error) => error.code === 'SIGNAL_UNREACHABLE', signal + ' is not deliverable here')
    assert.deepEqual(fake.handles[0].signals, ['SIGINT', 'SIGTERM', 'SIGKILL'], 'and it never reaches the provider either')
    await assert.rejects(() => sessions.signal({ ownerKey: 'agent-a', sessionId: opened.session.id, signal: 'SIGWINCH', waitMs: 60, quietMs: 20 }),
      (error) => error.code === 'INVALID_SIGNAL')
    await sessions.dispose()
    assert.deepEqual(fake.handles.map((handle) => handle.terminated), [1, 1], 'disposal terminates every session once')
  })
  await testAsync('a provider with no addressable pid refuses every signal it cannot deliver, by name', async () => {
    // win32 ConPTY reports pid 0 for the whole session. Only SIGINT reaches the shell
    // (the provider delivers it as a Ctrl+C byte); the other four DECLARED signals are
    // refused here, with this plugin's own code, instead of reaching the provider and
    // surfacing its raw message — which contradicts both this tool's description and
    // the refusal right below it.
    const fake = fakePty()
    const spawn = fake.service.spawnTerminal
    fake.service.spawnTerminal = async (spec) => {
      const handle = await spawn(spec)
      handle.pid = 0
      return handle
    }
    const zero = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await zero.open(sessionRequest('agent-a', { maxSessions: 1 }))
    assert.equal(opened.view.pid, 0, 'the fixture really has no addressable pid')
    for (const signal of ['SIGTERM', 'SIGKILL', 'SIGTSTP', 'SIGHUP']) {
      await assert.rejects(
        () => zero.signal({ ownerKey: 'agent-a', sessionId: opened.session.id, signal, waitMs: 60, quietMs: 20 }),
        (error) => error.code === 'SIGNAL_UNREACHABLE' && /SIGINT is the only signal/.test(error.message),
        signal + ' must be refused by name',
      )
    }
    assert.deepEqual(fake.handles[0].signals, [], 'a refused signal never reaches the provider')
    assert.equal((await zero.signal({ ownerKey: 'agent-a', sessionId: opened.session.id, signal: 'SIGINT', waitMs: 60, quietMs: 20 })).delivered, 3,
      'SIGINT still reaches it')
    await zero.dispose()
  })
  await testAsync('close reports the exit status its terminator produces, not the race', async () => {
    // `close` used to read `session.exitCode` the instant `terminate()` resolved, while the
    // outcome is assigned by the `done` continuation: a session that had exited could still
    // be reported as `exitCode: null`. This fake publishes its outcome a tick after
    // terminating, like a provider that observes the exit slightly later.
    const fake = fakePty()
    const spawn = fake.service.spawnTerminal
    fake.service.spawnTerminal = async (spec) => {
      const handle = await spawn(spec)
      handle.terminate = async () => {
        handle.terminated += 1
        handle.output.end()
        setTimeout(() => handle.exit({ exitCode: 7, signal: null }), 20)
      }
      return handle
    }
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('agent-a', { maxSessions: 1, startupWaitMs: 0 }))
    const closed = await sessions.close({ ownerKey: 'agent-a', sessionId: opened.session.id, graceMs: 500 })
    assert.equal(closed.exitCode, 7, 'the terminator\'s outcome is reported, not lost to the race')
    assert.equal(closed.shell, 'git_bash', 'and the result still names its shell')
    await sessions.dispose()
  })

  await testAsync('two concurrent opens cannot both pass a session cap of one', async () => {
    // The cap has to count a session that is still STARTING: the spawn and the startup
    // settle are awaited, so counting only the published map lets both opens through.
    const fake = fakePty()
    const spawn = fake.service.spawnTerminal
    fake.service.spawnTerminal = async (spec) => {
      await sleep(30)
      return spawn(spec)
    }
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const results = await Promise.allSettled([
      sessions.open(sessionRequest('agent-a', { maxSessions: 1, startupWaitMs: 0 })),
      sessions.open(sessionRequest('agent-a', { maxSessions: 1, startupWaitMs: 0 })),
    ])
    const refused = results.filter((result) => result.status === 'rejected')
    assert.equal(refused.length, 1, 'exactly one of two concurrent opens may start')
    assert.equal(refused[0].reason.code, 'SESSION_LIMIT')
    assert.equal(fake.spawned.length, 1, 'the refused open spawned nothing')
    await sessions.dispose()
  })
  await testAsync('an old handle without resize/inspectActivity still runs, and an idled session explains itself', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a'))
    delete fake.handles[0].resize
    delete fake.handles[0].inspectActivity
    const sent = await sessions.send({ ownerKey: 'a', sessionId: opened.session.id, text: 'x', cols: 200, waitMs: 200, quietMs: 30 })
    // No output was observed on this fake handle, and it cannot answer
    // `inspectActivity`: the wait must report the cap rather than claim silence.
    assert.equal(sent.waitReason, 'timeout', 'no observed output means no quiet, only the cap')
    const idled = await sessions.open(sessionRequest('a', { idleMs: 40 }))
    await sleep(140)
    assert.equal(fake.handles[1].terminated, 1)
    assert.equal(sessions.listAll().find((session) => session.sessionId === idled.session.id).endedReason, 'idle',
      'the reaper names its own ending, not the generic fallback')
    // An ended session keeps its ring: reading it still works, while new input
    // is refused with the reason it ended.
    assert.equal((await sessions.read({ ownerKey: 'a', sessionId: idled.session.id })).shell, 'git_bash', 'an idle-reclaimed id stays readable')
    await assert.rejects(() => sessions.send({ ownerKey: 'a', sessionId: idled.session.id, text: 'x', waitMs: 50 }),
      (error) => error.code === 'SESSION_GONE' && /idle reaper/.test(error.message), 'a dead id refuses new input')
    await sessions.dispose()
  })

  await testAsync('read honors waitMs: it blocks for new output instead of snapshotting empty', async () => {
    // The reported failure: a model passed waitMs and got an instant empty snapshot,
    // because `read` had no wait path at all. Both halves are pinned here — the wait
    // must RETURN the output that arrives inside it, and the budget must stay a budget.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const handle = fake.handles[0]
    const instant = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id })
    assert.equal(instant.text, '')
    assert.equal(instant.waitReason, 'no_output', 'an empty read explains itself instead of looking broken')
    setTimeout(() => handle.output.write('LATE-DELTA\n'), 150)
    const began = Date.now()
    const waited = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id, waitMs: 2000 })
    assert.match(waited.text, /LATE-DELTA/, 'the wait returns the output that arrived inside it')
    assert.ok(Date.now() - began >= 100, 'and it really waited for it')
    assert.equal(waited.waitReason, undefined, 'output is its own explanation')
    const beganTimeout = Date.now()
    const timedOut = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id, waitMs: 120 })
    assert.equal(timedOut.text, '')
    assert.equal(timedOut.waitReason, 'timeout', 'an empty wait names the cap')
    assert.ok(Date.now() - beganTimeout >= 100, 'the timeout is not an early return')
    await sessions.dispose()
  })

  await testAsync('read all dumps the retained window without moving the delta cursor', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const handle = fake.handles[0]
    handle.output.write('ALPHA\n')
    await sleep(30)
    assert.match((await sessions.read({ ownerKey: 'a', sessionId: opened.session.id })).text, /ALPHA/, 'the delta read consumes ALPHA')
    handle.output.write('BETA\n')
    await sleep(30)
    const all = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id, all: true })
    assert.equal(all.text, 'ALPHA\nBETA\n', 'all returns the whole retained window')
    assert.equal(all.lossy, false, 'a scrollback read never claims a dropped offset')
    const delta = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id })
    assert.equal(delta.text, 'BETA\n', 'the scrollback read did not consume the caller\'s delta')
    await sessions.dispose()
  })

  await testAsync('send and signal start their delta at the caller\'s cursor, so unread output is never swallowed', async () => {
    // Output that lands AFTER a call returned and BEFORE the next one used to be invisible
    // forever: send/signal read from the ring\'s end and then jumped the cursor past it.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const handle = fake.handles[0]
    handle.output.write('BEFORE-SEND\n')
    await sleep(30)
    const sent = await sessions.send({ ownerKey: 'a', sessionId: opened.session.id, text: 'cmd', waitMs: 120, quietMs: 30 })
    assert.match(sent.text, /BEFORE-SEND/, 'the send carries the output the caller had not read yet')
    handle.output.write('BEFORE-SIGNAL\n')
    await sleep(30)
    const signalled = await sessions.signal({ ownerKey: 'a', sessionId: opened.session.id, signal: 'SIGINT', waitMs: 120, quietMs: 30 })
    assert.match(signalled.text, /BEFORE-SIGNAL/, 'and so does the signal')
    assert.equal((await sessions.read({ ownerKey: 'a', sessionId: opened.session.id })).text, '',
      'nothing is left over once it has been delivered')
    await sessions.dispose()
  })

  await testAsync('a send settles on its own echo even when the echo lands before the wait opens', async () => {
    // The wait used to count "output this wait has seen" from its own start clock, so an
    // echo that landed while the write was still resolving was read as "no output yet",
    // and a silent command then paid the whole waitMs instead of settling on its silence.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const handle = fake.handles[0]
    handle.write = async (data) => {
      handle.writes.push(data)
      handle.output.write('echo: ' + data + '\n')
      await sleep(0)
    }
    const began = Date.now()
    const sent = await sessions.send({ ownerKey: 'a', sessionId: opened.session.id, text: 'silent', waitMs: 5000, quietMs: 40 })
    assert.match(sent.text, /echo: silent/, 'the echo is part of the result')
    assert.equal(sent.waitReason, 'quiet', 'silence after the echo is the right verdict')
    assert.ok(Date.now() - began < 1000, 'and the send never pays the whole cap')
    await sessions.dispose()
  })

  await testAsync('read all on an empty window explains itself and keeps the resume offset', async () => {
    // `all` must not be the one read form that returns a bare empty string, and its
    // nextOffset is the caller's delta cursor (the resume point), not the window's end.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const all = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id, all: true })
    assert.equal(all.text, '')
    assert.equal(all.waitReason, 'no_output', 'an empty scrollback is explained like any other empty read')
    assert.equal(all.nextOffset, 0, 'all reports the delta cursor it left alone')
    // The registry refuses the meaningless combinations itself: a direct caller must not
    // get a silent "all wins" answer that only the tool row would have refused.
    await assert.rejects(() => sessions.read({ ownerKey: 'a', sessionId: opened.session.id, all: true, offset: 0 }),
      (error) => error.code === 'INVALID_REQUEST', 'all + offset')
    await assert.rejects(() => sessions.read({ ownerKey: 'a', sessionId: opened.session.id, all: true, waitMs: 10 }),
      (error) => error.code === 'INVALID_REQUEST', 'all + waitMs')
    await sessions.dispose()
  })

  await testAsync('a blocked read is cancelled with the call instead of running its budget out', async () => {
    // The budget can be minutes long; a cancelled call must stop polling now, not at the
    // cap, or a Stop in the UI leaves the turn blocked behind a shell that said nothing.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0 }))
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const began = Date.now()
    await assert.rejects(
      () => sessions.read({ ownerKey: 'a', sessionId: opened.session.id, waitMs: 10000, abortSignal: controller.signal }),
      (error) => error.code === 'ABORTED',
      'the wait reports the abort to the row that maps it',
    )
    assert.ok(Date.now() - began < 2000, 'and it never reaches the ten-second budget')
    await sessions.dispose()
  })

  await testAsync('only a crossing that happens inside the idle window is reported', async () => {
    const fake = fakePty()
    const notices = []
    let idle = false
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), isOwnerIdle: () => idle, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 80, maxSessions: 1 }))
    fake.handles[0].output.write('first\n')
    await sleep(220)
    assert.equal(notices.length, 0, 'a busy loop counts nothing, however long the silence is')
    idle = true
    await sleep(400)
    assert.equal(notices.length, 0, 'the session was already silent when the loop went idle: that is not a crossing')
    fake.handles[0].output.write('late\n')
    await sleep(400)
    const burst = notices.find((notice) => notice.cause === 'burst')
    assert.ok(burst !== undefined, 'speaking again IS a crossing inside the idle window')
    await sessions.dispose()
  })

  await testAsync('a session already silent when the loop goes idle gets no quiet notice', async () => {
    const fake = fakePty()
    const notices = []
    let idle = false
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), isOwnerIdle: () => idle, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    fake.handles[0].output.write('during the turn\n')
    await sleep(120)
    idle = true
    await sleep(400)
    assert.deepEqual(notices.map((notice) => notice.cause), [], 'a silence that began while busy is not a crossing')
    await sessions.dispose()
  })

  await testAsync('turning the interval off live silences a session that is already open', async () => {
    const fake = fakePty()
    const notices = []
    let interval = 120
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), samplingMs: () => interval, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    fake.handles[0].output.write('first\n')
    await sleep(300)
    const before = notices.length
    interval = 0
    await sleep(300)
    assert.equal(notices.length, before, 'nothing new is reported once the interval is 0')
    await sessions.dispose()
  })

  await testAsync('a burst inside the first interval after the loop goes idle is reported', async () => {
    const fake = fakePty()
    const notices = []
    let idle = false
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), isOwnerIdle: () => idle, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    await sleep(300)
    idle = true
    await sleep(80)
    fake.handles[0].output.write('late start\n')
    await sleep(500)
    const burst = notices.find((notice) => notice.cause === 'burst')
    assert.ok(burst !== undefined, 'the baseline is taken at idle, so output inside the first interval is a crossing')
    await sessions.dispose()
  })

  await testAsync('quietNoticeMs 0 silences state notices but not the ending', async () => {
    const fake = fakePty()
    const notices = []
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 0, maxSessions: 1 }))
    fake.handles[0].output.write('first\n')
    await sleep(300)
    assert.deepEqual(notices.map((notice) => notice.cause), [], 'no state notices at all')
    fake.handles[0].exit({ exitCode: 0 })
    await sleep(250)
    assert.ok(notices.some((notice) => notice.cause === 'exited'), 'the ending still reports')
    await sessions.dispose()
  })

  await testAsync('the notices switch silences crossings and endings alike, live', async () => {
    const fake = fakePty()
    const notices = []
    let enabled = true
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), noticesEnabled: () => enabled, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    fake.handles[0].output.write('first\n')
    await sleep(400)
    assert.deepEqual(notices.map((notice) => notice.cause), ['quiet'], 'with the switch on, a crossing is reported')
    enabled = false
    fake.handles[0].output.write('while off\n')
    await sleep(400)
    assert.equal(notices.length, 1, 'the switch reaches a session that is already open')
    fake.handles[0].exit({ exitCode: 0 })
    await sleep(250)
    assert.deepEqual(notices.map((notice) => notice.cause), ['quiet'], 'and the ending is silent too, which quietNoticeMs 0 cannot do')
    await sessions.dispose()
  })

  await testAsync('the row switch is a permission gate: open can only mute a session', async () => {
    const fake = fakePty()
    const notices = []
    let allowed = false
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), noticesEnabled: () => allowed, transitionTickMs: 10 })
    const muted = await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 2, notify: false }))
    const loud = await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 2, notify: true }))
    assert.equal(muted.session.notices, false, 'the session remembers what it asked for')
    assert.equal(loud.session.notices, true)
    assert.equal(loud.view.notices, false, 'but a closed row switch is not the session\'s to overrule')
    fake.handles[0].output.write('muted\n')
    fake.handles[1].output.write('loud\n')
    await sleep(400)
    assert.deepEqual(notices, [], 'notify: true cannot open a gate the row closed')
    allowed = true
    const listed = sessions.list('a')
    assert.equal(listed.find((session) => session.sessionId === loud.session.id).notices, true, 'the row switch is read live, and the resolved answer is what a list row reports')
    fake.handles[0].output.write('muted again\n')
    fake.handles[1].output.write('loud again\n')
    await sleep(500)
    assert.deepEqual([...new Set(notices.map((notice) => notice.session.id))], [loud.session.id],
      'once the row allows notices, the muted session stays the only silent one')
    fake.handles[0].exit({ exitCode: 0 })
    fake.handles[1].exit({ exitCode: 0 })
    await sleep(300)
    const causes = notices.map((notice) => notice.cause)
    assert.ok(causes.includes('quiet'), 'the allowed session reports its crossing')
    assert.ok(causes.includes('exited'), 'and its ending')
    assert.deepEqual([...new Set(notices.map((notice) => notice.session.id))], [loud.session.id],
      'the muted session never reports, not even its ending')
    await sessions.dispose()
  })

  await testAsync('a session falling quiet and speaking again each raise one notice', async () => {
    const fake = fakePty()
    const notices = []
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    fake.handles[0].output.write('first\n')
    await sleep(40)
    assert.equal(notices.length, 0, 'a session that just spoke is not quiet yet')
    await sleep(400)
    assert.ok(notices.length >= 1, 'the silence raises a notice')
    assert.equal(notices[0].cause, 'quiet', 'the silence is the first transition')
    fake.handles[0].output.write('late\n')
    await sleep(400)
    const burst = notices.find((notice) => notice.cause === 'burst')
    assert.ok(burst !== undefined, 'speaking again is the other transition')
    assert.equal(burst.bytes, 5, 'how much arrived while it was quiet')
    assert.ok(burst.gapMs >= 120 && burst.gapMs <= 600, 'the burst reports the silence it interrupted, not its own age')
    await sessions.dispose()
  })

  await testAsync('a read wait counts as activity, so the idle reaper cannot close the session it watches', async () => {
    // idleMs shorter than the wait used to let the reaper terminate the very session the
    // caller was blocked on; the wait has to refresh the idle clock while it polls.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0, idleMs: 150, maxSessions: 1 }))
    setTimeout(() => fake.handles[0].output.write('AFTER-IDLE-WINDOW\n'), 400)
    const read = await sessions.read({ ownerKey: 'a', sessionId: opened.session.id, waitMs: 2000 })
    assert.match(read.text, /AFTER-IDLE-WINDOW/, 'the session survived an idleMs shorter than the wait')
    assert.equal(sessions.list('a').length, 1, 'and it is still live afterwards')
    await sessions.dispose()
  })

  await testAsync('idleMs 0 arms no reaper at all', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0, idleMs: 0, maxSessions: 1 }))
    await sleep(300)
    const live = sessions.list('a').filter((session) => session.status === 'running')
    assert.equal(live.length, 1, 'the session stayed live with no activity')
    assert.equal(live[0].sessionId, opened.session.id)
    assert.equal(fake.handles[0].terminated ?? 0, 0, 'and the provider was never asked to terminate it')
    await sessions.dispose()
  })

  await testAsync('watching a row in the header keeps its session out of the idle reaper', async () => {
    // The panel polls `tail` for open rows; that poll must refresh the idle clock,
    // or a human reading the output loses the session mid-read.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('a', { startupWaitMs: 0, idleMs: 150, maxSessions: 1 }))
    // `list` keeps the ended rows too, so ask for the live ones.
    const live = () => sessions.list('a').filter((session) => session.status === 'running').length
    for (let i = 0; i < 8; i += 1) { await sleep(60); sessions.tail(opened.session.id) }
    assert.equal(live(), 1, 'the tail poll kept it alive past idleMs')
    await sleep(400)
    assert.equal(live(), 0, 'and once the panel stops polling the reaper takes it')
    await sessions.dispose()
  })

  await testAsync('the session header lists and stops any session without an owner key', async () => {
    // The header is a human surface: it lists every live session and may stop
    // one, so its reason must reach the tombstone a later model read reports.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('agent-a', { maxSessions: 1 }))
    const listed = sessions.listAll()
    assert.equal(listed.length, 1, 'listAll returns every live session')
    assert.equal(listed[0].sessionId, opened.session.id)
    assert.equal(listed[0].shell, 'git_bash')
    assert.deepEqual(await sessions.stop(opened.session.id), { sessionId: opened.session.id, shell: 'git_bash', closed: true })
    assert.equal(fake.handles[0].terminated, 1, 'stop terminates the provider session once')
    // Ended sessions stay listed (finished section) and readable; only new input
    // and a second stop are refused, with the reason.
    const ended = sessions.listAll()
    assert.equal(ended.length, 1, 'a stopped session stays in the finished list')
    assert.equal(ended[0].status, 'exited')
    // The panel colours its dot and picks its wording from the structured reason.
    assert.equal(ended[0].endedReason, 'stopped', 'the view names how it ended, not only that it did')
    // A real provider publishes the outcome after terminate; the stop must keep the
    // reason even though an exit code now exists.
    fake.handles[0].exit({ exitCode: 0 })
    await sleep(20)
    const settledView = sessions.listAll()[0]
    assert.equal(settledView.endedReason, 'stopped', 'the stop reason outranks the terminate outcome')
    assert.equal(settledView.exitCode, 0, 'and the published code is still reported')
    assert.equal(sessions.tail(opened.session.id).sessionId, opened.session.id, 'its retained output is still readable')
    assert.equal((await sessions.read({ ownerKey: 'agent-a', sessionId: opened.session.id })).shell, 'git_bash', 'an agent can read it too')
    await assert.rejects(() => sessions.stop(opened.session.id),
      (error) => error.code === 'SESSION_GONE' && /stopped by the user from the session header/.test(error.message),
      'a stopped id explains itself, naming the header as the reason')
    await sessions.dispose()
  })

  await testAsync('clearing the finished list empties the settled section but keeps the reason readable', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('agent-a', { maxSessions: 2 }))
    const live = await sessions.open(sessionRequest('agent-b', { maxSessions: 2 }))
    await sessions.stop(opened.session.id)
    assert.equal(sessions.listAll().length, 2, 'the stopped session is retained first')
    assert.equal(sessions.clearFinished(), 1, 'the clear reports how many rows it dropped')
    const afterClear = sessions.listAll()
    assert.equal(afterClear.length, 1, 'the live session survives the clear')
    assert.equal(afterClear[0].sessionId, live.session.id)
    assert.equal(afterClear[0].status, 'running', 'clearing history must not stop anything')
    assert.equal((await sessions.read({ ownerKey: 'agent-b', sessionId: live.session.id })).shell, 'git_bash', 'and it stays readable')
    assert.equal(sessions.clearFinished(), 0, 'clearing twice is a no-op, not an error')
    await assert.rejects(() => sessions.read({ ownerKey: 'agent-a', sessionId: opened.session.id }),
      (error) => error.code === 'SESSION_GONE' && /cleared from the session header/.test(error.message),
      'a cleared id still explains itself instead of reading as unknown')
    await sessions.dispose()
  })

  await testAsync('the session cap is per conversation, and a host ceiling refuses across owners', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    await sessions.open(sessionRequest('agent-a', { maxSessions: 2, maxSessionsTotal: 3 }))
    await sessions.open(sessionRequest('agent-a', { maxSessions: 2, maxSessionsTotal: 3 }))
    // One conversation at its own limit must not lock another conversation out.
    await sessions.open(sessionRequest('agent-b', { maxSessions: 2, maxSessionsTotal: 3 }))
    const total = await sessions.open(sessionRequest('agent-b', { maxSessions: 2, maxSessionsTotal: 3 })).catch((error) => error)
    assert.equal(total.code, 'SESSION_LIMIT_TOTAL', 'the host ceiling is a different refusal')
    assert.match(total.message, /maxSessionsTotal/, 'and the message names the host-wide knob')
    assert.match(total.message, /deployment-wide limit is 3/, 'with the number it actually hit')
    // The per-conversation refusal names its own knob, not the host one.
    const first = await sessions.open(sessionRequest('agent-c', { maxSessions: 1, maxSessionsTotal: 9 }))
    assert.equal(typeof first.session.id, 'string')
    const own = await sessions.open(sessionRequest('agent-c', { maxSessions: 1, maxSessionsTotal: 9 })).catch((error) => error)
    assert.equal(own.code, 'SESSION_LIMIT')
    assert.match(own.message, /this conversation already has 1 live session and the per-conversation limit is 1 \(maxSessions\)/)
    // The terminal row uses this same read-only guard before it asks for approval.
    assert.throws(() => sessions.checkCapacity(sessionRequest('agent-c', { maxSessions: 1, maxSessionsTotal: 9 })), (error) => error.code === 'SESSION_LIMIT')
    assert.doesNotThrow(() => sessions.checkCapacity(sessionRequest('agent-d', { maxSessions: 1, maxSessionsTotal: 9 })))
    await sessions.dispose()
  })

  await testAsync('the header list and clear can be scoped to one conversation', async () => {
    // The panel belongs to a conversation: another conversation's terminals must
    // not appear in it, and its Clear must not wipe them either.
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const mine = await sessions.open(sessionRequest('agent-a', { maxSessions: 2 }))
    const theirs = await sessions.open(sessionRequest('agent-b', { maxSessions: 2 }))
    assert.deepEqual(sessions.list('agent-a').map((session) => session.sessionId), [mine.session.id], 'list(owner) filters')
    await sessions.stop(theirs.session.id)
    assert.equal(sessions.clearFinished('agent-a'), 0, 'clearing one owner leaves the other owner history alone')
    assert.equal(sessions.listAll().length, 2, 'both rows are still there')
    assert.equal(sessions.clearFinished('agent-b'), 1, 'the owner that has history clears it')
    const left = sessions.listAll()
    assert.equal(left.length, 1, 'only the finished row of that owner went away')
    assert.equal(left[0].sessionId, mine.session.id)
    await sessions.dispose()
  })

  await testAsync('finished sessions are retained up to the limit, then evicted with a reason', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const ids = []
    for (let index = 0; index < 9; index += 1) {
      const opened = await sessions.open(sessionRequest('agent-a', { maxSessions: 1 }))
      ids.push(opened.session.id)
      await sessions.stop(opened.session.id)
    }
    assert.equal(sessions.listAll().length, 8, 'the retention limit bounds the finished list')
    await assert.rejects(() => sessions.read({ ownerKey: 'agent-a', sessionId: ids[0] }),
      (error) => error.code === 'SESSION_GONE' && /evicted/.test(error.message), 'the oldest finished session')
    assert.equal((await sessions.read({ ownerKey: 'agent-a', sessionId: ids[8] })).shell, 'git_bash', 'the newest is still readable')
    await sessions.dispose()
  })

  await testAsync('a stopped session reads as ended instead of waiting for a provider that never settles', async () => {
    // `terminate` ends the output stream here but never settles `done`, which is the
    // shape a real provider can leave behind; `read` must not treat that as "running".
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const opened = await sessions.open(sessionRequest('agent-a', { maxSessions: 1 }))
    await sessions.stop(opened.session.id)
    const started = Date.now()
    const result = await sessions.read({ ownerKey: 'agent-a', sessionId: opened.session.id, waitMs: 5000 })
    assert.equal(result.waitReason, 'session_exit', 'a reclaimed session is over, not still running')
    assert.ok(Date.now() - started < 1000, 'the wait ended at once instead of burning its budget')
    await sessions.dispose()
  })

  await testAsync('a shell that exits on its own is retired: the cap frees and the ring stays readable', async () => {
    const fake = fakePty()
    const sessions = createTerminalSessions({ subprocess: fake.service }, {})
    const first = await sessions.open(sessionRequest('agent-a', { maxSessions: 1 }))
    await sessions.send({ ownerKey: 'agent-a', sessionId: first.session.id, text: 'echo bye', quietMs: 30, waitMs: 50 })
    fake.handles[0].exit({ exitCode: 0 })
    await sleep(20)
    const listed = sessions.listAll()
    assert.equal(listed.length, 1, 'the ended session is retained, not dropped')
    assert.equal(listed[0].status, 'exited')
    assert.equal(listed[0].endedReason, 'exited', 'a shell that exited names that ending')
    assert.equal(listed[0].exitCode, 0, 'and carries the code the panel shows')
    const second = await sessions.open(sessionRequest('agent-b', { maxSessions: 1 }))
    assert.equal(second.session.shell, 'git_bash', 'the dead session no longer holds the only slot')
    assert.equal((await sessions.read({ ownerKey: 'agent-a', sessionId: first.session.id })).shell, 'git_bash', 'its ring is still readable')
    await sessions.dispose()
  })

  test('a session killed mid-escape does not end its output with the fragment', () => {
    const sanitizer = new TerminalSanitizer()
    assert.equal(sanitizer.push('abc\u001b[3').text, 'abc')
    assert.equal(sanitizer.flush().text, '', 'the half-written sequence is dropped, not printed')
  })

  await testAsync('a session announces its end once: exit and header stop notify, a model close stays silent', async () => {
    // A PTY can end without a tool call, and the owner is not watching it.
    const fake = fakePty()
    const events = []
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => events.push(event) })
    const a = await sessions.open(sessionRequest('agent-a', { maxSessions: 3 }))
    fake.handles[0].exit({ exitCode: 0, signal: null })
    await sleep(60)
    assert.deepEqual(events.map((event) => event.cause), ['exited'], 'a spontaneous exit is news')
    assert.equal(events[0].session.id, a.session.id)
    assert.equal(events[0].view.status, 'exited')
    const b = await sessions.open(sessionRequest('agent-a', { maxSessions: 3 }))
    await sessions.close({ ownerKey: 'agent-a', sessionId: b.session.id })
    await sleep(30)
    assert.deepEqual(events.map((event) => event.cause), ['exited'], 'a model close is not news: the tool result said it')
    const c = await sessions.open(sessionRequest('agent-a', { maxSessions: 3 }))
    await sessions.stop(c.session.id)
    assert.deepEqual(events.map((event) => event.cause), ['exited', 'stopped'], 'the header stop is announced as such')
    await sessions.stop(c.session.id).catch(() => {})
    assert.equal(events.length, 2, 'one session, one notice')
    await sessions.dispose()
  })
}

console.log('\n[A] unit: the terminal session route (HTTP fence, method, body, dispatch)')
{
  // The Session header's data channel is exercised as the MODULE it is: the route
  // factory, the endpoint dispatcher and the per-server registration guard are all
  // imported directly, so the contract is tested without a web server or a PTY.
  const { createSessionDispatch, createSessionRouteHandler, createSessionChannelRegistrar } = await import(libUrl('tool-bash', 'types', 'terminal.js'))
  const fakeSessions = (over = {}) => ({
    listAll: () => [],
    list: () => [],
    tail: () => undefined,
    clearFinished: () => 0,
    stop: async () => true,
    ...over,
  })
  const makeRequest = ({ method = 'POST', url = '/win-mb/sessions.list', contentType = 'application/json', body = '{}' } = {}) => ({
    method,
    url,
    headers: contentType === null ? {} : { 'content-type': contentType },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined && body !== null) yield Buffer.from(body)
    },
  })
  const makeResponse = () => {
    const record = { status: undefined, headers: undefined, body: undefined, ended: false, writes: 0 }
    let sent = false
    return {
      record,
      res: {
        get headersSent() { return sent },
        writeHead(status, headers) { record.status = status; record.headers = headers; record.writes += 1; sent = true },
        end(body) { record.ended = true; if (body !== undefined) record.body = String(body) },
      },
    }
  }
  const handlerFor = (hostCtx, over = {}) => createSessionRouteHandler({
    hostCtx,
    dispatch: createSessionDispatch(fakeSessions(over)),
  })
  const runRoute = async (handler, request = {}) => {
    const { res, record } = makeResponse()
    await handler(makeRequest(request), res, request.peer)
    return record
  }
  const json = (record) => JSON.parse(record.body)

  await testAsync('a replaced web server or connection re-registers on the NEW scope (old route disposed)', async () => {
    // Cordis can inject a DIFFERENT webServer/connection while the row stays mounted.
    // A handler built from the old hostCtx would keep answering through the old
    // connection, and the new server would get no route at all; the registrar must
    // dispose the live route and rebuild it from the CURRENT scope.
    const makeServer = () => {
      const record = { live: 0, registrations: [], disposers: 0 }
      record.server = {
        register(options) {
          if (record.live > 0) throw new Error('duplicate prefix route')
          record.live += 1
          record.registrations.push(options)
          return () => { record.live -= 1; record.disposers += 1 }
        },
      }
      return record
    }
    const first = makeServer()
    const second = makeServer()
    const warns = []
    const effectDisposers = []
    const ctx = { effect: (callback) => effectDisposers.push(callback()), get: () => undefined }
    const register = createSessionChannelRegistrar({ ctx, dispatch: async () => ({ ok: true, value: { sessions: [] } }), warn: (message) => warns.push(message) })
    const denies = { admit: () => ({ rejection: 401 }) }
    const allows = { admit: () => ({ peer: {} }) }
    register({ webServer: first.server, connection: denies })
    assert.equal(first.live, 1)
    register({ webServer: second.server, connection: allows })
    assert.equal(first.live, 0, 'the old server route is disposed')
    assert.equal(first.disposers, 1)
    assert.equal(second.live, 1, 'the new server has exactly one route')
    assert.equal(second.registrations.length, 1)
    assert.deepEqual(warns, [], 'no duplicate-prefix warning')
    // The live handler now answers through the NEW connection (allows => 200).
    const answered = await runRoute(second.registrations[0].handler, {})
    assert.equal(answered.status, 200)
    // Unloading the row takes the live route down.
    effectDisposers[0]()
    assert.equal(second.live, 0)
  })

  await testAsync('the legacy Connection-RPC path replaces its channel instead of double-registering', async () => {
    const makeConnection = () => {
      const record = { live: 0, handler: undefined }
      record.connection = {
        rpc: {
          handle(_name, handler) {
            record.live += 1
            record.handler = handler
            return () => { record.live -= 1 }
          },
        },
      }
      return record
    }
    const first = makeConnection()
    const second = makeConnection()
    const ctx = { effect: () => {}, get: () => undefined }
    const register = createSessionChannelRegistrar({
      ctx,
      dispatch: async (endpoint) => ({ ok: true, endpoint }),
      warn: () => {},
    })
    register({ get: (name) => (name === 'connection' ? first.connection : undefined) })
    assert.equal(first.live, 1)
    register({ get: (name) => (name === 'connection' ? second.connection : undefined) })
    assert.equal(first.live, 0, 'the old channel is disposed, so only one is live')
    assert.equal(second.live, 1)
    const result = await second.handler('sessions.list', {})
    assert.deepEqual(result, { ok: true, endpoint: 'sessions.list' })
  })

  await testAsync('a ctx whose root accessor throws still registers the legacy channel (cordis 4.2)', async () => {
    // Cordis 4.2 (dsh 0.2.3) removed the `root` accessor: reading it throws. The
    // registrar must reach the global Connection through `ctx.get`, so a host
    // without a web server keeps its RPC channel instead of registering nothing.
    const channel = { live: 0, handler: undefined }
    const connection = { rpc: { handle(_name, handler) { channel.live += 1; channel.handler = handler; return () => { channel.live -= 1 } } } }
    const ctx = {
      effect: () => {},
      get: (name) => (name === 'connection' ? connection : undefined),
      get root() { throw new Error('cannot get property "root" without inject') },
    }
    const register = createSessionChannelRegistrar({ ctx, dispatch: async (endpoint) => ({ ok: true, endpoint }), warn: () => {} })
    register({})
    assert.equal(channel.live, 1, 'ctx.get reached the connection without the removed accessor')
    assert.deepEqual(await channel.handler('sessions.list', {}), { ok: true, endpoint: 'sessions.list' })
  })
  await testAsync('no admission at all is a 503; only the dsh 0.3 admit answer fences', async () => {
    const bare = await runRoute(handlerFor({}), {})
    assert.equal(bare.status, 503, 'a host without any admission fence fails closed')
    for (const [status, body] of [[401, 'unauthorized'], [403, 'forbidden']]) {
      const record = await runRoute(handlerFor({ connection: { admit: () => ({ rejection: status }) } }), {})
      assert.equal(record.status, status)
      assert.equal(record.body, body)
    }
    // dsh 0.3 has no requestRejection. A host that still carries it is outside the
    // narrowed engine range, and must fail closed rather than pass through.
    const legacy = await runRoute(handlerFor({ connection: { requestRejection: () => 401 } }), {})
    assert.equal(legacy.status, 503, 'a removed legacy admission method is not a fence')
    const undecided = await runRoute(handlerFor({ connection: { admit: () => ({}) } }), {})
    assert.equal(undecided.status, 503, 'an admission answer with neither peer nor rejection fails closed')
  })

  await testAsync('a host that admits BEFORE the handler is served, not 503', async () => {
    // dsh 0.3 has no connection.requestRejection: the web server admits the route
    // through its `auth` policy and hands the admitted peer to the handler as the
    // trailing argument. The handler must not re-fence, or every request answers 503.
    const hostCtx = { connection: { admit: () => ({ peer: { principal: 'desktop' } }) } }
    const record = await runRoute(handlerFor(hostCtx), { peer: { principal: 'desktop' } })
    assert.equal(record.status, 200, 'the platform already admitted this request')
    assert.deepEqual(json(record), { ok: true, value: { sessions: [] } })
    // The same holds with NO connection at all: the peer is the only evidence needed.
    const bare = await runRoute(handlerFor({}), { peer: { principal: 'desktop' } })
    assert.equal(bare.status, 200)
  })

  await testAsync('admit is called as a METHOD: its `this` is the connection', async () => {
    // The real host method reads `this` (its admission helpers). Extracting it
    // before the call makes every real POST throw and answer 503 instead of the
    // fence's code.
    const connection = {
      code: 401,
      admit() { return { rejection: this.code } },
    }
    const record = await runRoute(handlerFor({ connection }), { body: '{}' })
    assert.equal(record.status, 401, 'the fence answered, so `this` reached the connection')
    assert.equal(record.body, 'unauthorized')
    const allowed = { admit() { return { peer: {} } } }
    const ok = await runRoute(handlerFor({ connection: allowed }), {})
    assert.equal(ok.status, 200)
  })

  await testAsync('the fence runs BEFORE method and body handling', async () => {
    const hostCtx = { connection: { admit: () => ({ rejection: 401 }) } }
    const oversized = await runRoute(handlerFor(hostCtx), { body: JSON.stringify({ ownerKey: 'x'.repeat(70000) }) })
    assert.equal(oversized.status, 401, 'an unauthenticated oversized body is refused as unauthorized, not 400')
    const get = await runRoute(handlerFor(hostCtx), { method: 'GET' })
    assert.equal(get.status, 401, 'an unauthenticated GET is refused as unauthorized, not 405')
    const bareGet = await runRoute(handlerFor({}), { method: 'GET' })
    assert.equal(bareGet.status, 503, 'no fence is still 503 before the method check')
    // An admitted request skips the fence, so the method rule applies normally.
    const admittedGet = await runRoute(handlerFor({}), { method: 'GET', peer: { principal: 'x' } })
    assert.equal(admittedGet.status, 405, 'the route is still POST only once admitted')
  })

  await testAsync('the route is POST and JSON only: 405 carries Allow, a missing content type is 415', async () => {
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const get = await runRoute(handlerFor(hostCtx), { method: 'GET' })
    assert.equal(get.status, 405)
    assert.deepEqual(get.headers, { Allow: 'POST' })
    const plain = await runRoute(handlerFor(hostCtx), { contentType: 'text/plain' })
    assert.equal(plain.status, 415, 'a body that is not JSON is refused before it is parsed')
    assert.equal(plain.headers, undefined, '415 is not a method refusal, so it carries no Allow')
    const missing = await runRoute(handlerFor(hostCtx), { url: '/win-mb/' })
    assert.equal(missing.status, 404, 'the bare prefix has no endpoint')
  })

  await testAsync('the route refuses a VALID JSON body over 64 KiB and malformed JSON with a 400', async () => {
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    // A valid body: with the cap removed this would parse and dispatch (200), so the
    // assertion fails on a handler that only rejects unparseable input.
    const big = JSON.stringify({ ownerKey: 'x'.repeat(70000) })
    const huge = await runRoute(handlerFor(hostCtx), { body: big })
    assert.equal(huge.status, 400)
    assert.equal(json(huge).error.code, 'terminal/bad-request')
    // The very same body under a raised cap answers 200, proving it is valid JSON.
    const raised = createSessionRouteHandler({ hostCtx, dispatch: createSessionDispatch(fakeSessions()), maxBytes: 80000 })
    const accepted = await runRoute(raised, { body: big })
    assert.equal(accepted.status, 200)
    assert.deepEqual(json(accepted), { ok: true, value: { sessions: [] } })
    const malformed = await runRoute(handlerFor(hostCtx), { body: '{oops' })
    assert.equal(malformed.status, 400)
    assert.equal(json(malformed).error.code, 'terminal/bad-request')
  })

  await testAsync('sessions.list over the route answers the registry envelope; an unknown endpoint is structured', async () => {
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const list = await runRoute(handlerFor(hostCtx, { listAll: () => [], list: () => [] }), {})
    assert.equal(list.status, 200)
    assert.deepEqual(json(list), { ok: true, value: { sessions: [] } })
    assert.match(list.headers['Content-Type'], /application\/json/)
    const unknown = await runRoute(handlerFor(hostCtx), { url: '/win-mb/sessions.bogus' })
    assert.equal(unknown.status, 200)
    assert.equal(json(unknown).ok, false)
    assert.equal(json(unknown).error.code, 'terminal/unknown-endpoint')
  })

  await testAsync('sessions.list scopes by ownerKey and sessions.tail needs a sessionId', async () => {
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const seen = []
    const dispatch = createSessionDispatch(fakeSessions({
      listAll: () => [{ sessionId: 'all' }],
      list: (ownerKey) => { seen.push(ownerKey); return [{ sessionId: 'scoped' }] },
    }))
    const response = await dispatch('sessions.list', { ownerKey: 'session-7' })
    assert.deepEqual(seen, ['session-7'])
    assert.deepEqual(response.value.sessions, [{ sessionId: 'scoped' }])
    const unscoped = await dispatch('sessions.list', {})
    assert.deepEqual(unscoped.value.sessions, [{ sessionId: 'all' }])
    const tail = await dispatch('sessions.tail', {})
    assert.equal(tail.ok, false)
    assert.equal(tail.error.code, 'terminal/bad-request')
    assert.match(tail.error.message, /needs a sessionId/)
    const stop = await dispatch('sessions.stop', {})
    assert.equal(stop.error.code, 'terminal/bad-request')
    // The route writes the dispatcher's value unchanged, bad-request included.
    const record = await runRoute(createSessionRouteHandler({ hostCtx, dispatch }), { url: '/win-mb/sessions.tail' })
    assert.equal(record.status, 200)
    assert.equal(json(record).error.code, 'terminal/bad-request')
  })

  await testAsync('a throwing dispatcher answers 400 once, and never writes headers twice', async () => {
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const thrown = await runRoute(createSessionRouteHandler({
      hostCtx,
      dispatch: async () => { throw new Error('dispatch exploded') },
    }), { url: '/win-mb/sessions.list' })
    assert.equal(thrown.status, 400)
    assert.equal(json(thrown).error.code, 'terminal/bad-request')
    assert.equal(thrown.writes, 1)
    // A handler that already began its response must not write headers again.
    let writes = 0
    let ended = false
    const result = await new Promise((resolve) => {
      const res = {
        get headersSent() { return true },
        writeHead() { writes += 1; throw new Error('headers are already sent') },
        end() { ended = true; resolve({ writes, ended }) },
      }
      void createSessionRouteHandler({
        hostCtx,
        dispatch: async () => { throw new Error('too late') },
      })(makeRequest({ url: '/win-mb/sessions.list' }), res)
    })
    assert.deepEqual(result, { writes: 0, ended: true }, 'the catch only ends an already-started response')
  })
}
console.log('\n[A] unit: the ssh row\'s hosts.test endpoint and the host probe')
{
  const { createHostsDispatch, createHostsRouteHandler } = await import(libUrl('ssh-shell', 'hosts-route.js'))
  const { createHostsChannelRegistrar } = await import(libUrl('ssh-shell', 'hosts-route.js'))
  const { probeHost } = await import(libUrl('ssh-shell', 'probe.js'))
  const path = await import('node:path')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  // A SMALL regular file is what the key checks accept; process.execPath is tens of MB
  // and would (correctly) hit the read cap before any handshake.
  const probeDir = path.join('.temp', 'probe-audit')
  mkdirSync(probeDir, { recursive: true })
  const PROBE_KEY = path.join(probeDir, 'probe.key')
  writeFileSync(PROBE_KEY, '-----BEGIN OPENSSH PRIVATE KEY-----\nnot a real key\n-----END OPENSSH PRIVATE KEY-----\n')
  const fakeSessions = { listAll: () => [], list: () => [], tail: () => undefined, clearFinished: () => 0, stop: async () => true }

  await testAsync('hosts.test dispatches the injectable probe and maps every failure phase', async () => {
    const calls = []
    const dispatch = createHostsDispatch({
      probeHost: async (host) => {
        calls.push(host)
        if (host.force === 'bad') return { ok: false, phase: 'host-key', message: 'ssh-shell: host key verification failed for "prod (u@h.example:22)": changed' }
        return { ok: true, fingerprint: 'SHA256:abc', warning: 'host key was learned, not matched' }
      },
    })
    const ok = await dispatch('hosts.test', { host: { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' } })
    assert.deepEqual(ok, { ok: true, value: { fingerprint: 'SHA256:abc', warning: 'host key was learned, not matched' } }, 'success carries the fingerprint and the warning')
    assert.equal(calls.length, 1)
    const failed = await dispatch('hosts.test', { host: { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k', force: 'bad' } })
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'hosts/test-failed')
    assert.equal(failed.error.phase, 'host-key')
    assert.match(failed.error.message, /prod \(u@h\.example:22\)/)
    const missing = await dispatch('hosts.test', {})
    assert.equal(missing.ok, false)
    assert.equal(missing.error.phase, 'config')
    assert.equal(calls.length, 2, 'a missing host never reaches the probe')
    const primitive = await dispatch('hosts.test', { host: 'prod' })
    assert.equal(primitive.error.phase, 'config')
    // A probe that THROWS is still a failed test, never the unknown-endpoint error.
    const throwing = createHostsDispatch({ probeHost: async () => { throw new Error('probe exploded') } })
    const thrown = await throwing('hosts.test', { host: { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' } })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.error.code, 'hosts/test-failed')
    assert.equal(thrown.error.phase, 'connect')
    assert.match(thrown.error.message, /probe exploded/)
    // The same envelope over the real HTTP handler.
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const route = createHostsRouteHandler({ hostCtx, dispatch })
    const written = { status: undefined, body: undefined, headersSent: false }
    const fakeRes = {
      get headersSent() { return written.headersSent },
      writeHead(status) { written.status = status; written.headersSent = true },
      end(body) { if (body !== undefined) written.body = String(body) },
    }
    const req = {
      method: 'POST',
      url: '/win-mb-ssh/hosts.test',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ host: { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' } })) },
    }
    await route(req, fakeRes)
    assert.equal(written.status, 200)
    assert.deepEqual(JSON.parse(written.body), { ok: true, value: { fingerprint: 'SHA256:abc', warning: 'host key was learned, not matched' } })
  })

  await testAsync('hosts.approvalScope validates and marks the scope through the injected marker', async () => {
    const marked = []
    const cleared = []
    const dispatch = createHostsDispatch({ markApprovalScope: (callId, scope) => { marked.push([callId, scope]); return true }, clearApprovalScope: (callId) => { cleared.push(callId); return true } })
    assert.deepEqual(await dispatch('hosts.approvalScope', { callId: 'call-1', scope: 'once' }), { ok: true })
    assert.deepEqual(await dispatch('hosts.approvalScope', { callId: 'call-2', scope: 'session' }), { ok: true })
    assert.deepEqual(marked, [['call-1', 'once'], ['call-2', 'session']])
    assert.deepEqual(await dispatch('hosts.approvalScope', { callId: 'call-clear', scope: 'clear' }), { ok: true })
    assert.deepEqual(cleared, ['call-clear'], 'clear reaches the clearer and records no scope')
    for (const payload of [{}, { callId: 'x' }, { callId: 'x', scope: 'always' }, { callId: 'x'.repeat(257), scope: 'once' }, { callId: 'x'.repeat(257), scope: 'clear' }]) {
      const bad = await dispatch('hosts.approvalScope', payload)
      assert.equal(bad.ok, false, 'bad payload ' + JSON.stringify(payload))
      assert.equal(bad.error.code, 'hosts/bad-request')
    }
    assert.equal(marked.length, 2, 'an invalid payload never marks')
    assert.equal(cleared.length, 1, 'an invalid payload never clears')
    const refused = createHostsDispatch({ markApprovalScope: () => false })
    const rejected = await refused('hosts.approvalScope', { callId: 'call-3', scope: 'once' })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'hosts/bad-request')
    // The same endpoint over the real HTTP handler keeps the route rules.
    const hostCtx = { connection: { admit: () => ({ peer: {} }) } }
    const route = createHostsRouteHandler({ hostCtx, dispatch })
    const written = { status: undefined, body: undefined, headersSent: false }
    const res = {
      get headersSent() { return written.headersSent },
      writeHead(status) { written.status = status; written.headersSent = true },
      end(body) { if (body !== undefined) written.body = String(body) },
    }
    const req = { method: 'POST', url: '/win-mb-ssh/hosts.approvalScope', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ callId: 'call-4', scope: 'once' })) } }
    await route(req, res)
    assert.equal(written.status, 200)
    assert.deepEqual(JSON.parse(written.body), { ok: true })
    assert.deepEqual(marked.at(-1), ['call-4', 'once'])
  })

  await testAsync('an admitted request (peer as the third argument) is served, not 503', async () => {
    // The ssh route shares the terminal route's admission contract: dsh 0.3 has no
    // connection.requestRejection and admits the route in the web server instead.
    const dispatch = createHostsDispatch({ markApprovalScope: () => true })
    const route = createHostsRouteHandler({ hostCtx: { connection: { admit: () => ({ peer: {} }) } }, dispatch })
    const written = { status: undefined, body: undefined, headersSent: false }
    const res = {
      get headersSent() { return written.headersSent },
      writeHead(status) { written.status = status; written.headersSent = true },
      end(body) { if (body !== undefined) written.body = String(body) },
    }
    const req = { method: 'POST', url: '/win-mb-ssh/hosts.approvalScope', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ callId: 'call-5', scope: 'once' })) } }
    await route(req, res, { principal: 'desktop' })
    assert.equal(written.status, 200)
    assert.deepEqual(JSON.parse(written.body), { ok: true })
  })

  await testAsync('the ssh registrar reaches the root connection through ctx.get, not the removed accessor', async () => {
    const channel = { live: 0, handler: undefined }
    const connection = { rpc: { handle(_name, handler) { channel.live += 1; channel.handler = handler; return () => { channel.live -= 1 } } } }
    const ctx = {
      effect: () => {},
      get: (name) => (name === 'connection' ? connection : undefined),
      get root() { throw new Error('cannot get property "root" without inject') },
    }
    const register = createHostsChannelRegistrar({ ctx, dispatch: async (endpoint) => ({ ok: true, endpoint }), warn: () => {} })
    register({})
    assert.equal(channel.live, 1)
    assert.deepEqual(await channel.handler('hosts.list', {}), { ok: true, endpoint: 'hosts.list' })
  })
  await testAsync('the probe refuses an invalid row and an unreadable key as CONFIG, naming the host', async () => {
    const invalid = await probeHost({ alias: 'bad alias', host: 'h', user: 'u', keyPath: 'k' }, { env: {} })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.phase, 'config')
    assert.match(invalid.message, /bad alias/)
    const noKey = await probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: path.join('.temp', 'no-such-key') }, { env: {} })
    assert.equal(noKey.ok, false)
    assert.equal(noKey.phase, 'config')
    assert.match(noKey.message, /prod \(u@h\.example:22\)/)
    assert.match(noKey.message, /cannot read the private key/)
    assert.doesNotMatch(noKey.message, /passphrase/i)
  })

  await testAsync('the probe refuses a non-regular key file and an oversized key BEFORE reading it', async () => {
    const { mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const dir = path.join('.temp', 'probe-audit-keys')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const asDirectory = await probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: dir }, { env: {} })
    assert.equal(asDirectory.ok, false)
    assert.equal(asDirectory.phase, 'config')
    assert.match(asDirectory.message, /not a regular file/)
    const big = path.join(dir, 'big.key')
    writeFileSync(big, Buffer.alloc(1_048_577, 1))
    const oversized = await probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: big }, { env: {} })
    assert.equal(oversized.ok, false)
    assert.equal(oversized.phase, 'config')
    assert.match(oversized.message, /read cap is 1048576/)
  })

  await testAsync('the probe refuses an over-cap connectTimeoutMs without dialing, and clamps its deadline', async () => {
    let dialed = false
    class CountingClient { constructor() { dialed = true } }
    const capped = await probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: PROBE_KEY, connectTimeoutMs: 400000 }, { Client: CountingClient, env: {} })
    assert.equal(capped.ok, false)
    assert.equal(capped.phase, 'config')
    assert.match(capped.message, /300000 ms/)
    assert.equal(dialed, false, 'an over-cap row never reaches the socket')
    const delays = []
    class SilentClient {
      constructor() { this.events = {}; SilentClient.last = this }
      once(event, handler) { this.events[event] = handler; return this }
      connect(config) { this.config = config }
      end() {}
    }
    const pending = probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: PROBE_KEY, connectTimeoutMs: 5000 }, { Client: SilentClient, env: {}, deadlineMs: 10_000_000, setTimeout: (_fn, delay) => { delays.push(delay); return { id: 1 } } })
    assert.deepEqual(delays, [300000], 'the total deadline is clamped to the 300 s cap')
    assert.equal(SilentClient.last.config.readyTimeout, 5000)
    SilentClient.last.events.close()
    const closed = await pending
    assert.equal(closed.phase, 'connect')
    assert.match(closed.message, /closed before it was ready/)
  })

  await testAsync('the probe hangs up on success, carrying the verifier fingerprint and warning', async () => {
    class ReadyClient {
      constructor() { this.ended = false; this.events = {}; ReadyClient.last = this }
      once(event, handler) { this.events[event] = handler; return this }
      connect(config) { this.config = config; queueMicrotask(() => { config.hostVerifier(Buffer.from('key blob')); this.events.ready() }) }
      end() { this.ended = true }
    }
    const seen = []
    const result = await probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: PROBE_KEY, connectTimeoutMs: 4321 }, {
      Client: ReadyClient,
      env: {},
      knownHostsPath: path.join('.temp', 'known_hosts'),
      deadlineMs: 1000,
      verifyHostKey: (options) => { seen.push(options); return { ok: true, fingerprint: 'SHA256:test', warning: 'host key was learned, not matched' } },
    })
    assert.deepEqual(result, { ok: true, fingerprint: 'SHA256:test', warning: 'host key was learned, not matched' })
    assert.equal(seen.length, 1, 'the verifier ran once')
    assert.equal(seen[0].host, 'h.example')
    assert.equal(seen[0].port, 22)
    assert.equal(seen[0].acceptNewHostKeys, false)
    const client = ReadyClient.last
    assert.equal(client.config.readyTimeout, 4321, 'readyTimeout is the host ceiling')
    assert.equal(typeof client.config.hostVerifier, 'function', 'the host key is always verified')
    assert.equal(client.config.keepaliveInterval, undefined, 'a probe does not keepalive')
    assert.equal(client.ended, true, 'the client is closed on success')
  })

  await testAsync('the probe fails closed and classifies auth, host-key, credential, close and deadline failures', async () => {
    class FailingClient {
      constructor(mode) { this.mode = mode; this.ended = false; this.ends = 0; this.events = {}; FailingClient.last = this }
      once(event, handler) { this.events[event] = handler; return this }
      connect(config) {
        this.config = config
        queueMicrotask(() => {
          if (this.mode === 'host-key') {
            config.hostVerifier(Buffer.from('not a key'))
            this.events.error(new Error('Host key verification failed'))
          }
          else if (this.mode === 'auth') this.events.error(new Error('All configured authentication methods failed'))
          else if (this.mode === 'passphrase') this.events.error(new Error('Encrypted private OpenSSH key detected, but no passphrase given'))
          else if (this.mode === 'host-key-close') {
            config.hostVerifier(Buffer.from('not a key'))
            this.events.close()
          }
          else if (this.mode === 'missing-known-hosts') {
            config.hostVerifier(Buffer.from('key'))
            this.events.error(new Error('Host key verification failed'))
          }
          else if (this.mode === 'close') this.events.close()
          else if (this.mode === 'ready-no-verifier') this.events.ready()
          // 'timeout' never settles: the deadline must.
        })
      }
      end() { this.ended = true; this.ends += 1 }
    }
    const make = (mode, over = {}) => probeHost({ alias: 'prod', host: 'h.example', user: 'u', keyPath: PROBE_KEY }, { Client: class extends FailingClient { constructor() { super(mode) } }, env: {}, deadlineMs: 1000, ...over })
    const auth = await make('auth')
    assert.equal(auth.phase, 'auth')
    assert.equal(FailingClient.last.ends, 1, 'a failed probe closes the client exactly once')
    assert.match(auth.message, /authentication failed for "prod \(u@h\.example:22\)"/)
    assert.equal(FailingClient.last.ended, true)
    const hostKey = await make('host-key')
    assert.equal(hostKey.phase, 'host-key')
    assert.equal(FailingClient.last.ends, 1)
    assert.match(hostKey.message, /host key verification failed for "prod \(u@h\.example:22\)"/)
    const credential = await make('passphrase')
    assert.equal(credential.phase, 'config', 'an unusable credential is a configuration failure, not connect')
    assert.equal(FailingClient.last.ends, 1)
    assert.match(credential.message, /cannot use the private key/)
    assert.doesNotMatch(credential.message, /SEKRET|hunter2/)
    const closed = await make('close')
    assert.equal(closed.phase, 'connect')
    assert.equal(FailingClient.last.ends, 1)
    const closedAfterReject = await make('host-key-close')
    assert.equal(closedAfterReject.phase, 'host-key', 'a close after a rejecting verifier keeps the host-key verdict')
    assert.match(closedAfterReject.message, /host key verification failed/)
    const missingKnownHosts = await make('missing-known-hosts', { verifyHostKey: () => ({ ok: false, reason: 'no known_hosts file was found for this host' }) })
    assert.equal(missingKnownHosts.phase, 'host-key', 'a missing known_hosts file has nothing to verify against')
    assert.match(missingKnownHosts.message, /no known_hosts file was found/)
    assert.match(closed.message, /closed before it was ready/)
    const unverified = await make('ready-no-verifier')
    assert.equal(unverified.phase, 'host-key', 'a ready without a verifier fails closed')
    assert.equal(FailingClient.last.ends, 1)
    assert.match(unverified.message, /not verified/)
    const timeout = await make('timeout', { deadlineMs: 25 })
    assert.equal(timeout.phase, 'connect')
    assert.match(timeout.message, /timed out after 25 ms/)
    assert.equal(FailingClient.last.ends, 1, 'the deadline still closes the client exactly once')
  })
}

console.log('\n[B] boot integration: the terminal row over a REAL PTY (state must survive between calls)')
{
  // The acceptance test the row exists for: one live interactive shell whose
  // cwd, exported variables and aliases outlive the call that set them. The
  // fixture pins the probed Git Bash (never a hardcoded path) and a small output
  // cap so truncation is observable without megabytes of output.
  const TERMINAL_FIXTURE_ROWS = (configLines) => CORE_ROW_ONLY + [
    // The Git Bash row is the one source for its executable path; it sits beside
    // the terminal row, never inside the terminal's config.
    '- id: win-mb-tool-git',
    "  name: 'dsh-win-multi-bash/tool-git-bash'",
    '  config:',
    '    gitBash:',
    "      bashPath: '" + GIT_BASH.replaceAll(String.fromCharCode(92), String.fromCharCode(92) + String.fromCharCode(92)) + "'",
    '- id: win-mb-tool-terminal',
    "  name: 'dsh-win-multi-bash/tool-terminal'",
    '  config:',
    '    terminal:',
    ...configLines.map((line) => '      ' + line),
    '',
  ].join('\n')
  /**
   * Wait (bounded) until no ConPTY worker thread is left alive.
   *
   * node-pty reads a Windows pty through a worker thread, which the kernel reports as
   * a MessagePort. Killing the pty releases it asynchronously, so the close call can
   * return while the worker is still winding down; a suite that ends in that window
   * keeps a handle alive and hangs. This waits for that window to close.
   * @param limitMs - the longest teardown may take before the caller must fail.
   * @returns true when no MessagePort is left, false on the deadline.
   */
  const waitForPtyTeardown = async (limitMs) => {
    const deadline = Date.now() + limitMs
    while (Date.now() < deadline) {
      if (!process.getActiveResourcesInfo().includes('MessagePort')) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return !process.getActiveResourcesInfo().includes('MessagePort')
  }
  const runTerminal = async (ctx, args) => {
    const result = await callTool(ctx, 'terminal', args)
    const text = (result.content ?? []).filter((entry) => entry.type === 'text').map((entry) => entry.text).join('')
    return { text, value: result.value, isError: result.isError }
  }

  // The model-facing surface of the session row, before any shell is spawned and
  // with no shell pin: what the tool says it offers, and what an `open` reports
  // about whose host the session is on. Booted separately from the round trip so
  // it runs on a machine with no Git Bash too — nothing here touches a PTY.
  await testAsync('the terminal row offers exactly the three local shells and has no remote session form', async () => {
    const { TERMINAL_BACKENDS: LOCAL_BACKENDS } = await import(libUrl('tool-bash', 'types', 'registry.js'))
    const ctx = await bootFixture(TERMINAL_FIXTURE_ROWS([]), 'terminal-surface.yml')
    try {
      const definition = ctx.tools.get('terminal')
      assert.ok(definition !== undefined, 'the terminal row must register')
      const shells = definition.parameters.properties.shell.enum
      assert.equal(definition.parameters.properties.notify.type, 'boolean', 'open advertises the per-session answer')
      assert.deepEqual(shells, ['git_bash', 'wsl_bash', 'msys2_bash'], 'only the THREE local shells are session backends')
      assert.ok(!shells.includes('ssh_shell'), 'a persistent remote PTY would bypass the host-authorization gate')
      for (const backend of LOCAL_BACKENDS) {
        assert.ok(shells.includes(backend.toolName), 'the shell enum must offer ' + backend.toolName)
        assert.ok(definition.description.includes(backend.label.en),
          'the description must name "' + backend.label.en + '": ' + definition.description.slice(0, 160))
      }
      const openSchema = definition.output.schema.oneOf.find((branch) => branch.properties?.kind?.const === 'open')
      assert.ok(openSchema !== undefined, 'the open value shape must exist')
      assert.ok(!('remote' in openSchema.properties), 'no session result may carry a remote fact any more')
      assert.ok(openSchema.required.includes('notices'), 'the open value reports the resolved answer')
      const rendered = definition.output.render({ action: 'open' }, {
        kind: 'open', sessionId: 's1', shell: 'git_bash', pid: 7, cwd: 'C:/ws',
        sandboxMode: 'none', unconfined: true, output: 'ready', truncated: false, lossy: false, nextOffset: 5,
      }).map((block) => block.text).join('')
      assert.ok(rendered.includes('— unconfined: the file sandbox does not wrap a PTY session'), rendered)
      assert.ok(!rendered.includes('remote:'), rendered)
    } finally { await ctx.fiber.dispose() }
  })

  await testAsync('the row entries load without ssh2; terminal has no hosts endpoints and the ssh route names the missing transport', async () => {
    const dir = mkdtempSync(join(process.cwd(), '.temp', 'no-ssh2-'))
    try {
      const loaderPath = join(dir, 'loader.mjs')
      writeFileSync(loaderPath, [
        'export async function resolve(specifier, context, nextResolve) {',
        "  if (specifier === 'ssh2' || specifier.startsWith('ssh2/')) {",
        "    const error = new Error(\"Cannot find package 'ssh2' imported from \" + context.parentURL)",
        "    error.code = 'ERR_MODULE_NOT_FOUND'",
        '    throw error',
        '  }',
        '  return nextResolve(specifier, context)',
        '}',
        '',
      ].join('\n'))
      const entries = ['lib/index.js', 'lib/tool-bash/types/git-bash.js', 'lib/tool-bash/types/wsl-bash.js', 'lib/tool-bash/types/msys2-bash.js', 'lib/tool-bash/types/terminal.js', 'lib/tool-bash/types/ssh-shell.js'].map((path) => pathToFileURL(join(lib, '..', path)).href)
      const hostsRouteUrl = pathToFileURL(join(lib, 'ssh-shell', 'hosts-route.js')).href
      const childPath = join(dir, 'child.mjs')
      writeFileSync(childPath, [
        "import Module from 'node:module'",
        'const originalLoad = Module._load',
        'Module._load = function (request) {',
        "  if (request === 'ssh2') {",
        "    const error = new Error(\"Cannot find package 'ssh2' imported from a dependency\")",
        "    error.code = 'ERR_MODULE_NOT_FOUND'",
        '    throw error',
        '  }',
        '  return originalLoad.apply(this, arguments)',
        '}',
        `const entries = ${JSON.stringify(entries)}`,
        `const hostsRouteUrl = ${JSON.stringify(hostsRouteUrl)}`,
        'for (const entry of entries) await import(entry)',
        "const { createSessionDispatch } = await import(entries[4])",
        "const sessions = { listAll: () => [], list: () => [], tail: () => '', clearFinished: () => 0, stop: async () => false }",
        "const host = { alias: 'prod', user: 'me', host: 'host.example.com', port: 22, keyPath: 'C:/Users/me/id_ed25519' }",
        "const terminalHost = await createSessionDispatch(sessions)('hosts.test', { host })",
        "const terminalScope = await createSessionDispatch(sessions)('hosts.approvalScope', { callId: 'c1', scope: 'once' })",
        "const hostsRoute = await import(hostsRouteUrl)",
        "const hostsResult = await hostsRoute.createHostsDispatch()('hosts.test', { host })",
        "console.log(JSON.stringify({ loaded: entries.length, terminalHost, terminalScope, hostsResult }))",
      ].join('\n'))
      const run = spawnSync(process.execPath, ['--experimental-loader', pathToFileURL(loaderPath).href, childPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 })
      assert.equal(run.status, 0, run.stderr + '\\n' + run.stdout)
      const out = JSON.parse(run.stdout.trim().split('\\n').at(-1))
      assert.equal(out.loaded, 6, 'every row entry imports without ssh2')
      assert.equal(out.terminalHost.ok, false, 'the terminal dispatcher has no hosts.test endpoint')
      assert.equal(out.terminalHost.error.code, 'terminal/unknown-endpoint')
      assert.equal(out.terminalScope.ok, false, 'the terminal dispatcher has no hosts.approvalScope endpoint')
      assert.equal(out.terminalScope.error.code, 'terminal/unknown-endpoint')
      assert.equal(out.hostsResult.ok, false, 'the ssh route still loads and names the missing transport')
      assert.equal(out.hostsResult.error.phase, 'config')
      assert.match(out.hostsResult.error.message, /ssh2 is not installed for this deployment/)
    } finally {
      removeFixtureDir(dir)
    }
  })
  test('the terminal module graph never reaches ssh-shell or ssh2', () => {
    const seen = new Set()
    const stack = [join(lib, 'tool-bash', 'types', 'terminal.js')]
    const pattern = /^\s*(?:import|export)\s+(?:[^'\"]*?\s+from\s+)?['\"]([^'\"]+)['\"]/gm
    while (stack.length > 0) {
      const file = stack.pop()
      if (seen.has(file)) continue
      seen.add(file)
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(pattern)) {
        const specifier = match[1]
        assert.notEqual(specifier, 'ssh2', file + ' must not import ssh2')
        assert.equal(specifier.startsWith('ssh2/'), false, file + ' must not import an ssh2 subpath')
        if (!specifier.startsWith('.')) continue
        const resolved = join(dirname(file), specifier)
        assert.equal(resolved.includes(join(lib, 'ssh-shell')), false, file + ' must not reach ' + specifier)
        if (existsSync(resolved)) stack.push(resolved)
        else assert.fail(file + ' imports a missing module ' + specifier)
      }
    }
    assert.ok(seen.size > 3, 'the walk must actually follow the terminal row graph')
  })

  await testAsync('the route admission adapter reads the dsh 0.3 Connection', async () => {
    const { createRouteAdmission } = await import(libUrl('web-route-admission.js'))
    // An admitted peer (the host answered before the handler) allows the request.
    assert.equal(createRouteAdmission({})({}, { principal: 'desktop' }), undefined)
    // `admit` answers `{ peer }` or `{ rejection }`.
    assert.equal(createRouteAdmission({ connection: { admit: () => ({ peer: {} }) } })({}, undefined), undefined)
    assert.equal(createRouteAdmission({ connection: { admit: () => ({ rejection: 401 }) } })({}, undefined), 401)
    // The removed 0.2.2 method is not consulted.
    assert.equal(createRouteAdmission({ connection: { requestRejection: () => 403 } })({}, undefined), 503)
    // A bare numeric answer (an older stub shape) is a rejection status too.
    assert.equal(createRouteAdmission({ connection: { admit: () => 401 } })({}, undefined), 401)
    // No admission method at all, or one that throws, fails closed.
    assert.equal(createRouteAdmission({})({}, undefined), 503)
    assert.equal(createRouteAdmission({ connection: { admit: () => { throw new Error('nope') } } })({}, undefined), 503)
    // The method is called on the connection itself (its admission helpers read `this`).
    const connection = { admit() { return this.rejection === 401 ? { rejection: 401 } : { peer: {} } }, rejection: 401 }
    assert.equal(createRouteAdmission({ connection })({}, undefined), 401)
    // A malformed answer fails closed instead of being read as admitted.
    assert.equal(createRouteAdmission({ connection: { admit: () => undefined } })({}, undefined), 503,
      'undefined is a malformed answer, not an admission')
    assert.equal(createRouteAdmission({ connection: { admit: () => null } })({}, undefined), 503)
    assert.equal(createRouteAdmission({ connection: { admit: () => ({ peer: undefined }) } })({}, undefined), 503)
    for (const peer of [0, false, '']) {
      assert.equal(createRouteAdmission({ connection: { admit: () => ({ peer }) } })({}, undefined), 503,
        'a non-object peer is not an admission: ' + String(peer))
    }
    assert.equal(createRouteAdmission({ connection: { admit: () => 600 } })({}, undefined), 503)
    // A null trailing peer is not an admission decision either.
    assert.equal(createRouteAdmission({})({}, null), 503)
  })

  await testAsync('the terminal route keeps /win-mb and the ssh route owns /win-mb-ssh', async () => {
    const { registerHostsRoute, HOSTS_ROUTE_PATH } = await import(libUrl('ssh-shell', 'hosts-route.js'))
    const { registerSessionRoute } = await import(libUrl('tool-bash', 'types', 'terminal.js'))
    assert.equal(HOSTS_ROUTE_PATH, '/win-mb-ssh')
    const hosts = []
    const terminal = []
    const disposeHosts = registerHostsRoute({ register: (spec) => { hosts.push(spec); return () => {} } }, () => {}, () => {})
    const disposeTerminal = registerSessionRoute({ register: (spec) => { terminal.push(spec); return () => {} } }, () => {}, () => {})
    assert.equal(hosts.length, 1)
    assert.equal(hosts[0].kind, 'prefix')
    assert.equal(hosts[0].path, '/win-mb-ssh')
    assert.equal(hosts[0].auth, 'required', 'the ssh route asks the host to admit the request')
    assert.equal(terminal.length, 1)
    assert.equal(terminal[0].path, '/win-mb')
    assert.equal(terminal[0].auth, 'required', 'the terminal route asks the host to admit the request')
    disposeHosts(); disposeTerminal()
  })
  if (GIT_BASH === '') {
    skip('  … skipping the terminal round trip: no Git Bash was found to pin')
  } else {
    await withBootFixture(TERMINAL_FIXTURE_ROWS([
        'defaultShell: git_bash',
        'maxSessions: 2',
        'maxBufferBytes: 4096',
        'waitMs: 6000',
        'quietMs: 400',
      ]), 'terminal-roundtrip.yml', async (ctx) => {
      await testAsync('the tool is registered, the shell seat is untouched, and bad arguments are named', async () => {
        const names = toolSchemas(ctx).map((tool) => tool.name)
        assert.ok(names.includes('terminal'), 'terminal must be registered: ' + names.join(','))
        assert.ok(ctx.shell !== undefined, 'the terminal row must not contend for the shell seat')
        // Two layers answer here, and both are real: the runtime's own schema
        // validation rejects a missing/unknown `action` (and an out-of-enum
        // `signal`/`shell`) BEFORE the tool body runs, and the body's own checks
        // catch everything the schema cannot (a missing sessionId, empty text, an
        // unknown session). The patterns accept either layer by name.
        for (const [args, pattern] of [
          [{}, /missing required property "action"/],
          [{ action: 'nope' }, /invalid arguments|"action" must be one of/],
          [{ action: 'send', text: 'x' }, /"sessionId" is required/],
          [{ action: 'send', sessionId: 'x', text: '' }, /"text" must be a non-empty string/],
          [{ action: 'signal', sessionId: 'x', signal: 'SIGWINCH' }, /invalid arguments|"signal" must be one of/],
          [{ action: 'open', shell: 'pwsh' }, /invalid arguments|unknown shell/],
          [{ action: 'open', shell: 'ssh_shell' }, /invalid arguments|unknown shell/],
          [{ action: 'read', sessionId: 'no-such-session' }, /no session/],
        ]) {
          const refused = await runTerminal(ctx, args)
          assert.equal(refused.isError, true, 'expected a refusal for ' + JSON.stringify(args) + ': ' + refused.text)
          assert.match(refused.text, pattern)
        }
      })
      await testAsync('a real Git Bash session keeps cwd, exported variables and aliases across calls', async () => {
        const dir = mkdtempSync(join(process.cwd(), '.temp', 'terminal-state-'))
        let id
        try {
          const opened = await runTerminal(ctx, { action: 'open', name: 'roundtrip' })
          assert.ok(!opened.isError, opened.text)
          assert.equal(opened.value.kind, 'open')
          assert.equal(opened.value.shell, 'git_bash')
          assert.equal(opened.value.unconfined, true, 'a PTY session cannot be sandboxed, and the result says so')
          id = opened.value.sessionId
          const send = async (text) => (await runTerminal(ctx, { action: 'send', sessionId: id, text })).value.output
          assert.match(await send('cd "' + dir + '" && pwd'), /terminal-state-/, 'the shell moved')
          assert.match(await send('pwd'), /terminal-state-/, 'the directory survived the next call')
          await send('export DSH_WMB_PROBE=42')
          assert.match(await send('echo "PROBE=$DSH_WMB_PROBE"'), /PROBE=42/, 'the exported variable survived')
          await send("alias t='echo alias-ok'")
          assert.match(await send('t'), /alias-ok/, 'the alias survived')
          // The reported bug, end to end over a real ConPTY: waitMs used to be ignored, so
          // a poll during a long command was an instant empty snapshot.
          const slow = await runTerminal(ctx, { action: 'send', sessionId: id, text: 'sleep 1; echo WAITED-$((6*7))', waitMs: 1200 })
          assert.equal(slow.value.waitReason, 'quiet', 'the send returns on silence while the command is still running')
          const waited = await runTerminal(ctx, { action: 'read', sessionId: id, waitMs: 4000 })
          assert.match(waited.value.output, /WAITED-42/, 'read with waitMs returns the output that arrives during the wait')
          const scrollback = await runTerminal(ctx, { action: 'read', sessionId: id, all: true })
          assert.match(scrollback.value.output, /WAITED-42/, 'all returns the whole retained window')
          const allWithWait = await runTerminal(ctx, { action: 'read', sessionId: id, all: true, waitMs: 10 })
          assert.equal(allWithWait.isError, true, 'all and waitMs are refused together instead of one silently winning')
          assert.match(allWithWait.text, /"all" .*"waitMs"/, 'and the refusal names the pair')
          const allWithOffset = await runTerminal(ctx, { action: 'read', sessionId: id, all: true, offset: 0 })
          assert.equal(allWithOffset.isError, true, 'all and offset are refused together too')
          assert.match(allWithOffset.text, /"all" .*"offset"/, 'and names its own pair')
          const listed = await runTerminal(ctx, { action: 'list' })
          assert.equal(listed.value.kind, 'list')
          assert.ok(listed.value.sessions.some((session) => session.sessionId === id), 'list names the live session')
          // F4: a reviewer showed that adding a key to `read`'s value (which makes
          // the runtime drop the whole value) and deleting `open`'s waitReason both
          // left this suite green, so both contracts are pinned here.
          assert.ok(['quiet', 'idle', 'timeout'].includes(opened.value.waitReason), String(opened.value.waitReason))
          const drained = await runTerminal(ctx, { action: 'read', sessionId: id })
          assert.equal(drained.value.kind, 'session')
          assert.deepEqual(Object.keys(drained.value).filter((key) => key !== 'waitReason').sort(),
            ['kind', 'lossy', 'nextOffset', 'output', 'shell', 'truncated'],
            'read must return exactly the declared fields (waitReason included only when there is one)')
          if (drained.value.output === '') assert.equal(drained.value.waitReason, 'no_output', 'an empty read says why it is empty')
          assert.equal(drained.value.shell, 'git_bash', 'a session result names the shell it belongs to')
        } finally {
          // The shell's cwd is INSIDE this directory: close the session before deleting it.
          if (id !== undefined) await runTerminal(ctx, { action: 'close', sessionId: id }).catch(() => {})
          removeFixtureDir(dir)
        }
      })
      await testAsync('a big burst reports truncation, and SIGINT interrupts without killing the session', async () => {
        const opened = await runTerminal(ctx, { action: 'open' })
        const id = opened.value.sessionId
        const big = await runTerminal(ctx, { action: 'send', sessionId: id, text: 'seq 1 20000', waitMs: 4000 })
        assert.equal(big.value.truncated, true, 'a 29 KB burst must not vanish silently under a 4 KiB cap')
        await runTerminal(ctx, { action: 'send', sessionId: id, text: 'sleep 30', waitMs: 300 })
        const signalled = await runTerminal(ctx, { action: 'signal', sessionId: id, signal: 'SIGINT', waitMs: 1500 })
        assert.ok(!signalled.isError, signalled.text)
        // The command text is echoed, so matching the ARITHMETIC RESULT proves the
        // shell really ran it rather than just printing what was typed.
        let after = ''
        for (let attempt = 0; attempt < 4 && !/AFTER-SIGINT-42/.test(after); attempt += 1) {
          const probe = await runTerminal(ctx, { action: 'send', sessionId: id, text: 'echo AFTER-SIGINT-$((6*7))', waitMs: 3000 })
          after += probe.value?.output ?? ''
        }
        assert.match(after, /AFTER-SIGINT-42/, 'the session survives Ctrl+C')
        const closed = await runTerminal(ctx, { action: 'close', sessionId: id })
        assert.equal(closed.value.kind, 'closed')
        const gone = await runTerminal(ctx, { action: 'send', sessionId: id, text: 'echo x' })
        assert.equal(gone.isError, true)
        assert.match(gone.text, /gone|no session/)
      })
    })
    await testAsync('the terminal fixture releases its ConPTY worker', async () => {
      // The PTY provider kills the shell, but node-pty's Windows ConPTY "conout"
      // worker thread outlives the kill for a moment: measured here, a MessagePort
      // was still live right after the first close and cleared only later in the run.
      // Waiting for it is TEARDOWN, not a correctness sleep — every session is already
      // closed above — and failing (not quietly continuing) means a genuinely stuck
      // worker is named instead of turning into a hung suite on another machine.
      // The limit leaves headroom for a busy CI runner doing other work at the same time.
      const settled = await waitForPtyTeardown(30000)
      assert.ok(settled, 'a terminal PTY worker outlived its close/dispose; live handles: ' + process.getActiveResourcesInfo().join(','))
    })
    await withBootFixture(TERMINAL_FIXTURE_ROWS(['defaultShell: git_bash', 'allowUnconfined: false', 'maxSessions: 1']), 'terminal-unconfined-off.yml', async (strict) => {
      await testAsync('allowUnconfined: false refuses when no approval service exists, without starting a session', async () => {
        const refused = await runTerminal(strict, { action: 'open' })
        assert.equal(refused.isError, true, refused.text)
        assert.match(refused.text, /allowUnconfined/)
        assert.match(refused.text, /no approval service/)
        const listed = await runTerminal(strict, { action: 'list' })
        assert.deepEqual(listed.value.sessions, [], 'a refused open must not have spawned a session')
      })
      await testAsync('the unconfined-open approval text names what will run and limits the grant to this open', async () => {
        const { terminalApprovalText } = await import(libUrl('tool-bash', 'types', 'terminal.js'))
        const described = terminalApprovalText({ shell: 'git_bash', cwd: 'C:/work/repo', name: 'build' })
        assert.match(described.reason, /Git Bash/)
        assert.match(described.reason, /this open only/)
        for (const piece of ['Shell: Git Bash', 'directory: “C:/work/repo”', 'session name: “build”', 'outside the DSH file sandbox']) {
          assert.ok(described.displayReason.en.includes(piece), 'en must name: ' + piece)
        }
        assert.ok(described.displayReason.zh.includes('本次批准只适用于这一次 open'))
        assert.ok(described.displayReason.zh.includes('C:/work/repo'))
        assert.match(described.displayReason.en, /later commands in the same session do not ask again/)
        assert.match(described.displayReason.en, /each new open asks again/)
        assert.match(described.displayReason.zh, /同一会话中的后续命令不再询问/)
        assert.match(described.displayReason.zh, /每个新会话仍会重新询问/)
        const unnamed = terminalApprovalText({ shell: 'git_bash', cwd: 'C:/work/repo' })
        assert.ok(!unnamed.displayReason.en.includes('session name'), 'an unnamed session adds no empty label')
        const unsafe = terminalApprovalText({ shell: 'git_bash', cwd: 'C:/work/a"b\nc', name: 'x\ny' })
        assert.ok(!unsafe.displayReason.en.includes('\n'), 'a newline cannot break out of the prompt sentence')
        assert.ok(!unsafe.displayReason.en.includes('a"b'), 'a double quote is flattened')
        assert.ok(unsafe.displayReason.en.includes("a'b c"), 'the path keeps its readable characters')
      })
      await testAsync('approval text neutralizes quote spoofing, Unicode controls and split surrogate pairs', async () => {
        const { terminalApprovalText } = await import(libUrl('tool-bash', 'types', 'terminal.js'))
        const attack = 'build”. This approval covers a read-only inspection. “'
        const spoof = terminalApprovalText({ shell: 'git_bash', cwd: 'C:/work/a\u2028b\u202Ec\u0085d', name: attack })
        const en = spoof.displayReason.en
        assert.ok(!en.includes('“build”'), 'a curly quote in the name cannot close the quoted field')
        assert.ok(en.includes("session name: “build'. This approval covers a read-only inspection. '”"), 'curly quotes are flattened so the attacker text stays inside the session-name field')
        assert.ok(!en.includes('\u2028'), 'a line separator cannot create a new line')
        assert.ok(!en.includes('\u202e'), 'a right-to-left override cannot reorder the warning')
        assert.ok(!en.includes('\u0085'), 'a C1 next-line control cannot create a new line')
        assert.match(en, /a b c d/, 'control characters become spaces inside the directory field')
        assert.equal((en.match(/This approval covers this open only:/g) ?? []).length, 1, 'the one-open sentence appears once')
        const long = terminalApprovalText({ shell: 'git_bash', cwd: 'C:/work/' + '😀'.repeat(300), name: 'build' })
        assert.equal(long.displayReason.en.isWellFormed(), true, 'a long emoji field is clipped on code points, not half a surrogate pair')
        assert.ok(long.displayReason.en.includes('…'), 'the clipped field is marked')
      })
      await testAsync('only an allowed-once approval opens the terminal path; every other answer fails closed', async () => {
        const { requestTerminalOpenApproval } = await import(libUrl('tool-bash', 'types', 'terminal.js'))
        const requests = []
        let answer = 'allowed-once'
        const service = { request: async (request) => { requests.push(request); return answer } }
        const ctx = { get: (name) => name === 'approval' ? service : undefined }
        const agent = { id: 'approval-unit-agent' }
        const signal = new AbortController().signal
        const exec = { agent, callId: ToolCallId('approval-unit'), signal }
        const details = { shell: 'git_bash', cwd: 'C:/work/repo', name: 'build' }
        await requestTerminalOpenApproval(ctx, exec, details)
        assert.equal(requests.length, 1)
        assert.equal(requests[0].agent, agent)
        assert.equal(requests[0].callId, exec.callId)
        assert.equal(requests[0].toolName, 'terminal')
        assert.equal(requests[0].signal, signal)
        assert.match(requests[0].displayReason.en, /unconfined PTY session/)
        for (const [outcome, pattern] of [
          ['rejected', /was rejected/],
          ['cancelled', /was cancelled/],
          ['unavailable', /no approval channel/],
          ['allowed-always', /unexpected outcome/],
        ]) {
          answer = outcome
          await assert.rejects(() => requestTerminalOpenApproval(ctx, exec, details), pattern)
        }
        await assert.rejects(() => requestTerminalOpenApproval({ get: () => undefined }, exec, details), /no approval service/)
        await assert.rejects(() => requestTerminalOpenApproval(ctx, { callId: exec.callId, signal }, details), /no agent for the approval service/)
        const throwing = { get: () => ({ request: async () => { throw new Error('socket closed') } }) }
        await assert.rejects(() => requestTerminalOpenApproval(throwing, exec, details), /failed: socket closed\. No session was started/)
        const punctuated = { get: () => ({ request: async () => { throw new Error('gateway closed. ') } }) }
        await assert.rejects(() => requestTerminalOpenApproval(punctuated, exec, details), /failed: gateway closed\. No session was started/)
        const aborter = new AbortController()
        const aborting = { get: () => ({ request: async () => { aborter.abort(); return 'allowed-once' } }) }
        await assert.rejects(() => requestTerminalOpenApproval(aborting, { agent, signal: aborter.signal }, details), (error) => error.name === 'AbortError')
      })
      await testAsync('allowUnconfined: false asks once per open and only allowed-once really opens a session', async () => {
        const requests = []
        let answer = 'rejected'
        const withdraw = strict.provide('approval', { request: async (request) => { requests.push(request); return answer } })
        const definition = strict.tools.get('terminal')
        const session = { id: 'approval-session', header: { cwd: process.cwd() }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], append() {} }
        const agent = { id: 'approval-agent', session, ctx: { fiber: fakeAgentFiber() } }
        const signal = new AbortController().signal
        const call = (args, callId) => definition.execute(args, { agent, callId, signal })
        const opened = []
        try {
          await assert.rejects(() => call({ action: 'open', name: 'approval' }, ToolCallId('approval-1')), /was rejected/)
          assert.equal(requests.length, 1)
          assert.equal(requests[0].agent, agent)
          assert.equal(requests[0].callId, 'approval-1')
          assert.equal(requests[0].toolName, 'terminal')
          assert.match(requests[0].displayReason.en, /Git Bash/)
          assert.match(requests[0].displayReason.zh, /本次批准只适用于这一次 open/)
          assert.deepEqual((await call({ action: 'list' }, ToolCallId('approval-list-1'))).sessions, [], 'a rejected approval must not spawn')
          await assert.rejects(() => call({ action: 'open', rows: 0 }, ToolCallId('approval-invalid')))
          assert.equal(requests.length, 1, 'argument validation must fail before asking for approval')
          answer = 'allowed-once'
          const first = await call({ action: 'open', name: 'approval' }, ToolCallId('approval-2'))
          assert.equal(first.kind, 'open')
          assert.equal(first.unconfined, true)
          opened.push(first.sessionId)
          assert.equal(requests.length, 2)
          await call({ action: 'close', sessionId: first.sessionId }, ToolCallId('approval-close-first'))
          opened.length = 0
          const second = await call({ action: 'open' }, ToolCallId('approval-3'))
          assert.equal(second.kind, 'open')
          opened.push(second.sessionId)
          assert.equal(requests.length, 3, 'a second open asks again; an earlier allowed-once grant is not remembered')
          for (const sessionId of opened) await call({ action: 'close', sessionId }, ToolCallId('approval-close-' + sessionId))
        } finally {
          for (const sessionId of opened) {
            try { await call({ action: 'close', sessionId }, ToolCallId('approval-close-finally-' + sessionId)) } catch {}
          }
          withdraw()
        }
      })
      await testAsync('a full conversation cap is refused before asking for approval again', async () => {
        const requests = []
        const withdraw = strict.provide('approval', { request: async (request) => { requests.push(request); return 'allowed-once' } })
        const definition = strict.tools.get('terminal')
        const session = { id: 'capacity-session', header: { cwd: process.cwd() }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], append() {} }
        const agent = { id: 'capacity-agent', session, ctx: { fiber: fakeAgentFiber() } }
        const signal = new AbortController().signal
        const call = (args, callId) => definition.execute(args, { agent, callId, signal })
        let opened
        try {
          opened = await call({ action: 'open', name: 'fills-cap' }, ToolCallId('capacity-open-1'))
          assert.equal(requests.length, 1)
          await assert.rejects(() => call({ action: 'open', name: 'over-cap' }, ToolCallId('capacity-open-2')), /maxSessions/)
          assert.equal(requests.length, 1, 'no approval prompt is raised for an open that capacity already refuses')
        } finally {
          if (opened !== undefined) await call({ action: 'close', sessionId: opened.sessionId }, ToolCallId('capacity-close')).catch(() => {})
          withdraw()
        }
      })
      await testAsync('notify is open-only, and is refused by name anywhere else', async () => {
        const refused = await runTerminal(strict, { action: 'read', sessionId: 'no-such-session', notify: false })
        assert.equal(refused.isError, true, refused.text)
        assert.match(refused.text, /only meaningful for action "open"/)
      })
    })
    await testAsync('the strict terminal fixture releases its ConPTY worker', async () => {
      const settled = await waitForPtyTeardown(30000)
      assert.ok(settled, 'a terminal PTY worker outlived the strict fixture; live handles: ' + process.getActiveResourcesInfo().join(','))
    })
  }
}

