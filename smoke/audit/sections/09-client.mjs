// Split from smoke/audit.test.mjs (9942-13680).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  existsSync,
  readFileSync,
  basename,
  join,
  lib,
  libUrl,
  gitBashTool,
  wslBashTool,
  SHELL_FAMILY_ROW_SPECIFIER,
  packageRow,
  REGISTRY_ROWS,
  PATCH_ROWS,
  TOOL_INSTANCES,
  volatilePaths,
  unionOptions,
  boot,
  PLUGIN,
  test,
  testAsync,
} from '../shared.mjs'

console.log('\n[A] unit: web client half (the Plugins page row form)')
{
  // The bundle's browser half gives each tool row a Configure page through the
  // `plugins.row.config` slot and stages edits into the settings service. The
  // module loader is stubbed to capture the registration, React is stubbed to
  // plain element objects, and the card is a pure function of its injected
  // store — so the whole page contract is exercised without a renderer.
  const registrations = []
  /**
   * The bundle keeps implementation values off its export surface (the official
   * /client entry rule) and hands them to the audit through a test-only global.
   */
  let clientInternals
  globalThis.__dshWinMbClientTest__ = (value) => { clientInternals = value }
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (entry) => registrations.push(entry) } }
  try {
    await import(`${libUrl('client.js')}?audit`)
  } finally {
    globalThis.window = previousWindow
  }

  test('the browser half registers one module under the package name', () => {
    assert.equal(registrations.length, 1, 'exactly one client module registration')
    assert.equal(registrations[0].id, 'dsh-win-multi-bash')
  })

  const client = registrations[0].factory((id) => {
    if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
    if (id === '@deepseek-ai/dsh-client-ui-primitives')
      return { SettingsForm: 'SettingsForm', SettingsValueField: 'SettingsValueField', Checkbox: 'Checkbox', SegmentedControl: 'SegmentedControl', Button: 'Button', StateDot: 'StateDot', DisclosureRow: 'DisclosureRow', TextShimmer: 'TextShimmer', IconApiOutlineRegular: 'IconApiOutlineRegular', IconInspectOutlineRegular: 'IconInspectOutlineRegular', TerminalBlock: 'TerminalBlock' }
    throw new Error(`unexpected client require: "${id}"`)
  })
  const internals = clientInternals
  /**
   * A stand-in for the platform context: every service is reachable through
   * `ctx.get(name)`, which is the probe API the browser half uses for the one
   * service it does not inject. The mocks below declare services as plain
   * properties, so this adds the probe and leaves their shape untouched.
   */
  const applyWithProbes = (ctx) => client.apply(Object.assign({ get: (name) => ctx[name] }, ctx))

  const { ROWS, CORE_ROW_ID, rowKey, planOps, RowConfigForm, RowConfigCard, RowTabsModel, RowSettingsTabs, ROW_TAB_LABEL_KEYS, ROW_FIELD_LAYOUT, rowFieldLayout, HostsEditor, testHostConnection, hostRowsFrom, hostObjectFromRow, hostObjectsFrom, hostDraftFrom, hostRowErrors, hostsValueProblem, blankHostRow, HOST_FIELDS, en, zh, SHELL_TOOL_NAMES, TERMINAL_TOOL_NAME, ToolCard, toolCardBody, toolCardIo, terminalBody, terminalLabels, cardTitle, shellCard, shellExitLabel, shellStatus, displayCwd, normalizeSegments, cardSummary, cardState, cardOutput, cardInput, callSessionEndpoint } = internals

  test('the client entry exports exactly the platform plugin triple', () => {
    // Official package-surface rule: a /client entry must not export implementation
    // values or test conveniences. The shell reads only these three members.
    assert.deepEqual(Object.getOwnPropertyNames(client).sort(), ['apply', 'inject', 'name'])
    assert.equal(client.name, 'dsh-win-multi-bash')
    assert.equal(client.__internals, undefined, 'the helpers must not ride on the export surface')
    assert.equal(typeof internals.shellCard, 'function', 'they are still reachable through the test seam')
  })

  test('the terminal session activity registers on sessionPanelActivities with its icon and content slots', () => {
    // The session panel owns the section chrome, folding and the two-press stop
    // confirmation; this bundle contributes only an activity source and the
    // keyed icon/content slots. The data channel stays the /win-mb prefix route.
    const registered = []
    const activities = []
    const injections = []
    const platform = {
      locale: { register: () => () => {}, t: (key) => key, bind: () => (key) => key },
      configForms: { get: () => ({ get: () => ({}), inject: () => ({}) }), whileServed: (rows, run) => run() },
      slots: {
        inject: (name, run) => { run(); return () => {} },
        register: (options, component) => { registered.push({ options, component }); return () => {} },
      },
      effect: (fn) => { fn(); return () => {} },
      connection: { rpc: { call: async () => ({ ok: true, value: { sessions: [] } }) } },
      logger: { warn: () => {} },
      inject: (names, run) => {
        injections.push(names)
        run({
          sessionPanelActivities: { register: (activity) => { activities.push(activity); return () => {} } },
          effect: (fn) => { fn(); return () => {} },
        })
      },
    }
    const panelClient = registrations[0].factory((id) => {
      if (id === 'react')
        return {
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
          useState: (initial) => [initial, () => {}],
          useRef: (initial) => ({ current: initial }),
          useEffect: () => {},
        }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error('unexpected client require: ' + id)
    })
    panelClient.apply(Object.assign({ get: (name) => platform[name] }, platform))
    assert.deepEqual(injections, [['sessionPanelActivities']], 'the activity service is reached through the optional inject callback')
    assert.equal(activities.length, 1, 'exactly one terminal session activity source')
    const activity = activities[0]
    assert.equal(activity.id, 'dsh-win-multi-bash:terminal-sessions')
    assert.equal(activity.order, 350, 'after background jobs (300) and before computer use (400)')
    assert.equal(activity.title(), 'terminal.panel.label')
    assert.equal(typeof activity.observe, 'function')
    const observation = activity.observe('session-1')
    assert.deepEqual(observation.getSnapshot(), [], 'no session means no invented row')
    assert.equal(typeof observation.subscribe, 'function')
    const icon = registered.find((item) => item.options.name === 'conversation.session.panel.activity.icon')
    assert.ok(icon, 'the activity icon slot is registered')
    assert.equal(icon.options.key, activity.id)
    assert.equal(typeof icon.component, 'function')
    assert.ok(icon.component() && icon.component().type, 'the icon renders even without the optional platform glyph')
    const content = registered.find((item) => item.options.name === 'conversation.session.panel.activity.item.content')
    assert.ok(content, 'the activity content slot is registered')
    assert.equal(content.options.key, activity.id)
    assert.equal(content.options.locale, internals.NS)
    const injected = content.options.inject()
    assert.equal(injected.connection, platform.connection)
    assert.equal(typeof injected.feed.observe, 'function')
    assert.equal(typeof content.component, 'function')
    assert.equal(content.component.name, 'TerminalActivityContent')
    assert.ok(!registered.some((item) => item.options.name === 'conversation.session.header.actions'), 'the old self-drawn header popover is gone')
    assert.ok(!registered.some((item) => item.options.name === 'conversation.session.header.actions' && item.options.order === 30))
  })

  test('terminal sessions map to activity states that match the host ending reasons', () => {
    const t = (key) => en[key] ?? key
    const stops = new Map()
    const stopFor = (id) => { if (!stops.has(id)) stops.set(id, () => Promise.resolve(true)); return stops.get(id) }
    const base = { shell: 'git_bash', cwd: 'C:/ws' }
    const rows = [
      { ...base, sessionId: 'run', name: 'build', status: 'running', startedAt: 100, lastActiveAt: 110 },
      { ...base, sessionId: 'zero', status: 'exited', endedReason: 'exited', exitCode: 0, startedAt: 10, lastActiveAt: 20 },
      { ...base, sessionId: 'bad', status: 'exited', endedReason: 'exited', exitCode: 3, startedAt: 11, lastActiveAt: 21 },
      // Windows reports exit code 1 when a PTY is terminated. The reason the
      // session ended is what the row means: an intentional close or stop is
      // not a failed command merely because that teardown code is non-zero.
      { ...base, sessionId: 'stop', status: 'exited', endedReason: 'stopped', exitCode: 1 },
      { ...base, sessionId: 'idle', status: 'exited', endedReason: 'idle', exitCode: 1 },
      { ...base, sessionId: 'closed', status: 'exited', endedReason: 'closed', exitCode: 1 },
      { ...base, sessionId: 'gone', status: 'exited', endedReason: 'disposed', exitCode: 1 },
      { ...base, sessionId: 'cancel', status: 'exited', endedReason: 'cancelled', exitCode: 1 },
      { ...base, sessionId: 'transport', status: 'exited', endedReason: 'transport', exitCode: 1 },
      { ...base, sessionId: 'startup', status: 'exited', endedReason: 'startup', exitCode: 1 },
    ]
    const items = internals.terminalActivityItems(rows, t, stopFor)
    const byId = Object.fromEntries(items.map((item) => [item.id, item]))
    assert.equal(byId.run.status, 'running')
    assert.equal(byId.run.text, 'build')
    assert.equal(byId.run.time, 100, 'a live row is stamped with its start time')
    assert.equal(byId.run.weight, undefined)
    assert.deepEqual(byId.run.action, { kind: 'expand' })
    assert.equal(typeof byId.run.onStop, 'function')
    assert.equal(internals.terminalActivityItems(rows, t, stopFor).find((item) => item.id === 'run').onStop, byId.run.onStop, 'the same stop handler is reused after a poll')
    assert.equal(byId.run.details.statusText, en['terminal.panel.statusRunning'])
    assert.equal(byId.run.details.title, 'build')
    assert.equal(byId.zero.status, 'done')
    assert.equal(byId.zero.weight, 0)
    assert.equal(byId.zero.onStop, undefined)
    assert.equal(byId.bad.status, 'failed')
    assert.match(byId.bad.details.statusText, /3/, 'a non-zero exit names its code')
    for (const id of ['stop', 'idle', 'cancel']) assert.equal(byId[id].status, 'canceled', id)
    for (const id of ['closed', 'gone']) assert.equal(byId[id].status, 'inactive', id)
    assert.equal(byId.closed.details.statusText, en['terminal.panel.statusClosed'], 'a closed session says why it stopped')
    assert.equal(byId.stop.details.statusText, en['terminal.panel.statusStopped'])
    assert.equal(byId.cancel.details.statusText, en['terminal.panel.statusCancelled'])
    for (const id of ['transport', 'startup']) assert.equal(byId[id].status, 'failed', id)
    for (const id of ['stop', 'idle', 'closed', 'gone', 'cancel', 'transport', 'startup']) assert.equal(byId[id].onStop, undefined, 'only a running row offers stop')
    const fallback = internals.terminalActivityItems([{ sessionId: 'x', status: 'exited', cwd: 'C:/work', shell: 'git_bash' }], t)[0]
    assert.equal(fallback.text, 'C:/work')
    assert.deepEqual(fallback.details.description, ['git_bash'], 'the cwd is not repeated when it is already the title')
    const bare = internals.terminalActivityItems([{ sessionId: 'x', status: 'exited' }], t)[0]
    assert.equal(bare.text, 'x', 'the session id is the last-resort label')
    assert.equal(bare.details.statusText, en['terminal.panel.statusExited'])
  })

  await testAsync('the terminal activity feed polls from the first listener and stops on the last', async () => {
    const originalFetch = globalThis.fetch
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const calls = []
    const live = { sessionId: 's1', status: 'running', shell: 'git_bash', name: 'build', cwd: 'C:/ws', startedAt: 100, lastActiveAt: 110 }
    const stopped = { ...live, status: 'exited', endedReason: 'stopped', exitCode: null }
    const bodies = [
      { ok: true, value: { sessions: [live] } },
      { ok: true, value: { sessions: [stopped] } },
      { ok: false, error: { message: 'list exploded' } },
      { ok: true, value: { sessions: [stopped] } },
    ]
    globalThis.fetch = async (url, init) => {
      calls.push({ url, payload: JSON.parse(init.body) })
      const body = bodies[Math.min(calls.length - 1, bodies.length - 1)]
      return { status: 200, ok: true, headers: { get: () => 'application/json' }, json: async () => body }
    }
    const intervals = []
    let cleared = 0
    globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length }
    globalThis.clearInterval = () => { cleared += 1 }
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    try {
      const t = (key) => en[key] ?? key
      const feed = internals.createTerminalActivityFeed({ rpc: { call: async () => { throw new Error('unexpected RPC fallback') } } }, t)
      const seen = []
      const off = feed.subscribe('session-1', () => seen.push(feed.getSnapshot('session-1')))
      assert.equal(intervals.length, 1, 'subscribing starts exactly one poll')
      assert.equal(intervals[0].ms, 2000)
      await settle()
      assert.equal(calls.length, 1, 'the first refresh runs immediately')
      assert.deepEqual(calls[0], { url: '/win-mb/sessions.list', payload: { ownerKey: 'session-1' } })
      assert.equal(seen.length, 1)
      assert.equal(seen[0][0].id, 's1')
      assert.equal(seen[0][0].status, 'running')
      intervals[0].fn()
      await settle()
      assert.equal(calls.length, 2)
      assert.equal(seen.length, 2, 'a changed status is published once')
      assert.equal(feed.getSnapshot('session-1')[0].status, 'canceled')
      assert.equal(feed.getSnapshot('session-1')[0].onStop, undefined)
      intervals[0].fn()
      await settle()
      assert.equal(seen.length, 3, 'a failed list surfaces as an error row')
      assert.equal(seen[2][0].id, '__terminal_activity_error__')
      assert.equal(seen[2][0].status, 'failed')
      assert.match(seen[2][0].text, /list exploded/)
      intervals[0].fn()
      await settle()
      assert.equal(seen.length, 4, 'the next good poll clears the error row')
      assert.equal(seen[3][0].id, 's1')
      const extra = []
      const off2 = feed.subscribe('session-1', () => extra.push(1))
      assert.equal(intervals.length, 1, 'a second subscriber shares the running poll')
      off()
      assert.equal(cleared, 0, 'one listener remains, so the poll continues')
      off2()
      assert.equal(cleared, 1, 'the last unsubscribe stops the poll')
      assert.equal(extra.length, 0)
    } finally {
      globalThis.fetch = originalFetch
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    }
  })

  await testAsync('a successful stop waits for an in-flight list poll and publishes the fresh settled snapshot', async () => {
    const originalFetch = globalThis.fetch
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const live = { sessionId: 's1', status: 'running', shell: 'git_bash', name: 'build', cwd: 'C:/ws', startedAt: 100, lastActiveAt: 110 }
    const stopped = { ...live, status: 'exited', endedReason: 'stopped', exitCode: null }
    let listCalls = 0
    let releaseList
    const pendingList = new Promise((resolve) => { releaseList = resolve })
    const reply = (body) => ({ status: 200, ok: true, headers: { get: () => 'application/json' }, json: async () => body })
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url, payload: JSON.parse(init.body) })
      if (url === '/win-mb/sessions.stop') return reply({ ok: true, value: { sessionId: 's1', shell: 'git_bash', closed: true } })
      if (url !== '/win-mb/sessions.list') throw new Error('unexpected fetch: ' + url)
      listCalls += 1
      if (listCalls === 1) return reply({ ok: true, value: { sessions: [live] } })
      if (listCalls === 2) return reply({ ok: false, error: { message: 'list failed' } })
      if (listCalls === 3) return pendingList
      return reply({ ok: true, value: { sessions: [stopped] } })
    }
    const intervals = []
    globalThis.setInterval = (fn) => { intervals.push(fn); return intervals.length }
    globalThis.clearInterval = () => {}
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    try {
      const t = (key) => en[key] ?? key
      const feed = internals.createTerminalActivityFeed({ rpc: { call: async () => { throw new Error('unexpected RPC fallback') } } }, t)
      const off = feed.subscribe('session-1', () => {})
      await settle()
      assert.equal(listCalls, 1)
      intervals[0]()
      await settle()
      assert.equal(listCalls, 2)
      assert.equal(feed.getSnapshot('session-1')[0].id, '__terminal_activity_error__', 'the failed list is visible')
      intervals[0]()
      await settle()
      assert.equal(listCalls, 3, 'the next list poll is now pending')
      const running = feed.getSnapshot('session-1').find((item) => item.id === 's1')
      assert.equal(running?.status, 'running')
      assert.equal(typeof running?.onStop, 'function')
      let settled = false
      const stopping = running.onStop().then((value) => { settled = true; return value })
      await settle()
      assert.equal(settled, false, 'a successful stop reports completion only after the replacement snapshot is published')
      assert.equal(feed.getSnapshot('session-1')[0].id, '__terminal_activity_error__', 'the stale error stays until the fresh snapshot replaces it')
      releaseList(reply({ ok: true, value: { sessions: [live] } }))
      assert.equal(await stopping, true, 'the stop action still succeeds')
      assert.equal(listCalls, 4, 'waiting for the old read is followed by one fresh list read')
      assert.equal(calls.filter((call) => call.url === '/win-mb/sessions.stop').length, 1)
      assert.deepEqual(feed.getSnapshot('session-1').map((item) => item.id), ['s1'], 'the stale error row is gone')
      assert.equal(feed.getSnapshot('session-1')[0].status, 'canceled', 'the published row reflects the stopped session')
      off()
    } finally {
      globalThis.fetch = originalFetch
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    }
  })

  await testAsync('the expanded terminal activity reads its retained tail in TerminalBlock and stops polling once settled', async () => {
    const originalFetch = globalThis.fetch
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const states = []
    const effects = []
    let cursor = 0
    let effectCursor = 0
    let dirty = new Set()
    let cleanups = []
    let renderFn
    const changed = (a, b) => a === undefined || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]))
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(initial) {
        const index = cursor
        cursor += 1
        if (index >= states.length) states[index] = initial
        return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      useEffect(fn, deps) {
        const index = effectCursor
        effectCursor += 1
        const previous = effects[index]
        if (previous === undefined || changed(previous.deps, deps)) {
          if (previous?.cleanup) cleanups.push(previous.cleanup)
          effects[index] = { fn, deps, cleanup: undefined }
          dirty.add(index)
        }
      },
    }
    const render = () => {
      cursor = 0
      effectCursor = 0
      dirty = new Set()
      cleanups = []
      const tree = renderFn()
      for (const cleanup of cleanups) cleanup()
      for (const index of [...dirty]) effects[index].cleanup = effects[index].fn()
      return tree
    }
    let seam
    globalThis.__dshWinMbClientTest__ = (value) => { seam = value }
    try {
      registrations[0].factory((id) => {
        if (id === 'react') return react
        if (id === '@deepseek-ai/dsh-client-ui-primitives') return { TerminalBlock: 'TerminalBlock' }
        throw new Error('unexpected client require: ' + id)
      })
    } finally {
      globalThis.__dshWinMbClientTest__ = undefined
    }
    const live = { id: 's1', sessionId: 's1', status: 'running', shell: 'git_bash', name: 'build', cwd: 'C:/ws' }
    const stopped = { ...live, status: 'exited', endedReason: 'stopped' }
    let snapshot = [live]
    let listener
    const feed = {
      getSnapshot: () => snapshot,
      subscribe: (_sessionId, fn) => { listener = fn; return () => { listener = undefined } },
    }
    const tailCalls = []
    const outputs = ['hello', 'hello\nworld', 'hello\nworld\nbye']
    globalThis.fetch = async (url, init) => {
      tailCalls.push({ url, payload: JSON.parse(init.body) })
      const output = outputs[Math.min(tailCalls.length - 1, outputs.length - 1)]
      return { status: 200, ok: true, headers: { get: () => 'application/json' }, json: async () => ({ ok: true, value: { tail: { output } } }) }
    }
    const intervals = []
    let cleared = 0
    globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length }
    globalThis.clearInterval = () => { cleared += 1 }
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    const t = (key) => en[key] ?? key
    const connection = {}
    try {
      renderFn = () => seam.TerminalActivityContent({ t, connection, sessionId: 'session-1', itemId: 's1', feed })
      let tree = render()
      assert.equal(typeof listener, 'function', 'the expanded body subscribes to its activity snapshot')
      assert.equal(intervals.length, 1)
      assert.equal(intervals[0].ms, 1500, 'a running session is polled at 1.5 s')
      await settle()
      tree = render()
      let block = tree.children[0]
      assert.equal(tree.type, 'div')
      assert.equal(tree.props.className, 'dshwmb-term-panel')
      assert.equal(tree.props['data-terminal-session'], 's1')
      assert.equal(block.type, 'TerminalBlock')
      assert.equal(block.props.command, 'build')
      assert.equal(block.props.cwd, 'C:/ws')
      assert.equal(block.props.running, true)
      assert.equal(block.props.output, 'hello')
      assert.equal(block.props.maxLines, Infinity)
      assert.equal(block.props.copyText, 'build')
      assert.equal(block.props.runStateDot, false)
      assert.equal(block.props.className, 'dshwmb-term-panel-block')
      assert.equal(typeof block.props.labels.commandLine, 'function')
      assert.deepEqual(tailCalls[0], { url: '/win-mb/sessions.tail', payload: { sessionId: 's1' } })
      intervals[0].fn()
      await settle()
      tree = render()
      block = tree.children[0]
      assert.equal(block.props.output, 'hello\nworld', 'the next tick replaces the retained tail')
      assert.equal(tailCalls.length, 2)
      snapshot = [stopped]
      listener()
      tree = render()
      assert.equal(cleared, 1, 'the status flip stops the running poll first')
      await settle()
      tree = render()
      block = tree.children[0]
      assert.equal(block.props.running, false)
      assert.equal(block.props.output, 'hello\nworld\nbye', 'a settled session gets one last tail read')
      assert.equal(tailCalls.length, 3)
      assert.equal(intervals.length, 1, 'no new interval is created for a settled session')
      for (const effect of effects) if (typeof effect.cleanup === 'function') effect.cleanup()
      assert.equal(listener, undefined)
    } finally {
      globalThis.fetch = originalFetch
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    }
  })

  await testAsync('the session fetch falls back to RPC only when the route is absent or unreachable', async () => {
    // Direct test of the decision (the component render stub runs no effects): a 404/405
    // or a network failure uses the legacy channel, while any other HTTP failure is
    // surfaced and never masked by a retry.
    const calls = []
    const connection = { rpc: { call: async (...args) => { calls.push(args); return { ok: true, value: { sessions: [], fromRpc: true } } } } }
    const response = (over = {}) => ({
      status: 200,
      ok: true,
      headers: { get: (name) => (name === 'content-type' ? 'application/json' : undefined) },
      json: async () => ({ ok: true, value: { sessions: [] } }),
      ...over,
    })
    const fetchReturning = (value) => async () => value
    const absent = await callSessionEndpoint(fetchReturning(response({ status: 404 })), connection, 'sessions.list', {})
    assert.equal(calls.length, 1, '404 falls back to RPC')
    assert.equal(absent.value.fromRpc, true)
    assert.deepEqual(calls[0], ['/win-mb', 'sessions.list', {}], 'the fallback carries the endpoint and payload')
    calls.length = 0
    const gone = await callSessionEndpoint(fetchReturning(response({ status: 405 })), connection, 'sessions.clear', { ownerKey: 's' })
    assert.equal(calls.length, 1, '405 (route absent) falls back too')
    assert.equal(gone.value.fromRpc, true)
    calls.length = 0
    await assert.rejects(
      callSessionEndpoint(fetchReturning(response({ status: 500, ok: false, json: async () => ({ ok: false, error: { message: 'boom' } }) })), connection, 'sessions.stop', {}),
      /boom/,
    )
    assert.equal(calls.length, 0, 'a 500 is surfaced, NOT retried over RPC')
    calls.length = 0
    await assert.rejects(
      callSessionEndpoint(fetchReturning(response({ status: 400, ok: false, json: async () => ({ ok: false }) })), connection, 'sessions.list', {}),
      /HTTP 400/,
    )
    assert.equal(calls.length, 0, 'a 400 keeps its status')
    calls.length = 0
    await assert.rejects(
      callSessionEndpoint(fetchReturning(response({ headers: { get: () => 'text/plain' } })), connection, 'sessions.list', {}),
      /without a JSON answer/,
    )
    assert.equal(calls.length, 0, 'a 2xx without JSON is an error')
    calls.length = 0
    const unreachable = await callSessionEndpoint(async () => { throw new Error('offline') }, connection, 'sessions.tail', { sessionId: 'x' })
    assert.equal(calls.length, 1, 'a request that never reached the Host uses RPC')
    assert.equal(unreachable.value.fromRpc, true)
    calls.length = 0
    const ok = await callSessionEndpoint(fetchReturning(response()), connection, 'sessions.list', {})
    assert.deepEqual(ok.value.sessions, [])
    assert.equal(calls.length, 0, 'a healthy route never touches the legacy channel')
  })
  test('it declares the client services the page needs', () => {
    assert.equal(internals.NS, 'settings.win-mb-bash')
    assert.ok(Array.isArray(client.inject))
    // `configForms` stays injected. Probing it was tried and reverted: the only
    // provider of `locale` (dsh-client-locale) itself injects configForms before
    // providing locale, so a deployment that lacked configForms would lack locale
    // too — the tool cards would be parked either way, while the probe lost
    // cordis' dependency edge and made a late-arriving service permanently miss
    // its pages.
    for (const service of ['slots', 'locale', 'configForms'])
      assert.ok(client.inject.includes(service), `must inject ${service}`)
    assert.equal(typeof client.apply, 'function')
  })

  test('every knob has a label and a hint in both languages', () => {
    for (const row of ROWS) {
      for (const knob of row.fields) {
        const key = knob.key.split('.').pop()
        for (const suffix of ['label', 'hint']) {
          for (const [language, dict] of [['en', en], ['zh', zh]]) {
            const text = dict[`${key}.${suffix}`]
            assert.equal(typeof text, 'string', `${language} is missing ${key}.${suffix}`)
            assert.ok(text.length > 0, `${key}.${suffix} is empty in ${language}`)
          }
        }
        if (knob.kind === 'enum')
          for (const option of knob.options)
            for (const [language, dict] of [['en', en], ['zh', zh]])
              assert.ok(typeof dict[`option.${option}`] === 'string', `${language} is missing option.${option}`)
      }
    }
  })

  await testAsync('every row\'s page lists exactly the host\'s volatile projection, in schema order', async () => {
    // The expected row list is the registry's (S1/S3): a dialect added without
    // regenerating this block fails on the byte comparison, and a row order that
    // drifted from the composition fails here.
    assert.deepEqual(ROWS.map((row) => row.rowId), REGISTRY_ROWS.map((row) => row.rowId))
    // EVERY dialect, not the first two: the page is the editable projection of the row's
    // `Config`, so a knob added on either side without the other is a control the Host
    // would refuse or a knob the page silently cannot reach. (msys2 and ssh used to have
    // no comparison at all, and the ssh row's schema was pinned against a literal.)
    const { SHELL_DIALECTS, TERMINAL_ROW } = await import(libUrl('tool-bash', 'types', 'registry.js'))
    const packageRow = await import(libUrl('index.js'))
    const rows = [
      ...SHELL_DIALECTS.map((dialect) => ({ rowId: dialect.rowId, entry: dialect.entry, effects: dialect.effects, configKey: dialect.configKey })),
      { rowId: TERMINAL_ROW.rowId, entry: TERMINAL_ROW.entry },
    ]
    assert.equal(rows.length, ROWS.length, 'every carried row is checked')
    const hiddenOnRemote = new Set(['sandbox', 'probeTimeoutMs', 'sandboxNotice'])
    for (const { rowId, entry, effects, configKey } of rows) {
      const row = ROWS.find((candidate) => candidate.rowId === rowId)
      assert.ok(row !== undefined, `no page for ${rowId}`)
      const schema = (await import(libUrl('tool-bash', 'types', entry + '.js'))).Config
      // A remote-effects row deliberately omits the local-only sandbox knobs from its
      // form; every other served path must match exactly, in schema order.
      let expected = volatilePaths(schema).filter((path) => effects !== 'remote' || !hiddenOnRemote.has(path.slice(configKey.length + 1)))
      if (effects === 'remote') {
        // The registry is the primary setting on this row: it is moved to the top,
        // followed by the only sandbox knob the row shows, then the generic limits.
        const primary = configKey + '.hosts'
        const require = configKey + '.requireSandbox'
        expected = [primary, require, ...expected.filter((path) => path !== primary && path !== require)]
      }
      assert.deepEqual(row.fields.map((knob) => knob.path.join('.')), expected,
        rowId + ': the page must list exactly the knobs the Host serves (minus local-only ones on a remote row), in schema order')
    }
    // The core row's switches are the same contract — they are what the bundle card edits.
    const { CORE_ROW } = internals
    assert.deepEqual(CORE_ROW.fields.map((knob) => knob.path.join('.')), volatilePaths(packageRow.Config))
  })

  test('the core pwsh policy is a labelled three-choice enum in both languages', () => {
    const knob = internals.CORE_ROW.fields.find((candidate) => candidate.path.join('.') === 'pwshPolicy')
    assert.ok(knob !== undefined, 'the core card must offer pwshPolicy')
    assert.equal(knob.kind, 'enum')
    assert.deepEqual(knob.options, ['off', 'prefer', 'hide'])
    for (const [language, dict] of [['en', internals.en], ['zh', internals.zh]]) {
      for (const key of ['pwshPolicy.label', 'pwshPolicy.hint', 'option.off', 'option.prefer', 'option.hide']) {
        assert.equal(typeof dict[key], 'string', `${language} is missing ${key}`)
        assert.ok(dict[key].trim().length > 0, `${language} has an empty ${key}`)
      }
    }
  })

  test('both tool-layer knobs are editable, and the form is built from that one list (Q1-G1)', () => {
    // The invariant this pins: a behaviour a deployment can change must be reachable
    // on the Plugins page. `promoteOnTimeout` used to be YAML-only, so the form and
    // the schema must now agree on BOTH knobs — the failure mode is one side moving
    // without the other.
    for (const [rowId, tool, partition] of [
      ['win-mb-tool-git', gitBashTool, 'gitBash'],
      ['win-mb-tool-wsl', wslBashTool, 'wslBash'],
    ]) {
      assert.deepEqual(Object.keys(tool.Config.dict), ['enableRunInBackground', 'promoteOnTimeout', partition])
      assert.equal(tool.Config.dict.promoteOnTimeout.meta?.volatile, true, 'promoteOnTimeout is editable')
      const paths = volatilePaths(tool.Config)
      assert.ok(paths.includes('promoteOnTimeout'), `${rowId}: promoteOnTimeout must be projected`)
      assert.deepEqual(ROWS.find((row) => row.rowId === rowId).fields.map((knob) => knob.path.join('.')), paths)
    }
  })

  test('every user-visible SettingsForm label exists in both languages (Q2-G3)', () => {
    // The knob labels are covered above; these are the form-level strings whose
    // fallback is `en[key] ?? key` (lib/client.js textOf), i.e. a missing
    // translation renders the raw key at the user.
    const FORM_KEYS = ['unavailable', 'readOnly', 'saveFailed', 'save', 'saving', 'invalidNumber', 'overridden', 'reset']
    for (const key of FORM_KEYS)
      for (const [language, dict] of [['en', en], ['zh', zh]])
        assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${language} is missing "${key}"`)
    // And the two dictionaries stay in lockstep: a key added on one side only is
    // the same defect, one edit away.
    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en/zh must carry the same key set')
    for (const key of ['settings.nav', 'settings.tabs', 'settings.tab.core', 'settings.tabsEmpty', 'advancedOptions', 'advancedOptionsMeta'])
      for (const [language, dict] of [['en', en], ['zh', zh]])
        assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${language} is missing "${key}"`)
  })

  test('the boot-path probe contracts the refactor introduced', () => {
    // Pins the invariants a later edit must not silently undo. Two of them are
    // checked on a comment/string-stripped copy of the source, because the naive
    // regexes this test used to carry were measured to pass on a trailing comment,
    // on a deadline smuggled into the 4th argument, and on a double-quoted module
    // name — a guard that can be satisfied without the code being right is not a
    // guard.
    const strip = (source) => source
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .replace(/'(?:[^'\\]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    const raw = (rel) => readFileSync(join(PLUGIN, 'lib', rel), 'utf8')
    const executor = strip(raw('shell-executor.js'))
    const git = strip(raw('bash-git/index.js'))
    const factory = strip(raw('tool-bash/types/factory.js'))
    const terminal = strip(raw('tool-bash/types/terminal.js'))
    // 1. Confinement is the THIRD argument, spelled with a deadline expression.
    assert.match(executor, /confine\(\[process\.execPath[^\]]*\],\s*policy,\s*probeDeadline\(/, 'the temp-root probe must pass a deadline as confine()\'s third argument')
    assert.equal((git.match(/probeDeadline\(\(\) => this\.probeTimeoutMs\)/g) || []).length, 2, 'both git-bash probe confines must be bounded')
    assert.ok(!/confine\([^)]*\bundefined\s*,/.test(git), 'a deadline must not be separated from the argv by an undefined signal')
    // 2. shellEnv is probed: the row lists, and both direct-read spellings.
    assert.ok(!/inject:\s*\[[^\]]*\bshellEnv\b/.test(factory), 'tool rows must probe shellEnv, not inject it')
    assert.ok(!/inject:\s*\[[^\]]*\bshellEnv\b/.test(terminal), 'the terminal row must probe shellEnv, not inject it')
    assert.ok(!/ctx\.shellEnv\b/.test(factory) && !/ctx\.shellEnv\b/.test(terminal), 'shellEnv must be reached through the probe API, never as a property')
    // 3. sandboxPolicy is injected, so it is never re-read as an optional service.
    assert.ok(!/ctx\.get\(\s*['\"]?sandboxPolicy/.test(factory), 'sandboxPolicy is injected: no second optional read')
    assert.ok(!/ctx\.get\(\s*['\"]?sandboxPolicy/.test(terminal), 'sandboxPolicy is injected: no second optional read')
    // 4. The browser half's inject list is asserted on the module object itself
    //    ('it declares the client services the page needs'), not on the source:
    //    dsh-client-locale (the only provider of `locale`) injects configForms
    //    before providing locale, so configForms stays injected here.
  })
  test('the sandbox choices match the stance each backend accepts', () => {
    const options = (rowId) => ROWS.find((row) => row.rowId === rowId).fields.find((knob) => knob.key.endsWith('sandbox')).options
    assert.deepEqual(options('win-mb-tool-git'), unionOptions(gitBashTool.Config.dict.gitBash.dict.sandbox))
    assert.deepEqual(options('win-mb-tool-wsl'), unionOptions(wslBashTool.Config.dict.wslBash.dict.sandbox))
  })

  /** A settings scope stub: one mutable snapshot, and the writes it received. */
  const fakeScope = (overrides = {}) => {
    const snapshot = {
      status: 'ready', writable: true, revision: 1,
      value: { enableRunInBackground: true, gitBash: { sandbox: 'auto', probeTimeoutMs: 10000 } },
      base: { gitBash: { sandbox: 'auto' } }, user: {},
      ...overrides,
    }
    const listeners = new Set()
    const calls = []
    let accept = true
    return {
      calls,
      getSnapshot: () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      mutate: async (ops, revision) => { calls.push({ ops, revision }); return accept },
      refuse: () => { accept = false },
      publish: (next) => { Object.assign(snapshot, next); for (const listener of [...listeners]) listener() },
    }
  }
  const gitRow = ROWS[0]

  await testAsync('a staged edit becomes one revision-fenced mutate call', async () => {
    const scope = fakeScope({ revision: 7 })
    const form = new RowConfigForm(scope, gitRow)
    form.edit('gitBash.bashPath', 'D:\\Git\\usr\\bin\\bash.exe')
    form.edit('gitBash.sandbox', 'none')
    form.edit('enableRunInBackground', false)
    await form.save()
    assert.deepEqual(scope.calls, [{
      ops: [
        // Field order is the row's own order (schema order), not staging order.
        { op: 'set', path: ['enableRunInBackground'], value: false },
        { op: 'set', path: ['gitBash', 'bashPath'], value: 'D:\\Git\\usr\\bin\\bash.exe' },
        { op: 'set', path: ['gitBash', 'sandbox'], value: 'none' },
      ],
      revision: 7,
    }])
    assert.equal(form.project().dirty, false, 'an accepted save clears its drafts')
  })

  await testAsync('the hosts table stages the ARRAY of host objects and saves it', async () => {
    // The value a save carries IS the array of host objects: blanks dropped, numbers
    // numbers, flags only when set, approval explicit. The table never stages JSON text.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    assert.equal(sshRow.fields.find((entry) => entry.key === 'sshShell.hosts')?.kind, 'hosts')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    const rows = [{
      alias: 'prod', host: '10.0.0.5', port: '2222', user: 'deploy', keyPath: 'C:/keys/id_ed25519',
      passphraseEnv: 'SSH_PASS', startupCommand: '', shellTemplate: '', connectTimeoutMs: '',
      approval: 'trusted', acceptNewHostKeys: true, default: true, description: 'main box',
    }]
    form.edit('sshShell.hosts', hostObjectsFrom(rows))
    const field = () => form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field().rows.length, 1, 'the table shows one row per host')
    assert.deepEqual(field().rowErrors, [{}], 'a complete row has no warning')
    assert.equal(form.project().dirty, true)
    await form.save()
    assert.deepEqual(scope.calls, [{
      ops: [{ op: 'set', path: ['sshShell', 'hosts'], value: [{
        alias: 'prod', host: '10.0.0.5', port: 2222, user: 'deploy', keyPath: 'C:/keys/id_ed25519',
        passphraseEnv: 'SSH_PASS', approval: 'trusted', acceptNewHostKeys: true, default: true, description: 'main box',
      }] }],
      revision: 1,
    }])
    assert.equal(form.project().dirty, false, 'an accepted save clears the draft')
    form.dispose()
  })

  await testAsync('INVALID hosts BLOCK the save: blank row, bad alias and bad port each write nothing', async () => {
    // A host the Host would refuse to use must not reach the settings layer: the table
    // warning is a gate here (unlike a text box), because saving it persists a broken
    // registry. Save stays enabled (dirty) so the user can see it become valid.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    const valid = { alias: 'prod', host: 'h.example', port: '', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '', connectTimeoutMs: '', approval: 'session', acceptNewHostKeys: false, default: false, description: '' }
    const cases = [
      ['a blank added row', [blankHostRow()]],
      ['a bad alias', [{ ...valid, alias: 'bad alias' }]],
      ['a bad port', [{ ...valid, port: '70000' }]],
    ]
    for (const [label, rows] of cases) {
      form.edit('sshShell.hosts', hostObjectsFrom(rows))
      const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
      assert.equal(field.invalid, true, label + ' is flagged invalid')
      assert.equal(field.invalidReason, 'hosts')
      assert.equal(form.project().dirty, true, label + ' keeps Save enabled for the fix')
      await form.save()
      assert.equal(scope.calls.length, 0, label + ' writes nothing')
    }
    form.dispose()
  })

  await testAsync('zero defaults is VALID: at most one, so both hosts save without one', async () => {
    // Spec §6 says AT MOST one default; zero is a complete configuration (a call must
    // then name its alias). The table must not force a radio and must not block.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    const rows = [
      { alias: 'one', host: 'one.example', port: '22', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '', connectTimeoutMs: '', approval: 'session', acceptNewHostKeys: false, default: false, description: '' },
      { alias: 'two', host: 'two.example', port: '', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '', connectTimeoutMs: '', approval: 'trusted', acceptNewHostKeys: false, default: false, description: '' },
    ]
    form.edit('sshShell.hosts', hostObjectsFrom(rows))
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.deepEqual(field.rowErrors, [{}, {}], 'no row is invalid')
    assert.equal(field.invalid, false, 'zero defaults does not block the save')
    await form.save()
    assert.equal(scope.calls.length, 1)
    const saved = scope.calls[0].ops[0].value
    assert.equal(saved.length, 2)
    assert.equal(saved.some((host) => host.default === true), false, 'no default is invented')
    form.dispose()
  })

  test('a STORED hosts array renders as editor ROWS, never as JSON text', () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const stored = [{ alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k', port: 2200, approval: 'trusted', default: true }]
    const form = new RowConfigForm(fakeScope({
      value: { sshShell: { hosts: stored } },
      user: { sshShell: { hosts: stored } },
    }), sshRow)
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.rows.length, 1)
    assert.equal(field.rows[0].alias, 'prod')
    assert.equal(field.rows[0].port, '2200', 'a stored number is edited as text')
    assert.equal(field.rows[0].approval, 'trusted')
    assert.equal(field.rows[0].default, true)
    assert.deepEqual(field.rowErrors, [{}])
    form.dispose()
  })

  await testAsync('an unparseable legacy draft warns, stays dirty, and plans no write', async () => {
    // The table never produces this; a draft persisted by the pre-table form still
    // gets an honest warning instead of being written as a string.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    form.edit('sshShell.hosts', '[{"alias": "prod",]')
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.invalid, true)
    assert.equal(field.invalidReason, 'hosts')
    assert.equal(form.project().dirty, true)
    await form.save()
    assert.equal(scope.calls.length, 0, 'nothing to carry: a string must never be written into an array field')
    form.dispose()
  })

  await testAsync('a hosts array with a NON-OBJECT entry is refused, never saved', async () => {
    // A legacy or hand-edited array can carry a primitive or null. hostRowsFrom has no
    // row to show for it, so the FIELD warning and the write gate must both reject it:
    // saving it would persist an inventory every call then fails on.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const form = new RowConfigForm(fakeScope(), sshRow)
    const field = () => form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    for (const bad of [[1], ['x'], [null]]) {
      form.discard()
      form.edit('sshShell.hosts', JSON.stringify(bad))
      assert.equal(field().invalid, true, JSON.stringify(bad) + ' is flagged')
      assert.equal(field().invalidReason, 'hosts', JSON.stringify(bad) + ' carries the field warning')
      await form.save()
      assert.equal(form.scope.calls.length, 0, JSON.stringify(bad) + ' writes nothing')
    }
    // The same shape staged as a draft (what a stored/legacy array would produce).
    form.discard()
    form.edit('sshShell.hosts', [null])
    assert.equal(field().invalidReason, 'hosts')
    await form.save()
    assert.equal(form.scope.calls.length, 0)
    form.dispose()
  })

  await testAsync('a stored hosts array with a bad entry is flagged before any edit', async () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope({ value: { sshShell: { hosts: [null] } }, user: { sshShell: { hosts: [null] } } })
    const form = new RowConfigForm(scope, sshRow)
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.deepEqual(field.rows, [], 'a null entry has no row to render')
    assert.equal(field.invalid, true, 'but the field still reports the broken inventory')
    assert.equal(field.invalidReason, 'hosts')
    form.dispose()
  })

  await testAsync('TWO defaults are refused: the row errors name it and nothing is saved', async () => {
    // At most one host may be the default (spec §6). The radio enforces it while
    // editing; a stored/hand-edited pair must not slip through.
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    const host = (alias) => ({ alias, host: 'h.example', port: '', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '', connectTimeoutMs: '', approval: 'session', acceptNewHostKeys: false, default: true, description: '' })
    form.edit('sshShell.hosts', hostObjectsFrom([host('one'), host('two')]))
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.invalid, true, 'two defaults is invalid')
    assert.deepEqual(field.rowErrors.map((errors) => errors.default), ['defaultDuplicate', 'defaultDuplicate'])
    assert.equal(form.project().dirty, true)
    await form.save()
    assert.equal(scope.calls.length, 0, 'two defaults writes nothing')
    form.dispose()
  })

  await testAsync('the editor row id is STRIPPED from the saved value', async () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    const draft = hostDraftFrom([row])
    assert.equal(typeof draft[0].__rowId, 'string', 'the draft carries the editor id')
    form.edit('sshShell.hosts', draft)
    await form.save()
    const saved = scope.calls[0].ops[0].value
    assert.equal(saved.length, 1)
    assert.equal(Object.hasOwn(saved[0], '__rowId'), false, 'the saved host has no editor id')
    assert.equal(saved[0].alias, 'prod')
    form.dispose()
  })
  await testAsync('a legacy JSON OBJECT draft warns and writes nothing', async () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, sshRow)
    form.edit('sshShell.hosts', JSON.stringify({ alias: 'prod' }))
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.invalid, true, 'an object is not an array')
    assert.equal(field.invalidReason, 'hosts')
    await form.save()
    assert.equal(scope.calls.length, 0, 'nothing to carry')
    form.dispose()
  })
  await testAsync('an emptied legacy hosts control clears the override', async () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope({ user: { sshShell: { hosts: [{ alias: 'a' }] } } })
    const form = new RowConfigForm(scope, sshRow)
    form.edit('sshShell.hosts', '   ')
    await form.save()
    assert.deepEqual(scope.calls[0].ops, [{ op: 'unset', path: ['sshShell', 'hosts'] }])
    form.dispose()
  })
  await testAsync('an emptied text control clears the override, not writes an empty string', async () => {
    const scope = fakeScope({ user: { gitBash: { bashPath: 'C:\\pinned\\bash.exe' } } })
    const form = new RowConfigForm(scope, gitRow)
    form.edit('gitBash.bashPath', '')
    await form.save()
    assert.deepEqual(scope.calls[0].ops, [{ op: 'unset', path: ['gitBash', 'bashPath'] }])
  })

  await testAsync('a refused save keeps every draft and reports the failure', async () => {
    const scope = fakeScope()
    scope.refuse()
    const form = new RowConfigForm(scope, gitRow)
    form.edit('gitBash.probeTimeoutMs', '12345')
    await form.save()
    const state = form.project()
    assert.equal(state.failed, true)
    assert.equal(state.dirty, true, 'a save that did not land keeps its drafts')
    assert.equal(state.fields.find((knob) => knob.key === 'gitBash.probeTimeoutMs').text, '12345')
  })

  // ── A3: trim on save; a warning is never a write ─────────────────────────────
  const BS = String.fromCharCode(92)
  const win = (...parts) => parts.join(BS)

  await testAsync('A3: a text draft is TRIMMED into the write, and the form echoes the trimmed value', async () => {
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    const typed = `  ${win('C:', 'Git', 'usr', 'bin', 'bash.exe')}  `
    form.edit('gitBash.bashPath', typed)
    // The draft is echoed as typed while it is being edited (caret-friendly), and
    // the WRITE is the trimmed value.
    assert.equal(form.project().fields.find((k) => k.key === 'gitBash.bashPath').text, typed)
    await form.save()
    assert.deepEqual(scope.calls.length, 1)
    assert.deepEqual(scope.calls[0].ops, [{ op: 'set', path: ['gitBash', 'bashPath'], value: win('C:', 'Git', 'usr', 'bin', 'bash.exe') }])
    // What the field then shows is what was stored: the trimmed value.
    const stored = fakeScope({ value: { gitBash: { bashPath: win('C:', 'Git', 'usr', 'bin', 'bash.exe') } } })
    const after = new RowConfigForm(stored, gitRow)
    assert.equal(after.project().fields.find((k) => k.key === 'gitBash.bashPath').text, win('C:', 'Git', 'usr', 'bin', 'bash.exe'))
    after.dispose()
    form.dispose()
  })

  await testAsync('A3: an invalid value warns, still saves as typed, and plans no repair write', async () => {
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    const bad = win('relative', 'bash.exe')
    form.edit('gitBash.bashPath', bad)
    const projected = form.project()
    const field = projected.fields.find((k) => k.key === 'gitBash.bashPath')
    assert.equal(field.invalid, true, 'the field carries the visible warning marker')
    assert.equal(field.invalidReason, 'path')
    assert.equal(projected.invalid, false, 'a warning never blocks the save (A3: the user input wins)')
    await form.save()
    // The user's input is written — trimmed, and as typed otherwise; no default is
    // written back and nothing is deleted to "repair" it.
    assert.deepEqual(scope.calls.length, 1)
    assert.deepEqual(scope.calls[0].ops, [{ op: 'set', path: ['gitBash', 'bashPath'], value: bad }])
    form.dispose()
  })

  await testAsync('A3: a non-finite number is still refused a write (nothing to carry), warning shown', async () => {
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    form.edit('gitBash.probeTimeoutMs', 'soon')
    const field = form.project().fields.find((k) => k.key === 'gitBash.probeTimeoutMs')
    assert.equal(field.invalid, true)
    assert.equal(field.invalidReason, 'number')
    assert.equal(form.project().invalid, false, 'the card itself reports no blocker')
    await form.save()
    assert.deepEqual(scope.calls, [], 'no mutation for a draft no control accepts')
    assert.equal(form.project().dirty, true, 'and the form stays dirty for the user to fix')
    form.dispose()
  })

  await testAsync('A3: a numeric spelling that names different text is WARNED about, not rewritten', async () => {
    // `0x10`, `1e3`, `007`: the save writes the NUMBER (16/1000/7) while the box shows what
    // was typed, so the mismatch is reported instead of being silent. It is still only a
    // warning: the value written is the number the text names, and the box keeps the text
    // until the user changes it (the A3 rule: the user's input wins, nothing is rewritten).
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    const fieldOf = () => form.project().fields.find((k) => k.key === 'gitBash.probeTimeoutMs')
    for (const [draft, value] of [['0x10', 16], ['1e3', 1000], ['007', 7]]) {
      form.edit('gitBash.probeTimeoutMs', draft)
      assert.equal(fieldOf().text, draft, 'the box shows what was typed: ' + draft)
      assert.equal(fieldOf().invalid, true, draft + ' names different text, so it is flagged')
      assert.equal(fieldOf().invalidReason, 'numberFormat', draft)
      await form.save()
      assert.equal(scope.calls.at(-1).ops[0].value, value, draft + ' is stored as the number it names')
    }
    // Exactly-what-it-names spellings are not flagged.
    form.edit('gitBash.probeTimeoutMs', '1500.5')
    assert.equal(fieldOf().invalidReason, undefined, 'a decimal fraction is exactly what it names')
    form.edit('gitBash.probeTimeoutMs', '10000')
    assert.equal(fieldOf().invalidReason, undefined)
    form.dispose()
  })
  await testAsync('A3: a blank text control is a CLEAR, never an error', async () => {
    const scope = fakeScope({ user: { gitBash: { bashPath: win('C:', 'old', 'bash.exe') } } })
    const form = new RowConfigForm(scope, gitRow)
    form.edit('gitBash.bashPath', '   ')
    const field = form.project().fields.find((k) => k.key === 'gitBash.bashPath')
    assert.equal(field.invalid, false, 'whitespace-only is a clear, not an invalid value')
    await form.save()
    assert.deepEqual(scope.calls[0].ops, [{ op: 'unset', path: ['gitBash', 'bashPath'] }])
    form.dispose()
  })

  await testAsync('A3: a stored value that violates the rule is NEVER rewritten by the form', async () => {
    // The user's constraint, pinned: an old value (here a path padded with spaces,
    // the shape a pre-trim release could store) keeps its exact bytes until the
    // user saves over it. Projecting the form must produce no write at all.
    const stored = `  ${win('C:', 'Program Files', 'Git', 'bin', 'bash.exe')}  `
    const scope = fakeScope({
      value: { enableRunInBackground: true, gitBash: { sandbox: 'auto', bashPath: stored } },
      base: { gitBash: { sandbox: 'auto' } },
      user: { gitBash: { bashPath: stored } },
    })
    const form = new RowConfigForm(scope, gitRow)
    const before = JSON.stringify(scope.getSnapshot())
    const projected = form.project()
    assert.equal(projected.fields.find((k) => k.key === 'gitBash.bashPath').text, stored, 'the stored bytes are shown verbatim — no trim echo, no migration')
    assert.deepEqual(planOps(gitRow.fields, new Map(), scope.getSnapshot()), [], 'projection plans no write')
    assert.equal(projected.dirty, false)
    await form.save()
    assert.deepEqual(scope.calls, [], 'and a save with no drafts sends nothing')
    assert.equal(JSON.stringify(scope.getSnapshot()), before, 'the stored bytes are byte-for-byte unchanged')
    form.dispose()
  })

  test('A3: the syntax rules are the three documented ones, and existence is NOT one of them', () => {
    const gitForm = new RowConfigForm(fakeScope(), ROWS[0])
    const wslForm = new RowConfigForm(fakeScope(), ROWS[1])
    const forms = [gitForm, wslForm]
    const reason = (key, text) => {
      const form = key.startsWith('wslBash') ? wslForm : gitForm
      form.edit(key, text)
      const field = form.project().fields.find((k) => k.key === key)
      assert.ok(field, `no field for ${key}`)
      form.discard()
      return field.invalidReason
    }
    assert.equal(reason('gitBash.bashPath', win('C:', 'Git', 'bash.exe')), undefined)
    assert.equal(reason('gitBash.bashPath', '/c/Git/bash.exe'), undefined, 'the POSIX drive form is accepted')
    assert.equal(reason('gitBash.bashPath', win(BS, 'server', 'share', 'bash.exe')), undefined, 'a UNC path is accepted')
    assert.equal(reason('gitBash.bashPath', 'bash.exe'), 'path')
    assert.equal(reason('gitBash.cwd', 'relative'), 'path')
    assert.equal(reason('wslBash.wslPath', 'wsl.exe'), 'path')
    assert.equal(reason('wslBash.wslDistro', 'Ubuntu 24.04'), 'distro')
    assert.equal(reason('wslBash.wslDistro', 'Ubuntu"24.04'), 'distro')
    assert.equal(reason('wslBash.wslDistro', 'Ubuntu-24.04'), undefined)
    // No existence check anywhere in this layer: a syntactically perfect path to a
    // file that is not there is NOT flagged here (the executor warns at use time).
    assert.equal(reason('gitBash.bashPath', win('C:', 'definitely', 'not', 'here', 'bash.exe')), undefined)
    for (const form of forms) form.dispose()
  })

  test('a live settings update republished by the scope reaches the card', () => {
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    const seen = []
    const unsubscribe = form.store.subscribe(() => seen.push(form.store.getSnapshot()))
    scope.publish({ revision: 2, value: { enableRunInBackground: true, gitBash: { sandbox: 'none' } } })
    unsubscribe()
    assert.equal(seen.length, 1, 'one publish per scope change')
    assert.equal(seen[0].fields.find((knob) => knob.key === 'gitBash.sandbox').value, 'none')
    form.dispose()
  })

  test('the card renders primary options first and folds the rare ones by default', () => {
    // M6: the row-form hook is unconditional, so a summary render needs one too
    // (and calling it proves the hook order does not depend on `view`).
    let summaryHookCalls = 0
    assert.equal(RowConfigCard({
      view: 'summary', t: (key) => zh[key] ?? key,
      useRowForm: () => { summaryHookCalls += 1; return {} },
    }), zh.summary)
    assert.equal(summaryHookCalls, 1, 'the hook runs before the summary early-return')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, gitRow)
    const state = form.project()
    const tree = RowConfigCard({
      view: 'page',
      t: (key) => key,
      useRowForm: (select) => select(state),
      edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {},
    })
    const collect = (root) => {
      const nodes = []
      const walk = (node) => {
        if (node === undefined || node === null) return
        if (Array.isArray(node)) { for (const child of node) walk(child); return }
        if (typeof node !== 'object') return
        nodes.push(node)
        for (const child of node.children ?? []) walk(child)
      }
      walk(root)
      return nodes
    }
    const nodes = collect(tree)
    const isControl = (node) => node.type === 'SettingsValueField' || node.type === 'Checkbox' || node.type === 'SegmentedControl'
    assert.equal(tree.type, 'SettingsForm')
    assert.equal(nodes.filter(isControl).length, gitRow.fields.length, 'one control per knob')
    assert.equal(tree.children[0].type, 'div', 'the tool-layer switch is a checkbox row')
    assert.ok(nodes.some((node) => node.type === 'SettingsValueField'))
    const details = nodes.filter((node) => node.type === 'details')
    assert.equal(details.length, 1, 'the rare options live in one disclosure')
    assert.equal(details[0].props.className, 'dshwmb-advanced')
    assert.equal(details[0].props.open, undefined, 'the disclosure starts collapsed')
    const summary = details[0].children[0]
    assert.equal(summary.type, 'summary')
    assert.equal(summary.props.className, 'dshwmb-advanced-summary')
    assert.deepEqual(summary.children.slice(1).map((node) => node.children[0]), ['advancedOptions', 'advancedOptionsMeta'])
    const body = details[0].children[1]
    assert.equal(body.props.className, 'dshwmb-advanced-body')
    const layout = rowFieldLayout(gitRow.rowId, gitRow.fields)
    assert.equal(collect(body).filter(isControl).length, layout.advanced.length, 'every rare knob lives in the disclosure')
    // Render order is the layout's order: primary controls first, then the folded ones.
    const idOf = (key) => 'win-mb-' + key.replace(/\./g, '-')
    const renderedKeys = nodes.flatMap((node) => {
      if (node.type === 'SettingsValueField' || node.type === 'SegmentedControl') {
        const knob = gitRow.fields.find((entry) => idOf(entry.key) === node.props.id)
        return knob === undefined ? [] : [knob.key]
      }
      if (node.type === 'Checkbox') {
        const knob = gitRow.fields.find((entry) => entry.key + '.label' === node.props.label || entry.key.split('.').pop() + '.label' === node.props.label)
        return knob === undefined ? [] : [knob.key]
      }
      return []
    })
    assert.deepEqual(renderedKeys, [...layout.primary, ...layout.advanced].map((knob) => knob.key))
    assert.deepEqual(layout.primary.map((knob) => knob.key), ['enableRunInBackground', 'promoteOnTimeout', 'gitBash.cwd', 'gitBash.timeoutMs', 'gitBash.sandbox'])
    assert.ok(layout.advanced.some((knob) => knob.key === 'gitBash.maxOutputBytes'))
    const notice = nodes.find((node) => node.type === 'SegmentedControl' && node.props.id === 'win-mb-gitBash-sandboxNotice')
    assert.deepEqual(notice.props.options.map((option) => option.value), ['once', 'always'])
    assert.ok(collect(body).includes(notice), 'the notice enum sits in the collapsed section')
    const sandbox = nodes.find((node) => node.type === 'SegmentedControl' && node.props.id === 'win-mb-gitBash-sandbox')
    assert.deepEqual(sandbox.props.options.map((option) => option.value), ['auto', 'none'])
    assert.ok(!collect(body).includes(sandbox), 'the sandbox stance stays visible without expanding')
    form.dispose()
  })

  test('apply gives both rows a page while their namespaces are served', () => {
    const localeRegistrations = []
    const slotRegistrations = []
    const scopes = new Map()
    const ctx = {
      locale: { register: (ns, dict) => localeRegistrations.push({ ns, dict }), bind: () => (key) => key },
      configForms: {
        get: (id) => { if (!scopes.has(id)) scopes.set(id, fakeScope()); return scopes.get(id) },
        whileServed: (names, callback) => { callback(new Set(names)); return () => {} },
      },
      slots: {
        inject: (_name, register) => register(),
        register: (options, component) => slotRegistrations.push({ options, component }),
      },
      effect: (callback) => callback(),
    }
    applyWithProbes(ctx)
    assert.deepEqual(localeRegistrations.map((entry) => entry.ns), [internals.NS])
    assert.ok(localeRegistrations[0].dict.en && localeRegistrations[0].dict.zh)
    const pages = slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config')
    assert.deepEqual(pages.map((entry) => entry.options.key), REGISTRY_ROWS.map((row) => rowKey(row.rowId)))
    for (const entry of pages) {
      assert.equal(entry.options.locale, internals.NS)
      assert.equal(entry.component, RowConfigCard)
      assert.equal(typeof entry.options.inject().hooks.rowForm.getSnapshot, 'function')
    }
    // The bundle page also gets the core-row note, on its own slot.
    const detail = slotRegistrations.filter((entry) => !['plugins.row.config', 'tool.call.toolview', 'conversation.composer'].includes(entry.options.name))
    // The SSH authorization card: one conversation.composer CHAIN entry at priority 0.
    const composer = slotRegistrations.filter((entry) => entry.options.name === 'conversation.composer')
    assert.equal(composer.length, 1, 'exactly one composer entry')
    assert.equal(composer[0].options.priority, 0, 'it runs before the shared approval composer (priority 1)')
    assert.equal(composer[0].options.locale, internals.NS)
    assert.equal(typeof composer[0].options.select, 'function')
    assert.equal(typeof composer[0].component, 'function')
    // The bundle seat comes first, under both candidate keys; then the Settings
    // section with its localized label; then the note.
    assert.deepEqual(detail.map((entry) => entry.options.name), ['plugins.bundle.config', 'plugins.bundle.config', 'settings.section', 'plugins.detail.section'])
    assert.deepEqual(detail.slice(0, 2).map((entry) => entry.options.key), [internals.CORE_ROW_ID, 'dsh-win-multi-bash'])
    assert.equal(detail[0].component, RowConfigCard)
    assert.equal(typeof detail[0].options.inject().hooks.rowForm.getSnapshot, 'function')
    const section = detail[2]
    assert.equal(section.options.id, 'win-mb-bash')
    assert.equal(section.options.order, 30)
    assert.equal(section.options.locale, internals.NS)
    assert.equal(section.options.label(), 'settings.nav', 'the nav label resolves through the locale service')
    assert.equal(section.component, RowSettingsTabs)
    assert.equal(typeof section.options.inject().hooks.rowForm.getSnapshot, 'function')
    const settingsFace = section.options.inject()
    const initial = settingsFace.hooks.rowForm.getSnapshot()
    const expectedTabs = [CORE_ROW_ID, ...ROWS.map((row) => row.rowId)]
    assert.equal(initial.activeId, CORE_ROW_ID, 'the core row is the first tab')
    assert.deepEqual(initial.tabs.map((tab) => tab.id), expectedTabs)
    assert.deepEqual(initial.tabs.map((tab) => tab.labelKey), expectedTabs.map((id) => ROW_TAB_LABEL_KEYS[id]))
    assert.ok(initial.fields.some((field) => field.key === 'guardSandboxTemp'), 'the core tab renders the core row form')
    const settingsProps = () => ({
      t: (key) => en[key] ?? key,
      useRowForm: (select) => select(settingsFace.hooks.rowForm.getSnapshot()),
      selectTab: settingsFace.selectTab,
      edit: settingsFace.edit,
      resetField: settingsFace.resetField,
      save: settingsFace.save,
      discard: settingsFace.discard,
    })
    const initialTree = section.component(settingsProps())
    assert.equal(initialTree.type, 'div')
    assert.equal(initialTree.props.className, 'dshwmb-settings-tabs')
    const [segments, panel] = initialTree.children
    assert.equal(segments.type, 'div')
    assert.equal(segments.props.role, 'tablist')
    assert.equal(segments.props['aria-label'], 'Configuration sections')
    assert.equal(segments.children.length, expectedTabs.length)
    for (const [index, button] of segments.children.entries()) {
      assert.equal(button.type, 'button')
      assert.equal(button.props.role, 'tab')
      assert.equal(button.props.id, `dshwmb-tab-${expectedTabs[index]}`)
      assert.equal(button.props['aria-controls'], expectedTabs[index] === CORE_ROW_ID ? `dshwmb-tabpanel-${CORE_ROW_ID}` : undefined, 'only the rendered panel is referenced')
      assert.equal(button.props['aria-selected'], expectedTabs[index] === CORE_ROW_ID)
      assert.equal(button.props.tabIndex, expectedTabs[index] === CORE_ROW_ID ? 0 : -1)
      assert.equal(button.props['data-active'], expectedTabs[index] === CORE_ROW_ID ? '' : undefined)
    }
    assert.equal(segments.children[0].children[0], 'Core')
    assert.equal(segments.children[1].children[0], 'Git Bash')
    assert.equal(panel.type, 'div')
    assert.equal(panel.props.role, 'tabpanel')
    assert.equal(panel.props.id, `dshwmb-tabpanel-${CORE_ROW_ID}`)
    assert.equal(panel.props['aria-labelledby'], `dshwmb-tab-${CORE_ROW_ID}`)
    assert.equal(panel.children[0].type, 'SettingsForm', 'the Settings section renders the core-row form in the active panel')
    // The Settings tabs and the Plugins-page bundle card share the same core
    // RowConfigForm: a draft staged on either surface shows up on the other.
    const coreCardFace = detail[0].options.inject()
    coreCardFace.edit('tempWatchMs', '20000')
    const coreDraft = settingsFace.hooks.rowForm.getSnapshot()
    assert.equal(coreDraft.dirty, true, 'the Settings tab sees the draft staged on the bundle card')
    assert.equal(coreDraft.fields.find((field) => field.key === 'tempWatchMs').text, '20000')
    settingsFace.discard()
    assert.equal(coreCardFace.hooks.rowForm.getSnapshot().dirty, false, 'discarding in Settings drops the shared core draft')
    // Switching tabs swaps the form state and the ARIA selection.
    const gitId = 'win-mb-tool-git'
    settingsFace.selectTab(gitId)
    const gitState = settingsFace.hooks.rowForm.getSnapshot()
    assert.equal(gitState.activeId, gitId)
    assert.ok(gitState.fields.some((field) => field.key === 'gitBash.bashPath'))
    assert.ok(!gitState.fields.some((field) => field.key === 'guardSandboxTemp'))
    const gitTree = section.component(settingsProps())
    const gitSegments = gitTree.children[0]
    assert.equal(gitSegments.children[0].props['aria-selected'], false)
    assert.equal(gitSegments.children[1].props['aria-selected'], true)
    assert.equal(gitSegments.children[1].props['data-active'], '')
    assert.equal(gitTree.children[1].props.id, `dshwmb-tabpanel-${gitId}`)
    // Drafts belong to each tab's RowConfigForm, so they survive switching away and back.
    settingsFace.edit('gitBash.bashPath', 'C:/Git/bin/bash.exe')
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().dirty, true)
    const gitPageFace = pages.find((entry) => entry.options.key === rowKey(gitId)).options.inject()
    assert.equal(gitPageFace.hooks.rowForm.getSnapshot().dirty, true, 'the Plugins-page Git card sees the draft staged in Settings')
    assert.equal(gitPageFace.hooks.rowForm.getSnapshot().fields.find((field) => field.key === 'gitBash.bashPath').value, 'C:/Git/bin/bash.exe')
    settingsFace.selectTab(CORE_ROW_ID)
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().dirty, false, 'the core tab keeps its own clean draft')
    settingsFace.selectTab(gitId)
    const back = settingsFace.hooks.rowForm.getSnapshot()
    assert.equal(back.dirty, true, 'the git tab keeps its staged draft')
    assert.equal(back.fields.find((field) => field.key === 'gitBash.bashPath').value, 'C:/Git/bin/bash.exe')
    // Keyboard navigation on the tablist follows the ARIA tab pattern.
    const keyTree = section.component(settingsProps())
    let prevented = false
    keyTree.children[0].props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().activeId, 'win-mb-tool-wsl')
    keyTree.children[0].props.onKeyDown({ key: 'Home', preventDefault: () => {} })
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().activeId, CORE_ROW_ID)
    keyTree.children[0].props.onKeyDown({ key: 'End', preventDefault: () => {} })
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().activeId, expectedTabs[expectedTabs.length - 1])
    settingsFace.selectTab('not-a-tab')
    assert.equal(settingsFace.hooks.rowForm.getSnapshot().activeId, expectedTabs[expectedTabs.length - 1], 'unknown tab ids are ignored')
    // The standalone model forwards its forms' changes into one snapshot and stops on dispose.
    const firstScope = fakeScope()
    const secondScope = fakeScope()
    const wslRow = ROWS.find((row) => row.rowId === 'win-mb-tool-wsl')
    const firstForm = new RowConfigForm(firstScope, ROWS[0])
    const secondForm = new RowConfigForm(secondScope, wslRow)
    const model = new RowTabsModel([
      { id: 'one', labelKey: 'settings.tab.core', form: firstForm },
      { id: 'two', labelKey: 'tool.title.wsl_bash', form: secondForm },
    ])
    let notifications = 0
    model.store.subscribe(() => { notifications += 1 })
    model.selectTab('two')
    assert.equal(model.store.getSnapshot().activeId, 'two')
    assert.ok(model.store.getSnapshot().fields.some((field) => field.key === 'wslBash.wslPath'))
    assert.ok(notifications >= 1)
    model.edit('wslBash.wslPath', 'C:/Windows/System32/wsl.exe')
    assert.equal(model.store.getSnapshot().dirty, true)
    model.discard()
    assert.equal(model.store.getSnapshot().dirty, false)
    model.dispose(); firstForm.dispose(); secondForm.dispose()
    assert.equal(detail[3].options.locale, internals.NS)
    assert.equal(detail[3].options.id, 'dsh-win-multi-bash:core')
  })

  test('the conversation rows cover exactly the dialect tools, keyed by wire name', () => {
    const slotRegistrations = []
    applyWithProbes({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    })
    // The card list is derived from the terminal row's own capability list, so a dialect
    // added to the host registry cannot keep the generic `Tool call · <name>` row.
    assert.deepEqual(SHELL_TOOL_NAMES, TOOL_INSTANCES.map((instance) => instance.toolName))
    assert.equal(TERMINAL_TOOL_NAME, 'terminal')
    const rows = slotRegistrations.filter((entry) => entry.options.name === 'tool.call.toolview')
    assert.deepEqual(rows.map((entry) => entry.options.key), [...SHELL_TOOL_NAMES, TERMINAL_TOOL_NAME, 'ssh_scp'], 'ssh_scp gets its own alias-summary card too')
    for (const entry of rows) {
      assert.equal(entry.options.locale, internals.NS)
      assert.equal(entry.options.priority, undefined, 'a key nobody else registers needs no priority')
      assert.equal(entry.component, ToolCard)
    }
    // Additive: every Configure page is still registered alongside the card.
    const pages = slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config')
    assert.deepEqual(pages.map((entry) => entry.options.key), REGISTRY_ROWS.map((row) => rowKey(row.rowId)))
  })

  /** Flatten a React-stub element tree into its nodes (and text leaves). */
  const flattenTree = (root) => {
    const nodes = []
    const walk = (node) => {
      if (node === undefined || node === null) return
      // A child may be an ARRAY of elements (a mapped list); React flattens it, so
      // the stub walker must too.
      if (Array.isArray(node)) { for (const child of node) walk(child); return }
      if (typeof node === 'string') { nodes.push({ text: node }); return }
      if (typeof node !== 'object') return
      nodes.push(node)
      for (const child of node.children ?? []) walk(child)
    }
    walk(root)
    return nodes
  }
  /** Flatten a React-stub tree, skipping subtrees the DOM would hide. */
  const flattenVisible = (root) => {
    const nodes = []
    const walk = (node) => {
      if (node === undefined || node === null || node.props?.hidden === true) return
      if (Array.isArray(node)) { for (const child of node) walk(child); return }
      if (typeof node === "string") { nodes.push({ text: node }); return }
      if (typeof node !== "object") return
      nodes.push(node)
      for (const child of node.children ?? []) walk(child)
    }
    walk(root)
    return nodes
  }
  /** Expansion overrides for editor rows whose alias makes them start collapsed. */
  const expandRows = (rows) => ({ expandedRows: Object.fromEntries(rows.map((row) => [row.__rowId, true])) })
  test('every row form puts common options first and folds the rare ones', () => {
    for (const row of ROWS) {
      const layout = rowFieldLayout(row.rowId, row.fields)
      assert.ok(layout.primary.length > 0, row.rowId + ' keeps a visible primary group')
      assert.ok(layout.advanced.length > 0, row.rowId + ' has rarely used options to fold')
      assert.deepEqual([...layout.primary, ...layout.advanced].map((knob) => knob.key).sort(), row.fields.map((knob) => knob.key).sort(),
        row.rowId + ' partitions every field exactly once')
    }
    const layoutOf = (rowId) => rowFieldLayout(rowId, ROWS.find((row) => row.rowId === rowId).fields)
    assert.deepEqual(layoutOf('win-mb-tool-git').primary.map((knob) => knob.key), ['enableRunInBackground', 'promoteOnTimeout', 'gitBash.cwd', 'gitBash.timeoutMs', 'gitBash.sandbox'])
    assert.ok(layoutOf('win-mb-tool-git').advanced.some((knob) => knob.key === 'gitBash.maxSpillBytes'))
    assert.deepEqual(layoutOf('win-mb-tool-wsl').primary.map((knob) => knob.key), ['enableRunInBackground', 'promoteOnTimeout', 'wslBash.wslDistro', 'wslBash.cwd', 'wslBash.timeoutMs', 'wslBash.sandbox'])
    assert.ok(layoutOf('win-mb-tool-ssh').primary.some((knob) => knob.key === 'sshShell.hosts'))
    assert.ok(layoutOf('win-mb-tool-ssh').advanced.some((knob) => knob.key === 'sshShell.maxOutputBytes'))
    assert.ok(layoutOf('win-mb-tool-terminal').primary.every((knob) => knob.group === 'session'), 'terminal session basics stay visible')
    assert.ok(layoutOf('win-mb-tool-terminal').advanced.every((knob) => knob.group === 'output'), 'terminal output tuning folds away')
    const coreLayout = rowFieldLayout(CORE_ROW_ID, internals.CORE_ROW.fields)
    assert.equal(coreLayout.advanced.length, 0, 'the three core options all stay visible')
    assert.deepEqual(coreLayout.primary.map((knob) => knob.key), internals.CORE_ROW.fields.map((knob) => knob.key))
    const unknown = rowFieldLayout('not-a-row', ROWS[0].fields)
    assert.equal(unknown.advanced.length, 0)
    assert.equal(unknown.primary.length, ROWS[0].fields.length, 'an unknown layout never drops a field')
    for (const row of [...ROWS, internals.CORE_ROW]) {
      const scope = fakeScope()
      const form = new RowConfigForm(scope, row)
      const state = form.project()
      const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
      const nodes = flattenTree(tree)
      const isControl = (node) => node.type === 'SettingsValueField' || node.type === 'Checkbox' || node.type === 'SegmentedControl' || node.type === HostsEditor
      assert.equal(nodes.filter(isControl).length, row.fields.length, row.rowId + ' still renders every knob once')
      const details = nodes.filter((node) => node.type === 'details')
      if (row.rowId === CORE_ROW_ID) {
        assert.equal(details.length, 0, 'the core row has no fold')
      } else {
        assert.equal(details.length, 1, row.rowId + ' has one advanced fold')
        assert.equal(details[0].props.open, undefined, row.rowId + ' starts folded')
        assert.equal(details[0].props.key, 'dshwmb-advanced-' + row.rowId, 'the fold state is keyed per row so it does not leak across tabs')
        assert.equal(details[0].children[0].type, 'summary')
        assert.equal(details[0].children[0].props.className, 'dshwmb-advanced-summary')
        const body = details[0].children[1]
        assert.equal(flattenTree(body).filter(isControl).length, rowFieldLayout(row.rowId, row.fields).advanced.length)
      }
      form.dispose()
    }
    const cssText = internals.CSS
    assert.ok(cssText.includes('.dshwmb-advanced{'), 'the advanced fold has a stylesheet rule')
    assert.ok(cssText.includes('.dshwmb-advanced-summary{'), 'the summary has a quiet disclosure style')
    assert.ok(cssText.includes('.dshwmb-advanced-summary::-webkit-details-marker{display:none}'), 'the native marker is hidden')
    assert.ok(cssText.includes('.dshwmb-advanced[open] .dshwmb-advanced-chevron'), 'the chevron turns when opened')
    const emptyForm = new RowConfigForm(fakeScope(), { rowId: 'not-a-row', fields: [] })
    assert.deepEqual(rowFieldLayout(undefined, []), { primary: [], advanced: [] })
    const emptyTree = internals.renderRowConfigForm(emptyForm.project(), { save: () => {}, discard: () => {} }, (key) => en[key] ?? key)
    assert.equal(emptyTree.type, 'SettingsForm')
    assert.equal(flattenTree(emptyTree).filter((node) => node.type === 'details').length, 0, 'a row without fields renders no empty fold')
    emptyForm.dispose()
  })

  test('unloaded rows get no tab, and the tab bar follows availability changes', () => {
    const git = ROWS.find((row) => row.rowId === 'win-mb-tool-git')
    const msys = ROWS.find((row) => row.rowId === 'win-mb-tool-msys2')
    const gitScope = fakeScope()
    const msysScope = fakeScope({ status: 'unavailable' })
    const gitForm = new RowConfigForm(gitScope, git)
    const msysForm = new RowConfigForm(msysScope, msys)
    const model = new RowTabsModel([
      { id: git.rowId, labelKey: 'tool.title.git_bash', form: gitForm },
      { id: msys.rowId, labelKey: 'tool.title.msys2_bash', form: msysForm },
    ])
    try {
      let snapshot = model.store.getSnapshot()
      assert.deepEqual(snapshot.tabs.map((tab) => tab.id), [git.rowId], 'the unloaded row is absent from the tab list')
      assert.equal(snapshot.activeId, git.rowId)
      assert.equal(snapshot.rowId, git.rowId, 'the active form carries its row id to the layout')
      model.selectTab(msys.rowId)
      assert.equal(model.store.getSnapshot().activeId, git.rowId, 'an unloaded row cannot be selected')
      const face = model.inject()
      const render = () => RowSettingsTabs({
        t: (key) => en[key] ?? key,
        useRowForm: (select) => select(face.hooks.rowForm.getSnapshot()),
        selectTab: face.selectTab, edit: face.edit, resetField: face.resetField, save: face.save, discard: face.discard,
      })
      let tree = render()
      assert.equal(tree.children[0].type, 'div')
      assert.equal(tree.children[0].props.role, 'tablist')
      assert.deepEqual(tree.children[0].children.map((button) => button.props.id), [`dshwmb-tab-${git.rowId}`])
      // A row that comes online joins the bar; one that goes away disappears and the bar falls back.
      msysScope.publish({ status: 'ready', writable: true, revision: 2, value: { enableRunInBackground: true } })
      snapshot = model.store.getSnapshot()
      assert.deepEqual(snapshot.tabs.map((tab) => tab.id), [git.rowId, msys.rowId], 'a newly served row gains a tab')
      model.selectTab(msys.rowId)
      assert.equal(model.store.getSnapshot().activeId, msys.rowId)
      assert.equal(model.store.getSnapshot().rowId, msys.rowId)
      msysScope.publish({ status: 'unavailable' })
      snapshot = model.store.getSnapshot()
      assert.deepEqual(snapshot.tabs.map((tab) => tab.id), [git.rowId], 'the unloaded active row loses its tab')
      assert.equal(snapshot.activeId, git.rowId, 'the active tab falls back to a served row')
      assert.equal(snapshot.rowId, git.rowId)
      msysScope.publish({ status: 'ready', writable: true, revision: 3, value: { enableRunInBackground: true } })
      snapshot = model.store.getSnapshot()
      assert.equal(snapshot.activeId, msys.rowId, 'the user choice returns when its row is served again')
      msysScope.publish({ status: 'unavailable' })
      snapshot = model.store.getSnapshot()
      assert.equal(snapshot.activeId, git.rowId)
      gitScope.publish({ status: 'unavailable' })
      snapshot = model.store.getSnapshot()
      assert.deepEqual(snapshot.tabs, [])
      assert.equal(snapshot.activeId, undefined)
      tree = render()
      assert.equal(tree.type, 'div')
      assert.equal(tree.children.length, 1, 'with no served rows there is no empty tablist or form')
      assert.equal(tree.children[0].type, 'p')
      assert.equal(tree.children[0].props.className, 'dshwmb-hint')
      assert.equal(tree.children[0].props.role, 'status')
      assert.equal(tree.children[0].children[0], en['settings.tabsEmpty'])
    } finally {
      model.dispose(); gitForm.dispose(); msysForm.dispose()
    }
  })
  test('the core row is the preferred default tab once it becomes available', () => {
    const coreScope = fakeScope({ status: 'unavailable' })
    const gitScope = fakeScope()
    const coreForm = new RowConfigForm(coreScope, internals.CORE_ROW)
    const gitForm = new RowConfigForm(gitScope, ROWS.find((row) => row.rowId === 'win-mb-tool-git'))
    const model = new RowTabsModel([
      { id: CORE_ROW_ID, labelKey: 'settings.tab.core', form: coreForm },
      { id: 'win-mb-tool-git', labelKey: 'tool.title.git_bash', form: gitForm },
    ])
    try {
      assert.equal(model.store.getSnapshot().activeId, 'win-mb-tool-git', 'the first served row stands in while the core row is not ready')
      coreScope.publish({ status: 'ready', writable: true, revision: 2, value: { guardSandboxTemp: true } })
      assert.equal(model.store.getSnapshot().activeId, CORE_ROW_ID, 'the core row takes the default tab once it is available')
      model.selectTab('win-mb-tool-git')
      assert.equal(model.store.getSnapshot().activeId, 'win-mb-tool-git', 'a user choice is kept')
    } finally { model.dispose(); coreForm.dispose(); gitForm.dispose() }
  })
  test('leaving Settings discards drafts on every tab, even with no row served', () => {
    const git = ROWS.find((row) => row.rowId === 'win-mb-tool-git')
    const msys = ROWS.find((row) => row.rowId === 'win-mb-tool-msys2')
    const gitScope = fakeScope()
    const msysScope = fakeScope()
    const gitForm = new RowConfigForm(gitScope, git)
    const msysForm = new RowConfigForm(msysScope, msys)
    const model = new RowTabsModel([
      { id: git.rowId, labelKey: 'tool.title.git_bash', form: gitForm },
      { id: msys.rowId, labelKey: 'tool.title.msys2_bash', form: msysForm },
    ])
    try {
      model.selectTab(msys.rowId)
      model.edit('msys2Bash.bashPath', 'C:/msys64/usr/bin/bash.exe')
      model.selectTab(git.rowId)
      model.edit('gitBash.bashPath', 'C:/Git/bin/bash.exe')
      assert.equal(gitForm.project().dirty, true, 'the active tab has a draft')
      assert.equal(msysForm.project().dirty, true, 'the inactive tab keeps its own draft while switching')
      model.discard()
      assert.equal(gitForm.project().dirty, false, 'discard clears the active tab')
      assert.equal(msysForm.project().dirty, false, 'discard clears the inactive tab too')
      model.edit('gitBash.bashPath', 'C:/Git/bin/bash.exe')
      model.selectTab(msys.rowId)
      model.edit('msys2Bash.bashPath', 'C:/msys64/usr/bin/bash.exe')
      gitScope.publish({ status: 'unavailable' })
      msysScope.publish({ status: 'unavailable' })
      assert.equal(model.store.getSnapshot().activeId, undefined, 'no row is served')
      model.inject().discard()
      gitScope.publish({ status: 'ready', writable: true, revision: 2 })
      msysScope.publish({ status: 'ready', writable: true, revision: 2 })
      assert.equal(gitForm.project().dirty, false, 'an empty tab bar still reaches the Git draft')
      assert.equal(msysForm.project().dirty, false, 'an empty tab bar still reaches the MSYS2 draft')
    } finally {
      model.dispose(); gitForm.dispose(); msysForm.dispose()
    }
  })
  test('disposing the tab model stops forwarding form changes', () => {
    const git = ROWS.find((row) => row.rowId === 'win-mb-tool-git')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, git)
    const model = new RowTabsModel([{ id: git.rowId, labelKey: 'tool.title.git_bash', form }])
    try {
      let notifications = 0
      model.store.subscribe(() => { notifications += 1 })
      model.edit('gitBash.bashPath', 'C:/Git/bin/bash.exe')
      assert.ok(notifications >= 1)
      model.dispose()
      const seen = notifications
      form.edit('gitBash.bashPath', 'C:/Other/bash.exe')
      scope.publish({ revision: 2 })
      assert.equal(notifications, seen, 'a disposed tab model ignores later form changes')
    } finally { model.dispose(); form.dispose() }
  })
  await testAsync('the settings tab face forwards save and reset to the active row form', async () => {
    const git = ROWS.find((row) => row.rowId === 'win-mb-tool-git')
    const scope = fakeScope({
      revision: 4,
      value: { enableRunInBackground: true, gitBash: { sandbox: 'none' } },
      user: { gitBash: { sandbox: 'none' } },
    })
    const form = new RowConfigForm(scope, git)
    const model = new RowTabsModel([{ id: git.rowId, labelKey: 'tool.title.git_bash', form }])
    try {
      const face = model.inject()
      face.resetField('gitBash.sandbox')
      assert.equal(face.hooks.rowForm.getSnapshot().dirty, true)
      const saving = face.save()
      assert.equal(face.hooks.rowForm.getSnapshot().saving, true, 'save flips the form into saving synchronously')
      await saving
      assert.deepEqual(scope.calls, [{ ops: [{ op: 'unset', path: ['gitBash', 'sandbox'] }], revision: 4 }])
      assert.equal(face.hooks.rowForm.getSnapshot().dirty, false)
      face.edit('gitBash.timeoutMs', '12345')
      await face.save()
      assert.deepEqual(scope.calls[1].ops, [{ op: 'set', path: ['gitBash', 'timeoutMs'], value: 12345 }])
    } finally { model.dispose(); form.dispose() }
  })
  test('every knob resolves a partition-correct label (no leaf-only collision)', () => {
    for (const row of ROWS) {
      for (const knob of row.fields) {
        const leaf = knob.key.split('.').pop()
        const fullLabel = en[knob.key + '.label']
        const label = typeof fullLabel === 'string' ? fullLabel : en[leaf + '.label']
        assert.equal(typeof label, 'string', knob.key + ' has no label')
        assert.ok(label.length > 0, knob.key + ' label is empty')
      }
    }
    // The historical collision: both bashPath leaves used to resolve one key.
    assert.equal(en['msys2Bash.bashPath.label'], 'MSYS2 bash executable')
    assert.match(en['msys2Bash.bashPath.hint'], /MSYS2 UCRT64/)
    assert.equal(en['gitBash.bashPath.label'], 'Git Bash executable')
    const gitHint = en['gitBash.bashPath.hint']
    assert.match(gitHint, /Git roots inferred from PATH entries shaped like cmd\/bin/)
    assert.ok(gitHint.indexOf('Git roots inferred') < gitHint.indexOf('Program Files then Program Files (x86)'))
    assert.ok(gitHint.indexOf('Program Files then Program Files (x86)') < gitHint.indexOf("every fixed drive's Program Files"))
    assert.ok(gitHint.indexOf("every fixed drive's Program Files") < gitHint.indexOf('then every PATH entry'))
    assert.doesNotMatch(gitHint, /LocalAppData/)
    assert.match(en['wslBash.wslDistro.hint'], /FIRST distribution WSL lists/)
    assert.match(en['wslBash.wslDistro.hint'], /not necessarily the default/)
    assert.match(zh['wslBash.wslDistro.hint'], /WSL 列出的第一个/)
    assert.doesNotMatch(en['wslBash.wslDistro.hint'], /uses the WSL default distribution/)
    assert.match(en['quietNoticeMs.hint'], /Sampling interval/)
    assert.match(en['quietNoticeMs.hint'], /only a change/)
    assert.match(en['quietNoticeMs.hint'], /0 disables/)
    assert.doesNotMatch(en['quietNoticeMs.hint'], /assistant|turn|idle/i)
    assert.match(zh['quietNoticeMs.hint'], /采样间隔/)
    assert.doesNotMatch(zh['quietNoticeMs.hint'], /助手|轮次|空闲/)
    // wslPath is the wsl.exe LAUNCHER, never a bash binary.
    assert.match(en['wslBash.wslPath.label'], /wsl|launcher/i)
    assert.doesNotMatch(en['wslBash.wslPath.label'], /bash/i)
    assert.match(en['wslBash.wslPath.hint'], /wsl\.exe/)
    assert.match(zh['wslBash.wslPath.label'], /wsl|启动器/i)
    assert.doesNotMatch(zh['wslBash.wslPath.label'], /bash/i)
    // startupCommand runs per call, not once after login.
    assert.match(en['hosts.field.startupCommand.hint'], /login shell before each call/)
    assert.match(en['hosts.field.startupCommand.hint'], /kept verbatim/)
    assert.match(zh['hosts.field.startupCommand.hint'], /每次调用/)
    assert.match(zh['hosts.field.startupCommand.hint'], /原样保留/)
    assert.equal(en['hosts.clearConfirm'], 'Confirm restore')
    assert.equal(zh['hosts.clearConfirm'], '确认恢复')
    // The remote sandbox copy is its own key, not the local wording.
    assert.equal(en['sshShell.requireSandbox'], undefined)
    assert.equal(en['requireSandboxRemote.label'], 'Require the danger-full-access policy')
    assert.doesNotMatch(en['requireSandboxRemote.hint'], /Local:/)
  })

  test('the terminal row groups its own two partitions under headings, in order', () => {
    const row = ROWS.find((entry) => entry.rowId === 'win-mb-tool-terminal')
    const groups = row.fields.map((knob) => knob.group)
    assert.deepEqual([...new Set(groups)], ['session', 'output'], 'there is no duplicated backend group and no ssh session group')
    const firstOf = (group) => row.fields.find((knob) => knob.group === group).path.join('.')
    assert.equal(firstOf('session'), 'terminal.defaultShell')
    assert.equal(firstOf('output'), 'terminal.rows')
    assert.ok(row.fields.every((knob) => knob.path[0] === 'terminal'), 'every field is the terminal row\'s own')
    assert.equal(en['group.session'], 'Session')
    assert.equal(en['group.output'], 'Output and waiting')
    assert.equal(en['group.backends'], undefined, 'the removed Backend executables heading is gone')
    assert.equal(zh['group.backends'], undefined, 'and its Chinese copy is gone')
    assert.equal(en['group.ssh'], undefined, 'no SSH-session heading survives')
    assert.equal(en['sshShell.sshHost'], undefined, 'no terminal-row SSH pin strings survive')
  })

  test('the terminal row renders one heading before each group', () => {
    const terminalRow = ROWS.find((entry) => entry.rowId === 'win-mb-tool-terminal')
    const scope = fakeScope()
    const form = new RowConfigForm(scope, terminalRow)
    const state = form.project()
    const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
    const headings = flattenTree(tree).filter((node) => node.type === 'h4' && node.props?.className === 'dshwmb-group')
    assert.deepEqual(headings.map((node) => node.children[0]), ['Session', 'Output and waiting'])
    assert.ok(headings.every((node) => node.props['aria-level'] === 4), 'the group heading sits at level 4')
    form.dispose()
  })

  await testAsync('an old terminal row carrying sshShell and backend pins still projects and renders without fields', async () => {
    const terminalRow = ROWS.find((entry) => entry.rowId === 'win-mb-tool-terminal')
    const scope = fakeScope({ value: { terminal: { defaultShell: 'git_bash' }, sshShell: { sshPath: 'ssh.exe', sshHost: 'win-host.example.com', sshPort: 2222 }, gitBash: { bashPath: 'C:/old/bash.exe' } } })
    const form = new RowConfigForm(scope, terminalRow)
    try {
      const state = form.project()
      const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
      const fields = flattenTree(tree).filter((node) => node.type === 'SettingsValueField')
      assert.equal(fields.some((field) => String(field.props.id).includes('sshShell')), false, 'no SSH field is rendered')
      assert.equal(fields.some((field) => String(field.props.id).includes('gitBash')), false, 'no old backend pin field is rendered')
      const headings = flattenTree(tree).filter((node) => node.type === 'h4' && node.props?.className === 'dshwmb-group')
      assert.deepEqual(headings.map((node) => node.children[0]), ['Session', 'Output and waiting'])
    } finally { form.dispose() }
  })
  test('numeric hints state the Host-backed default exactly once', () => {
    for (const row of [...ROWS, internals.CORE_ROW]) {
      const scope = fakeScope()
      const form = new RowConfigForm(scope, row)
      const state = form.project()
      const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
      const fields = flattenTree(tree).filter((node) => node.type === 'SettingsValueField')
      for (const field of fields) {
        const hints = String(field.props.hint ?? '')
        const blankCount = (hints.match(/Blank =/g) ?? []).length
        assert.ok(blankCount <= 1, row.rowId + ' ' + field.props.id + ' repeats the default: ' + hints)
        const knob = row.fields.find((entry) => 'win-mb-' + entry.key.replace(/\./g, '-') === field.props.id)
        if (knob?.kind === 'number' && knob.defaultValue !== undefined)
          assert.equal(blankCount, 1, row.rowId + ' ' + knob.key + ' must state its default once')
      }
      form.dispose()
    }
    assert.ok((en['maxOutputBytes.hint'].match(/Blank =/g) ?? []).length === 0)
    assert.ok((zh['maxSpillBytes.hint'].match(/留空 =/g) ?? []).length === 0)
  })

  test('the required-field template has no stray space in Chinese', () => {
    assert.equal(zh['hosts.required'], '{value}为必填。')
    assert.equal(en['hosts.required'], '{value} is required.')
  })
  test('the collapsed host summary is the connection target, never alias@host; alias and default are separate tokens', () => {
    const row = (over = {}) => {
      const value = blankHostRow()
      Object.assign(value, { alias: 'prod', host: '203.0.113.10', user: 'me', keyPath: 'k' }, over)
      return value
    }
    const render = (value, extra = {}) => {
      const rows = [value]
      return flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, ...extra }))
    }
    const role = (nodes, name) => nodes.find((node) => node.props?.['data-role'] === name)
    const textOf = (node) => String(node?.children?.[0] ?? '')
    let nodes = render(row({ default: true }))
    assert.equal(textOf(role(nodes, 'target')), 'me@203.0.113.10:22')
    assert.equal(textOf(role(nodes, 'alias')), 'prod', 'the alias is its own chip')
    assert.equal(textOf(role(nodes, 'default')), 'Default', 'the default row carries the badge')
    assert.doesNotMatch(textOf(role(nodes, 'target')), /prod@/, 'alias must never read as the login user')
    // Explicit port wins over 22.
    nodes = render(row({ port: '2222' }))
    assert.equal(textOf(role(nodes, 'target')), 'me@203.0.113.10:2222')
    assert.equal(role(nodes, 'default'), undefined, 'a non-default row has no badge')
    // Blank user: host:port.
    nodes = render(row({ user: '' }))
    assert.equal(textOf(role(nodes, 'target')), '203.0.113.10:22')
    // Blank host: fall back to the alias.
    nodes = render(row({ host: '', port: '' }))
    assert.equal(textOf(role(nodes, 'target')), 'prod')
    assert.equal(textOf(role(nodes, 'alias')), 'prod')
    // Both blank: the untitled token (forced collapsed so the summary renders).
    const empty = blankHostRow()
    nodes = render(empty, { expandedRows: { [empty.__rowId]: false } })
    assert.equal(textOf(role(nodes, 'target')), en['hosts.untitled'])
    assert.equal(textOf(role(nodes, 'alias')), en['hosts.untitled'])
  })
  test('the host table explains the flow, and every field carries a short hint', () => {
    const stored = [{ alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' }]
    const knob = { key: 'sshShell.hosts', rows: hostRowsFrom(stored), rowErrors: hostRowErrors(hostRowsFrom(stored)), overridden: true }
    const tree = HostsEditor({ knob, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, expandedRows: { [knob.rows[0].__rowId]: true } })
    const nodes = flattenTree(tree)
    const visible = flattenVisible(tree)
    const text = nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /Changes stay in this form until you choose Save/, 'the staged-edit guidance is shown')
    assert.match(text, /Test connection uses the values shown here, including unsaved edits/)
    for (const field of HOST_FIELDS) {
      const hint = en['hosts.field.' + field.leaf + '.hint']
      assert.equal(typeof hint, 'string', field.leaf + ' has a hint')
      assert.ok(hint.length > 0 && hint.length < 200, field.leaf + ' hint stays short')
    }
    const core = HOST_FIELDS.filter((field) => field.advanced !== true)
    const hints = visible.filter((node) => node.props?.className === 'dshwmb-host-hint')
    assert.equal(hints.length, core.length, 'the visible fields render their hints')
    for (const hint of hints) assert.equal(hint.props.title, hint.children[0], 'the full hint is in the title attribute')
    assert.equal(visible.some((node) => node.props?.['data-field'] === 'passphraseEnv'), false, 'advanced fields are collapsed by default')
    assert.equal(nodes.some((node) => node.props?.['data-field'] === 'passphraseEnv'), true, 'the advanced fold stays mounted under hidden')
    assert.doesNotMatch(en['hosts.hint'], /\{ alias/, 'the registry hint is prose, not a schema dump')
    assert.match(en['hosts.flow'], /environment variable/, 'the passphrase warning is explicit')
    assert.match(zh['hosts.flow'], /环境变量名/)
  })

  test('the hosts card is a two-column form with full-width flags and collapsed advanced fields', () => {
    const source = readFileSync(join(lib, 'client.js'), 'utf8')
    assert.match(source, /\.dshwmb-host-grid\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/, 'the card is two columns')
    assert.match(source, /\.dshwmb-host-flag\{[^}]*grid-column:1\/-1/, 'flags span both columns')
    assert.match(source, /\.dshwmb-host-flag\{[^}]*display:flex/, 'a flag keeps its label on one line')
    assert.match(source, /@media \(max-width:560px\)\{\.dshwmb-host-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/, 'one column on a narrow page')
    const row = () => {
      const value = blankHostRow()
      Object.assign(value, { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' })
      return value
    }
    const stateful = makeStatefulHostClient()
    const host = row()
    const props = { knob: { key: 'sshShell.hosts', rows: [host], rowErrors: hostRowErrors([host]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }
    stateful.begin(() => stateful.internals.HostsEditor(props))
    let nodes = flattenTree(stateful.mount())
    assert.equal(nodes.some((node) => node.props?.className === 'dshwmb-host-grid'), false, 'a named row starts collapsed')
    nodes.find((node) => node.props?.['data-action'] === 'toggle').props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.ok(nodes.some((node) => node.props?.className === 'dshwmb-host-grid'), 'expanding the row shows the grid')
    const advancedButton = nodes.find((node) => node.props?.['data-action'] === 'advanced')
    assert.equal(advancedButton.props['aria-expanded'], false, 'advanced is collapsed by default')
    const collapsedBody = nodes.find((node) => node.props?.id === advancedButton.props['aria-controls'])
    assert.equal(collapsedBody.props.hidden, true, 'advanced fields stay mounted but hidden')
    assert.ok(nodes.some((node) => node.props?.['data-field'] === 'passphraseEnv'), 'the hidden body renders the advanced controls')
    assert.equal(flattenVisible(stateful.mount()).filter((node) => node.props?.className === 'dshwmb-host-flag').length, 1, 'the default radio flag is visible')
    advancedButton.props.onClick()
    nodes = flattenTree(stateful.mount())
    const openedButton = nodes.find((node) => node.props?.['data-action'] === 'advanced')
    assert.equal(openedButton.props['aria-expanded'], true, 'the toggle expands')
    assert.equal(nodes.find((node) => node.props?.id === openedButton.props['aria-controls']).props.hidden, false, 'the fold body is revealed')
    assert.ok(nodes.some((node) => node.props?.['data-field'] === 'passphraseEnv'), 'advanced fields appear')
    assert.equal(flattenVisible(stateful.mount()).filter((node) => node.props?.className === 'dshwmb-host-flag').length, 2, 'both flags are full-width rows')
    const classOrder = nodes.map((node) => node.props?.className)
    assert.ok(classOrder.indexOf('dshwmb-host-grid') < classOrder.indexOf('dshwmb-host-fold'), 'advanced settings follow the main fields')
    assert.ok(classOrder.indexOf('dshwmb-host-fold') < classOrder.indexOf('dshwmb-host-editor-actions'), 'the cancel footer sits after the fold')
    const hint = nodes.find((node) => node.props?.className === 'dshwmb-host-hint')
    assert.equal(hint.props.title, hint.children[0], 'the hint carries its full text in title')
    // A hidden advanced field with an error forces the section open.
    const broken = row()
    broken.approvalTimeoutMs = '999'
    const brokenState = makeStatefulHostClient()
    const brokenProps = { knob: { key: 'sshShell.hosts', rows: [broken], rowErrors: hostRowErrors([broken]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, expandedRows: { [broken.__rowId]: true } }
    brokenState.begin(() => brokenState.internals.HostsEditor(brokenProps))
    const errorNodes = flattenTree(brokenState.mount())
    const brokenButton = errorNodes.find((node) => node.props?.['data-action'] === 'advanced')
    assert.equal(brokenButton.props['aria-expanded'], true, 'an error auto-expands the advanced section')
    assert.equal(errorNodes.find((node) => node.props?.id === brokenButton.props['aria-controls']).props.hidden, false, 'the error-revealed body is visible')
    assert.ok(errorNodes.some((node) => node.props?.['data-field'] === 'approvalTimeoutMs'), 'the invalid advanced field is visible')
    assert.ok(errorNodes.some((node) => node.props?.className === 'dshwmb-host-error'), 'its inline error line is visible')
  })
  test('hosts keep shell-snippet and description whitespace verbatim across the stage round trip', () => {
    const complete = () => {
      const value = blankHostRow()
      Object.assign(value, { alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' })
      return value
    }
    const roundTrip = (value) => {
      const draft = internals.hostDraftFrom([value])
      return internals.hostRowsFrom(draft)[0]
    }
    const row = complete()
    row.startupCommand = 'cd /a b'
    row.shellTemplate = `bash -lc 'x y'`
    row.description = 'a b c'
    let object = internals.hostObjectFromRow(row)
    assert.equal(object.startupCommand, 'cd /a b', 'an internal space survives staging')
    assert.equal(object.shellTemplate, `bash -lc 'x y'`)
    assert.equal(object.description, 'a b c', 'three words stay three words')
    let rebuilt = roundTrip(row)
    assert.equal(rebuilt.startupCommand, 'cd /a b', 'a stage + rerender does not collapse the value')
    // A trailing space survives the round trip; the next keystroke appends to it.
    rebuilt.startupCommand = 'cd '
    rebuilt = roundTrip(rebuilt)
    assert.equal(rebuilt.startupCommand, 'cd ', 'the last character is not trimmed while typing')
    rebuilt.startupCommand += 'x'
    assert.equal(rebuilt.startupCommand, 'cd x', 'the next character lands after the space')
    // Whitespace-only values still clear the field.
    const blanks = complete()
    blanks.startupCommand = '  '
    blanks.shellTemplate = '\n\t'
    blanks.description = '   '
    object = internals.hostObjectFromRow(blanks)
    assert.equal('startupCommand' in object, false)
    assert.equal('shellTemplate' in object, false)
    assert.equal('description' in object, false)
    // Identifier leaves are still trimmed, and validation reads the trimmed form.
    const padded = blankHostRow()
    Object.assign(padded, { alias: ' prod ', host: ' h.example ', user: ' u ', keyPath: ' k ' })
    object = internals.hostObjectFromRow(padded)
    assert.equal(object.alias, 'prod')
    assert.equal(object.host, 'h.example')
    assert.equal(internals.hostRowErrors([padded])[0].alias, undefined, 'validation sees the trimmed alias')
    // Blank template is absent (the Host substitutes its default); a set one is verbatim.
    const blankTemplate = complete()
    assert.equal('shellTemplate' in internals.hostObjectFromRow(blankTemplate), false)
    const pinned = complete()
    pinned.shellTemplate = `bash -lc 'x y'`
    assert.equal(internals.hostObjectFromRow(pinned).shellTemplate, `bash -lc 'x y'`)
    // Both snippets are code textareas; the template shows the real default placeholder.
    const multi = complete()
    multi.startupCommand = 'line one\nline two\nline three'
    const nodes = flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows: [multi], rowErrors: hostRowErrors([multi]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, expandedRows: { [multi.__rowId]: true }, advancedRows: { [multi.__rowId]: true } }))
    const control = (leaf) => nodes.find((node) => node.props?.['data-field'] === leaf)
    assert.equal(control('startupCommand').type, 'textarea', 'startupCommand is a textarea')
    assert.equal(control('shellTemplate').type, 'textarea', 'shellTemplate is a textarea')
    assert.equal(control('description').type, 'textarea')
    assert.equal(control('startupCommand').props.rows, 3, 'the snippet grows with its lines')
    assert.equal(control('startupCommand').props.spellCheck, false)
    assert.match(control('startupCommand').props.className, /dshwmb-host-code/)
    assert.match(control('shellTemplate').props.placeholder, /run directly|直接执行/, 'the blank box explains passthrough')
    assert.match(control('shellTemplate').props.placeholder, /explicit wrapper|显式包装/)
    assert.doesNotMatch(control('shellTemplate').props.placeholder, /^bash -c 'eval/, 'the bare default is no longer presented as the default')
    assert.match(en['hosts.field.startupCommand.hint'], /spaces\/newlines kept verbatim/)
    assert.match(zh['hosts.field.startupCommand.hint'], /原样保留/)
    assert.match(en['hosts.field.shellTemplate.hint'], /directly in the login shell/)
    assert.match(en['hosts.field.shellTemplate.hint'], /base64/)
    assert.match(en['hosts.field.shellTemplate.hint'], /cmd: &&, cd \/d/)
  })
  test('the ssh page puts the host table first, then the remote-only sandbox knob', () => {
    const row = ROWS.find((entry) => entry.rowId === 'win-mb-tool-ssh')
    const keys = row.fields.map((knob) => knob.key)
    assert.equal(keys[0], 'sshShell.hosts', 'the registry is the primary setting')
    assert.equal(keys[1], 'sshShell.requireSandbox', 'the only sandbox knob follows it')
    assert.equal(keys.some((key) => key === 'sshShell.sandbox' || key === 'sshShell.probeTimeoutMs' || key === 'sshShell.sandboxNotice'), false)
    assert.equal(en['requireSandboxRemote.label'], 'Require the danger-full-access policy')
    assert.doesNotMatch(en['requireSandboxRemote.hint'], /^Local:/)
  })
  test('the hosts card renders one row card per host: a summary row expanding in place, no JSON text, no navigation', () => {
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const stored = [{ alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k', default: true }]
    const scope = fakeScope({ value: { sshShell: { hosts: stored } }, user: { sshShell: { hosts: stored } } })
    const form = new RowConfigForm(scope, sshRow)
    const state = form.project()
    const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
    const editor = flattenTree(tree).find((node) => node.type === HostsEditor)
    assert.ok(editor !== undefined, 'the ssh page renders the table, not a text box')
    assert.equal(editor.props.knob.kind, 'hosts')
    const rowId = editor.props.knob.rows[0].__rowId
    const nodes = flattenTree(HostsEditor({ ...editor.props, expandedRows: { [rowId]: true }, advancedRows: { [rowId]: true } }))
    assert.equal(nodes.filter((node) => node.type === 'fieldset').length, 0, 'no full-page fieldset per host')
    const cards = nodes.filter((node) => node.type === 'li' && String(node.props?.className).includes('dshwmb-host-card'))
    assert.equal(cards.length, 1, 'one row card per host')
    assert.equal(cards[0].props['data-row-id'], rowId)
    assert.equal(nodes.filter((node) => node.props?.['data-role'] === 'alias').length, 1, 'the alias is its own chip')
    assert.equal(nodes.filter((node) => node.type === 'input' && node.props.type === 'radio').length, 1, 'one default radio')
    assert.equal(nodes.filter((node) => node.type === 'input' && node.props.type === 'checkbox').length, 1, 'acceptNewHostKeys is a checkbox')
    assert.equal(nodes.filter((node) => node.type === 'select').length, 1, 'approval is a select')
    const labels = new Set(nodes.filter((node) => node.type === 'label').map((node) => node.props.htmlFor))
    for (const control of nodes.filter((node) => node.type === 'input' || node.type === 'select' || node.type === 'textarea'))
      assert.ok(labels.has(control.props.id), 'every control is labelled: ' + control.props.id)
    assert.equal(nodes.some((node) => node.type === 'a'), false, 'no navigation')
    const text = nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.doesNotMatch(text, /"alias"\s*:/, 'no JSON is visible')
    assert.doesNotMatch(text, /Host 1/, 'the numbered fieldset legend is gone')
    assert.doesNotMatch(text, /\{value\}/, 'no dictionary placeholder is rendered literally')
    form.dispose()
  })

  test('the hosts table adds and removes rows, staging the array each time', () => {
    const staged = []
    const stateful = makeStatefulHostClient()
    const rows = [blankHostRow(), blankHostRow()]
    for (const [i, row] of rows.entries()) { row.alias = 'host' + i; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k' }
    const knob = { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }
    const props = { knob, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => staged.push(value), resetField: () => {} }
    stateful.begin(() => stateful.internals.HostsEditor(props))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'add').props.onClick()
    assert.equal(staged.at(-1).length, 3, 'add appends one host')
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'remove' && node.props?.['data-row'] === 0).props.onClick()
    nodes = flattenTree(stateful.mount())
    const confirm = nodes.find((node) => node.props?.['data-action'] === 'confirm-remove')
    assert.ok(confirm !== undefined, 'the confirmation action is rendered')
    confirm.props.onClick()
    assert.equal(staged.at(-1).length, 1, 'confirming remove drops the row it belongs to (2 rows -> 1)')
  })

  test('each host row carries a Test connection button, disabled until the row is valid', () => {
    const complete = blankHostRow()
    complete.alias = 'prod'; complete.host = 'h.example'; complete.user = 'u'; complete.keyPath = 'k'
    const makeProps = (rows, disabled = false) => ({
      knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) },
      disabled,
      t: (key) => en[key] ?? key,
      edit: () => {},
      resetField: () => {},
    })
    const enabled = flattenTree(HostsEditor(makeProps([complete]))).find((node) => node.props?.['data-action'] === 'test')
    assert.ok(enabled !== undefined, 'a complete row can be tested')
    assert.equal(enabled.props['data-row'], 0)
    assert.equal(enabled.props.disabled, false)
    const invalid = flattenTree(HostsEditor(makeProps([blankHostRow()]))).find((node) => node.props?.['data-action'] === 'test')
    assert.equal(invalid.props.disabled, true, 'a row with highlighted fields cannot be tested')
    assert.match(invalid.props.title, /highlighted fields/)
    const disabled = flattenTree(HostsEditor(makeProps([complete], true))).find((node) => node.props?.['data-action'] === 'test')
    assert.equal(disabled.props.disabled, true, 'a read-only row cannot be tested')
    const labels = flattenTree(HostsEditor(makeProps([complete]))).filter((node) => node.text === 'Test connection')
    assert.equal(labels.length, 1, 'the button is labelled from the dictionary')
  })

  await testAsync('the hosts test request sends the staged row and reads both envelopes', async () => {
    const requests = []
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    const fakeFetch = (body, status = 200, ok = true) => async (url, options) => {
      requests.push({ url, options })
      return { status, ok, json: async () => body }
    }
    const success = await testHostConnection(row, fakeFetch({ ok: true, value: { fingerprint: 'SHA256:abc', warning: 'host key was learned, not matched' } }))
    assert.deepEqual(success, { ok: true, fingerprint: 'SHA256:abc', warning: 'host key was learned, not matched' })
    assert.equal(requests[0].url, '/win-mb-ssh/hosts.test')
    assert.equal(requests[0].options.method, 'POST')
    assert.deepEqual(JSON.parse(requests[0].options.body), { host: hostObjectFromRow(row) }, 'the staged host object is the payload')
    assert.equal(Object.hasOwn(JSON.parse(requests[0].options.body).host, '__rowId'), false, 'the editor id never leaves the page')
    const withoutFingerprint = await testHostConnection(row, fakeFetch({ ok: true, value: {} }))
    assert.deepEqual(withoutFingerprint, { ok: true, fingerprint: undefined, warning: undefined })
    const failed = await testHostConnection(row, fakeFetch({ ok: false, error: { code: 'hosts/test-failed', phase: 'auth', message: 'ssh-shell: authentication failed for "prod (u@h.example:22)"' } }))
    assert.equal(failed.ok, false)
    assert.match(failed.message, /authentication failed for "prod \(u@h\.example:22\)"/)
    const rejected = await testHostConnection(row, fakeFetch({ ok: false, error: { message: 'unauthorized' } }, 401, false))
    assert.deepEqual(rejected, { ok: false, message: 'unauthorized' }, 'an HTTP refusal surfaces its message')
    const opaque = await testHostConnection(row, fakeFetch({}, 500, false))
    assert.deepEqual(opaque, { ok: false, message: 'HTTP 500' }, 'a non-JSON refusal still names its status')
    const missingRoute = await testHostConnection(row, fakeFetch({}, 404, false))
    assert.match(missingRoute.message, /is the ssh row enabled/, 'a 404 names the ssh row, not the terminal row')
    assert.doesNotMatch(missingRoute.message, /terminal row disabled/)
    const spaFallback = await testHostConnection(row, async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('<!doctype html>') } }))
    assert.match(spaFallback.message, /is the ssh row enabled/, 'a 200 SPA fallback gets the same missing-route message')
  })
  test('required warnings and row labels use the same placeholder the helper fills', () => {
    const rows = [blankHostRow()]
    const nodes = flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }))
    const warnings = nodes.filter((node) => node.type === 'span' && node.props?.className === 'dshwmb-host-error').map((node) => node.children[0])
    assert.ok(warnings.includes('Alias is required.'), 'the required sentence names the field')
    assert.equal(warnings.some((text) => text.includes('{value}')), false, 'no placeholder leaks')
    for (const dictionary of [en, zh]) {
      assert.match(dictionary['hosts.row'], /\{value\}/)
      assert.match(dictionary['hosts.required'], /\{value\}/)
      assert.doesNotMatch(dictionary['hosts.row'], /\{index\}/)
      assert.doesNotMatch(dictionary['hosts.required'], /\{field\}/)
    }
  })
  test('the hosts table has no Save of its own: the SettingsForm footer is the single save entry', () => {
    const complete = blankHostRow()
    complete.alias = 'prod'; complete.host = 'h.example'; complete.user = 'u'; complete.keyPath = 'k'
    const nodes = flattenTree(HostsEditor({ ...expandRows([complete]), knob: { key: 'sshShell.hosts', rows: [complete], rowErrors: hostRowErrors([complete]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, save: () => assert.fail('the table must not own the save action') }))
    assert.equal(nodes.find((node) => node.props?.['data-action'] === 'save'), undefined, 'the table carries no Save action')
    assert.equal(nodes.filter((node) => node.props?.variant === 'primary').length, 0, 'no field control claims the page primary')
  })

  test('Add host is disabled while any row is invalid and re-enables when every row is valid', () => {
    const propsFor = (rows) => ({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} })
    const addOf = (rows) => flattenTree(HostsEditor(propsFor(rows))).find((node) => node.props?.['data-action'] === 'add')
    const invalid = addOf([blankHostRow()])
    assert.equal(invalid.props.disabled, true, 'a blank row blocks adding')
    assert.match(invalid.props.title, /highlighted fields/)
    const complete = blankHostRow()
    complete.alias = 'prod'; complete.host = 'h.example'; complete.user = 'u'; complete.keyPath = 'k'
    assert.equal(addOf([complete]).props.disabled, false, 'a valid table can add')
    assert.equal(addOf([complete]).props.variant, 'outline', 'Add host is the outlined secondary action')
    const addButton = addOf([complete])
    assert.equal(addButton.props.size, 'md', 'Add host is a full-size press target')
    assert.ok(addButton.props.icon !== undefined && addButton.props.icon !== null, 'Add host carries the plus icon')
    assert.equal(addButton.props.className, 'dshwmb-host-add')
    assert.equal(addOf([complete, blankHostRow()]).props.disabled, true, 'one invalid row among valid ones still blocks adding')
  })

  await testAsync('a save in flight locks the host table and keeps the staged draft', async () => {
    const { ROWS, RowConfigForm, RowConfigCard } = internals
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const scope = fakeScope()
    let release
    scope.mutate = () => new Promise((resolve) => { release = resolve })
    const form = new RowConfigForm(scope, sshRow)
    const complete = { alias: 'prod', host: 'h.example', port: '', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '', connectTimeoutMs: '', approval: 'session', acceptNewHostKeys: false, default: false, description: '' }
    form.edit('sshShell.hosts', hostObjectsFrom([complete]))
    const pending = form.save()
    const state = form.project()
    assert.equal(state.saving, true, 'the save is crossing the wire')
    const tree = RowConfigCard({ view: 'page', t: (key) => en[key] ?? key, useRowForm: (select) => select(state), edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} })
    const nodes = flattenTree(tree)
    // The page hands the whole table down locked: the editor is a component, so the
    // card's element is inspected rather than the controls inside a render the stub
    // createElement never performs (the next test renders it with disabled: true).
    const hosts = nodes.find((node) => node.type === HostsEditor)
    assert.ok(hosts !== undefined, 'the page still renders the host table while saving')
    assert.equal(hosts.props.disabled, true, 'the table is locked while the write is in flight')
    for (const field of nodes.filter((node) => node.type === 'SettingsValueField'))
      assert.equal(field.props.disabled, true, 'every sibling field is locked too')
    // The draft the user typed is still staged: a save in flight may not erase it.
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.rows[0].alias, 'prod', 'the staged draft survives the write in flight')
    assert.equal(form.project().dirty, true, 'the form still says there is work to save')
    release(true)
    await pending
    assert.equal(form.project().dirty, false, 'an accepted save clears the draft')
    form.dispose()
  })

  test('a disabled host table disables every control it renders', () => {
    const row = { ...blankHostRow(), alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' }
    const rows = [row]
    const nodes = flattenTree(HostsEditor({ ...expandRows(rows), advancedRows: { [row.__rowId]: true }, knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: true, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, save: () => {} }))
    const controls = nodes.filter((node) => node.type === 'input' || node.type === 'select' || node.type === 'textarea')
    assert.ok(controls.length > 0, 'the open row renders its controls')
    assert.ok(controls.every((node) => node.props.disabled === true), 'a locked table locks every input, select and textarea')
    for (const name of ['add', 'advanced', 'test', 'remove', 'cancel-edit'])
      assert.equal(nodes.find((node) => node.props?.['data-action'] === name)?.props.disabled, true, name + ' is disabled with the table')
    const closedNodes = flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: true, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }))
    assert.equal(closedNodes.find((node) => node.props?.['data-action'] === 'toggle').props.disabled, true, 'Edit is disabled with the table')
    assert.equal(nodes.find((node) => node.props?.['data-action'] === 'save'), undefined, 'the table has no Save of its own')
  })

  test('host controls expose their hint and inline error through aria', () => {
    const rows = [blankHostRow()]
    const nodes = flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, advancedRows: { [rows[0].__rowId]: true } }))
    const alias = nodes.find((node) => node.type === 'input' && node.props?.['data-field'] === 'alias')
    assert.equal(alias.props['aria-invalid'], true, 'a required field says it is invalid')
    const hintId = alias.props.id + '-hint'
    const errorId = alias.props.id + '-error'
    const described = alias.props['aria-describedby'].split(' ')
    assert.ok(described.includes(hintId), 'the description names the hint')
    assert.ok(described.includes(errorId), 'the description names the inline error')
    assert.ok(nodes.some((node) => node.props?.id === hintId), 'the hint is addressable')
    const error = nodes.find((node) => node.props?.id === errorId)
    assert.equal(error.props.role, undefined, 'a per-field warning is not a live alert')
    assert.equal(error.children[0], 'Alias is required.')
    // Every control either points at ids that exist, or claims no description at all.
    for (const control of nodes.filter((node) => node.type === 'input' || node.type === 'select' || node.type === 'textarea')) {
      if (control.props['aria-invalid'] === true)
        assert.ok(control.props['aria-describedby'].includes(control.props.id + '-error'), 'an invalid control names its error')
      if (control.props['aria-describedby'] !== undefined)
        for (const id of control.props['aria-describedby'].split(' '))
          assert.ok(nodes.some((node) => node.props?.id === id), 'every described id exists: ' + id)
    }
    const select = nodes.find((node) => node.type === 'select')
    assert.ok(select.props['aria-describedby'].includes(select.props.id + '-hint'), 'the select is described by its hint')
    const area = nodes.find((node) => node.type === 'textarea')
    assert.ok(area.props['aria-describedby'].includes(area.props.id + '-hint'), 'the textarea is described by its hint')
    const port = nodes.find((node) => node.type === 'input' && node.props?.['data-field'] === 'port')
    assert.equal(port.props['aria-invalid'], undefined, 'a valid field does not claim to be invalid')
    assert.equal(port.props['aria-describedby'].includes(port.props.id + '-error'), false, 'a valid field names no error')
  })

  /** A client instance whose React stub stores state, so transitions are observable. */
  function makeStatefulHostClient() {
    const hooks = []
    const refs = []
    let cursor = 0
    let refCursor = 0
    let renderFn
    const statefulReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(initial) {
        const at = cursor
        cursor += 1
        if (at >= hooks.length) hooks[at] = initial
        return [hooks[at], (value) => { hooks[at] = typeof value === 'function' ? value(hooks[at]) : value }]
      },
      useRef(initial) {
        const at = refCursor
        refCursor += 1
        if (at >= refs.length) refs[at] = { current: initial }
        return refs[at]
      },
    }
    let captured
    const previousHook = globalThis.__dshWinMbClientTest__
    globalThis.__dshWinMbClientTest__ = (value) => { captured = value }
    try {
      registrations[0].factory((id) => {
        if (id === 'react') return statefulReact
        if (id === '@deepseek-ai/dsh-client-ui-primitives')
          return { SettingsForm: 'SettingsForm', SettingsValueField: 'SettingsValueField', Checkbox: 'Checkbox', SegmentedControl: 'SegmentedControl', Button: 'Button', StateDot: 'StateDot', DisclosureRow: 'DisclosureRow', TextShimmer: 'TextShimmer', IconApiOutlineRegular: 'IconApiOutlineRegular', IconInspectOutlineRegular: 'IconInspectOutlineRegular', TerminalBlock: 'TerminalBlock' }
        throw new Error(`unexpected client require: "${id}"`)
      })
    }
    finally {
      globalThis.__dshWinMbClientTest__ = previousHook
    }
    return { begin: (render) => { renderFn = render; hooks.length = 0; refs.length = 0; cursor = 0; refCursor = 0 }, mount: () => { cursor = 0; refCursor = 0; return renderFn() }, internals: captured }
  }

  await testAsync('a learned host key warning is shown with the success line', async () => {
    const stateful = makeStatefulHostClient()
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    const props = () => ({ knob: { key: 'sshShell.hosts', rows: [row], rowErrors: hostRowErrors([row]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, save: () => {}, testHost: async () => ({ ok: true, fingerprint: 'SHA256:w', warning: 'the host key was learned, not matched' }) })
    stateful.begin(() => stateful.internals.HostsEditor(props()))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'toggle').props.onClick()
    flattenTree(stateful.mount()).find((node) => node.props?.['data-action'] === 'test').props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    const text = flattenTree(stateful.mount()).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /Connection OK \(fingerprint SHA256:w\)/)
    assert.match(text, /Host key note: the host key was learned, not matched/)
  })

  await testAsync('a test answer that arrives after an edit is discarded (generation guard)', async () => {
    const stateful = makeStatefulHostClient()
    let resolveProbe
    const pending = new Promise((resolve) => { resolveProbe = resolve })
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    const props = () => ({ knob: { key: 'sshShell.hosts', rows: [row], rowErrors: hostRowErrors([row]) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, save: () => {}, testHost: () => pending })
    stateful.begin(() => stateful.internals.HostsEditor(props()))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'toggle').props.onClick()
    flattenTree(stateful.mount()).find((node) => node.props?.['data-action'] === 'test').props.onClick()
    // The user edits the row while the probe is still in flight.
    flattenTree(stateful.mount()).find((node) => node.props?.['data-row'] === 0 && node.props?.['data-field'] === 'alias').props.onChange({ target: { value: 'prod2' } })
    resolveProbe({ ok: true, fingerprint: 'SHA256:late' })
    await Promise.resolve()
    await Promise.resolve()
    nodes = flattenTree(stateful.mount())
    const text = nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.doesNotMatch(text, /SHA256:late|Connection OK/, 'a late answer never repopulates an edited row')
    assert.equal(nodes.some((node) => node.props?.role === 'status'), false)
  })

  await testAsync('Reset invalidates an in-flight test; a late answer never repopulates the row', async () => {
    const stateful = makeStatefulHostClient()
    let resolveProbe
    const pending = new Promise((resolve) => { resolveProbe = resolve })
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    const resets = []
    const props = () => ({ knob: { key: 'sshShell.hosts', rows: [row], rowErrors: hostRowErrors([row]), overridden: true }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: (key) => resets.push(key), save: () => {}, testHost: () => pending })
    stateful.begin(() => stateful.internals.HostsEditor(props()))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'toggle').props.onClick()
    flattenTree(stateful.mount()).find((node) => node.props?.['data-action'] === 'test').props.onClick()
    const clearButton = flattenTree(stateful.mount()).find((node) => node.type === 'Button' && String(node.children?.[0] ?? '').includes('Restore default hosts'))
    assert.ok(clearButton !== undefined, 'the host head carries the renamed clear action')
    clearButton.props.onClick()
    assert.deepEqual(resets, [], 'the first click only arms the confirmation')
    const confirmButton = flattenTree(stateful.mount()).find((node) => node.type === 'Button' && String(node.children?.[0] ?? '').includes('Confirm restore'))
    assert.ok(confirmButton !== undefined, 'the confirmation action is rendered')
    confirmButton.props.onClick()
    assert.deepEqual(resets, ['sshShell.hosts'], 'the second click clears the staged registry')
    resolveProbe({ ok: true, fingerprint: 'SHA256:stale' })
    await Promise.resolve()
    await Promise.resolve()
    const text = flattenTree(stateful.mount()).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.doesNotMatch(text, /SHA256:stale|Connection OK/, 'a probe started before Reset cannot report into the reset table')
  })
  test('an unknown validation code falls back to a generic sentence, never a placeholder', () => {
    const rows = [blankHostRow()]
    const nodes = flattenTree(HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: [{ alias: 'someFutureCode' }] }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }))
    const warnings = nodes.filter((node) => node.type === 'span' && node.props?.className === 'dshwmb-host-error').map((node) => node.children[0])
    assert.ok(warnings.includes('This field is invalid.'))
    assert.equal(warnings.some((text) => text.includes('{value}')), false)
  })
  test('Edit opens a named row in place; a blank row starts open without an Edit button', () => {
    const statefulHost = makeStatefulHostClient()
    const propsFor = (rows) => ({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {}, save: () => {} })
    const toggleOf = (nodes) => nodes.find((node) => node.props?.['data-action'] === 'toggle')
    const openCardOf = (nodes) => nodes.find((node) => node.type === 'li' && node.props?.['data-editing'] === 'true')
    const named = blankHostRow()
    named.alias = 'prod'; named.host = 'h.example'; named.user = 'u'; named.keyPath = 'k'
    statefulHost.begin(() => statefulHost.internals.HostsEditor(propsFor([named])))
    let nodes = flattenTree(statefulHost.mount())
    assert.equal(toggleOf(nodes).props['aria-expanded'], false, 'a named row starts collapsed')
    assert.equal(toggleOf(nodes).props.variant, 'outline', 'Edit is the outlined secondary row action')
    const controls = toggleOf(nodes).props['aria-controls']
    assert.equal(nodes.filter((node) => node.type === 'input').length, 0, 'a collapsed row renders no fields')
    assert.match(nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' '), /u@h\.example:22/, 'the collapsed header summarises the connection target')
    assert.equal(nodes.find((node) => node.props?.['data-role'] === 'alias').children[0], 'prod', 'the alias is a separate chip')
    toggleOf(nodes).props.onClick()
    nodes = flattenTree(statefulHost.mount())
    assert.equal(toggleOf(nodes), undefined, 'the open row has no Edit button')
    assert.equal(openCardOf(nodes).props['data-row'], 0, 'the row is open in place')
    assert.ok(nodes.some((node) => node.props?.id === controls), 'Edit points at the editor it opens')
    assert.ok(nodes.some((node) => node.type === 'input'), 'opening shows the fields')
    // An invalid named row stays collapsed but still reports its problem count.
    const broken = blankHostRow()
    broken.alias = 'prod'; broken.host = 'h.example'; broken.user = 'u'
    statefulHost.begin(() => statefulHost.internals.HostsEditor(propsFor([broken])))
    nodes = flattenTree(statefulHost.mount())
    assert.equal(toggleOf(nodes).props['aria-expanded'], false)
    assert.match(nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' '), /1 problems/, 'the collapsed header keeps the validation count')
    // A blank/new row is open from the start.
    statefulHost.begin(() => statefulHost.internals.HostsEditor(propsFor([blankHostRow()])))
    nodes = flattenTree(statefulHost.mount())
    assert.equal(toggleOf(nodes), undefined, 'a blank row starts open and offers no Edit button')
    assert.equal(openCardOf(nodes).props['data-row'], 0)
    assert.ok(nodes.some((node) => node.type === 'input'))
  })
  test('the approval timeout is a numeric hosts field with blank/custom/range rules', () => {
    const field = HOST_FIELDS.find((entry) => entry.leaf === 'approvalTimeoutMs')
    assert.ok(field !== undefined, 'the field is in the hosts table')
    assert.equal(field.numeric, true)
    const row = blankHostRow()
    row.alias = 'prod'; row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k'
    assert.equal(Object.hasOwn(hostObjectFromRow(row), 'approvalTimeoutMs'), false, 'blank is omitted (the Host defaults it)')
    row.approvalTimeoutMs = '5000'
    assert.equal(hostObjectFromRow(row).approvalTimeoutMs, 5000, 'a number is staged as a number')
    row.approvalTimeoutMs = '0'
    assert.equal(hostRowErrors([row])[0].approvalTimeoutMs, undefined, '0 is valid (wait forever)')
    row.approvalTimeoutMs = '3600000'
    assert.equal(hostRowErrors([row])[0].approvalTimeoutMs, undefined, 'the upper bound is inclusive')
    for (const bad of ['999', '3600001', '1.5', 'x']) {
      const invalid = { ...row, approvalTimeoutMs: bad }
      assert.equal(hostRowErrors([invalid])[0].approvalTimeoutMs, 'approvalTimeoutRange', 'refused: ' + bad)
    }
    assert.equal(en['hosts.field.approvalTimeoutMs'], 'Approval timeout (ms)')
    assert.equal(zh['hosts.field.approvalTimeoutMs'], '审批超时（毫秒）')
    assert.match(en['hosts.approvalTimeoutInvalid'], /120000/)
  })
  test('the default radio is EXCLUSIVE: marking a row clears every other row', () => {
    const staged = []
    const rows = [blankHostRow(), blankHostRow()]
    rows[0].alias = 'one'; rows[1].alias = 'two'; rows[0].default = true
    const base = { knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => staged.push(value), resetField: () => {} }
    const first = flattenTree(HostsEditor({ ...base, expandedRows: { [rows[0].__rowId]: true } })).filter((node) => node.type === 'input' && node.props.type === 'radio')
    assert.equal(first.length, 1, 'only the open row renders its fields')
    assert.equal(first[0].props.checked, true)
    first[0].props.onChange()
    assert.deepEqual(staged.at(-1).map((host) => host.default === true), [true, false])
    const second = flattenTree(HostsEditor({ ...base, expandedRows: { [rows[1].__rowId]: true } })).filter((node) => node.type === 'input' && node.props.type === 'radio')
    assert.equal(second.length, 1, 'the other row opens on its own')
    assert.equal(second[0].props.checked, false, 'a non-default row is unchecked')
    second[0].props.onChange()
    assert.deepEqual(staged.at(-1).map((host) => host.default === true), [false, true], 'exactly one default')
    assert.equal(staged.at(-1)[1].alias, 'two')
  })

  test('only one host is opened for editing at a time', () => {
    const stateful = makeStatefulHostClient()
    const rows = [blankHostRow(), blankHostRow()]
    rows[0].alias = 'one'; rows[1].alias = 'two'
    for (const row of rows) { row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k' }
    stateful.begin(() => stateful.internals.HostsEditor({ knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }))
    let nodes = flattenTree(stateful.mount())
    assert.equal(nodes.filter((node) => node.type === 'input').length, 0, 'both named rows start closed')
    const openCard = (list) => list.find((node) => node.type === 'li' && node.props?.['data-editing'] === 'true')
    nodes.find((node) => node.props?.['data-action'] === 'toggle' && node.props['data-row'] === 0).props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(openCard(nodes)?.props['data-row'], 0, 'one row is open')
    assert.equal(nodes.filter((node) => node.props?.['data-action'] === 'toggle').length, 1, 'only the closed row still offers Edit')
    assert.equal(nodes.filter((node) => node.props?.['data-field'] === 'host').length, 1)
    nodes.find((node) => node.props?.['data-action'] === 'toggle' && node.props['data-row'] === 1).props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(openCard(nodes)?.props['data-row'], 1, 'opening another row closes the first')
    assert.equal(nodes.filter((node) => node.props?.['data-action'] === 'toggle').length, 1, 'the first row offers Edit again')
    assert.equal(nodes.find((node) => node.type === 'input' && node.props?.['data-field'] === 'host').props['data-row'], 1, 'the visible fields belong to the newly opened row')
  })

  test('Cancel restores a row to the snapshot from when its editor opened and keeps earlier staged edits', () => {
    const stateful = makeStatefulHostClient()
    const staged = []
    const rows = [blankHostRow(), blankHostRow()]
    rows[0].alias = 'prod'; rows[1].alias = 'second'
    for (const row of rows) { row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k' }
    let current = rows
    const props = () => ({ knob: { key: 'sshShell.hosts', rows: current, value: current, rowErrors: hostRowErrors(current) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => { staged.push(value); current = value }, resetField: () => {} })
    stateful.begin(() => stateful.internals.HostsEditor(props()))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'toggle' && node.props['data-row'] === 0).props.onClick()
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-row'] === 0 && node.props?.['data-field'] === 'alias').props.onChange({ target: { value: 'prod2' } })
    assert.equal(current[0].alias, 'prod2')
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'toggle' && node.props['data-row'] === 1).props.onClick()
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'advanced').props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(nodes.find((node) => node.props?.['data-action'] === 'advanced').props['aria-expanded'], true)
    nodes.find((node) => node.props?.['data-row'] === 1 && node.props?.['data-field'] === 'alias').props.onChange({ target: { value: 'changed' } })
    assert.equal(current[1].alias, 'changed')
    nodes = flattenTree(stateful.mount())
    const cancel = nodes.find((node) => node.props?.['data-action'] === 'cancel-edit')
    assert.equal(cancel.props['data-row'], 1)
    cancel.props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.deepEqual(current.map((row) => row.alias), ['prod2', 'second'], 'cancel discards only this editor snapshot')
    assert.equal(staged.at(-1)[0].alias, 'prod2', 'earlier staged edits survive')
    assert.equal(nodes.some((node) => node.props?.['data-action'] === 'cancel-edit'), false, 'the editor is closed')
    assert.equal(nodes.some((node) => node.type === 'input'), false, 'closed rows render no inputs')
    assert.equal(nodes.filter((node) => node.props?.['data-action'] === 'toggle').length, 2)
    nodes.find((node) => node.props?.['data-action'] === 'toggle' && node.props['data-row'] === 1).props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(nodes.find((node) => node.props?.['data-action'] === 'advanced').props['aria-expanded'], false, 'cancel also resets the advanced fold')
  })

  test('Cancel on a newly added host removes the blank row and returns to the previous table', () => {
    const stateful = makeStatefulHostClient()
    const staged = []
    const rows = [blankHostRow()]
    rows[0].alias = 'prod'; rows[0].host = 'h.example'; rows[0].user = 'u'; rows[0].keyPath = 'k'
    let current = rows
    const props = () => ({ knob: { key: 'sshShell.hosts', rows: current, value: current, rowErrors: hostRowErrors(current) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => { staged.push(value); current = value }, resetField: () => {} })
    stateful.begin(() => stateful.internals.HostsEditor(props()))
    let nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'add').props.onClick()
    assert.equal(current.length, 2, 'Add appends a blank row and opens it')
    nodes = flattenTree(stateful.mount())
    assert.equal(nodes.find((node) => node.type === 'li' && node.props?.['data-editing'] === 'true').props['data-row'], 1)
    nodes.find((node) => node.props?.['data-action'] === 'cancel-edit').props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(current.length, 1, 'Cancel drops the blank row again')
    assert.equal(current[0].alias, 'prod')
    assert.equal(nodes.some((node) => node.type === 'input'), false)
    assert.equal(nodes.filter((node) => node.props?.['data-action'] === 'toggle').length, 1)
  })

  test('Cancel in a real RowConfigForm leaves no staged host change behind', () => {
    const { ROWS, RowConfigForm } = internals
    const sshRow = ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const stored = [{ alias: 'prod', host: 'h.example', user: 'u', keyPath: 'k' }]
    const scope = fakeScope({ value: { sshShell: { hosts: stored } }, user: { sshShell: { hosts: stored } } })
    const form = new RowConfigForm(scope, sshRow)
    const stateful = makeStatefulHostClient()
    stateful.begin(() => {
      const state = form.project()
      const knob = state.fields.find((field) => field.key === 'sshShell.hosts')
      return stateful.internals.HostsEditor({ knob, disabled: false, t: (key) => en[key] ?? key, edit: (key, value) => form.edit(key, value), resetField: (key) => form.resetField(key) })
    })
    let nodes = flattenTree(stateful.mount())
    assert.equal(form.project().dirty, false)
    nodes.find((node) => node.props?.['data-action'] === 'toggle').props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(form.project().dirty, false, 'opening an editor stages nothing')
    nodes.find((node) => node.props?.['data-field'] === 'alias').props.onChange({ target: { value: 'renamed' } })
    assert.equal(form.project().dirty, true, 'an edit stages the host table')
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'cancel-edit').props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.equal(form.project().dirty, false, 'Cancel restores the exact opening snapshot and clears the staged change')
    const field = form.project().fields.find((entry) => entry.key === 'sshShell.hosts')
    assert.equal(field.rows[0].alias, 'prod')
    assert.equal(Object.hasOwn(field.value[0], 'approval'), false, 'Cancel does not add an approval default to the stored host')
    assert.equal(scope.calls.length, 0, 'nothing is written by Cancel')
    form.dispose()
  })

  test('the approval select stages trusted vs session', () => {
    const staged = []
    const rows = [blankHostRow()]
    rows[0].alias = 'prod'
    const props = { ...expandRows(rows), advancedRows: { [rows[0].__rowId]: true }, knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => staged.push(value), resetField: () => {} }
    const select = flattenTree(HostsEditor(props)).find((node) => node.type === 'select')
    assert.equal(select.props.value, 'session', 'session is the default')
    select.props.onChange({ target: { value: 'trusted' } })
    assert.equal(staged.at(-1)[0].approval, 'trusted')
  })

  test('blank optional fields are CLEARED from the saved object, not stored as empty strings', () => {
    const staged = []
    const rows = [blankHostRow()]
    rows[0].alias = 'prod'
    rows[0].passphraseEnv = 'SSH_PASS'
    rows[0].startupCommand = 'source ~/.profile'
    assert.deepEqual(Object.keys(hostObjectFromRow(rows[0])).sort(), ['alias', 'approval', 'passphraseEnv', 'startupCommand'])
    const props = { ...expandRows(rows), advancedRows: { [rows[0].__rowId]: true }, knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => staged.push(value), resetField: () => {} }
    const input = flattenTree(HostsEditor(props)).find((node) => node.props?.['data-field'] === 'passphraseEnv')
    input.props.onChange({ target: { value: '' } })
    assert.equal(Object.hasOwn(staged.at(-1)[0], 'passphraseEnv'), false, 'a blank optional field is cleared')
  })

  test('an invalid alias or port shows the field error inline', () => {
    const rows = [blankHostRow()]
    rows[0].alias = 'bad alias'
    rows[0].host = 'h.example'
    rows[0].port = '70000'
    rows[0].user = 'u'
    rows[0].keyPath = 'k'
    const errors = hostRowErrors(rows)
    assert.equal(errors[0].alias, 'aliasFormat')
    assert.equal(errors[0].port, 'portRange')
    const nodes = flattenTree(HostsEditor({ ...expandRows(rows), knob: { key: 'sshShell.hosts', rows, rowErrors: errors, invalid: true }, disabled: false, t: (key) => en[key] ?? key, edit: () => {}, resetField: () => {} }))
    const warnings = nodes.filter((node) => node.type === 'span' && node.props.className === 'dshwmb-host-error').map((node) => node.children[0])
    assert.ok(warnings.some((text) => /An alias starts with a letter or digit/.test(text)), 'alias error is shown')
    assert.ok(warnings.some((text) => /1 to 65535/.test(text)), 'port error is shown')
    assert.equal(warnings.length, 2, 'only the invalid fields are flagged')
    const summary = nodes.filter((node) => node.type === 'p' && node.props.role === 'alert').map((node) => node.children[0])
    assert.ok(summary.some((text) => /still need attention/.test(text)), 'the table states that the save is blocked')
  })
  /**
   * A React stub whose hooks actually work (and re-render manually), for the card's
   * state machine: disabled-while-submitting, re-enabled after a rejected answer, and
   * settled after an accepted one. The plain stub used elsewhere cannot exercise those
   * transitions because its `useState` setter is a no-op.
   */
  const makeStatefulReact = () => {
    const hooks = []
    const refs = []
    let cursor = 0
    let refCursor = 0
    let renderFn
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(initial) {
        const index = cursor
        cursor += 1
        if (index >= hooks.length) hooks[index] = initial
        return [hooks[index], (value) => { hooks[index] = value }]
      },
      useRef(initial) {
        const index = refCursor
        refCursor += 1
        if (index >= refs.length) refs[index] = { current: initial }
        return refs[index]
      },
    }
    /** Point the stub at one component invocation and reset the hook cursor. */
    react.begin = (render) => { renderFn = render; hooks.length = 0; refs.length = 0; cursor = 0; refCursor = 0 }
    /** Render once with the current hook values (the test drives re-renders). */
    react.mount = () => { cursor = 0; refCursor = 0; return renderFn() }
    return react
  }
  /** A second client instance with custom React/primitives stubs (fresh hook state). */
  const makeClientInstance = (react, primitivesStub) => {
    let seam
    globalThis.__dshWinMbClientTest__ = (value) => { seam = value }
    try {
      registrations[0].factory((id) => {
        if (id === 'react') return react
        if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
        throw new Error('unexpected client require: "' + id + '"')
      })
    } finally {
      globalThis.__dshWinMbClientTest__ = undefined
    }
    return seam
  }

  await testAsync('the SSH approval matcher claims ONLY ssh_shell / ssh_scp pending approvals', async () => {
    const { sshApprovalMatch, APPROVAL_GATED_TOOL_NAMES } = internals
    // The generated list IS the host registry's gate list: a rename reddens here.
    const registry = await import(libUrl('tool-bash', 'types', 'registry.js'))
    assert.deepEqual(APPROVAL_GATED_TOOL_NAMES, registry.APPROVAL_GATED_TOOL_NAMES)
    assert.deepEqual(APPROVAL_GATED_TOOL_NAMES, ['ssh_shell', 'ssh_scp'])
    const pending = (over = {}) => ({ kind: 'approval', toolName: 'ssh_shell', answerable: true, answer: async () => {}, ...over })
    const shell = pending({ toolName: 'ssh_shell' })
    const scp = pending({ toolName: 'ssh_scp' })
    assert.equal(sshApprovalMatch(shell), shell, 'ssh_shell is claimed')
    assert.equal(sshApprovalMatch(scp), scp, 'ssh_scp is claimed')
    assert.equal(sshApprovalMatch(pending({ toolName: 'git_bash' })), null, 'another tool falls through to the platform card')
    assert.equal(sshApprovalMatch(pending({ toolName: 'terminal' })), null)
    assert.equal(sshApprovalMatch(pending({ kind: 'question' })), null, 'a non-approval interaction falls through')
    assert.equal(sshApprovalMatch(pending({ answerable: false })), null, 'a settled request falls through')
    assert.equal(sshApprovalMatch({ kind: 'approval', toolName: 'ssh_shell' }), null, 'no answer() means it is not answerable here')
    assert.equal(sshApprovalMatch(undefined), null)
    assert.equal(sshApprovalMatch(null), null)
    assert.equal(sshApprovalMatch('ssh_shell'), null, 'a primitive is not a pending approval')
  })

  test('editor row ids are stable across add, remove and edit', () => {
    // A React key derived from the index would move focus/IME to a different row as
    // soon as a row above it is removed; the id must travel with the row.
    const staged = []
    const stateful = makeStatefulHostClient()
    const rows = [blankHostRow(), blankHostRow()]
    rows[0].alias = 'one'; rows[1].alias = 'two'
    for (const row of rows) { row.host = 'h.example'; row.user = 'u'; row.keyPath = 'k' }
    const props = { knob: { key: 'sshShell.hosts', rows, rowErrors: hostRowErrors(rows) }, disabled: false, t: (key) => en[key] ?? key, edit: (_key, value) => staged.push(value), resetField: () => {} }
    stateful.begin(() => stateful.internals.HostsEditor(props))
    let nodes = flattenTree(stateful.mount())
    const ids = nodes.filter((node) => node.type === 'li' && String(node.props?.className).includes('dshwmb-host-card')).map((node) => node.props['data-row-id'])
    assert.equal(new Set(ids).size, 2, 'each row has its own id')
    assert.deepEqual(ids, rows.map((row) => row.__rowId))
    nodes.find((node) => node.props?.['data-action'] === 'add').props.onClick()
    assert.equal(staged.at(-1).length, 3)
    assert.equal(new Set(staged.at(-1).map((host) => host.__rowId)).size, 3, 'the added row gets a fresh id')
    nodes = flattenTree(stateful.mount())
    nodes.find((node) => node.props?.['data-action'] === 'remove' && node.props['data-row'] === 0).props.onClick()
    nodes = flattenTree(stateful.mount())
    assert.ok(nodes.some((node) => node.props?.['data-action'] === 'confirm-remove'), 'the confirm dialog is shown')
    nodes.find((node) => node.props?.['data-action'] === 'confirm-remove').props.onClick()
    assert.deepEqual(staged.at(-1).map((host) => host.__rowId), [rows[1].__rowId], 'the survivor keeps its id')
    assert.equal(staged.at(-1)[0].alias, 'two', 'and its value')
    const editNodes = flattenTree(HostsEditor({ ...props, expandedRows: { [rows[1].__rowId]: true } }))
    const alias = editNodes.find((node) => node.props?.['data-field'] === 'alias')
    assert.equal(alias.props['data-row'], 1)
    alias.props.onChange({ target: { value: 'renamed' } })
    assert.equal(staged.at(-1)[1].__rowId, rows[1].__rowId, 'editing a row keeps its id')
    assert.equal(staged.at(-1)[1].alias, 'renamed')
  })
  test('a settled request renders no live buttons and keeps the platform card', () => {
    const { sshApprovalMatch, SshApprovalCard, en } = internals
    const settled = { kind: 'approval', toolName: 'ssh_scp', answerable: false, answer: async () => {}, displayReason: { en: 'allow?' } }
    assert.equal(sshApprovalMatch(settled), null, 'a settled pending is not claimed')
    const nodes = flattenTree(SshApprovalCard({ matched: settled, t: (key) => en[key] ?? key }))
    const buttons = nodes.filter((node) => node.type === 'Button')
    assert.equal(buttons.length, 2)
    assert.ok(buttons.every((node) => node.props.disabled === true), 'every action is disabled once settled')
    const checkbox = nodes.filter((node) => node.type === 'Checkbox')
    assert.equal(checkbox.length, 1, 'the remember choice stays on the card')
    assert.equal(checkbox[0].props.disabled, true, 'and is disabled once settled')
    const text = nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /no longer pending/)
    assert.doesNotMatch(text, /could not be delivered/, 'a settled request is not a failed one')
  })
  await testAsync('the SSH approval card offers Reject and one Allow, with remember deciding its scope', async () => {
    const { SshApprovalCard, en } = internals
    const answered = []
    const marked = []
    const pending = {
      kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-1',
      answer: (outcome) => { answered.push(outcome); return Promise.resolve() },
      displayReason: { en: 'ssh_shell: allow this session to use host "prod" (deploy@10.0.0.9:22)? The grant lasts until this session ends.' },
    }
    const makeProps = () => ({ matched: pending, markApprovalScope: async (callId, scope) => { marked.push([callId, scope]) }, t: (key) => en[key] ?? key })
    const nodes = flattenTree(SshApprovalCard(makeProps()))
    const buttons = nodes.filter((node) => node.type === 'Button')
    assert.equal(buttons.length, 2, 'Reject + one Allow; the session scope is a remember checkbox now')
    assert.deepEqual(buttons.map((node) => node.children[0]), ['Reject', 'Allow once'])
    assert.deepEqual(buttons.map((node) => node.props.variant), ['outline', 'primary'], 'Allow is the only primary action')
    assert.equal(buttons.every((node) => node.props.disabled === false), true, 'both actions are live while the request is pending')
    const remember = nodes.find((node) => node.type === 'Checkbox')
    assert.ok(remember !== undefined, 'the remember checkbox comes from the platform primitives')
    assert.equal(remember.props.label, 'Remember for this session')
    assert.equal(remember.props.checked, false, 'off by default: Allow answers once')
    const text = nodes.filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /host "prod" \(deploy@10\.0\.0\.9:22\)/, 'the request sentence names the alias and the target')
    assert.match(text, /This grant lasts until this session ends/)
    flattenTree(SshApprovalCard(makeProps())).filter((node) => node.type === 'Button')[0].props.onClick()
    flattenTree(SshApprovalCard(makeProps())).filter((node) => node.type === 'Button')[1].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(answered, ['rejected', 'allowed-once'], 'Reject sends rejected and the default Allow answers once')
    assert.deepEqual(marked, [['call-1', 'once']], 'only the default allow marks a scope; Reject marks nothing')
  })

  await testAsync('the approval card keeps the platform structure, classes and keyboard contract', async () => {
    const { SshApprovalCard, en } = internals
    const answered = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-9', key: 'approval-key-9', answer: (outcome) => { answered.push(outcome); return Promise.resolve() }, displayReason: { en: 'ssh_shell: allow this session to use host "prod" (deploy@10.0.0.9:22)?' } }
    const nodes = flattenTree(SshApprovalCard({ matched: pending, markApprovalScope: async () => {}, t: (key) => en[key] ?? key }))
    const classes = new Set(nodes.map((node) => node.props?.className).filter((value) => typeof value === 'string'))
    for (const name of ['dshwmb-ap-root', 'dshwmb-ap-card', 'dshwmb-ap-strip', 'dshwmb-ap-body', 'dshwmb-ap-heading', 'dshwmb-ap-headline', 'dshwmb-ap-description', 'dshwmb-ap-action-row', 'dshwmb-ap-remember', 'dshwmb-ap-actions', 'dshwmb-ap-reject'])
      assert.ok(classes.has(name), 'the standard card structure carries ' + name)
    const text = nodes.map((node) => (typeof node.text === 'string' ? node.text : '')).concat(nodes.map((node) => node.props?.['aria-label'] ?? '')).concat(nodes.map((node) => (typeof node.props?.label === 'string' ? node.props.label : ''))).join(' ')
    for (const label of ['Waiting for approval', 'Approval details', 'Reject', 'Allow once', 'Remember for this session'])
      assert.match(text, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'label ' + label)
    const dot = nodes.find((node) => node.type === 'StateDot')
    assert.equal(dot.props.state, 'warning', 'the strip carries the warning dot')
    const root = nodes.find((node) => node.props?.className === 'dshwmb-ap-root')
    assert.equal(root.props['data-approval-key'], 'approval-key-9', 'the platform key prop is used')
    const body = nodes.find((node) => node.props?.className === 'dshwmb-ap-body')
    assert.equal(body.props['data-approval-scroll'], '', 'the body carries the platform scroll marker')
    // Enter allows once (through the mark), Escape rejects (the platform keyboard contract).
    const freshRoot = () => nodes.length === 0 ? undefined : flattenTree(SshApprovalCard({ matched: pending, markApprovalScope: async () => {}, t: (key) => en[key] ?? key })).find((node) => node.props?.className === 'dshwmb-ap-root')
    freshRoot().props.onKeyDown({ key: 'Enter', defaultPrevented: false, preventDefault: () => {}, stopPropagation: () => {} })
    await Promise.resolve()
    freshRoot().props.onKeyDown({ key: 'Escape', defaultPrevented: false, preventDefault: () => {}, stopPropagation: () => {} })
    assert.deepEqual(answered, ['allowed-once', 'rejected'])
  })

  await testAsync('the remember checkbox switches Allow to the session scope, which is marked BEFORE answering', async () => {
    const { SshApprovalCard, en } = internals
    const t = (key) => en[key] ?? key
    const order = []
    const marked = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-7', answer: (outcome) => { order.push('answer:' + outcome); return Promise.resolve() } }
    const props = { matched: pending, t, markApprovalScope: async (callId, scope) => { order.push('mark:' + callId + ':' + scope); marked.push(scope) } }
    flattenTree(SshApprovalCard(props)).filter((node) => node.type === 'Button')[1].props.onClick()
    await Promise.resolve()
    assert.deepEqual(order, ['mark:call-7:once', 'answer:allowed-once'], 'without remember the one-shot marks once first, then answers')
    order.length = 0
    marked.length = 0
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).find((node) => node.type === 'Checkbox').props.onChange(true)
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.equal(buttons[1].children[0], 'Allow for this session', 'remember relabels Allow as the session grant')
    buttons[1].props.onClick()
    await Promise.resolve()
    assert.deepEqual(order, ['mark:call-7:session', 'answer:allowed-once'], 'the remembered allow marks the session scope first, then answers')
    assert.deepEqual(marked, ['session'])
  })

  test('a replacement pending approval gets a fresh keyed SSH approval flow', () => {
    const { KeyedSshApprovalCard, SshApprovalCard } = internals
    const request = (key, callId) => ({ kind: 'approval', toolName: 'ssh_shell', answerable: true, answer: async () => {}, displayReason: { en: 'allow?' }, ...(key === undefined ? {} : { key }), ...(callId === undefined ? {} : { callId }) })
    const first = KeyedSshApprovalCard({ matched: request('approval-a', 'call-a') })
    const second = KeyedSshApprovalCard({ matched: request('approval-b', 'call-b') })
    assert.equal(first.type, SshApprovalCard, 'the wrapper renders the existing approval flow')
    assert.equal(first.props.key, 'approval-a')
    assert.equal(second.props.key, 'approval-b')
    assert.notEqual(first.props.key, second.props.key, 'a replacement pending request remounts the flow instead of inheriting submitting/settled state')
    const settled = KeyedSshApprovalCard({ matched: { ...request('approval-a', 'call-a'), answerable: false } })
    assert.equal(settled.props.key, first.props.key, 'settling the SAME request keeps its mounted settled notice')
    assert.equal(KeyedSshApprovalCard({ matched: request(undefined, 'call-a') }).props.key, 'call:call-a', 'without a platform key the call id still identifies the request')
    assert.notEqual(KeyedSshApprovalCard({ matched: request(undefined, 'call-a') }).props.key, KeyedSshApprovalCard({ matched: request(undefined, 'call-b') }).props.key)
  })

  test('without a usable callId the single allow action is disabled and explains why', () => {
    const { SshApprovalCard, en } = internals
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, answer: async () => {}, displayReason: { en: 'allow?' } }
    const nodes = flattenTree(SshApprovalCard({ matched: pending, markApprovalScope: async () => {}, t: (key) => en[key] ?? key }))
    const buttons = nodes.filter((node) => node.type === 'Button')
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0].props.disabled, false, 'reject needs no scope')
    assert.equal(buttons[1].props.disabled, true, 'the allow action cannot be keyed without a call id')
    assert.match(buttons[1].props.title, /no usable call id/)
    assert.equal(nodes.filter((node) => node.type === 'Checkbox').length, 1, 'the remember choice is still shown')
    // The route bound is mirrored: 257 chars is not a usable call id.
    const tooLong = { ...pending, callId: 'x'.repeat(257) }
    const longNodes = flattenTree(SshApprovalCard({ matched: tooLong, markApprovalScope: async () => {}, t: (key) => en[key] ?? key }))
    assert.equal(longNodes.filter((node) => node.type === 'Button')[1].props.disabled, true, 'an over-long call id disables the allow action')
  })

  await testAsync('a failed one-shot mark leaves the approval unanswered and shows the failure', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const answered = []
    const clears = []
    let markCalls = 0
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-x', answer: (outcome) => { answered.push(outcome); return Promise.resolve() } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key, markApprovalScope: async () => { markCalls += 1; throw new Error('route down') }, clearApprovalScope: async (callId) => { clears.push(callId) } }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).filter((node) => node.type === 'Button')[1].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.equal(markCalls, 1)
    assert.deepEqual(answered, [], 'the approval is NOT answered when the mark fails')
    assert.ok(buttons.every((node) => node.props.disabled === false), 'every action comes back')
    const text = flattenTree(tree).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /could not be delivered/, 'the failure is visible')
    assert.deepEqual(clears, [], 'a mark that never landed is not cleared')
  })

  await testAsync('a failed allow answer clears its scope mark and leaves the approval pending', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const answered = []
    const clears = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-clear', answer: (outcome) => { answered.push(outcome); return Promise.reject(new Error('transport died')) } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key, markApprovalScope: async () => {}, clearApprovalScope: async (callId) => { clears.push(callId) } }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).filter((node) => node.type === 'Button')[1].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.ok(buttons.every((node) => node.props.disabled === false), 'the buttons come back')
    assert.deepEqual(answered, ['allowed-once'], 'the answer WAS attempted (and failed)')
    assert.deepEqual(clears, ['call-clear'], 'the failed attempt cleared its scope mark')
    const text = flattenTree(tree).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /could not be delivered/)
  })

  await testAsync('a synchronous allow throw also clears the mark it just wrote', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const clears = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-sync-clear', answer: () => { throw new Error('sync boom') } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key, markApprovalScope: async () => {}, clearApprovalScope: async (callId) => { clears.push(callId) } }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).find((node) => node.type === 'Checkbox').props.onChange(true)
    tree = react.mount()
    flattenTree(tree).filter((node) => node.type === 'Button')[1].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    assert.deepEqual(clears, ['call-sync-clear'], 'a synchronous throw clears the session mark as well')
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.ok(buttons.every((node) => node.props.disabled === false))
  })

  await testAsync('the scope clear posts {scope:clear} and requires the JSON ok envelope', async () => {
    const { clearHostApprovalScope } = internals
    const posts = []
    await clearHostApprovalScope('call-ok', async (url, init) => {
      posts.push([url, JSON.parse(init.body)])
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    })
    assert.deepEqual(posts, [['/win-mb-ssh/hosts.approvalScope', { callId: 'call-ok', scope: 'clear' }]])
    // A 200 SPA fallback (HTML, not the route's JSON envelope) must not count as cleared.
    await assert.rejects(
      () => clearHostApprovalScope('call-spa', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') } })),
      /non-JSON body/,
    )
    await assert.rejects(
      () => clearHostApprovalScope('call-refused', async () => ({ ok: true, status: 200, json: async () => ({ ok: false }) })),
      /was refused/,
    )
    await assert.rejects(
      () => clearHostApprovalScope('call-500', async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) })),
      /HTTP 500/,
    )
  })
  await testAsync('the waiting latch makes a rapid double click answer once', async () => {
    const { SshApprovalCard, en } = internals
    const answered = []
    let marks = 0
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-d', answer: (outcome) => { answered.push(outcome); return new Promise(() => {}) } }
    const buttons = flattenTree(SshApprovalCard({ matched: pending, markApprovalScope: async () => { marks += 1 }, t: (key) => en[key] ?? key })).filter((node) => node.type === 'Button')
    buttons[1].props.onClick()
    buttons[1].props.onClick()
    await Promise.resolve()
    assert.equal(marks, 1, 'the second click never sends a mark')
    assert.deepEqual(answered, ['allowed-once'], 'the platform waiting ref swallows the second click')
  })
  test('the card disables both buttons while the answer is submitting', () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    let settleAnswer
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, answer: () => new Promise((resolve) => { settleAnswer = resolve }) }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).find((node) => node.type === 'Button').props.onClick()
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.equal(buttons.length, 2)
    assert.ok(buttons.every((node) => node.props.disabled === true), 'submitting disables every action')
    assert.equal(flattenTree(tree).find((node) => node.type === 'Checkbox').props.disabled, true, 'submitting also locks the remember choice')
    settleAnswer('allowed-once')
  })

  await testAsync('a REJECTED answer re-enables the card instead of reporting it settled', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const answered = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-r', answer: (outcome) => { answered.push(outcome); return Promise.reject(new Error('transport died')) } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    flattenTree(tree).find((node) => node.type === 'Button').props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.ok(buttons.every((node) => node.props.disabled === false), 'the call is still pending, so the buttons come back')
    const text = flattenTree(tree).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /could not be delivered/, 'the failure is visible')
    assert.doesNotMatch(text, /no longer pending/, 'a failed submit is NOT settled')
    assert.deepEqual(answered, ['rejected'])
  })

  await testAsync('a SYNCHRONOUS throw from answer re-enables the card and shows the failure', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const answered = []
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, callId: 'call-s', answer: (outcome) => { answered.push(outcome); throw new Error('sync boom') } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    // On the old code this throws out of onClick before setSubmitting can be undone.
    flattenTree(tree).find((node) => node.type === 'Button').props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.ok(buttons.every((node) => node.props.disabled === false), 'the call is still pending, so the buttons come back')
    const text = flattenTree(tree).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /could not be delivered/, 'the synchronous failure is visible')
    assert.deepEqual(answered, ['rejected'], 'the first action is Reject now, and its throw is still handled')
  })
  await testAsync('a RESOLVED answer settles the card and ignores later clicks', async () => {
    const react = makeStatefulReact()
    const seam = makeClientInstance(react, { Button: 'Button', StateDot: 'StateDot', Checkbox: 'Checkbox' })
    const answered = []
    const pending = { kind: 'approval', toolName: 'ssh_scp', answerable: true, callId: 'call-r', answer: (outcome) => { answered.push(outcome); return Promise.resolve() } }
    const props = { matched: pending, t: (key) => seam.en[key] ?? key, markApprovalScope: async () => {} }
    react.begin(() => seam.SshApprovalCard(props))
    let tree = react.mount()
    const buttons = flattenTree(tree).filter((node) => node.type === 'Button')
    buttons[1].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = react.mount()
    const after = flattenTree(tree).filter((node) => node.type === 'Button')
    assert.ok(after.every((node) => node.props.disabled === true), 'a settled card has no live buttons')
    const text = flattenTree(tree).filter((node) => typeof node.text === 'string').map((node) => node.text).join(' ')
    assert.match(text, /no longer pending/)
    after[0].props.onClick()
    assert.deepEqual(answered, ['allowed-once'], 'a click on the settled render is ignored')
  })

  test('apply leaves an older host without the composer slot untouched (no throw, no entry)', () => {
    assert.doesNotThrow(() => applyWithProbes({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      effect: (callback) => callback(),
    }))
    const slotRegistrations = []
    assert.doesNotThrow(() => applyWithProbes({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { register: (options) => { slotRegistrations.push(options) } },
      effect: (callback) => callback(),
    }))
    assert.equal(slotRegistrations.some((options) => options.name === 'conversation.composer'), false, 'no half-registration without inject')
  })
  test('apply registers the card as a priority-0 chain entry that renders an ssh pending', () => {
    const slotRegistrations = []
    applyWithProbes({
      locale: { register: () => () => {}, bind: () => (key) => key, resolveText: (record) => record?.zh ?? record?.en },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    })
    const composer = slotRegistrations.find((entry) => entry.options.name === 'conversation.composer')
    assert.ok(composer !== undefined, 'the composer chain entry is registered')
    assert.equal(composer.options.priority, 0, 'before the shared approval composer')
    const pending = { kind: 'approval', toolName: 'ssh_shell', answerable: true, answer: async () => {}, displayReason: { en: 'allow?' } }
    assert.equal(composer.options.select({ pendingInteraction: pending }), pending)
    assert.equal(composer.options.select({ pendingInteraction: { kind: 'approval', toolName: 'ui-other' } }), null, 'other approvals fall through')
    const injected = composer.options.inject()
    assert.equal(composer.component, internals.KeyedSshApprovalCard, 'the composer registers the request-keyed wrapper')
    const flow = composer.component({ matched: pending, t: (key) => internals.en[key] ?? key, resolver: injected.resolver })
    assert.equal(flow.type, internals.SshApprovalCard, 'the wrapper renders the existing approval flow')
    const nodes = flattenTree(flow.type(flow.props))
    assert.equal(nodes.filter((node) => node.type === 'Button').length, 2, 'the card renders through the registered entry (reject + one allow)')
  })
  test('a deployment without the card primitives gets no row at all, not a broken one', () => {
    const slotRegistrations = []
    const bare = registrations[0].factory((id) => {
      if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
      if (id === '@deepseek-ai/dsh-client-ui-primitives')
        return { SettingsForm: 'SettingsForm', SettingsValueField: 'SettingsValueField', Checkbox: 'Checkbox', SegmentedControl: 'SegmentedControl', Button: 'Button', StateDot: 'StateDot' }
      throw new Error('unexpected client require: "' + id + '"')
    })
    assert.doesNotThrow(() => bare.apply({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    }), 'the platform\'s own generic row is the fallback, never a crash')
    assert.deepEqual(slotRegistrations.filter((entry) => entry.options.name === 'tool.call.toolview'), [])
    assert.equal(slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config').length, REGISTRY_ROWS.length)
  })

  test('the row summary follows the platform shell rule', () => {
    assert.equal(cardSummary('shell', JSON.stringify({ command: 'run\nmore', description: 'first' }), 'c'), 'first')
    assert.equal(cardSummary('shell', JSON.stringify({ command: 'run\nmore' }), 'c'), 'run', 'the command is read one line deep')
    assert.equal(cardSummary('shell', '{"command": "broken', 'c'), '{"command": "broken', 'partial JSON is shown raw')
    assert.equal(cardSummary('shell', JSON.stringify({ timeoutMs: 5 }), 'c'), '{"timeoutMs":5}', 'no readable argument: the raw text')
    assert.equal(cardSummary('shell', '', 'c9'), 'c9', 'nothing yet: the call id, never a blank row')
    assert.equal(cardSummary('terminal', JSON.stringify({ action: 'open', sessionId: 's1' }), 'c'), 'open')
  })

  test('the row state and body follow the platform stage contract', () => {
    assert.equal(cardState('preparing', undefined), 'preparing')
    assert.equal(cardState('start', { phase: 'start', argsRaw: '{}' }), 'running')
    assert.equal(cardState('result', { kind: 'result', content: [], isError: false }), 'ok')
    assert.equal(cardState('result', { kind: 'result', content: [], isError: true }), 'error')
    assert.equal(cardState('result', { kind: 'result', content: [], error: { code: 'interrupted' } }), 'stopped')
    // The platform's tool-call-model treats meta.stopped as a failure too (a stopped
    // background call settles without isError); only an object with the exact boolean
    // counts, so an array, a string or another value cannot mark the row failed.
    assert.equal(cardState('result', { kind: 'result', content: [], isError: false, meta: { stopped: true } }), 'error')
    assert.equal(cardState('result', { kind: 'result', content: [], isError: false, meta: { stopped: 'true' } }), 'ok')
    assert.equal(cardState('result', { kind: 'result', content: [], isError: false, meta: [] }), 'ok')
    assert.equal(cardOutput({ kind: 'result', content: [{ type: 'image' }] }), JSON.stringify({ type: 'image' }, null, 2), 'a non-text block is shown as JSON')
    assert.equal(cardOutput({ kind: 'result', content: [], error: { name: 'E', code: 'C' } }), 'E: C')
    assert.equal(cardInput('{"a":1}'), '{\n  "a": 1\n}')
    assert.equal(cardInput('not json'), 'not json')
  })

  test('every tool this bundle renders a row for has its own title, in both languages', () => {
    for (const name of [...SHELL_TOOL_NAMES, TERMINAL_TOOL_NAME, 'ssh_scp']) {
      for (const [language, dict] of [['en', en], ['zh', zh]]) {
        const title = dict[`tool.title.${name}`]
        assert.equal(typeof title, 'string', `${language} has no tool.title.${name}`)
        assert.ok(title.length > 0, `${language} tool.title.${name} is empty`)
      }
      // The shells read the SAME in every language: a reader tells git_bash from wsl_bash
      // from msys2_bash from ssh_shell at a glance, whatever the UI language is.
      if (SHELL_TOOL_NAMES.includes(name)) assert.equal(en[`tool.title.${name}`], zh[`tool.title.${name}`])
    }
    assert.equal(cardTitle({ toolName: 'git_bash' }, (key) => en[key] ?? key), 'Git Bash')
    assert.equal(cardTitle({ toolName: 'ssh_shell' }, (key) => zh[key] ?? key), 'SSH Shell')
    assert.equal(cardTitle({ toolName: 'ssh_scp' }, (key) => en[key] ?? key), 'SSH SCP')
    assert.equal(cardTitle({ toolName: 'not_ours' }, (key) => key), 'tool.title.other', 'an unlisted name falls back instead of showing a raw locale key')
  })

  test('SSH row summaries lead with the host alias', () => {
    const raw = (args) => JSON.stringify(args)
    const summaryOf = (tree) => tree.children.find((child) => child && child.type === 'DisclosureRow').props.collapsedContent[1].children[0].children[0]
    const t = (key) => en[key] ?? key
    const block = (argsRaw) => ({ kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: 'ok' }], isError: false })
    const shellArgs = raw({ alias: 'prod', description: 'List logs', command: 'ls /var/log' })
    const shell = ToolCard({ toolName: 'ssh_shell', callId: 'c', phase: 'result', cwd: 'C:/local', t, block: block(shellArgs) })
    assert.equal(summaryOf(shell), 'prod · List logs', 'the alias leads the existing shell summary')
    const commandOnly = raw({ alias: 'prod', command: 'uname -a' })
    assert.equal(summaryOf(ToolCard({ toolName: 'ssh_shell', callId: 'c', phase: 'result', cwd: 'C:/local', t, block: block(commandOnly) })), 'prod · uname -a')
    assert.equal(summaryOf(ToolCard({ toolName: 'ssh_shell', callId: 'c', phase: 'result', t, block: block(raw({ command: 'uname -a' })) })), 'uname -a', 'no alias argument means no made-up alias')
    const scpArgs = raw({ action: 'upload', alias: 'prod', localPath: 'notes.txt', remotePath: '/srv/notes.txt' })
    const scp = ToolCard({ toolName: 'ssh_scp', callId: 'c', phase: 'result', cwd: 'C:/local', t, block: block(scpArgs) })
    assert.equal(summaryOf(scp), 'prod · upload', 'ssh_scp keeps the action summary and puts the alias first')
    assert.equal(scp.props['data-tool'], 'ssh_scp')
    assert.equal(scp.props['data-sample'], undefined, 'ssh_scp is not presented as a bash card')
  })

  test('the shell result markers are parsed the way the platform parses its own', () => {
    assert.deepEqual(shellStatus('out\n[exit code: 3]'), { output: 'out', exitCode: 3 })
    assert.deepEqual(shellStatus('out\n[exit code: -2]'), { output: 'out', exitCode: -2 }, 'a negative code is a failure, not success')
    assert.deepEqual(shellStatus('out\n[exit code: null]'), { output: 'out', exitCode: null }, 'null is an unknown code, not success')
    assert.deepEqual(shellStatus('out\n[killed by signal: SIGINT]'), { output: 'out', signal: 'SIGINT' })
    assert.deepEqual(shellStatus('out'), { output: 'out', exitCode: 0 }, 'this renderer writes the exit marker only when the code is non-zero')
  })

  test('the terminal card is used exactly where a settled shell command is', () => {
    const argsRaw = JSON.stringify({ command: 'ls', description: 'list' })
    const settled = (text, over = {}) => ({ kind: 'result', call: { argsRaw }, content: [{ type: 'text', text }], isError: false, ...over })
    const card = (block, raw = argsRaw, output = 'out') => shellCard({ toolName: 'git_bash', block }, raw, output)
    assert.deepEqual(card(settled('out')), { command: 'ls', cwd: undefined, output: 'out', exitCode: 0, signal: undefined, running: false })
    assert.equal(card(settled('o\n[exit code: 2]'), argsRaw, 'o\n[exit code: 2]').exitCode, 2)
    assert.equal(card(settled('o\n[exit code: -2]'), argsRaw, 'o\n[exit code: -2]').exitCode, -2, 'a negative code survives parsing')
    assert.equal(card(settled('o\n[exit code: null]'), argsRaw, 'o\n[exit code: null]').exitCode, null, 'the literal null is an unknown code')
    // The platform's spill notice is a trailing parenthesized block opening with the
    // standardized omission clause and carrying the locator plus guidance. A spilled
    // result is not this command's output: the row keeps the generic body
    // (isSpilledShellCall -> hasSpillNotice).
    const spill = (omission, tail = 'Read the stored result.') => 'preview\n\n(' + omission + ' Full formatted result stored at: C:/tmp/spill.txt. ' + tail + ')'
    for (const [what, text] of [
      ['the unknown omission clause', spill('More bytes were omitted.')],
      ['an exact omission clause', spill('Omitted 42 bytes.')],
      ['an exact count with an images clause', spill('Omitted 42 bytes. Omitted 2 images.')],
      ['an empty omission clause', spill('')],
      ['notice-only output', '(More bytes were omitted. Full formatted result stored at: C:/tmp/spill.txt. Read the stored result.)'],
    ]) assert.equal(card(settled(text), argsRaw, text), null, what + ' must be recognized as a spill notice')
    // The recognition is the platform's shape, not a substring: a parenthesized tail,
    // a non-platform omission clause, or a notice that is not final is ordinary output.
    assert.notEqual(card(settled('out\n\n(not a spill)'), argsRaw, 'out\n\n(not a spill)'), null, 'a parenthesized tail without the locator is ordinary output')
    assert.notEqual(card(settled(spill('not the platform omission wording.')), argsRaw, spill('not the platform omission wording.')), null, 'a non-platform clause is not a spill')
    assert.notEqual(card(settled(spill('More bytes were omitted.') + '\ntrailing text'), argsRaw, spill('More bytes were omitted.') + '\ntrailing text'), null, 'a notice that is not at the end is not a spill')
    assert.notEqual(card(settled('preview\n\n(More bytes were omitted. Full formatted result stored at: C:/tmp/spill.txt)'), argsRaw, 'preview\n\n(More bytes were omitted. Full formatted result stored at: C:/tmp/spill.txt)'), null, 'a locator without guidance is not a spill')
    assert.notEqual(card(settled(spill('Omitted 0 images.')), argsRaw, spill('Omitted 0 images.')), null, 'the images clause alone is not an omission clause')
    assert.deepEqual(card({ phase: 'start', argsRaw }, argsRaw, null), { command: 'ls', cwd: undefined, output: undefined, exitCode: undefined, signal: undefined, running: true }, 'a running call already shows the command line')
    // The platform renders a background shell call as the same card with `background: true`:
    // header only, no status and no output. It is not the generic INPUT/OUTPUT body.
    const bgRaw = JSON.stringify({ command: 'ls', run_in_background: true })
    assert.deepEqual(card(settled('out'), bgRaw, 'out'), { command: 'ls', cwd: undefined, running: false, background: true })
    assert.deepEqual(card({ phase: 'start', argsRaw: bgRaw }, bgRaw, null), { command: 'ls', cwd: undefined, output: undefined, exitCode: undefined, signal: undefined, running: true, background: true })
    for (const [what, block, raw, output] of [
      ['a failed call', settled('boom', { isError: true }), argsRaw, 'boom'],
      ['a spill preview', settled('o\n[output truncated; full output: p]'), argsRaw, 'o\n[output truncated; full output: p]'],
      ['a promotion still running in the background', settled('o\n[still running after 5ms; moved to background job j1]\nThe command keeps running in the background.'), argsRaw, 'o\n[still running after 5ms; moved to background job j1]\nThe command keeps running in the background.'],
      ['a job read that dropped output', settled('o\n[some output was dropped from memory; full output: p]'), argsRaw, 'o\n[some output was dropped from memory; full output: p]'],
      ['a call with no command', settled('out'), JSON.stringify({ description: 'd' }), 'out'],
    ]) assert.equal(card(block, raw, output), null, `${what} must stay on the generic body`)
    // A source listing (or a command) that merely NAMES the notice strings is still a
    // shell card: only a whole marker LINE means "not one settled foreground command".
    const namesTheNotices = 'const UNSETTLED_NOTICES = ["[still running after ", "[output truncated;", "[some output was dropped from memory;"];'
    assert.notEqual(card(settled(namesTheNotices), argsRaw, namesTheNotices), null, 'inline notice names are not a marker line')
    const spillBeforeExit = 'o\n[output truncated; full output: p]\n[exit code: 2]'
    assert.equal(card(settled(spillBeforeExit), argsRaw, spillBeforeExit), null, 'a marker line still counts before a trailing exit marker')
    // The collapsed-row failure capsule is the platform's `terminalExitLabel`: only a
    // settled FOREGROUND call with a non-zero exit or a signal carries one.
    const zhT = (key) => zh[key] ?? key
    assert.equal(shellExitLabel(card(settled('o\n[exit code: 2]'), argsRaw, 'o\n[exit code: 2]'), zhT), '退出码 2')
    assert.equal(shellExitLabel(card(settled('o\n[exit code: -2]'), argsRaw, 'o\n[exit code: -2]'), zhT), '退出码 -2', 'a negative code is a visible failure')
    assert.equal(shellExitLabel(card(settled('o\n[exit code: null]'), argsRaw, 'o\n[exit code: null]'), zhT), '未正常退出', 'an unknown code carries its own label, not success')
    assert.equal(shellExitLabel(card(settled('o\n[killed by signal: SIGINT]'), argsRaw, 'o\n[killed by signal: SIGINT]'), zhT), '信号 SIGINT')
    assert.equal(shellExitLabel(card(settled('out')), zhT), null)
    assert.equal(shellExitLabel(card(settled('out'), bgRaw, 'out'), zhT), null, 'a background ack carries no exit capsule')
    assert.equal(shellExitLabel(card({ phase: 'start', argsRaw }, argsRaw, null), zhT), null, 'a running call carries no exit capsule')
    // The platform passes the host home so TerminalBlock labels the home directory `~`.
    const homeArgs = JSON.stringify({ command: 'ls', workdir: '/home/u' })
    assert.equal(shellCard({ toolName: 'git_bash', home: '/home/u', block: settled('out') }, homeArgs, 'out').home, '/home/u')
    const sshCwdArgs = JSON.stringify({ alias: 'prod', command: 'pwd' })
    const sshCwdBlock = settled('out', { call: { argsRaw: sshCwdArgs }, meta: { cwd: '' } })
    const sshNoWorkdir = shellCard({ toolName: 'ssh_shell', cwd: 'C:/local', home: 'C:/Users/me', block: sshCwdBlock }, sshCwdArgs, 'out')
    assert.equal(sshNoWorkdir.cwd, undefined, 'no remote workdir means no directory label, never the local session cwd')
    assert.equal(sshNoWorkdir.home, undefined, 'the local home must not abbreviate a remote path')
    const sshWorkdirArgs = JSON.stringify({ alias: 'prod', command: 'pwd', workdir: '/srv/app' })
    const sshWorkdirBlock = settled('out', { call: { argsRaw: sshWorkdirArgs }, meta: { cwd: '/srv/app' } })
    assert.equal(shellCard({ toolName: 'ssh_shell', cwd: 'C:/local', block: sshWorkdirBlock }, sshWorkdirArgs, 'out').cwd, '/srv/app')
    assert.equal(shellCard({ toolName: TERMINAL_TOOL_NAME, block: settled('out') }, argsRaw, 'out'), null, 'the terminal tool names an action, not a command line')
  })

  test('the prompt cwd resolves relative, . and .. exactly like the platform', () => {
    assert.equal(normalizeSegments('/w/app/..'), '/w')
    assert.equal(normalizeSegments('/w/./x/../y'), '/w/y')
    assert.equal(normalizeSegments('C:\\ws\\sub\\..'), 'C:\\ws')
    assert.equal(normalizeSegments('C:\\ws\\..\\..\\x'), 'C:\\x')
    assert.equal(displayCwd(undefined, '/w/app'), '/w/app')
    assert.equal(displayCwd('', '/w/app'), '/w/app')
    assert.equal(displayCwd('..', '/w/app'), '/w')
    assert.equal(displayCwd('./x', '/w/app'), '/w/app/x')
    assert.equal(displayCwd('/abs/./x', '/w/app'), '/abs/x')
    assert.equal(displayCwd('sub\\..', 'C:\\ws'), 'C:\\ws')
    assert.equal(displayCwd('sub/..', 'C:\\ws'), 'C:/ws', 'the platform preserves the authored separator style')
    const relRaw = JSON.stringify({ command: 'ls', workdir: 'sub\\..' })
    const relBlock = { kind: 'result', call: { argsRaw: relRaw }, content: [{ type: 'text', text: 'out' }], isError: false }
    assert.equal(shellCard({ toolName: 'git_bash', cwd: 'C:\\ws', block: relBlock }, relRaw, 'out').cwd, 'C:\\ws')
    const recordedBlock = { ...relBlock, meta: { cwd: '/actual' } }
    assert.equal(shellCard({ toolName: 'git_bash', cwd: 'C:\\ws', block: recordedBlock }, relRaw, 'out').cwd, '/actual', 'a recorded absolute cwd wins')
  })

  test('the terminal labels fill the tokens the primitive hands back', () => {
    const labels = terminalLabels((key) => zh[key] ?? key)
    assert.equal(labels.commandLine(2), '命令第 2 行')
    assert.equal(labels.exitCode(3), '退出码 3')
    assert.equal(labels.signal('SIGINT'), '信号 SIGINT')
    assert.equal(labels.expandAria(7), '展开其余 7 行输出')
    assert.equal(labels.expand(7), '… 其余 7 行', "the folded control reads copy.expand(hidden)")
    assert.equal(labels.copy, '复制')
    assert.equal(terminalLabels((key) => en[key] ?? key).commandLine(1), 'Command line 1')
    // The WHOLE surface the platform's own `terminalBlockLabels` carries
    // (dsh-client-ui-tool), not a hand-picked subset: `commandLine` is read by
    // `TerminalBlock`'s HEADER on every render, so a missing member is a render that
    // throws the moment the card renders — not only when it caps its lines.
    const PLATFORM_LABELS = ['commandLine', 'signal', 'exitCode', 'noExitCode', 'running', 'failed', 'done', 'copy', 'copied', 'noOutput', 'collapseAria', 'collapse', 'expandAria', 'expand']
    assert.deepEqual(Object.keys(labels).sort(), [...PLATFORM_LABELS].sort())
    for (const key of PLATFORM_LABELS) assert.ok(labels[key] !== undefined, `TerminalBlock needs ${key}`)
  })

  test('the card renders the platform shell look, its own title, and the terminal body', () => {
    const argsRaw = JSON.stringify({ command: 'ls', description: 'list' })
    const block = { kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: 'out' }], isError: false }
    // A locale seat resolves a missing key to the key itself (and to the `common`
    // namespace before that), which is exactly what `cardTitle`'s fallback detects.
    const t = (key) => en[key] ?? key
    const tree = ToolCard({ toolName: 'git_bash', callId: 'c1', phase: 'result', cwd: 'C:/ws', t, block })
    const row = tree.children.find((child) => child && child.type === 'DisclosureRow')
    assert.ok(row, 'the row IS the platform primitive, so the chrome is the platform\'s')
    assert.equal(row.props.icon.type, 'IconApiOutlineRegular', 'the icon the platform uses for bash/pwsh')
    assert.equal(row.props.title, 'Git Bash', 'the title is the tool\'s own name, in every language')
    assert.equal(row.props.expandable, true)
    assert.equal(row.props.open, false)
    assert.equal(row.props.collapsedContent[1].type, 'TextShimmer')
    assert.equal(row.props.collapsedContent[1].children[0].children[0], 'list')
    // The root is the platform's inspect scope, and a shell row declares the bash sample
    // (bash-sample.tsx: data-inspect-scope data-sample="bash" data-variant="bash").
    assert.equal(tree.props['data-inspect-scope'], true, 'the row is an inspect scope')
    assert.equal(tree.props['data-sample'], 'bash')
    assert.equal(tree.props['data-variant'], 'bash')
    assert.equal(tree.props['data-state'], 'ok')
    // The slot's own `useDisclosure` is the state model: the open state comes from the
    // owner's hook, not from a private `useState` that survives the Turn. A unit call
    // without the hook uses the module's fallback shape.
    let toggled = false
    const official = ToolCard({ toolName: 'git_bash', callId: 'c1', phase: 'result', cwd: 'C:/ws', t, block, useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => { toggled = true } }) })
    const officialRow = official.children.find((child) => child && child.type === 'DisclosureRow')
    assert.equal(officialRow.props.open, true, 'the seat hook decides the open state')
    officialRow.props.onToggle()
    assert.equal(toggled, true, 'the row toggles the seat hook')
    assert.equal(officialRow.props.children.type, 'div', 'the expanded body is rendered')
    assert.equal(officialRow.props.children.children[0].type, 'TerminalBlock', 'the expanded body is the platform terminal card')
    // Every registered shell shares this one component and one label set: the fix that
    // makes git_bash render must hold for the other dialects too.
    for (const name of SHELL_TOOL_NAMES) {
      const one = ToolCard({ toolName: name, callId: 'c3', phase: 'result', cwd: 'C:/ws', t, block, useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => {} }) })
      const oneRow = one.children.find((child) => child && child.type === 'DisclosureRow')
      assert.equal(oneRow.props.children.children[0].type, 'TerminalBlock', `${name} renders the platform terminal card`)
    }
    // A settled foreground call with a non-zero exit carries the platform's failure
    // capsule in the COLLAPSED row, not only inside the expanded terminal body.
    const failedArgs = JSON.stringify({ command: 'false', description: 'fail' })
    const failedBlock = { kind: 'result', call: { argsRaw: failedArgs }, content: [{ type: 'text', text: 'o\n[exit code: 3]' }], isError: false }
    const failedTree = ToolCard({ toolName: 'git_bash', callId: 'c4', phase: 'result', cwd: 'C:/ws', t, block: failedBlock })
    const failedRow = failedTree.children.find((child) => child && child.type === 'DisclosureRow')
    assert.equal(failedRow.props.collapsedContent[2].props.className, 'dshwmb-tool-exit', 'a non-zero exit carries the collapsed capsule')
    assert.equal(failedRow.props.collapsedContent[2].children[1], 'exit code 3')
    // Without the platform Tag the same capsule is drawn as a span under the same class;
    // with Tag the primitive renders it (covered by the dedicated Tag load below).
    assert.equal(failedRow.props.collapsedContent[2].type, 'span', 'the fallback capsule is a span, not an unregistered primitive')
    // The platform's bash-sample upgrades an otherwise successful call to error when the
    // terminal model failed, and the hidden status text covers that state too.
    assert.equal(failedTree.props['data-state'], 'error', 'a non-zero exit is an error state, not ok')
    assert.equal(failedTree.children[0].props.className, 'dshwmb-tool-visuallyhidden')
    assert.equal(failedTree.children[0].children[0], 'Failed', 'the failed state has screen-reader text')
    const interruptedBlock = { kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: 'out' }], error: { code: 'interrupted' } }
    const stoppedTree = ToolCard({ toolName: 'git_bash', callId: 'c5', phase: 'result', cwd: 'C:/ws', t, block: interruptedBlock })
    assert.equal(stoppedTree.props['data-state'], 'stopped')
    assert.equal(stoppedTree.children[0].children[0], 'Stopped', 'the stopped state has screen-reader text')
    const startBlock = { phase: 'start', argsRaw }
    const runningTree = ToolCard({ toolName: 'git_bash', callId: 'c6', phase: 'start', cwd: 'C:/ws', t, block: startBlock })
    assert.equal(runningTree.props['data-state'], 'running')
    assert.equal(runningTree.children[0].children[0], 'Running')
    const preparingTree = ToolCard({ toolName: 'git_bash', callId: 'c1', phase: 'preparing', t: (key) => key, block: { phase: 'preparing' } })
    assert.equal(preparingTree.props['data-state'], 'preparing')
    assert.equal(preparingTree.children[0].children[0], 'row.preparing', 'the preparing state has screen-reader text')
    // The expanded body: the platform's terminal card, then the seat's inspect button.
    const body = toolCardBody({ t, inspect: () => {} }, terminalBody(shellCard({ toolName: 'git_bash', block }, argsRaw, 'out'), t))
    assert.deepEqual(body.children.map((child) => child.type), ['TerminalBlock', 'button'])
    assert.equal(body.children[0].props.command, 'ls')
    assert.equal(body.children[0].props.output, 'out')
    assert.equal(body.children[0].props.exitCode, 0)
    assert.equal(body.children[0].props.maxLines, Infinity, 'the platform expands its terminal card in full')
    assert.equal(body.children[0].props.labels.exitCode(2), 'exit code 2', 'the labels are localized AND filled')
    // The generic body keeps its INPUT/OUTPUT card and its error tone.
    const io = toolCardIo({ t: (key) => key }, 'error', 'IN', 'OUT')
    assert.deepEqual(io.children.map((child) => child.type), ['div', 'span', 'div'], 'input, divider, output')
    assert.equal(io.children[2].children[1].props['data-error'], '', 'a failed call paints its output in the error tone')
    assert.deepEqual(toolCardBody({ t: (key) => key, inspect: () => {} }, io).children.map((child) => child.type), ['div', 'button'])
    assert.equal(toolCardBody({ t: (key) => key, inspect: () => {} }, io).children[1].props.className, 'dshwmb-tool-inspect')
    assert.deepEqual(toolCardBody({ t: (key) => key }, io).children.map((child) => child.type), ['div'], 'no inspect handler, no button')
    const preparing = ToolCard({ toolName: 'git_bash', callId: 'c1', phase: 'preparing', t: (key) => key, block: { phase: 'preparing' } })
    const preparingRow = preparing.children.find((child) => child && child.type === 'DisclosureRow')
    assert.equal(preparingRow.props.expandable, false, 'no arguments exist yet, so there is nothing to expand')
    assert.equal(preparingRow.props.running, true)
  })

  test('a background shell card expands to the same terminal banner, with no job chip', () => {
    // The platform's background branch is the same card with background: true, and
    // TerminalBlock itself hides status/output/copy for that model. The expanded body
    // is therefore the SAME banner (not a custom empty block), and no job handle is
    // drawn on the row: it stays in the tool result and the job tools.
    const bgArgs = JSON.stringify({ command: 'npm run build', run_in_background: true })
    const result = { kind: 'result', call: { argsRaw: bgArgs }, content: [{ type: 'text', text: 'started background job git_bash-0123456789ab\nThe command keeps running in the background.' }], isError: false }
    const t = (key) => en[key] ?? key
    const rowOf = (block) => ToolCard({ toolName: 'git_bash', callId: 'bg1', phase: 'result', cwd: 'C:/ws', t, block }).children.find((child) => child && child.type === 'DisclosureRow')
    const row = rowOf(result)
    assert.equal(row.props.collapsedContent[2], null, 'a background ack carries no capsule and no job chip')
    const expanded = ToolCard({ toolName: 'git_bash', callId: 'bg1', phase: 'result', cwd: 'C:/ws', t, block: result, useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => {} }) }).children.find((child) => child && child.type === 'DisclosureRow')
    const body = expanded.props.children.children[0]
    assert.equal(body.type, 'TerminalBlock', 'the expanded body IS the platform terminal card')
    assert.equal(body.props.background, true, 'the primitive draws the background banner')
    assert.equal(body.props.className, 'dshwmb-tool-terminal')
    assert.equal(body.props.output, undefined, 'a background ack has no output to draw')
    assert.equal(body.props.exitCode, undefined)
    assert.equal(body.props.running, false)
    // The custom background block and the job chip are gone from code and CSS.
    const css = internals.CSS
    assert.ok(!css.includes('dshwmb-tool-bg'), 'no custom background body styles')
    assert.ok(!css.includes('dshwmb-tool-job'), 'no job chip styles')
    assert.equal(en['row.backgroundJob'], undefined)
    assert.equal(en['row.backgroundHint'], undefined)
    assert.equal(zh['row.backgroundJob'], undefined)
    assert.equal(zh['row.backgroundHint'], undefined)
  })

  test('a settled foreground call with no output still renders the terminal card', () => {
    // singleResultText distinguishes an empty text result from no result at all:
    // the former is a terminal card with the primitive's No output placeholder, not
    // the generic INPUT/OUTPUT body. Dropping the empty string here silently changed
    // the card style for commands such as 'true' or a redirect-only script.
    const t = (key) => en[key] ?? key
    const argsRaw = JSON.stringify({ command: 'true' })
    const block = { kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: '' }], isError: false }
    assert.equal(internals.cardOutput(block), '', 'an empty text result is an output, not a missing result')
    const row = ToolCard({ toolName: 'git_bash', callId: 'empty1', phase: 'result', cwd: 'C:/ws', t, block }).children.find((child) => child && child.type === 'DisclosureRow')
    assert.equal(row.props.expandable, true)
    const expanded = ToolCard({ toolName: 'git_bash', callId: 'empty1', phase: 'result', cwd: 'C:/ws', t, block, useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => {} }) }).children.find((child) => child && child.type === 'DisclosureRow')
    const body = expanded.props.children.children[0]
    assert.equal(body.type, 'TerminalBlock', 'the empty result keeps the platform terminal card')
    assert.equal(body.props.output, '', 'TerminalBlock receives the empty string and draws its No output placeholder')
    assert.equal(body.props.exitCode, 0, 'the platform parser defaults a marker-less result to exit 0')
  })

  test('each card primitive on its own is load-bearing: omit one and no row is registered', () => {
    // The README says "a deployment missing any of them registers no row at all", so the
    // gate is pinned per member, not once with all four absent: a check weakened to one
    // name would otherwise pass and then render h(undefined, …) at run time.
    const CARD = ['DisclosureRow', 'TextShimmer', 'IconApiOutlineRegular', 'IconInspectOutlineRegular']
    for (const missing of CARD) {
      const slotRegistrations = []
      const partial = registrations[0].factory((id) => {
        if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
        if (id === '@deepseek-ai/dsh-client-ui-primitives')
          return Object.fromEntries([...CARD, 'SettingsForm', 'SettingsValueField', 'Checkbox', 'SegmentedControl', 'Button']
            .filter((name) => name !== missing)
            .map((name) => [name, name]))
        throw new Error('unexpected client require: ' + id)
      })
      partial.apply({
        locale: { register: () => () => {}, bind: () => (key) => key },
        configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
        slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
        effect: (callback) => callback(),
      })
      assert.deepEqual(slotRegistrations.filter((entry) => entry.options.name === 'tool.call.toolview'), [],
        `without ${missing} not one conversation row may be registered`)
      // The Configure pages do not depend on these primitives, so they stay.
      assert.equal(slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config').length, REGISTRY_ROWS.length)
    }
    // A NULL member is as unusable as a missing one: the gate and the card body shared one
    // test for it, so a deployment exposing `null` cannot register a row that renders
    // `h(null, …)`. (The undefined-only filter this replaces passed that case.)
    for (const nulled of CARD) {
      const slotRegistrations = []
      const partial = registrations[0].factory((id) => {
        if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
        if (id === '@deepseek-ai/dsh-client-ui-primitives')
          return Object.fromEntries([...CARD, 'SettingsForm', 'SettingsValueField', 'Checkbox', 'SegmentedControl', 'Button']
            .map((name) => [name, name === nulled ? null : name]))
        throw new Error('unexpected client require: ' + id)
      })
      partial.apply({
        locale: { register: () => () => {}, bind: () => (key) => key },
        configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
        slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
        effect: (callback) => callback(),
      })
      assert.deepEqual(slotRegistrations.filter((entry) => entry.options.name === 'tool.call.toolview'), [],
        `with ${nulled} present but null not one conversation row may be registered`)
    }
  })

  test('a deployment with the card primitives but no TerminalBlock keeps the generic body', () => {
    const slotRegistrations = []
    const partial = registrations[0].factory((id) => {
      if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
      if (id === '@deepseek-ai/dsh-client-ui-primitives')
        return { DisclosureRow: 'DisclosureRow', TextShimmer: 'TextShimmer', IconApiOutlineRegular: 'IconApiOutlineRegular', IconInspectOutlineRegular: 'IconInspectOutlineRegular' }
      throw new Error('unexpected client require: ' + id)
    })
    const partialInternals = clientInternals
    partial.apply({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    })
    assert.equal(slotRegistrations.filter((entry) => entry.options.name === 'tool.call.toolview').length, SHELL_TOOL_NAMES.length + 2, 'the rows are still registered')
    const argsRaw = JSON.stringify({ command: 'ls' })
    const block = { kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: 'out' }], isError: false }
    assert.equal(partialInternals.shellCard({ toolName: 'git_bash', block }, argsRaw, 'out'), null, 'without the primitive the body falls back to the ioCard')
  })

  test('with the Host serving nothing, no Configure page is registered (the gate itself is pinned)', () => {
    // The claim is the GATE, not the card: the page exists while the Host serves that row's
    // namespace. Every other stub in this block calls back immediately, so deleting the
    // `whileServed` wrapper used to keep them all green.
    const slotRegistrations = []
    applyWithProbes({
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: () => () => {} },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    })
    assert.deepEqual(slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config'), [],
      'a row the Host does not serve shows no Configure control')
    // Registered independently of any row namespace, and therefore still here.
    const names = slotRegistrations.map((entry) => entry.options.name)
    assert.ok(names.includes('plugins.bundle.config'), 'the switch card is not gated on a row namespace')
    assert.equal(names.filter((name) => name === 'tool.call.toolview').length, SHELL_TOOL_NAMES.length + 2)
  })

  test('one unserviceable row cannot take the rest of the page with it', () => {
    // `apply` isolates each contribution now: before that, a throw inside the row loop
    // skipped every contribution registered after it (the bundle card, the labels) while
    // the comment promised the rest kept working.
    const slotRegistrations = []
    const warnings = []
    const broken = REGISTRY_ROWS[0].rowId
    applyWithProbes({
      logger: { warn: (message) => warnings.push(String(message)) },
      locale: { register: () => () => {}, bind: () => (key) => key },
      configForms: {
        get: (rowId) => { if (rowId === broken) throw new Error('no config editor for ' + rowId); return fakeScope() },
        whileServed: (names, callback) => { callback(new Set(names)); return () => {} },
      },
      slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
      effect: (callback) => callback(),
    })
    const pages = slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config')
    assert.deepEqual(pages.map((entry) => entry.options.key), REGISTRY_ROWS.slice(1).map((row) => rowKey(row.rowId)),
      'every OTHER row keeps its page')
    assert.ok(warnings.some((message) => message.includes(broken) && message.includes('failed')), JSON.stringify(warnings))
    const names = slotRegistrations.map((entry) => entry.options.name)
    assert.ok(names.includes('plugins.bundle.config'), 'the contributions after the loop still registered')
    assert.equal(names.filter((name) => name === 'tool.call.toolview').length, SHELL_TOOL_NAMES.length + 2)
  })
  test('the detail note speaks only for this bundle and its core row', () => {
    const slotRegistrations = []
    applyWithProbes({
      locale: { register: () => {}, bind: () => (key) => key },
      configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
      slots: { inject: (_name, register) => register(), register: (options, component) => slotRegistrations.push({ options, component }) },
      effect: (callback) => callback(),
    })
    const component = (name) => slotRegistrations.find((entry) => entry.options.name === name).component
    const note = component('plugins.detail.section')
    const props = (subject) => ({ subject, t: (key) => `t:${key}` })
    const self = { name: 'dsh-win-multi-bash', installed: true, enabled: true }
    const bundle = props({ kind: 'bundle', pkg: self })
    const coreRow = props({ kind: 'row', pkg: self, row: { rowId: 'win-mb-plugin', moduleName: 'dsh-win-multi-bash', enabled: true } })
    const toolRow = props({ kind: 'row', pkg: self, row: { rowId: 'win-mb-tool-git', moduleName: 'dsh-win-multi-bash/tool-git-bash', enabled: true } })
    const foreignBundle = props({ kind: 'bundle', pkg: { name: 'dsh-free-search', installed: true, enabled: true } })
    const foreignItem = props({ kind: 'item', id: 'dsh-tool-jobs' })
    assert.ok(note(bundle) !== null, 'the bundle page carries the note')
    assert.ok(note(coreRow) !== null, 'so does the core row\'s own page')
    assert.equal(note(toolRow), null, 'a tool row has nothing to say here')
    assert.equal(note(foreignBundle), null, 'another package renders nothing')
    assert.equal(note(foreignItem), null, 'an official plugin entry renders nothing')
    assert.equal(note({}), null, 'a subject-less render renders nothing')
    assert.equal(note(bundle).children[0].children[0], 't:coreNote')
    // The note is the bundle speaking about itself: the copy is localized, and the
    // badge is deliberately gone — a tag beside the bundle's title cannot name one row.
    for (const [language, dict] of [['en', en], ['zh', zh]]) {
      assert.equal(typeof dict.coreNote, 'string', `${language} is missing coreNote`)
      assert.ok(dict.coreNote.length > 0, `coreNote is empty in ${language}`)
      assert.equal(dict.coreBadge, undefined, `${language} still carries the removed badge copy`)
    }
  })

  test('the slot key is the package name and the row id the patch declares', () => {
    const patch = readFileSync(join(PLUGIN, 'cordis.patch.yml'), 'utf8')
    const rowIds = [...patch.matchAll(/- id: (win-mb-[\w-]+)/g)].map((match) => match[1])
    for (const rowId of ROWS.map((row) => row.rowId))
      assert.ok(rowIds.includes(rowId), `cordis.patch.yml must declare the row id "${rowId}"`)
    // Q2-G2-2: the expectation used to be a second hard-coded copy of the very
    // string lib/client.js builds, so renaming the package would have left this
    // green while every slot key silently stopped matching. The manifest is the
    // one authority; the key format (`<bundle>#<rowId>`) is the platform's.
    const { PACKAGE_NAME } = internals
    const manifestName = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')).name
    assert.equal(PACKAGE_NAME, manifestName, 'the browser half must key off the manifest name')
    for (const rowId of ROWS.map((row) => row.rowId))
      assert.equal(rowKey(rowId), `${manifestName}#${rowId}`)
    assert.deepEqual(planOps([], new Map()), [], 'no drafts, no writes')
  })

  // ── client half · remediation guards (task-5) ──────────────────────────────
  // Mutation-sensitive: revert the matching fix in lib/client.js and exactly this
  // guard goes red (self-proof: .temp/review/client-fix-verify.mjs --mutate).

  await testAsync('a save is fenced by the revision its drafts were read at, not the latest one', async () => {
    const { RowConfigForm, ROWS } = internals
    let revision = 7
    let snapshot = {
      status: 'ready', writable: true, revision,
      value: { enableRunInBackground: true, gitBash: { sandbox: 'auto', probeTimeoutMs: 10000 } },
      base: { gitBash: { sandbox: 'auto' } }, user: {},
    }
    const listeners = new Set()
    const calls = []
    const scope = {
      calls,
      getSnapshot: () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      // The Host fence is strict equality (packages/settings/settings/src/index.ts:393-394).
      mutate: async (ops, expectedRevision) => {
        const accepted = expectedRevision === undefined || expectedRevision === revision
        calls.push({ ops, expectedRevision, accepted })
        if (accepted) revision += 1
        return accepted
      },
    }
    const form = new RowConfigForm(scope, ROWS[0])
    form.edit('gitBash.bashPath', 'D:\\Git\\usr\\bin\\bash.exe')  // drafts read at revision 7
    revision = 8                                                  // another writer commits
    snapshot = { ...snapshot, revision }
    for (const listener of [...listeners]) listener()
    await form.save()
    assert.equal(calls[0].expectedRevision, 7, 'the fence must be the read-at revision, never the latest')
    assert.equal(calls[0].accepted, false, 'a stale fence must lose the save, not overwrite the other write')
    assert.equal(form.project().failed, true, 'the refusal is reported')
    assert.equal(form.project().dirty, true, 'a refused save keeps its drafts')
    form.dispose()
  })

  await testAsync('a save writes only the fields a draft actually changes', async () => {
    const { RowConfigForm, ROWS } = internals
    // Resolved section: sandbox 'auto', probeTimeoutMs 10000, enableRunInBackground true.
    const scope = fakeScope()
    const form = new RowConfigForm(scope, ROWS[0])
    form.edit('gitBash.sandbox', 'auto')          // retyped the value the section resolves to
    assert.equal(form.project().dirty, false, 'a no-op draft leaves Save nothing to do')
    form.resetField('gitBash.bashPath')           // a clear of a field the user layer never carried
    assert.equal(form.project().dirty, false, 'a no-op clear leaves Save nothing to do, either')
    await form.save()
    assert.deepEqual(scope.calls, [], 'no set for an equal value, no unset for a field the user layer lacks')
    // …and a real change still goes out, so the guard cannot pass by writing nothing ever.
    form.edit('gitBash.probeTimeoutMs', '12345')
    await form.save()
    assert.deepEqual(scope.calls[0].ops, [{ op: 'set', path: ['gitBash', 'probeTimeoutMs'], value: 12345 }])
    assert.equal(form.project().dirty, false, 'the accepted save clears its drafts')
    form.dispose()
  })

  test('the stylesheet is an effect, and unloading the plugin reclaims it', () => {
    const { installStyles, PACKAGE_NAME, STYLE_ID } = internals
    const head = { children: [], appendChild(node) { head.children.push(node) } }
    const documentStub = {
      head,
      createElement(tag) {
        const node = { tag, dataset: {}, textContent: '', remove() { const at = head.children.indexOf(node); if (at >= 0) head.children.splice(at, 1) } }
        return node
      },
      querySelector(selector) {
        const match = /^style\[data-plugin='([^']+)'\]$/.exec(selector)
        return match === null ? null : head.children.find((node) => node.dataset.plugin === match[1]) ?? null
      },
    }
    const had = globalThis.document
    globalThis.document = documentStub
    try {
      const effects = []
      applyWithProbes({
        locale: { register: () => () => {}, bind: () => (key) => key },
        configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
        slots: { inject: (_name, register) => register(), register: () => {} },
        effect: (callback, label) => { effects.push({ label, disposer: callback() }) },
      })
      const sheet = effects.find((effect) => effect.label === 'dsh-win-multi-bash: stylesheet')
      assert.ok(sheet !== undefined, 'the stylesheet must be registered on ctx.effect')
      assert.equal(typeof sheet.disposer, 'function', 'that effect must return a disposer')
      assert.equal(head.children.length, 1, 'exactly one style tag')
      assert.equal(head.children[0].dataset.plugin, PACKAGE_NAME, 'data-plugin is the reclaim key')
      assert.equal(head.children[0].dataset.pluginCss, STYLE_ID, 'data-plugin-css is the platform injector name')
      // Q2-G2-1: comparing the attribute with the constant that wrote it has no
      // discriminating power (`dsh-win-multi-bash` or `x.js` would both pass).
      // The platform's own injector rule is `${id}/${basename(fileId)}`
      // (packages/client/tsdown.client.ts:46), so pin the SHAPE here.
      assert.match(STYLE_ID, /^dsh-win-multi-bash\/client\.js$/, 'the style id follows the platform injector rule')
      // A tag left by an earlier load is HMR's normal state: the new module must
      // REPLACE it so its own CSS wins, and the old disposer (which still points at
      // the detached tag) must not remove the new sheet.
      const firstTag = head.children[0]
      const firstDisposer = sheet.disposer
      const replacement = installStyles()
      assert.equal(head.children.length, 1, 'a second install leaves exactly one sheet')
      assert.notEqual(head.children[0], firstTag, 'the stale sheet is replaced, not adopted')
      firstDisposer()
      assert.equal(head.children.length, 1, 'the old disposer cannot remove the new sheet')
      replacement()
      assert.equal(head.children.length, 0, 'the replacement removes its own sheet')
      const fresh = installStyles()
      assert.equal(head.children.length, 1, 'a later install adds its own sheet')
      fresh()
      assert.equal(head.children.length, 0, 'the new owner reclaims its sheet')
    } finally {
      if (had === undefined) delete globalThis.document
      else globalThis.document = had
    }
  })

  test('the shell card and terminal header mirror the platform stylesheet', () => {
    const css = internals.CSS
    assert.equal(typeof css, 'string', 'the module joins its rule list once')
    // Terminal card: the command keeps the authored wrapping (bash-sample.module.css:17).
    assert.ok(css.includes('--dsl-terminal-command-whitespace:pre-wrap'), 'the terminal command must preserve whitespace')
    // IO card: the platform ioCard grid with a subgrid section and its scrolling.
    const io = /\.dshwmb-tool-io\{([^}]*)\}/.exec(css)
    assert.ok(io, 'the io card rule exists')
    assert.ok(io[1].includes('grid-template-columns:max-content minmax(0,1fr)'), 'io box is the platform grid')
    assert.ok(io[1].includes('column-gap:14px'))
    const section = /\.dshwmb-tool-iosection\{([^}]*)\}/.exec(css)
    assert.ok(section, 'the io section rule exists')
    for (const declaration of ['grid-column:1/-1', 'grid-template-columns:subgrid', 'align-items:baseline', 'padding:12px 16px', 'max-height:150px', 'overflow-y:auto'])
      assert.ok(section[1].includes(declaration), 'io section needs ' + declaration)
    assert.ok(css.includes('.dshwmb-tool-iosection::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}'))
    assert.ok(css.includes('.dshwmb-tool-iosection::-webkit-scrollbar-track{margin:6px 0}'))
    assert.match(css, /\.dshwmb-tool-iodivider\{grid-column:1\/-1;height:\.5px;background:var\(--dsw-alias-border-l2\)\}/)
    assert.match(css, /\.dshwmb-tool-iotext\{[^}]*overflow-wrap:anywhere/)
    // Exit capsule: the exact Tag-neutral geometry, with no outline of its own.
    const exit = /\.dshwmb-tool-exit\{([^}]*)\}/.exec(css)
    assert.ok(exit, 'the exit capsule rule exists')
    for (const declaration of ['border:0', 'background:var(--dsw-alias-bg-module-platform)', 'padding:1px 8px', 'font-size:11px', 'line-height:17px', 'font-weight:500', 'border-radius:999px', 'corner-shape:round'])
      assert.ok(exit[1].includes(declaration), 'the capsule needs ' + declaration)
    // The summary takes its colour from the primitive: [data-error]/[data-stopped]
    // still override, but a base colour would kill DisclosureRow's own transition.
    const summary = /\.dshwmb-tool-summary\{([^}]*)\}/.exec(css)
    assert.ok(summary, 'the summary rule exists')
    assert.ok(!summary[1].includes('color:'), 'no explicit summary colour: tertiary -> secondary is the primitive transition')
    assert.match(css, /\.dshwmb-tool-summary\[data-error\]\{color:var\(--dsw-alias-state-error-primary\)\}/)
    assert.match(css, /\.dshwmb-tool-summary\[data-stopped\]\{color:var\(--dsw-alias-state-warn-label\)\}/)
    // Inspect: hidden until the row is hovered on a pointer device; always visible on
    // touch and keyboard; reduced motion disables the fade.
    assert.match(css, /\.dshwmb-tool-inspect\{[^}]*transition:opacity 100ms ease/)
    assert.match(css, /\.dshwmb-tool-inspect:focus-visible\{opacity:1;outline:none;box-shadow:0 0 0 var\(--dsw-focus-ring-width,2px\) var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary\)\)\}/, 'the hidden-until-hover control gets the platform focus ring too')
    assert.match(css, /@media \(hover:hover\)\{\[data-inspect-scope\]:hover \.dshwmb-tool-inspect\{opacity:1\}/)
    assert.match(css, /\.dshwmb-tool-inspect:hover\{background:var\(--dsw-alias-interactive-bg-hover-solid\);color:var\(--dsw-alias-label-primary\)\}/)
    assert.match(css, /@media \(hover:none\)\{\.dshwmb-tool-inspect\{opacity:1\}\}/)
    assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[^}]*transition:none/)
    // Terminal sessions are an official Session panel activity: our stylesheet only
    // wraps the platform TerminalBlock and reports its error (never re-draws rows,
    // focus rings or stop controls the panel already owns).
    assert.match(css, /\.dshwmb-term-panel\{margin:0 6px 6px;--dsl-terminal-command-whitespace:pre-wrap;--dsl-terminal-line-whitespace:pre-wrap;--dsl-terminal-output-max-height:288px\}/, 'the expanded body uses the official jobs panel inset, not an extra 20px left padding')
    assert.match(css, /\.dshwmb-term-panel \.dshwmb-term-panel-block\{--dsl-terminal-gutter:12px;--dsl-terminal-font:var\(--dsw-font-markdown-code-block-small\);--dsl-terminal-line-height:18px;margin:0;border:\.5px solid var\(--dsw-alias-border-l1\)\}/, 'the TerminalBlock takes the official jobs-panel gutter, type and hairline border')
    assert.equal(css.includes('padding:4px 0 8px 20px'), false, 'the misaligned extra left offset is gone')
    assert.match(css, /\.dshwmb-term-panel-error\{[^}]*color:var\(--dsw-alias-state-error-primary\)/)
    assert.equal(css.includes('dshwmb-term-row'), false, 'the self-drawn session rows are gone')
    assert.equal(css.includes('dshwmb-term-trigger'), false, 'the self-drawn header trigger is gone')
    assert.equal(css.includes('dshwmb-term-stop'), false, 'the panel owns the two-press stop control')
    // The custom background body and the job chip are gone, not merely unused.
    assert.ok(!css.includes('dshwmb-tool-bg'), 'no custom background body styles')
    assert.ok(!css.includes('dshwmb-tool-job'), 'no job chip styles')
    assert.ok(!css.includes('dshwmb-tool-row'), 'no dead row class')
  })

  test('the settings page mirrors the platform field shell and uses only platform tokens', () => {
    const css = internals.CSS
    // The row is the platform's field: 12px rhythm with a hairline above, and the
    // first field in the form carries neither.
    const row = /\.dshwmb-row\{([^}]*)\}/.exec(css)
    assert.ok(row, 'the row rule exists')
    assert.ok(row[1].includes('padding:12px 0'), 'the field rhythm is 12px, not a card margin')
    assert.equal(row[1].includes('border-top'), false, 'the divider belongs to the adjacent rule')
    assert.equal(row[1].includes('margin'), false, 'no bottom margin survives')
    assert.ok(css.includes('.dshwmb-row + .dshwmb-row{border-top:.5px solid var(--dsw-alias-border-l2)}'), 'adjacent fields carry the hairline')
    assert.ok(css.includes('.dshwmb-row:first-child{padding-top:0}'), 'the first field has no top padding')
    const hint = /\.dshwmb-hint\{([^}]*)\}/.exec(css)
    assert.ok(hint, 'the hint rule exists')
    for (const declaration of ['font-size:12px', 'line-height:18px', 'color:var(--dsw-alias-label-tertiary)'])
      assert.ok(hint[1].includes(declaration), 'the hint needs ' + declaration)
    assert.equal(hint[1].includes('opacity'), false, 'the hint is coloured, not faded')
    // The group heading the card inserts between fields is a row of its own.
    const group = /\.dshwmb-group\{([^}]*)\}/.exec(css)
    assert.ok(group, 'the group heading rule exists')
    for (const declaration of ['margin:16px 0 0', 'font-size:13px', 'font-weight:600', 'line-height:1.5', 'color:var(--dsw-alias-label-primary)'])
      assert.ok(group[1].includes(declaration), 'the group heading needs ' + declaration)
    // A host card uses the official settings-card material; the opened editor is the
    // same filled editing surface the model-provider rows use.
    assert.match(css, /\.dshwmb-host-card\{[^}]*border:\.5px solid var\(--dsw-alias-settings-card-stroke\)[^}]*border-radius:var\(--dsw-radius-xl\)[^}]*background:var\(--dsw-alias-settings-card-fill\)/)
    assert.match(css, /\.dshwmb-host-card-editing\{padding:14px 16px;border-color:transparent;background:var\(--dsw-alias-bg-module-platform\)\}/, 'the editing card uses the module fill, like an open model-provider row')
    const addRuleAt = css.indexOf('.dshwmb-host-actions .dshwmb-host-add{')
    assert.ok(addRuleAt >= 0, 'the full-width Add button rule exists')
    const addRule = css.slice(addRuleAt, css.indexOf('}', addRuleAt))
    for (const declaration of ['width:100%', 'height:44px', 'border:1px dashed var(--dsw-alias-border-l3)', 'border-radius:var(--dsw-radius-xl)', 'gap:6px'])
      assert.ok(addRule.includes(declaration), 'Add host needs ' + declaration)
    assert.ok(css.includes('.dshwmb-host-fold-toggle{display:inline-flex;align-items:center;gap:2px;margin-left:-4px;padding:2px 4px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer}'), 'the advanced disclosure is the quiet fold toggle')
    assert.ok(css.includes('.dshwmb-host-fold-body[hidden]{display:none}'), 'the closed advanced fold hides its controls')
    assert.ok(css.includes('.dshwmb-host-fold-toggle:focus-visible{outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}'), 'the advanced disclosure has a focus ring')
    assert.ok(css.includes('.dshwmb-host-editor-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px 12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}'), 'the cancel footer is separated by a hairline and right aligned')
    const inputs = /\.dshwmb-host-field input,\.dshwmb-host-field select,\.dshwmb-host-field textarea\{([^}]*)\}/.exec(css)
    assert.ok(inputs, 'the host control rule exists')
    for (const declaration of ['min-height:32px', 'padding:0 8px', 'border:1px solid var(--dsw-alias-border-l4)', 'background:var(--dsw-alias-bg-layer-3)', 'border-radius:var(--dsw-radius-md)', 'font-size:14px', 'line-height:20px'])
      assert.ok(inputs[1].includes(declaration), 'the host input needs ' + declaration)
    const areas = [...css.matchAll(/\.dshwmb-host-field textarea\{([^}]*)\}/g)].map((match) => match[1])
    assert.ok(areas.some((rule) => rule.includes('min-height:56px') && rule.includes('padding:6px 8px')), 'a textarea grows from a 56px floor with 6px vertical padding')
    assert.match(css, /\.dshwmb-host-field input:focus-visible,\.dshwmb-host-field select:focus-visible,\.dshwmb-host-field textarea:focus-visible\{outline:none;border-color:var\(--dsw-alias-state-business-primary\);box-shadow:0 0 0 var\(--dsw-focus-ring-width,2px\) var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary\)\)\}/, 'focus shows the platform focus ring')
    assert.match(css, /\.dshwmb-host-flag input:focus-visible\{outline:none;box-shadow:0 0 0 var\(--dsw-focus-ring-width,2px\) var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary\)\)\}/, 'the native checkbox and radio get the same focus ring')
    assert.match(css, /\.dshwmb-host-field input\[aria-invalid='true'\],\.dshwmb-host-field select\[aria-invalid='true'\],\.dshwmb-host-field textarea\[aria-invalid='true'\]\{border-color:var\(--dsw-alias-state-error-primary\)\}/, 'an invalid control recolours its border')
    const label = /\.dshwmb-host-field label,\.dshwmb-host-flag label\{([^}]*)\}/.exec(css)
    assert.ok(label, 'the host label rule exists')
    assert.ok(label[1].includes('font-size:13px') && label[1].includes('line-height:18px'), 'the label is the platform field label')
    const hostHint = /\.dshwmb-host-hint\{([^}]*)\}/.exec(css)
    assert.ok(hostHint, 'the host hint rule exists')
    assert.equal(hostHint[1].includes('-webkit-line-clamp'), false, 'help text is never clamped')
    assert.ok(hostHint[1].includes('font-size:12px') && hostHint[1].includes('line-height:18px'))
    assert.match(css, /@media \(max-width:560px\)\{\.dshwmb-host-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/, 'the row card collapses to one column on a narrow page')
    assert.match(css, /@media \(pointer:coarse\)\{\.dshwmb-host-field input,\.dshwmb-host-field select,\.dshwmb-host-field textarea\{font-size:16px\}\}/, 'coarse pointers get 16px inputs')
    // The tokens below are the ones the platform does not define: each is replaced.
    for (const token of ['--dsw-alias-fill-l1', '--dsw-alias-fill-l2', '--dsw-alias-line-border', '--dsw-alias-bg-fill-secondary', '--dsw-alias-state-warning-primary', '--dsw-font-family-mono'])
      assert.equal(css.includes(token), false, token + ' is not a platform token')
    assert.match(css, /\.dshwmb-host-alias\{[^}]*background:var\(--dsw-alias-interactive-bg-hover\)/)
    assert.match(css, /\.dshwmb-host-default\{[^}]*border:1px solid var\(--dsw-alias-border-l4\)/)
    assert.match(css, /\.dshwmb-host-test-warning\{color:var\(--dsw-alias-state-warn-primary\)\}/)
    assert.match(css, /\.dshwmb-host-code\{[^}]*font-family:var\(--ds-font-family-code,monospace\)/)
  })

  await testAsync('with the platform Tag and InspectButton, the row renders those primitives', async () => {
    // The optional primitives are loaded into a FRESH module instance: the main
    // instance's factory closes over one primitives object, so a second factory call
    // would mutate every helper already destructured above.
    const loaded = []
    const previousWindow = globalThis.window
    const previousHook = globalThis.__dshWinMbClientTest__
    let taggedInternals
    globalThis.window = { __ModuleLoader__: { load: (entry) => loaded.push(entry) } }
    globalThis.__dshWinMbClientTest__ = (value) => { taggedInternals = value }
    try {
      await import(libUrl('client.js') + '?audit-tag')
      // The seam call happens inside the factory, so it must run while this test's
      // hook is still installed; restoring first left taggedInternals undefined.
      loaded[0].factory((id) => {
        if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }) }
        if (id === '@deepseek-ai/dsh-client-ui-primitives')
          return { DisclosureRow: 'DisclosureRow', TextShimmer: 'TextShimmer', IconApiOutlineRegular: 'IconApiOutlineRegular', IconInspectOutlineRegular: 'IconInspectOutlineRegular', TerminalBlock: 'TerminalBlock', Tag: 'Tag', InspectButton: 'InspectButton' }
        throw new Error('unexpected client require: ' + id)
      })
    } finally {
      globalThis.window = previousWindow
      globalThis.__dshWinMbClientTest__ = previousHook
    }
    const t = (key) => en[key] ?? key
    const argsRaw = JSON.stringify({ command: 'false' })
    const block = { kind: 'result', call: { argsRaw }, content: [{ type: 'text', text: 'o\n[exit code: 3]' }], isError: false }
    const tree = taggedInternals.ToolCard({ toolName: 'git_bash', callId: 'tag1', phase: 'result', cwd: 'C:/ws', t, block })
    const row = tree.children.find((child) => child && child.type === 'DisclosureRow')
    assert.equal(row.props.collapsedContent[2].type, 'Tag', 'the capsule is the platform Tag')
    assert.equal(row.props.collapsedContent[2].props.tone, 'neutral', 'the exit capsule is neutral')
    assert.equal(row.props.collapsedContent[2].props.className, 'dshwmb-tool-exit')
    const body = taggedInternals.toolCardBody({ t, inspect: () => {} }, taggedInternals.toolCardIo({ t }, 'ok', 'IN', 'OUT'))
    assert.equal(body.children[1].type, 'InspectButton', 'the inspect control is the platform InspectButton')
    assert.equal(body.children[1].props.label, 'Inspect')
    assert.equal(body.children[1].props.className, 'dshwmb-tool-inspect')
    // The host header tokens prefer the same optional primitive; a seat without it
    // falls back to the equivalent span (the main module instance above proves that).
    const taggedRow = taggedInternals.blankHostRow()
    taggedRow.default = true
    const hostNodes = flattenTree(taggedInternals.HostsEditor({ knob: { key: 'sshShell.hosts', rows: [taggedRow], rowErrors: [{}] }, disabled: false, t, edit: () => {}, resetField: () => {} }))
    const aliasBadge = hostNodes.find((node) => node.type === 'Tag' && node.props?.tone === 'neutral')
    assert.equal(aliasBadge.type, 'Tag', 'the alias chip is the platform Tag when present')
    assert.equal(aliasBadge.props.tone, 'neutral')
    const defaultBadge = hostNodes.find((node) => node.type === 'Tag' && node.props?.tone === 'solid')
    assert.equal(defaultBadge.type, 'Tag', 'the default badge is the platform Tag when present')
    assert.equal(defaultBadge.props.tone, 'solid')
  })
  test('RowConfigCard calls the row-form hook before its view branch', () => {
    const { RowConfigCard, RowConfigForm, ROWS } = internals
    const form = new RowConfigForm(fakeScope(), ROWS[0])
    const state = form.project()
    let hookCalls = 0
    assert.equal(RowConfigCard({
      view: 'summary', t: (key) => zh[key] ?? key,
      useRowForm: (select) => { hookCalls += 1; return select(state) },
    }), zh.summary)
    assert.equal(hookCalls, 1, 'a summary render must run the hook, or a reused instance breaks hook order')
    form.dispose()
  })

  // ── client half · task-12 remediation guards (landed from client-fix2.md §4) ──
  // Verbatim text: the author executed exactly these bodies against four
  // mutation bodies (control 5/0; each guard red under its own mutation).

  // Q2-G2-2 客户端侧：slot key 只有一份拼写（行为相同，故只能查源码）
  test('the slot key has one spelling: PACKAGE_NAME, not a second literal', () => {
    const source = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8')
    assert.equal(rowKey('win-mb-tool-git'), `${internals.PACKAGE_NAME}#win-mb-tool-git`)
    assert.ok(!source.includes('dsh-win-multi-bash#'), 'the key must be built as `${PACKAGE_NAME}#${rowId}`')
  })

  await testAsync('a save already crossing the wire is not re-entered (Q2-G1)', async () => {
    // The second save would carry the baseline the first one already spent; the
    // Host refuses that stale fence and the refusal would raise a failure banner
    // over drafts the first save cleared — nothing left for the user to correct.
    const { RowConfigForm, ROWS } = internals
    let revision = 7
    const waiters = []
    const calls = []
    const scope = {
      calls,
      getSnapshot: () => ({
        status: 'ready', writable: true, revision,
        value: { enableRunInBackground: true, gitBash: { sandbox: 'auto', probeTimeoutMs: 10000 } },
        base: { gitBash: { sandbox: 'auto' } }, user: {},
      }),
      subscribe: () => () => {},
      // The Host fence is strict equality (packages/settings/settings/src/index.ts:393-394).
      mutate: async (ops, expectedRevision) => {
        const accepted = expectedRevision === undefined || expectedRevision === revision
        calls.push({ ops, expectedRevision, accepted })
        await new Promise((settle) => { waiters.push(settle) })
        if (accepted) revision += 1
        return accepted
      },
    }
    const form = new RowConfigForm(scope, ROWS[0])
    form.edit('gitBash.probeTimeoutMs', '12345')
    const first = form.save()
    const second = form.save() // re-entrant, while the first is in flight
    for (const settle of waiters.splice(0)) settle()
    await first
    await second
    assert.equal(calls.length, 1, 'the re-entrant save must not reach mutate')
    assert.equal(form.project().failed, false, 'and it must not raise the failure banner')
    assert.equal(form.project().dirty, false, 'the accepted save cleared its drafts')
    form.dispose()
  })

  test('the stylesheet installer survives a host with no head (Q2-A1)', () => {
    // `installStyles` runs inside `ctx.effect`: a throw here takes both Configure
    // pages, the core-row badge and the note down with it.
    const { installStyles } = internals
    const head = { children: [], appendChild(node) { head.children.push(node) } }
    const documentStub = { // deliberately no `head`
      createElement(tag) {
        const node = { tag, dataset: {}, textContent: '', remove() { const at = head.children.indexOf(node); if (at >= 0) head.children.splice(at, 1) } }
        return node
      },
      querySelector: () => null, // unreachable while the installer bails out on a head-less host
    }
    const had = globalThis.document
    globalThis.document = documentStub
    try {
      assert.equal(typeof installStyles(), 'function', 'the installer still answers with a disposer')
      assert.equal(head.children.length, 0, 'and appends nothing')
      const slotRegistrations = []
      assert.doesNotThrow(() => applyWithProbes({
        locale: { register: () => () => {}, bind: () => (key) => key },
        configForms: { get: () => fakeScope(), whileServed: (names, callback) => { callback(new Set(names)); return () => {} } },
        slots: { inject: (_name, register) => register(), register: (options, component) => { slotRegistrations.push({ options, component }); return () => {} } },
        effect: (callback) => callback(),
      }), 'apply must not throw on a head-less host')
      const pages = slotRegistrations.filter((entry) => entry.options.name === 'plugins.row.config')
      assert.deepEqual(pages.map((entry) => entry.options.key), REGISTRY_ROWS.map((row) => rowKey(row.rowId)),
        'every dialect row still gets its Configure page')
    } finally {
      if (had === undefined) delete globalThis.document
      else globalThis.document = had
    }
  })

  await testAsync('an unknown key stages nothing, in edit and resetField alike (Q2-A2)', async () => {
    // The phantom draft is inert on the public surface (planOps ignores it and
    // `dirty` stays false), so this guard has to read the staged map.
    const { RowConfigForm, ROWS } = internals
    const scope = fakeScope()
    const form = new RowConfigForm(scope, ROWS[0])
    form.edit('gitBash.nonexistent', 'x')
    form.resetField('gitBash.nonexistent') // before the fix this latched a phantom draft + baseline
    assert.equal(form.staged.size, 0, 'no draft for a key no control renders')
    assert.equal(form.baseline, undefined, 'and no baseline is latched for it')
    await form.save()
    assert.deepEqual(scope.calls, [], 'a save with only phantom drafts writes nothing')
    form.dispose()
  })


  test('the bundle declares a BARE package row — the only thing that serves the browser half', () => {
    // dsh-client-modules discovers a browser half by resolving a Loader row's
    // package name to its package.json (`locatePkgJson` →
    // `exactPackageSpecifier`), and that helper answers `undefined` for a
    // subpath. A bundle whose rows are all subpaths therefore serves NO client
    // bundle at all — which is exactly how the first version of this browser
    // half failed to appear on the Plugins page.
    const exactPackageSpecifier = (specifier) => {
      if (specifier.startsWith('@')) {
        const parts = specifier.split('/')
        return parts.length === 2 && parts.every(Boolean) ? specifier : undefined
      }
      return specifier.length > 0 && !specifier.includes('/') && !specifier.includes(':') ? specifier : undefined
    }
    const patch = readFileSync(join(PLUGIN, 'cordis.patch.yml'), 'utf8')
    const rows = [...patch.matchAll(/- id: (win-mb-[\w-]+)\n\s+name: '([^']+)'/g)].map((match) => ({ id: match[1], name: match[2] }))
    assert.deepEqual(rows.map((row) => row.id).sort(), PATCH_ROWS.map((row) => row.id).sort(), 'the core row plus one row per dialect')
    const carriers = rows.filter((row) => exactPackageSpecifier(row.name) === 'dsh-win-multi-bash')
    assert.equal(carriers.length, 1, 'exactly one row must name the bare package specifier')

    // What that row loads must be a Loader-shaped plugin, and it is the row that
    // owns the family section now (the separate prompt row was merged into it).
    assert.equal(typeof packageRow.apply, 'function', 'the package main must hold the core row apply')
    assert.equal(carriers[0].name, SHELL_FAMILY_ROW_SPECIFIER, 'the core row is the section owner the tools look for')

    // And the declaration the scan reads next must be complete.
    const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dsh-win-multi-bash')
    assert.equal(manifest.dsh.client.platform, 'web')
    const clientExport = manifest.exports['./client']
    assert.equal(typeof clientExport, 'string', 'exports["./client"] must be a string path')
    assert.ok(existsSync(join(PLUGIN, clientExport)), `exports["./client"] must exist: ${clientExport}`)
  })
}

