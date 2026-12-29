// Split from smoke/audit.test.mjs (6926-8063).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  tmpdir,
  basename,
  join,
  lib,
  libUrl,
  GitBashExecutor,
  gitBashTool,
  wslBashTool,
  packageRow,
  REGISTRY_ROWS,
  fakeCtx,
  bareInstance,
  gitConfig,
  GIT_BASH,
  PLUGIN,
  bootFixture,
  callTool,
  test,
  testAsync,
  skip,
} from '../shared.mjs'

console.log('\n[A] unit: sandbox private temp guard (self-heal for the sandbox private temp root)')
{
  // The defect these pin: dsh-sandbox-local caches ONE private temp root per
  // (session, workspaceRoot) for the provider's whole lifetime
  // (`mkdtempSync(join(tmpdir(), 'dsh-'))`), and the windows-acl runner
  // refuses a missing `--temp` (exit 127), so deleting that directory out of
  // band bricks every later wrapped spawn of the session. The guard reads the
  // `--temp` the seam already handed our executor and recreates the directory
  // plus the seam's own write grant. Pinned here: the decision table (what may
  // be touched at all), every failure path, and both integration points.
  const {
    SANDBOX_TEMP_GUARD_DEFAULT, SANDBOX_TEMP_GUARD_KNOB, SANDBOX_TEMP_NAME, SANDBOX_TEMP_WATCH_MS,
    GUARD_REASONS, HEAL_OUTCOMES, SandboxTempGuard, classifySandboxTempTarget, startSandboxTempWatch,
    loadAclGrantApi, missingTempDirectoryOf, sandboxTempArgument, workspaceArgument,
    CONFINE_HOOK_CHANNEL, CONFINE_HOOK_REASONS, hookSandboxConfine,
  } = await import(libUrl('sandbox-temp-guard.js'))
  const { TOOL_LAYER_FIELDS, TERMINAL_ROWS } = await import(libUrl('tool-bash', 'types', 'registry.js'))

  // Scratch temp roots: real mkdtemp directories under the OS temp root, torn
  // down by THIS block (the guard itself never deletes anything). Forward
  // slashes keep the source free of escape surprises; path.join normalizes.
  const guardRoots = []
  const scratchRoot = () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-wmb-guard-'))
    guardRoots.push(root)
    return root
  }
  /** The seam's grant API, faked: only the calls and the derived SID matter. */
  const fakeAcl = (records) => ({
    tempWriteSid: (path) => 'SID(' + path + ')',
    AclWriteGrant: {
      create(sid) {
        records.push(['create', sid])
        return {
          add(path, standing) { records.push(['add', path, standing === true]) },
          dispose() { records.push(['dispose']) },
        }
      },
    },
  })
  /** The exact shape dsh-sandbox-local hands the runner (see windowsAclRunnerArgv). */
  const runnerArgv = (workspace, temp) => [
    'node', 'runner.js', '--workspace', workspace, '--temp', temp,
    '--mode', 'workspace-write', '--write-sid', 'S-1-4-1-1', '--temp-write-sid', 'S-1-4-1-1-1',
    '--', 'bash', '-c', 'exit 0',
  ]

  test('sandboxTempArgument(): reads the runner flag, prefers it over the wrapped command, stops at --', () => {
    const temp = join('C:/Temp', 'dsh-Ab12Cd')
    assert.equal(sandboxTempArgument(runnerArgv('C:/ws', temp)), temp)
    assert.equal(sandboxTempArgument(['n', 'r', '--temp=' + temp]), temp)
    // The wrapped command's own --temp token sits AFTER the separator and must
    // never be mistaken for the runner's flag.
    assert.equal(sandboxTempArgument(['n', 'r', '--workspace', 'C:/ws', '--', 'bash', '-c', 'echo --temp /evil']), undefined)
    assert.equal(sandboxTempArgument(['n', 'r', '--temp-write-sid', 'S-1-4-1-1-1', '--']), undefined)
    assert.equal(sandboxTempArgument(['n', 'r']), undefined)
    assert.equal(sandboxTempArgument(undefined), undefined)
  })

  test('workspaceArgument(): the runner workspace only, never the wrapped command arguments', () => {
    assert.equal(workspaceArgument(runnerArgv('C:/ws', 'C:/Temp/dsh-Ab12Cd')), 'C:/ws')
    assert.equal(workspaceArgument(['n', 'r', '--', '--workspace', 'C:/evil']), undefined)
    assert.equal(workspaceArgument(undefined), undefined)
  })

  test('missingTempDirectoryOf(): finds the runner signature and ignores everything else', () => {
    const named = join('C:/Users/x/AppData/Local/Temp', 'dsh-Ab12Cd')
    assert.equal(missingTempDirectoryOf('windows-acl-run: --temp is not an existing directory: ' + named + '\n'), named)
    assert.equal(missingTempDirectoryOf('bash: line 1: oops\n'), undefined)
    assert.equal(missingTempDirectoryOf('--temp is not an existing directory: '), undefined)
    assert.equal(missingTempDirectoryOf(undefined), undefined)
  })

  test('the accepted name shape is the one mkdtemp really produces (measured, not guessed)', () => {
    const root = scratchRoot()
    for (let i = 0; i < 25; i += 1) {
      const made = mkdtempSync(join(root, 'dsh-'))
      const name = made.slice(root.length + 1)
      assert.ok(SANDBOX_TEMP_NAME.test(name), 'mkdtemp produced a name the guard would refuse: ' + name)
      assert.ok(/^[A-Za-z0-9]{6}$/.test(name.slice(4)), 'mkdtemp alphabet changed: ' + name)
    }
    // The neighbouring private directories the seam also creates must NOT
    // qualify: only `dsh-` + exactly six alphanumerics is a private temp root.
    for (const other of ['dsh-acl-skill-Ab12Cd', 'dsh-Ab12C', 'dsh-Ab12Cde', 'dsh-ab12c-', 'dsh-acl-locks', 'dsh-spill-gZMl5U', 'Temp'])
      assert.ok(!SANDBOX_TEMP_NAME.test(other), 'the guard would accept a non-private-root shape: ' + other)
  })

  test('classification: only a MISSING dsh-<6> direct child of a temp root may be healed', () => {
    const root = 'G:/TempRoot'
    const ws = 'G:/LAB/ws'
    const kind = (path, options = {}) => classifySandboxTempTarget(path, {
      tempRoots: [root], workspaceRoots: [ws], exists: () => false, ...options,
    })
    const target = join(root, 'dsh-Ab12Cd')
    assert.deepEqual(kind(target), { action: 'heal', reason: 'missing', path: target, tempRoot: root })
    assert.equal(kind(target, { exists: () => true, stat: () => ({ isDirectory: () => true }) }).reason, GUARD_REASONS.ALREADY_EXISTS)
    assert.equal(kind(target, { exists: () => true, stat: () => ({ isDirectory: () => false }) }).reason, GUARD_REASONS.EXISTS_NOT_DIRECTORY)
    assert.equal(kind(target, { exists: () => { throw new Error('EACCES') } }).reason, GUARD_REASONS.EXISTS_NOT_DIRECTORY)
    assert.equal(kind('').reason, GUARD_REASONS.BAD_PATH)
    assert.equal(kind('dsh-Ab12Cd').reason, GUARD_REASONS.NOT_ABSOLUTE)
    assert.equal(kind(join('G:/elsewhere', 'dsh-Ab12Cd')).reason, GUARD_REASONS.OUTSIDE_TEMP_ROOT)
    assert.equal(kind(join(root, 'sub', 'dsh-Ab12Cd')).reason, GUARD_REASONS.NOT_DIRECT_CHILD)
    assert.equal(kind(root).reason, GUARD_REASONS.NOT_DIRECT_CHILD)
    assert.equal(kind(join(root, 'dsh-Ab12C')).reason, GUARD_REASONS.NAME_SHAPE)
    assert.equal(kind(join(root, 'dsh-acl-skill-Ab12Cd')).reason, GUARD_REASONS.NAME_SHAPE)
    assert.equal(kind(join(root, 'dsh-Ab12Cd'), { workspaceRoots: [root] }).reason, GUARD_REASONS.INSIDE_WORKSPACE)
    assert.equal(kind(join(root, 'dsh-Ab12Cd'), { workspaceRoots: [] }).action, 'heal')
  })

  test('classification: shape and scope are decided BEFORE existence', () => {
    // An existing, wrongly-shaped path must be refused for its SHAPE — the
    // reason a guard declines is evidence, and it has to name the real one.
    const verdict = classifySandboxTempTarget(join('G:/TempRoot', 'not-a-private-root'), {
      tempRoots: ['G:/TempRoot'], workspaceRoots: [],
      exists: () => true, stat: () => ({ isDirectory: () => true }),
    })
    assert.equal(verdict.reason, GUARD_REASONS.NAME_SHAPE)
  })

  test('the guard can only ever create: its own fs seam has no deleting or writing operation', () => {
    assert.deepEqual(Object.keys(new SandboxTempGuard({}).fs()).sort(), ['exists', 'mkdir', 'readdir', 'stat'])
  })

  test('...and the module SOURCE carries no deleting or writing call at all (F3)', () => {
    // The seam above is the module's OWN factory, so pinning its key set proves
    // nothing about the module: a reviewer added a real `unlinkSync` import and
    // call inside `heal()` and every assertion here stayed green. This reads the
    // source, which is what makes "nothing is ever deleted" the enforced invariant
    // its header claims rather than a property nobody checks.
    const source = readFileSync(join(PLUGIN, 'lib', 'sandbox-temp-guard.js'), 'utf8')
    // Comments are stripped first: the module's own prose explains that a manual
    // `rmdir` out of band is what it exists to survive, and a naive substring
    // check flagged that documentation as a deletion call.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const forbidden of ['unlink', 'rmSync', 'rmdir', 'rename(', 'writeFile', 'appendFile', 'truncate', 'createWriteStream', 'chmod'])
      assert.ok(!code.includes(forbidden), 'sandbox-temp-guard.js must never call ' + forbidden)
    // ...and its filesystem surface stays exactly the three read/create imports.
    const imported = /import\s*\{([^}]*)\}\s*from\s*['"]node:fs['"]/.exec(source)
    assert.ok(imported !== null, 'the fs import must stay explicit')
    assert.deepEqual(imported[1].split(',').map((name) => name.trim()).sort(), ['existsSync', 'mkdirSync', 'readdirSync', 'statSync'])
  })

  test('the self-heal switch is listed ONCE, on the package row, never on a tool row', () => {
    assert.deepEqual(TOOL_LAYER_FIELDS.map((knob) => knob.key), ['enableRunInBackground', 'promoteOnTimeout'], 'every tool-layer knob is declared once, in the order the page shows it')
    // The deployment-wide self-heal switch is NOT a tool-layer field any more: it is
    // declared once on the package row, so no tool row repeats it, no row page shows
    // it, and there is no per-row override left to disagree with it.
    for (const tool of [gitBashTool, wslBashTool]) {
      assert.ok(!(SANDBOX_TEMP_GUARD_KNOB in tool.Config({})), 'a tool row must not carry the deployment-wide switch')
      assert.equal(tool.Config.dict[SANDBOX_TEMP_GUARD_KNOB], undefined, 'and it must not be reachable as a row option either')
    }
    // The switch belongs to the rows that RUN a confined command (the dialect
    // rows). The terminal row deliberately does NOT carry it: a PTY session is
    // never wrapped by the sandbox seam, so a switch there would be a control
    // that cannot do anything — the opposite of what this file exists to prevent.
    for (const row of REGISTRY_ROWS) {
      // THE SWITCH IS LISTED ONCE, on the package row (its own Config): a tool row
      // must not repeat it, because four copies of one deployment-wide knob is
      // exactly the drift a single top-level switch exists to prevent.
      assert.ok(!row.fields.some((knob) => knob.key === SANDBOX_TEMP_GUARD_KNOB), row.rowId + ' must not repeat the deployment-wide switch')
    }
  })

  test('the self-heal switch comes from the package row only: the per-row override is gone', () => {
    const bare = bareInstance(GitBashExecutor, { config: gitConfig() })
    assert.equal(bare.sandboxTempGuardEnabled, SANDBOX_TEMP_GUARD_DEFAULT)
    assert.equal(typeof bare.attachToolLayer, 'undefined', 'the removed override seam must not come back')
    // Starting the watch is still a chainable, idempotent call on the row's context.
    const chained = bare.startTempWatch({ effect: () => () => {} })
    assert.equal(chained, bare)
    assert.equal(bare.startTempWatch({ effect: () => () => {} }), bare)
  })

  assert.ok(Number.isFinite(SANDBOX_TEMP_WATCH_MS) && SANDBOX_TEMP_WATCH_MS >= 1000,
    'the watch interval must be a real interval, not 0/NaN (that would spin the host)')

  // The third channel, and the only one that reaches a row whose probe verdict is
  // negative — the case this machine is actually in: the windows-acl runner cannot
  // start MSYS bash (probe failed => the row never confines again), while the HARNESS
  // keeps using the same (session, workspace root) private root. Deleting that root
  // then bricks every confined tool the harness runs until a human rebuilds it; the
  // repair itself needs no elevation, because the host process is not confined.
  await testAsync('ensureSeen(): the watch repairs a root that vanished after the probe, with no confined run', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    const records = []
    const warnings = []
    const guard = new SandboxTempGuard({
      tempRoots: () => [root],
      warn: (key, message) => warnings.push(key + ': ' + message),
      internals: { aclApi: async () => fakeAcl(records) },
    })
    await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', missing) }, { mode: 'read-only', workspaceRoot: 'C:/ws' })
    assert.ok(existsSync(missing), 'the one confine call a never-confining row makes still creates the root')
    rmSync(missing, { recursive: true, force: true })
    records.length = 0
    warnings.length = 0
    const repaired = await guard.ensureSeen()
    assert.equal(repaired.length, 1, 'the watch repairs exactly the vanished root')
    assert.equal(repaired[0].channel, 'temp-watch')
    assert.equal(repaired[0].action, 'heal')
    assert.ok(existsSync(missing), 'the root the shared seam hands out must exist again')
    assert.deepEqual(records, [['create', 'SID(' + missing + ')'], ['add', missing, true], ['dispose']])
    assert.equal(warnings.length, 1)
    // Cheap when nothing is wrong: a tick over a healthy root touches neither fs nor ACL.
    records.length = 0
    assert.deepEqual(await guard.ensureSeen(), [])
    assert.deepEqual(records, [], 'a healthy root must not be re-granted on every tick')
  })

  await testAsync('ensureSeen(): the row switch stops the watch too, and remembers nothing to repair', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    let mkdirCalls = 0
    const guard = new SandboxTempGuard({
      enabled: () => false,
      tempRoots: () => [root],
      internals: { mkdir: () => { mkdirCalls += 1 }, aclApi: async () => fakeAcl([]) },
    })
    guard.remember({ argv: runnerArgv('C:/ws', missing) }, {})
    assert.deepEqual(await guard.ensureSeen(), [], 'a disabled guard repairs nothing')
    assert.equal(mkdirCalls, 0, 'and never touches the filesystem')
  })

  await testAsync('startTempWatch(): the base registers ONE disposable timer, and a tick heals in the host', async () => {
    const { ShellExecutorBase: Base } = await import(libUrl('shell-executor.js'))
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    let disposer
    let effectLabel = ''
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', missing) }, {})
    rmSync(missing, { recursive: true, force: true })
    // The real prototype (a tick calls sibling methods, and a plain object crashed
    // the whole audit), with the class's GETTERS shadowed by own data properties:
    // neither Object.assign nor a spread can overwrite `tempGuard`.
    const hostInstance = (fields) => {
      const made = Object.create(Base.prototype)
      for (const [key, value] of Object.entries(fields)) Object.defineProperty(made, key, { value, writable: true, configurable: true })
      return made
    }
    const host = hostInstance({
      tempGuard: guard,
      tempWatchMs: 5,
      tempWatchStarted: false,
      sandboxTempGuardEnabled: true,
      warnOnce: () => {},
      ctx: { effect: (callback, label) => { effectLabel = label; disposer = callback() } },
    })
    assert.equal(Base.prototype.startTempWatch.call(host), host)
    assert.ok(typeof disposer === 'function', 'the timer must be disposable through ctx.effect')
    assert.ok(effectLabel.includes('temp watch'), String(effectLabel))
    await new Promise((done) => setTimeout(done, 60))
    assert.ok(existsSync(missing), 'one tick must repair the vanished root')
    disposer()
    // Registering twice would leave a second interval behind on every call.
    const twice = hostInstance({
      tempGuard: guard, tempWatchMs: 5, tempWatchStarted: true, sandboxTempGuardEnabled: true, warnOnce: () => {},
      ctx: { effect: () => { throw new Error('must not register a second timer') } },
    })
    assert.equal(Base.prototype.startTempWatch.call(twice), twice)
    // A tick with no working guard must be REPORTED, never thrown out of the timer:
    // an uncaught throw here takes the whole host down (measured, this file).
    const broken = hostInstance({
      tempGuard: undefined,
      tempWatchMs: 5,
      tempWatchStarted: false,
      sandboxTempGuardEnabled: true,
      warnOnce: undefined,
      ctx: { effect: (callback) => callback() },
    })
    assert.equal(Base.prototype.startTempWatch.call(broken), broken)
    await new Promise((done) => setTimeout(done, 40))
  })

  await testAsync('ensureTempRootUsable(): with nothing remembered it ASKS the seam, then heals what the seam requires', async () => {
    const { ShellExecutorBase: Base } = await import(libUrl('shell-executor.js'))
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    let confineCalls = 0
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    const host = Object.create(Base.prototype)
    for (const [key, value] of Object.entries({
      tempGuard: guard,
      sandboxTempGuardEnabled: true,
      warnSilentlyOnce: () => {},
      ctx: {
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:/ws' }) },
        sandbox: { confine: async () => { confineCalls += 1; return { argv: runnerArgv('C:/ws', missing), temp: missing } } },
      },
    })) Object.defineProperty(host, key, { value, writable: true, configurable: true })
    // The premise of this machine: the probe threw INSIDE the seam, so this row never
    // reached ensureArgvUsable and the guard knows no root at all.
    assert.equal(guard.seenTempArgvs.length, 0)
    await Base.prototype.ensureTempRootUsable.call(host)
    assert.equal(confineCalls, 1, 'it must ask the seam exactly once')
    assert.ok(existsSync(missing), 'the root the seam is about to require must exist afterwards')
    assert.equal(guard.seenTempArgvs.length, 1, 'and it is remembered for the steady state')
    await Base.prototype.ensureTempRootUsable.call(host)
    assert.equal(confineCalls, 1, 'the steady state must not call the seam again')
  })

  await testAsync('confineRun(): by the time it returns, the seam argv is usable — the spawn never sees a missing --temp', async () => {
    const { ShellExecutorBase: Base } = await import(libUrl('shell-executor.js'))
    const root = scratchRoot()
    const missing = join(root, 'dsh-Qq77Ww')
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    const host = Object.create(Base.prototype)
    for (const [key, value] of Object.entries({
      tempGuard: guard,
      sandboxTempGuardEnabled: true,
      tempWatchStarted: true,
      warnOnce: () => {},
      warnSilentlyOnce: () => {},
      ctx: {
        sandbox: { confine: async (argv) => ({ argv: runnerArgv('C:/ws', missing), temp: missing }) },
      },
    })) Object.defineProperty(host, key, { value, writable: true, configurable: true })
    // The premise: the seam hands back an argv naming a root that is GONE. The
    // caller spawns whatever this call returns, so the repair has to be inside it.
    assert.ok(!existsSync(missing), 'the premise is a missing private root')
    const policy = { mode: 'workspace-write', workspaceRoot: 'C:/ws' }
    const confined = await Base.prototype.confineRun.call(host, ['bash', '-c', 'echo hi'], policy, undefined)
    const temp = sandboxTempArgument(confined.argv)
    assert.equal(temp, missing, 'the seam result is returned unmodified')
    assert.ok(existsSync(temp), 'and the root it names exists BEFORE the caller can spawn it')
  })

  // `testAsync`, not `test`: with the synchronous helper an assertion failure here is an
  // uncaught rejection that aborts the whole file (later cases never run, and the ✓ is
  // printed before the assertion), which is exactly how this case first hid a bug.
  await testAsync('the interval is a LIVE value: the knob applies without a reload, and has a floor', async () => {
    const mod = await import(libUrl('sandbox-temp-guard.js'))
    assert.equal(typeof mod.getSandboxTempWatchMs, 'function', 'the live value must be readable')
    assert.equal(typeof mod.setSandboxTempWatchMs, 'function', 'and writable by the package row')
    assert.equal(mod.getSandboxTempWatchMs(), mod.SANDBOX_TEMP_WATCH_MS, 'it starts at the shipped default')
    // Module state is shared with every other test in this file, so the value is
    // restored: a leaked 2000 would silently couple later cases to this one.
    const shipped = mod.getSandboxTempWatchMs()
    try {
      assert.equal(mod.setSandboxTempWatchMs(2000), 2000, 'a value from the page is taken as-is')
      assert.equal(mod.getSandboxTempWatchMs(), 2000, 'and read back live, with no reload')
      assert.equal(mod.setSandboxTempWatchMs(5), mod.SANDBOX_TEMP_WATCH_MS_MIN, 'a value under the floor is CLAMPED UP, never silently ignored')
      assert.equal(mod.setSandboxTempWatchMs('nonsense'), mod.SANDBOX_TEMP_WATCH_MS, 'a non-number falls back to the shipped default')
      // A live source (what the package row publishes) is resolved on every read.
      let asked = 3000
      assert.equal(mod.setSandboxTempWatchMs(() => asked), 3000, 'an accessor is accepted')
      asked = 4000
      assert.equal(mod.getSandboxTempWatchMs(), 4000, 'and re-read after the handle changes')
    } finally {
      mod.setSandboxTempWatchMs(shipped)
      assert.equal(mod.getSandboxTempWatchMs(), shipped, 'the live value must be left as it was found')
    }
    assert.ok(mod.SANDBOX_TEMP_WATCH_MS <= 10_000, 'the shipped default is the timelier one')
  })

  // REGRESSION GUARD (review of the previous commit found this whole family missing).
  // A `.volatile()` field arrives in `apply` as a live handle, not as a value: comparing
  // the handle to `false` kept the OFF path from ever existing, `Number(handle)` was NaN
  // so the interval knob was ignored, and the handle handed to `setTimeout` was coerced
  // to 1 ms — a synchronous `%TEMP%` listing about a thousand times a second.
  await testAsync('the package row resolves its .volatile() knobs to live VALUES, not to handles', async () => {
    const plugin = await import(libUrl('index.js'))
    const guardApi = await import(libUrl('sandbox-temp-guard.js'))
    let enabled = false
    let asked = 1500
    const resolved = { guardSandboxTemp: { get: () => enabled }, tempWatchMs: { get: () => asked } }
    const disposers = []
    // `apply` returns early without a `systemPrompt` service; the guard is published first.
    plugin.apply({ logger: { warn: () => {} }, effect: (callback) => { const off = callback(); disposers.push(off); return off; } }, resolved)
    assert.equal(guardApi.getSandboxTempGuardEnabled(), false, 'off must mean OFF, not a truthy handle')
    assert.equal(guardApi.getSandboxTempWatchMs(), 1500, 'the interval must land as a NUMBER, not a handle')
    enabled = true
    asked = 2500
    assert.equal(guardApi.getSandboxTempGuardEnabled(), true, 'a later page change is seen without re-running apply')
    assert.equal(guardApi.getSandboxTempWatchMs(), 2500, 'and so is the interval')
    for (const off of disposers) if (typeof off === 'function') off()
    guardApi.setSandboxTempGuardEnabled(true)
    guardApi.setSandboxTempWatchMs(guardApi.SANDBOX_TEMP_WATCH_MS)
  })

  test("the plugin row declares the switch, and the client lists it at the TOP level", () => {
    // The Host serves a settings namespace only when the row declares a Config, and
    // the official page renders a bundle config card only for plugins.bundle.config
    // keyed by the PACKAGE name — a row-level form alone can never reach the top.
    const index = readFileSync(join(PLUGIN, 'lib', 'index.js'), 'utf8')
    assert.ok(index.includes('guardSandboxTemp'), 'the package row must declare the switch')
    // `.volatile()` fields arrive as live handles, so the row must READ THROUGH them: the
    // previous form compared the handle itself to false and silently killed the OFF path.
    assert.ok(index.includes('live(config.guardSandboxTemp) !== false'), 'the switch must be resolved through its handle')
    assert.ok(index.includes('setSandboxTempWatchMs(() => live(config.tempWatchMs))'), 'and the interval published as a live source')
    assert.ok(!index.includes('intervalMs: config.tempWatchMs'), 'a raw handle must never reach the timer')
    assert.ok(index.includes('z.boolean().default(SANDBOX_TEMP_GUARD_DEFAULT)'), 'the switch defaults to the guard default')
    assert.ok(index.includes('z.natural().default(SANDBOX_TEMP_WATCH_MS)'), 'and the interval to the watch constant')
    // Volatile is not decoration: a plain field is served read-only, and the page
    // then reports the row as unconfigurable instead of rendering the switch.
    assert.ok(index.includes('guardSandboxTemp: z.boolean().default(SANDBOX_TEMP_GUARD_DEFAULT).volatile()'), 'the switch must be volatile')
    assert.ok(index.includes('tempWatchMs: z.natural().default(SANDBOX_TEMP_WATCH_MS).volatile()'), 'and so must the interval')
    const client = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8')
    assert.ok(client.includes('plugins.bundle.config'), 'the client must register the top-level seat')
    // The switch card is offered at every key a deployment might ask that seat with:
    // the bundle seat under the served namespace, and under the package name.
    assert.ok(!client.includes('["plugins.row.config", rowKey(CORE_ROW_ID)]'), 'the core row page must not carry it')
    assert.ok(client.includes('["plugins.bundle.config", CORE_ROW_ID]'), 'the bundle seat under the served namespace')
    assert.ok(client.includes('["plugins.bundle.config", PACKAGE_NAME]'), 'and under the package name the contract words it with')
    // The same core form is also a Settings panel page. A `settings.section`
    // registration needs its own localized label; without one it renders as an
    // unlabelled navigation entry.
    assert.ok(client.includes('ctx.slots.inject("settings.section"'), 'the Settings panel carries the core form section')
    assert.ok(client.includes('label: () =>'), 'the section registration supplies a localized label')
    assert.ok(client.includes('"settings.nav"'), 'the nav label comes from the dictionary, in both languages')
  })

  await testAsync('pwsh policy exposes three volatile modes and defaults to off', async () => {
    const policy = await import(libUrl('pwsh-policy.js'))
    assert.deepEqual([...policy.PWSH_POLICY_VALUES], ['off', 'prefer', 'hide'])
    assert.equal(policy.PWSH_POLICY_DEFAULT, 'off')
    const empty = packageRow.Config({})
    assert.equal(empty.pwshPolicy.get(), 'off', 'the default leaves pwsh untouched')
    for (const mode of policy.PWSH_POLICY_VALUES) {
      assert.equal(packageRow.Config({ pwshPolicy: mode }).pwshPolicy.get(), mode)
    }
    assert.throws(() => packageRow.Config({ pwshPolicy: 'bogus' }), 'unknown modes must not pass config validation')
  })

  await testAsync('pwsh policy follows the visible alternate shells and live setting changes per scope', async () => {
    const policy = await import(libUrl('pwsh-policy.js'))
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const rows = "\n- id: win-mb-tool-git\n  name: 'dsh-win-multi-bash/tool-git-bash'\n  config:\n    gitBash:\n      bashPath: '" + GIT_BASH + "'\n- id: tool-pwsh\n  name: '@deepseek-ai/dsh-tool-pwsh'\n"
    const ctx = await bootFixture(rows, 'fixture.pwsh-policy.yml')
    let mode = 'off'
    let controller
    let scope
    let peerScope
    const tick = () => new Promise((resolve) => setImmediate(resolve))
    try {
      controller = policy.installPwshPolicy(ctx, () => mode)
      const agent = { id: 'pwsh-policy-agent', session: { id: 'pwsh-policy-session' }, ctx: null }
      scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ctx.emit('agent/created', { agent, source: 'audit' })
      await tick()
      const names = () => ctx.tools.getAll(agent).map((tool) => tool.name)
      assert.ok(names().includes('git_bash'), 'the fixture has an alternate shell')
      assert.ok(names().includes('pwsh'))
      assert.ok(ctx.tools.getAll().some((tool) => tool.name === 'pwsh'), 'unscoped tool list is unchanged in off mode')
      let current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(current.sections.some((section) => section.name === 'tool:pwsh'), 'pwsh prompt is present in off mode')
      assert.ok(!renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT))
      mode = 'prefer'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 1)
      await tick()
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'prefer mode injects the live preference for an agent with an alternate shell')
      assert.ok(current.sections.some((section) => section.name === 'tool:pwsh'))
      let noPwsh = scope.ctx.get('tools').restrict({ deny: ['pwsh'] })
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(!renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'prefer mode stays silent when pwsh itself is not visible to the scope')
      noPwsh()
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'and the preference returns once pwsh is visible again')
      let onlyAlt = scope.ctx.get('tools').restrict({ deny: ['git_bash'] })
      controller.reconcile()
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(!renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'without another visible shell the preference disappears')
      assert.ok(current.sections.some((section) => section.name === 'tool:pwsh'))
      onlyAlt()
      controller.reconcile()
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'and returns when an alternate shell is visible again')
      mode = 'hide'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 2)
      await tick()
      assert.ok(!names().includes('pwsh'), 'hide removes pwsh from the model-facing definitions for this agent')
      assert.ok(names().includes('git_bash'))
      assert.ok(ctx.tools.getAll().some((tool) => tool.name === 'pwsh'), 'other scopes keep their pwsh definition')
      const peer = { id: 'pwsh-policy-peer', session: { id: 'pwsh-policy-peer-session' }, ctx: null }
      peerScope = createScope(ctx, peer)
      peer.ctx = peerScope.ctx
      const peerOnlyPwsh = peerScope.ctx.get('tools').restrict({ deny: ['git_bash'] })
      ctx.emit('agent/created', { agent: peer, source: 'audit' })
      await tick()
      assert.ok(ctx.tools.getAll(peer).some((tool) => tool.name === 'pwsh'), 'a peer scope with no alternate shell keeps pwsh in hide mode')
      assert.ok(!names().includes('pwsh'), 'and the peer does not change the restricted agent')
      peerOnlyPwsh()
      await peerScope.dispose()
      peerScope = undefined
      current = await ctx.systemPrompt.assemble({ scope: agent })
      const clearedPwsh = current.sections.find((section) => section.name === 'tool:pwsh')
      assert.ok(clearedPwsh !== undefined && clearedPwsh.text === '', 'hide clears pwsh standalone prompt guidance for this scope without omitting the section')
      assert.ok(!renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT))
      const denied = await callTool(ctx, 'pwsh', { description: 'try pwsh while another shell is visible', command: 'Write-Output pwsh-policy-should-not-run' }, { agent })
      assert.equal(denied.isError, true, 'a direct pwsh call is refused while hidden')
      const deniedText = (denied.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
      assert.match(deniedText, /pwsh/i)
      assert.ok(!deniedText.includes('pwsh-policy-should-not-run'), 'the refused call did not execute the command')
      onlyAlt = scope.ctx.get('tools').restrict({ deny: ['git_bash'] })
      controller.reconcile()
      assert.ok(names().includes('pwsh'), 'hide mode leaves pwsh alone when no alternate shell is visible')
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(current.sections.some((section) => section.name === 'tool:pwsh'))
      onlyAlt()
      controller.reconcile()
      assert.ok(!names().includes('pwsh'), 'restoring the alternate shell hides pwsh again')
      const lurker = { id: 'pwsh-policy-unreconciled', session: { id: 'pwsh-policy-unreconciled-session' }, ctx: null }
      const lurkerScope = createScope(ctx, lurker)
      lurker.ctx = lurkerScope.ctx
      assert.ok(ctx.tools.getAll(lurker).some((tool) => tool.name === 'pwsh'), 'guard test: this agent was never reconciled, so its schema still has pwsh')
      const guarded = await callTool(ctx, 'pwsh', { description: 'bypass the schema filter', command: 'Write-Output guard-must-refuse' }, { agent: lurker })
      assert.equal(guarded.isError, true, 'the global guard refuses an unreconciled agent')
      assert.match((guarded.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join(''), /pwsh/i)
      await lurkerScope.dispose()
      mode = 'off'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 3)
      await tick()
      assert.ok(names().includes('pwsh'), 'switching the setting off restores the agent definition')
      mode = 'hide'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 4)
      await tick()
      assert.ok(!names().includes('pwsh'), 'the live setting applies again before disposal')
      controller.dispose()
      assert.ok(names().includes('pwsh'), 'disposing the controller releases its pwsh restriction')
      current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(!current.sections.some((section) => section.name === policy.PWSH_POLICY_SECTION_NAME), 'disposing the controller also removes its prompt section')
    } finally {
      controller?.dispose?.()
      await peerScope?.dispose?.()
      await scope?.dispose?.()
      await ctx.fiber.dispose()
    }
  })

  await testAsync('pwsh policy hide withdraws a tool:pwsh section already admitted to a Session', async () => {
    const policy = await import(libUrl('pwsh-policy.js'))
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const { Session } = await import('@deepseek-ai/dsh-session-store')
    const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const rows = "\n- id: win-mb-tool-git\n  name: 'dsh-win-multi-bash/tool-git-bash'\n  config:\n    gitBash:\n      bashPath: '" + GIT_BASH + "'\n- id: tool-pwsh\n  name: '@deepseek-ai/dsh-tool-pwsh'\n"
    const ctx = await bootFixture(rows, 'fixture.pwsh-policy-admission.yml')
    let mode = 'off'
    let controller
    let scope
    const tick = () => new Promise((resolve) => setImmediate(resolve))
    const guidance = 'Non-zero exits are reported as `[exit code: N]`'
    try {
      controller = policy.installPwshPolicy(ctx, () => mode)
      const agent = { id: 'pwsh-policy-admission-agent', session: { id: 'pwsh-policy-admission-session' }, ctx: null }
      scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ctx.emit('agent/created', { agent, source: 'audit' })
      await tick()
      const data = await ctx.sessionData.create('pwsh-policy-admission-log', { cwd: process.cwd() })
      const session = Session.fromData(data, { mode: 'create' })
      const commit = (assembly) => {
        for (const update of assembly.systemUpdates(false)) {
          session.append('system/message', { turn: 0, step: 0, message: update.message }, update.intent)
        }
      }
      let admitted = await ctx.systemPrompt.assemble({ scope: agent, session })
      commit(admitted)
      assert.ok(renderPrompt(admitted).includes(guidance), 'precondition: off mode admits the pwsh guidance into the Session')
      mode = 'hide'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 1)
      await tick()
      admitted = await ctx.systemPrompt.assemble({ scope: agent, session })
      const hidden = admitted.sections.find((section) => section.name === 'tool:pwsh')
      assert.ok(hidden !== undefined && hidden.text === '', 'hide clears the tool:pwsh section with empty text instead of omitting it')
      const updates = admitted.systemUpdates(false)
      assert.equal(updates.length, 1, 'one system update withdraws the admitted guidance')
      const notice = updates[0].message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      assert.match(notice, /The earlier instructions from tool:pwsh no longer apply\./, 'the update tells the model the earlier pwsh instructions no longer apply')
      commit(admitted)
      admitted = await ctx.systemPrompt.assemble({ scope: agent, session })
      assert.equal(admitted.systemUpdates(false).length, 0, 'the withdrawn guidance stays withdrawn on later assemblies')
      assert.ok(!renderPrompt(admitted).includes(guidance), 'later assemblies no longer render the pwsh guidance')
    } finally {
      controller?.dispose?.()
      await scope?.dispose?.()
      await ctx.fiber.dispose()
    }
  })

  await testAsync('pwsh policy resolves registrations through a PTC-style root', async () => {
    const policy = await import(libUrl('pwsh-policy.js'))
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const rows = "\n- id: win-mb-tool-git\n  name: 'dsh-win-multi-bash/tool-git-bash'\n  config:\n    gitBash:\n      bashPath: '" + GIT_BASH + "'\n- id: tool-pwsh\n  name: '@deepseek-ai/dsh-tool-pwsh'\n"
    const ctx = await bootFixture(rows, 'fixture.pwsh-policy-ptc.yml')
    let mode = 'off'
    let controller
    let scope
    let unsetRoot
    const tick = () => new Promise((resolve) => setImmediate(resolve))
    try {
      controller = policy.installPwshPolicy(ctx, () => mode)
      const agent = { id: 'pwsh-policy-ptc-agent', session: { id: 'pwsh-policy-ptc-session' }, ctx: null }
      scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      const runCode = { name: 'run_code', description: 'PTC program entry', parameters: {}, execute: async () => ({ isError: false, content: [] }) }
      const ptcRoot = {
        include: () => () => {},
        get: (name) => name === 'run_code' ? runCode : undefined,
        getAll: () => [runCode],
      }
      unsetRoot = scope.ctx.get('tools').setRoot(ptcRoot)
      ctx.emit('agent/created', { agent, source: 'audit' })
      await tick()
      assert.deepEqual(ctx.tools.getAll(agent).map((tool) => tool.name), ['run_code'], 'the PTC-style root lists only run_code, like a real PTC root')
      assert.ok(policy.hasVisibleTool(ctx.tools, agent, 'git_bash'), 'the registration lookup still sees git_bash under a PTC-style root')
      assert.ok(policy.hasVisibleTool(ctx.tools, agent, 'pwsh'), 'and sees pwsh')
      assert.ok(policy.otherShellAvailable(ctx.tools, agent), 'so an alternate shell counts as visible')
      mode = 'prefer'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 1)
      await tick()
      let current = await ctx.systemPrompt.assemble({ scope: agent })
      assert.ok(renderPrompt(current).includes(policy.PWSH_POLICY_PREFER_TEXT), 'prefer applies under a PTC-style root')
      mode = 'hide'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 2)
      await tick()
      const lookup = typeof ctx.tools.getRegistration === 'function'
        ? (name, viewer) => ctx.tools.getRegistration(name, viewer)
        : (name, viewer) => ctx.tools.registered(name, viewer)
      assert.equal(lookup('git_bash', agent) === undefined, false, 'the lookup still sees the alternate shell')
      assert.equal(lookup('pwsh', agent), undefined, 'hide restricts pwsh for the agent even under a PTC-style root')
      mode = 'off'
      ctx.emit('settings/document-updated', 'win-mb-plugin', 3)
      await tick()
      assert.notEqual(lookup('pwsh', agent), undefined, 'switching off restores pwsh under the PTC-style root')
    } finally {
      try { unsetRoot?.() } catch { /* the scope below releases it too */ }
      controller?.dispose?.()
      await scope?.dispose?.()
      await ctx.fiber.dispose()
    }
  })

  await testAsync('the shipped core row applies pwshPolicy: hide to a real agent scope', async () => {
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const rows = [
      '',
      '- id: win-mb-plugin',
      '  name: dsh-win-multi-bash',
      '  config:',
      '    pwshPolicy: hide',
      '- id: win-mb-tool-git',
      '  name: dsh-win-multi-bash/tool-git-bash',
      '  config:',
      '    gitBash:',
      "      bashPath: '" + GIT_BASH + "'",
      '- id: tool-pwsh',
      "  name: '@deepseek-ai/dsh-tool-pwsh'",
      '',
    ].join('\n')
    const ctx = await bootFixture(rows, 'fixture.pwsh-policy-core.yml')
    let scope
    try {
      const agent = { id: 'pwsh-policy-core-agent', session: { id: 'pwsh-policy-core-session' }, ctx: null }
      scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ctx.emit('agent/created', { agent, source: 'audit' })
      await new Promise((resolve) => setImmediate(resolve))
      assert.ok(ctx.tools.getAll().some((tool) => tool.name === 'pwsh'), 'the unscoped root stays untouched')
      assert.ok(!ctx.tools.getAll(agent).some((tool) => tool.name === 'pwsh'), 'the core row config hides pwsh in the agent scope')
      assert.ok(ctx.tools.getAll(agent).some((tool) => tool.name === 'git_bash'), 'the alternate shell stays visible')
    } finally {
      await scope?.dispose?.()
      await ctx.fiber.dispose()
    }
  })

  await testAsync("startSandboxTempWatch(): the row switch off means no repair at all", async () => {
    const root = scratchRoot()
    const victim = join(root, 'dsh-Ab12Cd')
    mkdirSync(victim)
    // A pre-built guard carries its own switch, so this one is built OFF: the point
    // is that the driver repairs nothing at all when the deployment turned it off.
    const guard = new SandboxTempGuard({ enabled: () => false, tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    let disposer
    startSandboxTempWatch({ effect: (callback) => { disposer = callback() } }, { guard, intervalMs: 5 })
    rmSync(victim, { recursive: true, force: true })
    await new Promise((done) => setTimeout(done, 40))
    assert.ok(!existsSync(victim), 'a disabled guard must not recreate anything')
    disposer()
  })

  await testAsync('rememberAmbient()/ensureAmbient(): a root learned from the listing is rebuilt when it vanishes', async () => {
    const root = scratchRoot()
    const victim = join(root, 'dsh-Ab12Cd')
    mkdirSync(victim)
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    assert.equal(guard.rememberAmbient(), 1, 'the listing is the source that needs no seam')
    assert.deepEqual(guard.ambientRoots, [victim])
    rmSync(victim, { recursive: true, force: true })
    const repaired = await guard.ensureAmbient()
    assert.equal(repaired.length, 1)
    assert.equal(repaired[0].channel, 'ambient-root')
    assert.equal(repaired[0].action, 'heal')
    assert.ok(existsSync(victim), 'a root the listing saw must be rebuilt after it vanishes')
    assert.deepEqual(await guard.ensureAmbient(), [], 'and nothing is done while it exists')
    // Only the private-root shape, directly under a temp root, may be adopted.
    mkdirSync(join(root, 'dsh-toolong'))
    mkdirSync(join(root, 'plain-dir'))
    const before = guard.ambientRoots.length
    guard.rememberAmbient()
    assert.equal(guard.ambientRoots.length, before, 'only dsh-<6 alnum> may be adopted')
    // The knob stops this channel exactly like the others.
    const off = new SandboxTempGuard({ enabled: () => false, tempRoots: () => [root], warn: () => {} })
    off.rememberAmbient()
    assert.deepEqual(await off.ensureAmbient(), [])
  })

  test('the guard is shell-free by construction: its code reaches into nothing from the tool layer', () => {
    const source = readFileSync(join(PLUGIN, 'lib', 'sandbox-temp-guard.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    // The contract is: no dependency on the SHELL/tool layer and none on the sandbox
    // seam. A host context is accepted for one thing only — owning a disposable timer.
    for (const forbidden of ['shell-executor', 'bash-git', 'bash-wsl', 'bash-msys2', 'tool-bash', 'ctx.shell', 'ctx.sandbox', 'ctx.subprocess'])
      assert.ok(!code.includes(forbidden), 'the guard must not reach into ' + forbidden)
    const imported = [...code.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1])
    assert.ok(imported.length > 0 && imported.every((specifier) => specifier.startsWith('node:')),
      'the guard may import node builtins only, got: ' + imported.join(', '))
  })

  await testAsync('startSandboxTempWatch(): its own row drives the guard, with no shell tool involved', async () => {
    const root = scratchRoot()
    const victim = join(root, 'dsh-Ab12Cd')
    mkdirSync(victim)
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    let label = ''
    let disposer
    const ctx = { effect: (callback, name) => { label = name; disposer = callback() } }
    assert.equal(startSandboxTempWatch(ctx, { guard, intervalMs: 5 }), guard)
    assert.ok(label.includes('temp guard'), String(label))
    assert.deepEqual(guard.ambientRoots, [victim], 'mounting seeds the memory from the listing, before anything vanishes')
    rmSync(victim, { recursive: true, force: true })
    await new Promise((done) => setTimeout(done, 40))
    assert.ok(existsSync(victim), 'the timer repairs it with no shell command anywhere in sight')
    disposer()
    // A context that cannot own a timer gets no driver at all, and no crash.
    assert.equal(startSandboxTempWatch({}, { guard, intervalMs: 5 }), undefined)
  })

  // These are AWAITED, unlike the (fire-and-forget) testAsync calls elsewhere in
  // this file: the block's scratch temp roots are torn down at its end, and an
  // unfinished heal would otherwise race that cleanup.
  await testAsync('ensureArgvUsable(): a missing private temp root is recreated and re-granted with the seam SID', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    const records = []
    const warnings = []
    const guard = new SandboxTempGuard({
      tempRoots: () => [root],
      warn: (key, message) => warnings.push(key + ': ' + message),
      internals: { aclApi: async () => fakeAcl(records) },
    })
    const report = await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', missing) }, { mode: 'workspace-write', workspaceRoot: 'C:/ws' })
    assert.equal(report.channel, 'confined-argv')
    assert.equal(report.action, 'heal')
    assert.equal(report.outcome, HEAL_OUTCOMES.HEALED)
    assert.ok(existsSync(missing), 'the missing private temp root must exist before the spawn')
    assert.deepEqual(records, [['create', 'SID(' + missing + ')'], ['add', missing, true], ['dispose']])
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].includes('removed out of band'))
    // Idempotent: the very same call now sees the directory and touches nothing.
    records.length = 0
    const again = await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', missing) }, {})
    assert.equal(again.action, 'skip')
    assert.equal(again.reason, GUARD_REASONS.ALREADY_EXISTS)
    assert.deepEqual(records, [], 'an existing directory must not be re-granted or re-touched')
  })

  await testAsync('ensureArgvUsable(): the knob off is a hard stop — no filesystem, no package load', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Ab12Cd')
    let existsCalls = 0
    let mkdirCalls = 0
    let aclLoads = 0
    const guard = new SandboxTempGuard({
      enabled: () => false,
      tempRoots: () => [root],
      internals: {
        exists: () => { existsCalls += 1; return false },
        mkdir: () => { mkdirCalls += 1 },
        aclApi: async () => { aclLoads += 1; return fakeAcl([]) },
      },
    })
    const report = await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', missing) }, {})
    assert.equal(report.reason, GUARD_REASONS.DISABLED)
    assert.equal(guard.observeRunnerStderr('windows-acl-run: --temp is not an existing directory: ' + missing), undefined)
    assert.deepEqual(await guard.settle(), [])
    assert.equal(existsCalls, 0)
    assert.equal(mkdirCalls, 0)
    assert.equal(aclLoads, 0)
  })

  await testAsync('ensureArgvUsable(): the AMBIENT temp root of a read-only run is never a target', async () => {
    // Read-only and agentless policies hand the runner the ambient temp root
    // (`--temp <os temp>`); it is not a mkdtemp child and must never be
    // recreated or re-granted.
    const root = scratchRoot()
    const guard = new SandboxTempGuard({
      tempRoots: () => [root],
      internals: { mkdir: () => { throw new Error('the ambient temp root must never be created') } },
    })
    const report = await guard.ensureArgvUsable({ argv: runnerArgv('C:/ws', root) }, {})
    assert.equal(report.action, 'skip')
    assert.equal(report.reason, GUARD_REASONS.NOT_DIRECT_CHILD)
  })

  await testAsync('heal(): without the ACL package the directory is restored, existence only, and said so', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Cd34Ef')
    const warnings = []
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: (key, message) => warnings.push(message), internals: { aclApi: async () => undefined } })
    const report = await guard.heal(missing, [])
    assert.equal(report.outcome, HEAL_OUTCOMES.EXISTENCE_ONLY)
    assert.equal(report.detail, 'acl-api-unavailable')
    assert.ok(existsSync(missing))
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].includes('NOT restored'))
  })

  await testAsync('heal(): a grant failure is reported by name, and the directory is left in place', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Gh56Ij')
    const guard = new SandboxTempGuard({
      tempRoots: () => [root],
      internals: {
        aclApi: async () => ({
          tempWriteSid: (path) => 'SID(' + path + ')',
          AclWriteGrant: { create: () => ({ add: () => { throw new Error('SetNamedSecurityInfoW 5') }, dispose: () => {} }) },
        }),
      },
    })
    const report = await guard.heal(missing, [])
    assert.equal(report.outcome, HEAL_OUTCOMES.GRANT_FAILED)
    assert.ok(report.detail.includes('SetNamedSecurityInfoW'))
    assert.ok(existsSync(missing), 'nothing is ever rolled back by deleting the directory')
  })

  await testAsync('heal(): a refused mkdir is reported by name, and nothing else is attempted', async () => {
    const root = scratchRoot()
    const guard = new SandboxTempGuard({
      tempRoots: () => [root],
      internals: {
        mkdir: () => { const error = new Error('EPERM'); error.code = 'EPERM'; throw error },
        aclApi: async () => { throw new Error('must not be reached after a failed mkdir') },
      },
    })
    const report = await guard.heal(join(root, 'dsh-Kl78Mn'), [])
    assert.equal(report.outcome, HEAL_OUTCOMES.MKDIR_FAILED)
    assert.equal(report.detail, 'EPERM')
  })

  await testAsync('heal(): a path that fails the gates is never created, even when asked directly', async () => {
    const root = scratchRoot()
    const guard = new SandboxTempGuard({ tempRoots: () => [root], internals: { mkdir: () => { throw new Error('must not be called') } } })
    const outside = await guard.heal(join('C:/Windows', 'dsh-Ab12Cd'), [])
    assert.equal(outside.action, 'skip')
    assert.equal(outside.reason, GUARD_REASONS.OUTSIDE_TEMP_ROOT)
    const shaped = await guard.heal(join(root, 'dsh-12chars'), [])
    assert.equal(shaped.reason, GUARD_REASONS.NAME_SHAPE)
  })

  await testAsync('observeRunnerStderr(): the runner signature heals for the NEXT command, and settle() awaits it', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Op90Qr')
    const records = []
    const guard = new SandboxTempGuard({ tempRoots: () => [root], internals: { aclApi: async () => fakeAcl(records) } })
    const named = guard.observeRunnerStderr('noise\nwindows-acl-run: --temp is not an existing directory: ' + missing + '\n')
    assert.equal(named, missing)
    const settled = await guard.settle()
    assert.equal(settled.length, 1)
    assert.equal(settled[0].outcome, HEAL_OUTCOMES.HEALED)
    assert.ok(existsSync(missing))
    assert.deepEqual(records, [['create', 'SID(' + missing + ')'], ['add', missing, true], ['dispose']])
  })

  await testAsync('observeRunnerStderr(): unrelated stderr, and the knob off, are both no-ops', async () => {
    const root = scratchRoot()
    let aclLoads = 0
    const on = new SandboxTempGuard({ tempRoots: () => [root], internals: { aclApi: async () => { aclLoads += 1; return fakeAcl([]) } } })
    assert.equal(on.observeRunnerStderr('bash: EPERM\n'), undefined)
    assert.deepEqual(await on.settle(), [])
    assert.equal(aclLoads, 0)
    const off = new SandboxTempGuard({ enabled: () => false, tempRoots: () => [root], internals: { mkdir: () => { throw new Error('must not run') } } })
    assert.equal(off.observeRunnerStderr('windows-acl-run: --temp is not an existing directory: ' + join(root, 'dsh-St12Uv')), undefined)
    assert.deepEqual(await off.settle(), [])
  })

  await testAsync('loadAclGrantApi(): the optional peer resolves here, or degrades to undefined without throwing', async () => {
    const api = await loadAclGrantApi()
    if (api === undefined) {
      skip('  … skipping: the optional ACL peer is not resolvable here, so only the degradation is covered')
      return
    }
    assert.equal(typeof api.tempWriteSid, 'function')
    assert.equal(typeof api.AclWriteGrant.create, 'function')
    // The SID is a pure function of the path, so a heal recomputes the SAME
    // identity the seam's cached capability used.
    assert.equal(api.tempWriteSid('C:/Temp/dsh-Ab12Cd'), api.tempWriteSid('C:/Temp/dsh-Ab12Cd'))
    assert.match(api.tempWriteSid('C:/Temp/dsh-Ab12Cd'), /^S-1-4-\d+-\d+-1$/)
  })

  await testAsync('confineRun(): the argv the seam hands over is repaired BEFORE the runner is spawned', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Wx34Yz')
    const records = []
    const guard = new SandboxTempGuard({ tempRoots: () => [root], internals: { aclApi: async () => fakeAcl(records) } })
    const confinements = []
    const executor = bareInstance(GitBashExecutor, {
      config: gitConfig(),
      tempGuardInstance: guard,
      ctx: fakeCtx({
        sandbox: { confine: async (argv, policy) => { confinements.push({ argv, policy }); return { argv: runnerArgv('C:/ws', missing), enforcement: 'partial', denialSignatures: [], runnerFailureRules: [] } } },
      }),
    })
    const confined = await executor.confineRun(['bash', '-c', 'exit 0'], { mode: 'workspace-write', workspaceRoot: 'C:/ws' })
    assert.equal(confinements.length, 1)
    assert.ok(confined.argv.includes(missing), 'the seam argv is returned unchanged')
    assert.ok(existsSync(missing), 'the guard ran before the spawn, so the runner finds its --temp')
    assert.equal(guard.reports.at(-1).outcome, HEAL_OUTCOMES.HEALED)
  })

  await testAsync('confineRun(): a throwing guard is reported once and never replaces the run', async () => {
    const executor = bareInstance(GitBashExecutor, {
      config: gitConfig(),
      tempGuardInstance: { ensureArgvUsable: async () => { throw new Error('guard exploded') } },
      ctx: fakeCtx({ sandbox: { confine: async () => ({ argv: ['node', 'runner.js'] }) }, logger: { warn() {} } }),
    })
    const confined = await executor.confineRun(['bash', '-c', 'exit 0'], { mode: 'workspace-write', workspaceRoot: 'C:/ws' })
    assert.deepEqual(confined.argv, ['node', 'runner.js'])
  })

  test('onProcessDone(): a confined settle offers its stderr to the guard; an unconfined one does not', () => {
    const seen = []
    const spy = { observeRunnerStderr: (stderr) => { seen.push(stderr) } }
    const proc = { exitCode: 0, sandbox: undefined }
    const confined = bareInstance(GitBashExecutor, { config: gitConfig(), tempGuardInstance: spy })
    confined.processFacts.set(proc, { mode: 'workspace-write', enforcement: 'partial', denialSignatures: [], runnerFailureRules: [] })
    confined.onProcessDone(proc, 'windows-acl-run: --temp is not an existing directory: C:/Temp/dsh-Ab12Cd\n', false)
    assert.equal(seen.length, 1)
    assert.ok(seen[0].includes('--temp is not an existing directory'))
    assert.deepEqual(proc.sandbox, { mode: 'workspace-write', denied: false, enforcement: 'partial' })
    const other = { exitCode: 0 }
    const loose = bareInstance(GitBashExecutor, { config: gitConfig(), tempGuardInstance: spy })
    loose.processFacts.set(other, { mode: 'workspace-write', unconfined: true })
    loose.onProcessDone(other, 'irrelevant', false)
    assert.equal(seen.length, 1, 'an unconfined run started no runner, so the guard must not be asked')
    assert.deepEqual(other.sandbox, { mode: 'workspace-write', unconfined: true })
  })

  // The seam hook. WHY IT EXISTS: the per-row channel above repairs only THIS plugin's
  // own confine calls, so the harness's own confined tools (run_code, pwsh, the
  // terminal rows) were repaired by the timer at best — up to one tempWatchMs LATE, and
  // the tool that fails is the very one that would report it. Measured: every confined
  // spawn on this host asks ctx.sandbox.confine() for its argv, and no consumer caches
  // that method, so ONE wrapper covers all of them.
  await testAsync('hookSandboxConfine(): the --temp exists before the caller can spawn, and the seam result is unchanged', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Hk42Zz')
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    // The real shape: confine is a CLASS method (dsh-sandbox-local's provider), so the
    // hook has to patch the object that OWNS it, not the instance it was read from.
    class FakeProvider {
      constructor() { this.calls = [] }
      async confine(argv, policy, signal) {
        this.calls.push({ argv, policy, signal, self: this })
        return { argv: runnerArgv('C:/ws', missing), enforcement: 'partial', denialSignatures: [], runnerFailureRules: [] }
      }
    }
    const provider = new FakeProvider()
    const hook = hookSandboxConfine(provider, guard, { warn: () => {} })
    assert.equal(hook.installed, true, 'the seam must be hookable: ' + hook.reason)
    assert.equal(hook.owner, Object.getPrototypeOf(provider), 'the OWNER of a prototype method is what gets patched, so a provider re-created from the same class stays covered')
    assert.ok(!existsSync(missing), 'the premise is a missing private root')
    const policy = { mode: 'workspace-write', workspaceRoot: 'C:/ws' }
    const signal = { aborted: false }
    const confined = await provider.confine(['bash', '-c', 'exit 0'], policy, signal)
    assert.ok(existsSync(missing), 'the root must exist by the time the caller holds the argv')
    assert.equal(sandboxTempArgument(confined.argv), missing, 'the seam result is returned unmodified')
    assert.equal(confined.enforcement, 'partial', 'and its other fields survive the wrapper')
    assert.equal(provider.calls.length, 1, 'the seam itself runs exactly once')
    assert.equal(provider.calls[0].self, provider, 'the wrapper must not lose this')
    assert.equal(provider.calls[0].signal, signal, 'every argument must pass through untouched')
    assert.equal(guard.reports.at(-1).channel, CONFINE_HOOK_CHANNEL, 'a heal from the hook is attributed to the hook')
    assert.equal(guard.reports.at(-1).outcome, HEAL_OUTCOMES.HEALED)
    assert.equal(hook.restore(), true)
    assert.equal(provider.confine.name, 'confine', 'restoring puts the seam back exactly as it was found')
    assert.equal(hook.restore(), false, 'and a second restore is a no-op, not a second write')
    const again = hookSandboxConfine(provider, guard, { warn: () => {} })
    assert.equal(again.installed, true, 'a restored seam can be hooked again — that is what a row reload does')
    again.restore()
  })

  await testAsync('hookSandboxConfine(): ONE wrapper per seam, shared by every custodian, and the method returns only when the last one leaves', async () => {
    const root = scratchRoot()
    const guard = new SandboxTempGuard({ tempRoots: () => [root], warn: () => {}, internals: { aclApi: async () => fakeAcl([]) } })
    class FakeProvider { async confine() { return { argv: ['node', 'runner.js'] } } }
    const provider = new FakeProvider()
    const prototype = Object.getPrototypeOf(provider)
    const original = prototype.confine
    const first = hookSandboxConfine(provider, guard, { warn: () => {} })
    assert.equal(first.installed, true)
    assert.equal(first.adopted, false)
    const wrapped = prototype.confine
    assert.notEqual(wrapped, original, 'the seam is wrapped')
    // A second custodian (another row, or this row reloaded) must NOT stack a second
    // wrapper: it shares the first one and takes over the guard and report sink, so a
    // reloaded row keeps its live switch and a live logger.
    const second = hookSandboxConfine(new FakeProvider(), guard, { warn: () => {} })
    assert.equal(second.installed, true)
    assert.equal(second.adopted, true)
    assert.equal(prototype.confine, wrapped, 'and the seam is still wrapped exactly once')
    // The regression this pins: the FIRST custodian leaving must not disarm the second.
    assert.equal(first.restore(), false, 'a custodian that still has company does not restore')
    assert.equal(prototype.confine, wrapped, 'the wrapper stays while a custodian remains')
    assert.equal(second.restore(), true, 'the last custodian puts the original method back')
    assert.equal(prototype.confine, original)
    assert.equal(second.restore(), false, 'a second release is a no-op, not a second write')
    assert.equal(hookSandboxConfine(undefined, guard).reason, CONFINE_HOOK_REASONS.NO_SERVICE)
    assert.equal(hookSandboxConfine({}, guard).reason, CONFINE_HOOK_REASONS.NO_CONFINE)
    assert.equal(hookSandboxConfine({ confine: async () => ({}) }, undefined).reason, CONFINE_HOOK_REASONS.NO_GUARD)
    // A seam that cannot be redefined is refused, never half-installed.
    const frozen = Object.create(null)
    Object.defineProperty(frozen, 'confine', { value: async () => ({ argv: [] }), writable: false, configurable: false })
    const refused = hookSandboxConfine(frozen, guard, { warn: () => {} })
    assert.equal(refused.installed, false)
    assert.equal(refused.reason, CONFINE_HOOK_REASONS.NOT_INSTALLABLE)
    assert.equal(typeof frozen.confine, 'function', 'the refused seam is left untouched')
  })

  await testAsync('hookSandboxConfine(): the live switch gates it, and a throwing guard never replaces the seam result', async () => {
    const root = scratchRoot()
    const missing = join(root, 'dsh-Off11X')
    let mkdirs = 0
    let listings = 0
    // The switch is documented as "no filesystem work at all", so the READ-ONLY half counts
    // too: a listing is filesystem work. Review found the timer still listing while OFF.
    const offGuard = new SandboxTempGuard({
      enabled: () => false,
      tempRoots: () => [root],
      warn: () => {},
      internals: {
        mkdir: () => { mkdirs += 1 },
        readdir: () => { listings += 1; return [] },
        aclApi: async () => fakeAcl([]),
      },
    })
    assert.equal(offGuard.rememberAmbient(), 0, 'an OFF guard learns nothing')
    assert.equal(listings, 0, 'and does not even list the OS temp roots')
    class FakeProvider { async confine() { return { argv: runnerArgv('C:/ws', missing) } } }
    const provider = new FakeProvider()
    const offHook = hookSandboxConfine(provider, offGuard, { warn: () => {} })
    assert.equal(offHook.installed, true, 'the switch is read per call, so the hook may stay installed while it is OFF')
    await provider.confine(['bash', '-c', 'exit 0'], { workspaceRoot: 'C:/ws' })
    assert.equal(mkdirs, 0, 'a switch that is OFF must never create a directory')
    assert.ok(!existsSync(missing))
    offHook.restore()
    // A guard that throws is the next way this could become a new failure mode: it is
    // reported once and the seam result still reaches the spawner.
    const reported = []
    const broken = { ensureArgvUsable: async () => { throw new Error('guard exploded') } }
    const brokenProvider = new FakeProvider()
    const brokenHook = hookSandboxConfine(brokenProvider, broken, { warn: (key, message) => { reported.push([key, message]) } })
    const confined = await brokenProvider.confine(['bash', '-c', 'exit 0'], { workspaceRoot: 'C:/ws' })
    assert.equal(sandboxTempArgument(confined.argv), missing, 'the argv the caller spawns is unchanged')
    assert.equal(reported.length, 1)
    assert.ok(reported[0][1].includes('runs unchanged'), reported[0][1])
    brokenHook.restore()
    // A refused confine stays refused: a wrapper that swallowed this would turn a
    // fail-closed sandbox into an unconfined spawn.
    class Refusing { async confine() { throw new Error('sandbox unavailable') } }
    const refusing = new Refusing()
    const refuseHook = hookSandboxConfine(refusing, broken, { warn: () => {} })
    await assert.rejects(async () => refusing.confine(['bash', '-c', 'exit 0']), /sandbox unavailable/)
    refuseHook.restore()
    // The READ-ONLY seam result names the ambient temp ROOT, not a private root. The
    // guard is asked (that is the seam contract) and must REFUSE it without touching a
    // single path — which refusal code it is depends on which scope gate answers first.
    let ambientMkdirs = 0
    const ambientGuard = new SandboxTempGuard({
      tempRoots: () => [root],
      warn: () => {},
      internals: { mkdir: () => { ambientMkdirs += 1 }, aclApi: async () => fakeAcl([]) },
    })
    class Ambient { async confine() { return { argv: runnerArgv('C:/ws', root) } } }
    const ambient = new Ambient()
    const ambientHook = hookSandboxConfine(ambient, ambientGuard, { warn: () => {} })
    await ambient.confine(['bash', '-c', 'exit 0'], { workspaceRoot: 'C:/ws' })
    assert.equal(ambientMkdirs, 0, 'the ambient temp root is not a private root and is never created')
    const ambientReport = ambientGuard.reports.at(-1)
    assert.equal(ambientReport.action, 'skip', 'the ambient root must be refused, never healed')
    assert.ok([GUARD_REASONS.NOT_DIRECT_CHILD, GUARD_REASONS.NAME_SHAPE, GUARD_REASONS.OUTSIDE_TEMP_ROOT].includes(ambientReport.reason), String(ambientReport.reason))
    ambientHook.restore()
  })

  // BEHAVIOUR, not a source substring. Review mutation E (delete the armConfineHook call,
  // keep the whole hook implementation) left the previous string-matching case GREEN: a
  // correct hook that is never assembled is exactly the regression a substring assertion
  // cannot see. This drives apply() through a fake context and then asks the seam itself.
  await testAsync('apply() actually arms the confine hook, and gives the method back when the row goes away', async () => {
    const plugin = await import(libUrl('index.js'))
    const guardApi = await import(libUrl('sandbox-temp-guard.js'))
    class FakeProvider { async confine() { return { argv: ['node', 'runner.js'] } } }
    const provider = new FakeProvider()
    const prototype = Object.getPrototypeOf(provider)
    const original = prototype.confine
    const disposers = []
    const injected = []
    const collect = (callback) => { const off = callback(); if (typeof off === 'function') disposers.push(off); return off }
    const fakeCtx = {
      logger: { warn: () => {} },
      effect: collect,
      inject: (deps, callback) => {
        injected.push(deps)
        callback({ sandbox: provider, effect: collect })
      },
    }
    plugin.apply(fakeCtx, {})
    assert.deepEqual(injected[0], ['sandbox'], 'the seam is an OPTIONAL capability: ctx.inject, never the row inject list')
    assert.notEqual(prototype.confine, original, 'the seam must be wrapped by apply, not only by the exported helper')
    for (const off of disposers.slice().reverse()) off()
    assert.equal(prototype.confine, original, 'and the method is given back when the row is disposed')
    guardApi.setSandboxTempGuardEnabled(true)
  })
  // Only this block's own scratch roots, and only after re-verifying that each
  // one really is a mkdtemp child of the OS temp root.
  const tempRoot = realpathSync(tmpdir()).toLowerCase()
  for (const root of guardRoots) {
    const resolved = realpathSync(root)
    assert.ok(basename(resolved).startsWith('dsh-wmb-guard-'), 'refusing to clean up a path this block did not create: ' + resolved)
    assert.ok(resolved.toLowerCase().startsWith(tempRoot), 'refusing to clean up outside the OS temp root: ' + resolved)
    rmSync(resolved, { recursive: true, force: true })
  }
}

