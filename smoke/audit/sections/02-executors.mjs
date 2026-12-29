// Split from smoke/audit.test.mjs (619-1431).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
  tmpdir,
  join,
  bwrapProfileArgs,
  BWRAP_RUNNER_FAILURE_RULES,
  skipWithoutBwrapUtil,
  GitBashExecutor,
  candidateBashPaths,
  candidateExists,
  gitCandidatesUnder,
  gitRootCandidates,
  gitToolPath,
  probeDrives,
  resolveBashPath,
  WslBashExecutor,
  ownExecutor,
  processJob,
  processOutcome,
  processSources,
  renderResult,
  unmatchedDialectMarker,
  fakeSubprocess,
  fakeCtx,
  bareInstance,
  gitConfig,
  GIT_BASH,
  HAS_GIT_BASH,
  WSL_EXE,
  HAS_WSL_DISTRO,
  withTempDir,
  test,
  testAsync,
  skip,
} from '../shared.mjs'

console.log('\n[A] unit: GitBashExecutor (internals hooks)')
{
  test('bashPath(): a pin that exists is returned verbatim', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({ bashPath: process.execPath }) })
    assert.equal(ex.bashPath(), process.execPath)
  })
  // A3: a pin that is NOT there falls back at RUNTIME and says so once per row;
  // the stored value is never rewritten (nothing here writes config at all).
  test('bashPath(): a pin that is missing warns once and falls back to discovery', () => {
    // Windows paths are built from the separator's code point so this file needs no
    // backslash escapes of its own.
    const BS = String.fromCharCode(92)
    const pinned = `C:${BS}pinned${BS}bash.exe`
    const discovered = `C:${BS}discovered${BS}bash.exe`
    const warnings = []
    const ex = bareInstance(GitBashExecutor, {
      ctx: { logger: { warn: (message) => warnings.push(String(message)) } },
      config: GitBashExecutor.Config({ bashPath: pinned }),
    })
    ex.internals.resolveBashPath = (configured) => configured ?? discovered
    ex.internals.registryBashPaths = () => undefined
    assert.equal(ex.bashPath(), discovered)
    assert.equal(warnings.length, 1, warnings.join(' | '))
    assert.ok(warnings[0].startsWith('bash-git: gitBash.bashPath "'), warnings[0])
    assert.ok(warnings[0].includes(JSON.stringify(pinned)), warnings[0])
    assert.ok(warnings[0].includes('does not exist; falling back to auto-discovery'), warnings[0])
    assert.equal(ex.bashPath(), discovered)
    assert.equal(warnings.length, 1, 'the second call must not warn again')
  })
  test('bashPath(): undefined resolution throws loud naming probes', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.resolveBashPath = () => undefined
    ex.internals.registryBashPaths = () => undefined // registry may hit on hosts with Git installed
    assert.throws(() => ex.bashPath(), /Git Bash was not found \(probed/)
  })
  test('gitArgv: [bashPath, -c, command]', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({ bashPath: process.execPath }) })
    assert.deepEqual(ex.gitArgv({ command: 'ls -la' }), [process.execPath, '-c', 'ls -la'])
  })
  test('program: the resolved Git Bash is the executable', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({ bashPath: process.execPath }) })
    assert.deepEqual(ex.program, { dialect: 'bash', executable: process.execPath })
  })
  test('program: an unresolved Git Bash reports undefined instead of throwing', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.resolveBashPath = () => undefined
    ex.internals.registryBashPaths = () => undefined
    assert.equal(ex.program, undefined)
  })
  test('program: an unresolved read does not probe the registry', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.resolveBashPath = () => undefined
    ex.internals.registryBashPaths = () => { throw new Error('the program getter must not spawn reg query') }
    assert.equal(ex.program, undefined)
  })
  test('sandboxMode: undeclared until resolveSandboxMode settles it', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    assert.equal(ex.sandboxMode, undefined, 'no mode before the async probe runs')
  })
  await testAsync('resolveSandboxMode(): stance none → undefined (no sandbox advertisement)', async () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({ sandbox: 'none' }) })
    assert.equal(await ex.resolveSandboxMode(), undefined)
    assert.equal(ex.sandboxMode, undefined)
  })
  await testAsync('resolveSandboxMode(): a live stance edit re-settles the verdict', async () => {
    // A settings save on the Plugins page updates the volatile reference in
    // place through the loader; the reference protocol's writer is the same
    // write, so the test performs it directly.
    const WRITE = Symbol.for('cosmokit.volatile.write')
    const config = GitBashExecutor.Config({ sandbox: 'none' })
    const ex = bareInstance(GitBashExecutor, { config })
    assert.equal(await ex.resolveSandboxMode(), undefined)
    config.sandbox[WRITE]('auto')
    assert.equal(ex.sandboxStance, 'auto', 'the getter reads the live reference, not a load-time snapshot')
    ex.internals.probeConfined = () => false
    assert.equal(await ex.resolveSandboxMode(), undefined, 'auto with a failed probe stays unadvertised')
  })
  await testAsync('resolveSandboxMode(): failed probe → undefined, and the probe is memoized', async () => {
    let calls = 0
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.probeConfined = () => { calls += 1; return false }
    assert.equal(await ex.resolveSandboxMode(), undefined)
    assert.equal(await ex.resolveSandboxMode(), undefined)
    assert.equal(calls, 1, 'probe cached after first call')
  })
  await testAsync('resolveSandboxMode(): successful probe → policy defaultMode', async () => {
    const ex = bareInstance(GitBashExecutor, {
      config: GitBashExecutor.Config({}),
      ctx: { sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: 'X' }), defaultMode: 'read-only' } },
    })
    ex.internals.probeConfined = async () => true
    assert.equal(await ex.resolveSandboxMode(), 'read-only')
    assert.equal(ex.sandboxMode, 'read-only', 'the sync getter reads back the settled verdict')
  })
  await testAsync('resolveSandboxMode(): requireSandbox declares the mode even when the probe fails', async () => {
    const ex = bareInstance(GitBashExecutor, {
      config: GitBashExecutor.Config({ requireSandbox: true }),
      ctx: { sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: 'X' }), defaultMode: 'read-only' } },
    })
    ex.internals.probeConfined = async () => false
    assert.equal(await ex.resolveSandboxMode(), 'read-only', 'escalation must stay advertised so it can be refused')
  })
  if (!HAS_GIT_BASH) {
    skip('  … skipping real-spawn execute() tests: no Git Bash probed on this host')
  } else {
  await testAsync('execute(): an explicitly unconfined git run reports the fact (sandbox: none)', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig({ sandbox: 'none' }),
    })
    const result = await (await ex.execute(ex.resolve({ command: 'echo unconfined-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result()
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout.text, /unconfined-ok/)
    // The old contract here was "no sandbox facts at all", which could not be
    // told apart from "this deployment composes no sandbox". It is now the
    // explicit, structured fact.
    // task-19: no `denied` on an unwrapped run — the sandbox never ran, so it can
    // deny nothing; the fact that matters is `unconfined`.
    assert.deepEqual(result.sandbox, { mode: 'read-only', unconfined: true })
  })
  // task-19: a confined failure whose stderr matches NO known signature must
  // report no `denied` at all, and the renderer must say the dialect is unknown.
  await testAsync('execute(): a confined failure with an unmatched signature omits denied and says so', async () => {
    const build = (signatures) => {
      const ex = bareInstance(GitBashExecutor, {
        ctx: fakeCtx({
          subprocess: fakeSubprocess(),
          sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: process.cwd() }), defaultMode: 'read-only' },
          sandbox: {
            confine: async () => ({
              argv: [GIT_BASH, '-c', 'printf unrelated-complaint >&2; exit 3'],
              enforcement: 'partial',
              denialSignatures: signatures,
              runnerFailureRules: [],
            }),
          },
        }),
        config: gitConfig({ sandbox: 'auto', probeTimeoutMs: 20000 }),
      })
      ex.internals.probeConfined = async () => true
      // The dialect learning is not this test's subject (it has its own tests), and
      // the stubbed `confine` cannot answer the doomed-write probe faithfully.
      ex.discoverDenialSignature = async () => undefined
      return ex
    }
    const spec = { command: 'echo x', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }
    const unknown = build(['nonexistent dialect'])
    const unmatched = await (await unknown.execute(unknown.resolve(spec))).result()
    assert.deepEqual(unmatched.sandbox, { mode: 'read-only', enforcement: 'partial' },
      'an unexplained failure reports no `denied`: the key must be absent, not false')
    assert.ok(renderResult(unmatched, []).includes(unmatchedDialectMarker()),
      'and the model is told the dialect is unknown instead of reading a plain failure')
    const known = build(['unrelated-complaint'])
    const matched = await (await known.execute(known.resolve(spec))).result()
    assert.equal(matched.sandbox.denied, true, 'a matching signature still reports denied: true')
    assert.ok(!renderResult(matched, []).includes('denial dialect'))
  })
  await testAsync('the apply-path probe does not learn the denial dialect; the first confined use does', async () => {
    const ex = bareInstance(GitBashExecutor, { ctx: fakeCtx({ subprocess: fakeSubprocess() }), config: gitConfig() })
    ex.runConfinedProbe = async () => true
    const learned = []
    ex.discoverDenialSignature = async () => { learned.push('learn') }
    assert.equal(await ex.probeConfinedOnce(), true, 'the capability probe still answers')
    assert.deepEqual(learned, [], 'the probe runs on the apply path, so it must not learn the dialect there')
    await ex.confinedUsable()
    assert.deepEqual(learned, ['learn'], 'the first confined use learns it before the command runs')
  })
  await testAsync('execute(): confined path stamps sandbox facts (denied=false)', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig(),
    })
    ex.internals.probeConfined = () => true
    ex.ctx.sandbox = {
      confine: async () => ({ argv: [GIT_BASH, '-c', 'echo confined-ok'], denialSignatures: ['denied by policy'], runnerFailureRules: [], enforcement: 'full' }),
    }
    const result = await (await ex.execute(ex.resolve({ command: 'echo confined-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result()
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.sandbox, { mode: 'read-only', denied: false, enforcement: 'full' })
  })
  await testAsync('execute(): denial signature classifies sandbox.denied=true', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig(),
    })
    ex.internals.probeConfined = () => true
    ex.ctx.sandbox = {
      confine: async () => ({ argv: [GIT_BASH, '-c', 'echo denied by policy >&2; exit 1'], denialSignatures: ['denied by policy'], runnerFailureRules: [], enforcement: 'full' }),
    }
    const result = await (await ex.execute(ex.resolve({ command: 'x', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result()
    assert.equal(result.sandbox.denied, true)
  })
  await testAsync('execute(): a runner failure fails closed instead of re-running unconfined', async () => {
    if (skipWithoutBwrapUtil('runner-failure classification')) return
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig(),
    })
    ex.internals.probeConfined = () => true
    ex.ctx.sandbox = {
      confine: async () => ({ argv: [GIT_BASH, '-c', 'echo bwrap: runner exploded >&2; exit 1'], denialSignatures: [], runnerFailureRules: BWRAP_RUNNER_FAILURE_RULES, enforcement: 'full' }),
    }
    // The dsh sandbox seam forbids silent unconfined passthrough, so runner
    // evidence must surface as a loud refusal naming the runner and both ways
    // out — never as a quiet re-run of the original argv.
    await assert.rejects(
      async () => (await ex.execute(ex.resolve({ command: 'echo fallback-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result(),
      (error) => /refusing to run unconfined under read-only mode/.test(String(error?.message)) && String(error?.message).includes('danger-full-access'),
    )
  })
  await testAsync('execute(): a runner spawn failure fails closed', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig(),
    })
    ex.internals.probeConfined = () => true
    ex.ctx.sandbox = {
      confine: async () => ({ argv: ['G:\\no-such-runner-xyz.exe', '-c', 'x'], denialSignatures: [], runnerFailureRules: [], enforcement: 'full' }),
    }
    await assert.rejects(
      async () => (await ex.execute(ex.resolve({ command: 'echo respawn-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result(),
      (error) => /refusing to run unconfined/.test(String(error?.message)),
    )
  })
  await testAsync('the git confinement probe awaits its child instead of freezing the event loop', async () => {
    // Behaviour, not spelling (Q2-G2-3): this probe runs inside the tool row's
    // `apply` (via resolveSandboxMode), so the invariant is "the loop keeps
    // advancing while it runs" — a source regex would still pass for
    // `execFileSync`, for a renamed helper, or with one space moved.
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({
        sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: process.cwd() }), defaultMode: 'read-only' },
        // A REAL child that outlives many event-loop turns, so an awaiting probe
        // and a blocking one are unambiguously distinguishable. The margins are
        // deliberately wide (800ms child, 20s probe deadline): a cold `node -e`
        // start under load has been seen to take seconds, and a probe deadline
        // that merely *races* the child would turn a deterministic invariant
        // into a flake.
        sandbox: {
          confine: async () => ({
            argv: [process.execPath, '-e', 'setTimeout(() => {}, 800)'],
            denialSignatures: [], runnerFailureRules: [], enforcement: 'full',
          }),
        },
      }),
      config: gitConfig({ bashPath: process.execPath, probeTimeoutMs: 20000 }),
    })
    const ticks = []
    const timer = setInterval(() => ticks.push(1), 25)
    let mode
    try {
      mode = await ex.resolveSandboxMode()
    } finally {
      clearInterval(timer)
    }
    assert.equal(mode, 'read-only', 'the probe verdict still settles on the policy default')
    assert.ok(ticks.length > 0, `a synchronous probe freezes the host event loop (ticks=${ticks.length})`)
  })
  await testAsync('execute(): danger-full-access bypasses confinement with honest facts', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig(),
    })
    ex.internals.probeConfined = () => true
    const result = await (await ex.execute(ex.resolve({ command: 'echo dfa-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd(), sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: 'X' } }))).result()
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.sandbox, { mode: 'danger-full-access', denied: false })
  })
  await testAsync('execute(): requireSandbox refuses an unconfined run when the probe failed', async () => {
    const ex = bareInstance(GitBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: gitConfig({ requireSandbox: true }),
    })
    ex.internals.probeConfined = () => false
    await assert.rejects(
      () => ex.execute(ex.resolve({ command: 'echo forbidden', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() })),
      /refusing to run unconfined/,
    )
  })
  }
}

console.log('\n[A] unit: bash resolution (git-path inference, never the WSL launcher or WindowsApps aliases)')
{
  const bareEnv = (path) => ({ PATH: path, SystemRoot: 'C:\\Windows', ProgramFiles: 'G:\\no-such-pf', 'ProgramFiles(x86)': 'G:\\no-such-x86', GitProbeDrives: '' })

  test('gitRootCandidates: infers root from <root>\\cmd on PATH (git.exe present)', () => {
    withTempDir('dsh-wmb-gitroot-', (tmp) => {
      const root = join(tmp, 'Git')
      mkdirSync(join(root, 'cmd'), { recursive: true })
      mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
      writeFileSync(join(root, 'cmd', 'git.exe'), '')
      writeFileSync(join(root, 'usr', 'bin', 'bash.exe'), '')
      const env = bareEnv(`${join(root, 'cmd')};${join(tmp, 'Strawberry', 'c', 'bin')}`)
      assert.deepEqual(gitRootCandidates(env), [root])
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(root, 'usr', 'bin', 'bash.exe'))
    })
  })
  test('gitRootCandidates: <root>\\usr\\bin layout resolves to the root bash', () => {
    withTempDir('dsh-wmb-gitroot2-', (tmp) => {
      const root = join(tmp, 'Git2')
      mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
      writeFileSync(join(root, 'usr', 'bin', 'git.exe'), '')
      writeFileSync(join(root, 'usr', 'bin', 'bash.exe'), '')
      const env = bareEnv(join(root, 'usr', 'bin'))
      assert.deepEqual(gitRootCandidates(env), [root])
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(root, 'usr', 'bin', 'bash.exe'))
    })
  })
  test('gitRootCandidates: bin dir without git.exe is not a Git root', () => {
    withTempDir('dsh-wmb-gitroot3-', (tmp) => {
      const bin = join(tmp, 'Strawberry', 'c', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'bash.exe'), '')
      const env = bareEnv(bin)
      assert.deepEqual(gitRootCandidates(env), [])
      // a real (non-WSL) bash on PATH still resolves directly
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(bin, 'bash.exe'))
    })
  })
  test('candidateBashPaths: WSL launcher (System32\\bash.exe) never a candidate', () => {
    const env = bareEnv(`C:\\Windows\\System32;${join(tmpdir(), 'plain-bin')}`)
    const paths = candidateBashPaths(env)
    assert.ok(!paths.some((p) => p.toLowerCase() === 'c:\\windows\\system32\\bash.exe'))
  })
  test('resolveBashPath: only the WSL launcher available → undefined (loud failure, not WSL)', () => {
    const env = bareEnv('C:\\Windows\\System32')
    assert.equal(resolveBashPath(undefined, env, 'win32'), undefined)
  })
  test('resolveBashPath: configured pin always wins', () => {
    const env = bareEnv('C:\\Windows\\System32')
    assert.equal(resolveBashPath('D:\\pinned\\bash.exe', env, 'win32'), 'D:\\pinned\\bash.exe')
  })
  test('candidateExists: rejects a symlink (broken app-alias shape), accepts a regular file', () => {
    withTempDir('dsh-wmb-symlink-', (tmp) => {
      const target = join(tmp, 'target.exe')
      writeFileSync(target, '')
      try {
        symlinkSync(target, join(tmp, 'bash.exe'), 'file')
      } catch {
        skip('  … skipping symlink case: creating symlinks needs admin/developer mode')
        return
      }
      assert.equal(candidateExists(join(tmp, 'bash.exe')), false)
      assert.equal(candidateExists(target), true)
    })
  })
  test('candidateBashPaths: a WindowsApps dir on PATH is never a candidate', () => {
    withTempDir('dsh-wmb-wa-', (tmp) => {
      const wa = join(tmp, 'WindowsApps')
      mkdirSync(wa, { recursive: true })
      writeFileSync(join(wa, 'bash.exe'), '')
      const env = bareEnv(wa)
      const paths = candidateBashPaths(env)
      assert.ok(!paths.some((p) => p.toLowerCase() === join(wa, 'bash.exe').toLowerCase()))
      assert.equal(resolveBashPath(undefined, env, 'win32'), undefined)
    })
  })
  test('gitCandidatesUnder: well-known layout under a drive root', () => {
    assert.deepEqual(gitCandidatesUnder('D:\\Program Files'), [
      'D:\\Program Files\\Git\\bin\\bash.exe',
      'D:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ])
  })
  test('probeDrives: explicit override wins; empty override disables probing', () => {
    assert.deepEqual(probeDrives({ GitProbeDrives: '' }), [])
    assert.deepEqual(probeDrives({ GitProbeDrives: 'C' }), ['C:\\'])
  })
  test('resolveBashPath: git-root inference wins over an earlier PATH bash', () => {
    withTempDir('dsh-wmb-order-', (tmp) => {
      const root = join(tmp, 'Git')
      mkdirSync(join(root, 'cmd'), { recursive: true })
      mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
      writeFileSync(join(root, 'cmd', 'git.exe'), '')
      writeFileSync(join(root, 'usr', 'bin', 'bash.exe'), '')
      const foreign = join(tmp, 'Strawberry', 'c', 'bin')
      mkdirSync(foreign, { recursive: true })
      writeFileSync(join(foreign, 'bash.exe'), '')
      const env = bareEnv(`${foreign};${join(root, 'cmd')}`)
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(root, 'usr', 'bin', 'bash.exe'))
    })
  })
  test('gitToolPath: <root>\\usr\\bin bash injects cmd/bin/usr\\bin (full toolchain)', () => {
    const p = gitToolPath('D:\\Program Files\\Git\\usr\\bin\\bash.exe', 'C:\\Windows\\System32')
    const entries = p.split(';')
    assert.deepEqual(entries.slice(0, 3), [
      'D:\\Program Files\\Git\\cmd',
      'D:\\Program Files\\Git\\bin',
      'D:\\Program Files\\Git\\usr\\bin',
    ])
    assert.ok(entries.includes('C:\\Windows\\System32'))
  })
  test('gitToolPath: <root>\\bin bash also injects the full layout', () => {
    const p = gitToolPath('C:\\Program Files\\Git\\bin\\bash.exe', '')
    assert.deepEqual(p.split(';').slice(0, 3), [
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Git\\bin',
      'C:\\Program Files\\Git\\usr\\bin',
    ])
  })
  test('gitToolPath: foreign (non-Git-layout) bash keeps only its own dir', () => {
    const p = gitToolPath('D:\\tools\\other-bash\\bash.exe', 'C:\\Windows')
    assert.deepEqual(p.split(';').slice(0, 1), ['D:\\tools\\other-bash'])
  })
  test('tryBashPath: registry fallback used after standard probes miss (internals hook)', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.resolveBashPath = () => undefined
    ex.internals.registryBashPaths = () => 'R:\\reg\\usr\\bin\\bash.exe'
    assert.equal(ex.bashPath(), 'R:\\reg\\usr\\bin\\bash.exe')
  })
  test('tryBashPath: both probes miss → loud error naming the registry probe', () => {
    const ex = bareInstance(GitBashExecutor, { config: GitBashExecutor.Config({}) })
    ex.internals.resolveBashPath = () => undefined
    ex.internals.registryBashPaths = () => undefined
    assert.throws(() => ex.bashPath(), /Git Bash was not found.*GitForWindows registry/)
  })
}

console.log('\n[A] unit: WslBashExecutor (internals hooks)')
{
  test('wslPath(): a pin that exists is returned verbatim', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    assert.equal(ex.wslPath(), WSL_EXE)
  })
  test('wslPath(): a pin that is missing warns once and falls back to the standard location', () => {
    const BS = String.fromCharCode(92)
    const pinned = `C:${BS}nope${BS}wsl.exe`
    const warnings = []
    const ex = bareInstance(WslBashExecutor, {
      ctx: { logger: { warn: (message) => warnings.push(String(message)) } },
      config: WslBashExecutor.Config({ wslPath: pinned }),
    })
    ex.internals.resolveWslPath = (configured) => configured ?? WSL_EXE
    assert.equal(ex.wslPath(), WSL_EXE)
    assert.equal(warnings.length, 1, warnings.join(' | '))
    assert.ok(warnings[0].startsWith('bash-wsl: wslBash.wslPath "'), warnings[0])
    assert.ok(warnings[0].includes(JSON.stringify(pinned)), warnings[0])
    assert.ok(warnings[0].includes('does not exist; falling back to the standard Windows location'), warnings[0])
    ex.wslPath()
    assert.equal(warnings.length, 1, 'once per row')
  })
  test('wslPath(): undefined resolution throws loud naming probes', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({}) })
    ex.internals.resolveWslPath = () => undefined
    assert.throws(() => ex.wslPath(), /WSL was not found \(probed/)
  })
  test('program: the resolved wsl.exe is the executable', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    assert.deepEqual(ex.program, { dialect: 'bash', executable: WSL_EXE })
  })
  test('program: an unresolved WSL reports undefined instead of throwing', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({}) })
    ex.internals.resolveWslPath = () => undefined
    assert.equal(ex.program, undefined)
  })
  test('payload(): base64 round-trip survives quotes/newlines/unicode', () => {
    const ex = bareInstance(WslBashExecutor)
    const cmd = "printf '%s\\n' 'a\"b' $'line1\\nline2' 中文 🚀"
    const payload = ex.payload(cmd)
    assert.match(payload, /^echo [A-Za-z0-9+/=]+ \| base64 -d \| bash$/)
    const decoded = Buffer.from(payload.match(/^echo ([A-Za-z0-9+/=]+) \|/)[1], 'base64').toString('utf8')
    assert.equal(decoded, cmd)
  })
  // `--cd` is the auto-cd contract: it always carries the resolved workdir, so
  // the WSL start directory is a property of the spec rather than of the
  // distro's automount/inheritance behaviour.
  test('argv(): --cd always carries the resolved workdir', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => 'Ubuntu-24.04'
    const argv = ex.argv({ command: 'x', workdir: 'G:\\other' })
    assert.deepEqual(argv.slice(0, 5), [WSL_EXE, '--cd', 'G:\\other', '-d', 'Ubuntu-24.04'])
    assert.deepEqual(argv.slice(5), ['--', 'bash', '-c', ex.payload('x')])
  })
  test('argv(): a workdir equal to process.cwd() still gets --cd (auto-cd, not a skip)', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => 'Ubuntu-24.04'
    const argv = ex.argv({ command: 'x', workdir: process.cwd() })
    assert.deepEqual(argv.slice(0, 3), [WSL_EXE, '--cd', process.cwd()])
  })
  test('argv(): a Linux workdir passes through verbatim', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => undefined
    assert.deepEqual(ex.argv({ command: 'x', workdir: '/mnt/g/LAB' }), [WSL_EXE, '--cd', '/mnt/g/LAB', '--', 'bash', '-c', ex.payload('x')])
  })
  test('argv(): distro omitted when probe found none', () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => undefined
    assert.deepEqual(ex.argv({ command: 'x', workdir: process.cwd() }), [WSL_EXE, '--cd', process.cwd(), '--', 'bash', '-c', ex.payload('x')])
  })
  test('defaultWorkdir() is gone — no consumer compares against a config default any more', () => {
    assert.equal(typeof WslBashExecutor.prototype.defaultWorkdir, 'undefined')
  })
  await testAsync('distro(): an installed wslDistro wins over the probed first entry', async () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslDistro: 'Pinned' }) })
    ex.internals.probeDistro = () => ['Pinned', 'Ubuntu-24.04']
    await ex.ensureDistroList()
    assert.equal(ex.distro(), 'Pinned')
  })
  // A3: a pin this host does not have would fail every command with wsl.exe's own
  // error; the row uses the first listed distro at RUNTIME instead and says so once.
  await testAsync('distro(): an uninstalled wslDistro falls back to the first listed one and warns once', async () => {
    const warnings = []
    const ex = bareInstance(WslBashExecutor, {
      ctx: { logger: { warn: (message) => warnings.push(String(message)) } },
      config: WslBashExecutor.Config({ wslDistro: 'NoSuchDistro' }),
    })
    ex.internals.probeDistro = () => ['Ubuntu-24.04', 'Debian']
    await ex.ensureDistroList()
    assert.equal(ex.distro(), 'Ubuntu-24.04')
    assert.equal(warnings.length, 1, warnings.join(' | '))
    assert.match(warnings[0], /^bash-wsl: wslBash\.wslDistro "NoSuchDistro" is not installed; falling back to "Ubuntu-24\.04"\.$/)
    ex.distro()
    assert.equal(warnings.length, 1, 'once per row')
  })
  await testAsync('distro(): probe result cached and used', async () => {
    let calls = 0
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({}) })
    ex.internals.probeDistro = () => { calls += 1; return 'Ubuntu-24.04' }
    await ex.ensureDistroList()
    assert.equal(ex.distro(), 'Ubuntu-24.04')
    assert.equal(ex.distro(), 'Ubuntu-24.04')
    assert.equal(calls, 1)
  })
  await testAsync('ensureBwrapUsable(): auto + failed probe → false (honest degrade)', async () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({}) })
    ex.internals.probeBwrap = () => false
    assert.equal(await ex.ensureBwrapUsable(), false)
  })
  await testAsync('ensureBwrapUsable(): explicit bwrap + failed probe throws loud', async () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ sandbox: 'bwrap' }) })
    ex.internals.probeBwrap = () => false
    await assert.rejects(() => ex.ensureBwrapUsable(), /bwrap was not found/)
  })
  await testAsync('resolveSandboxMode(): mirrors the sync getter (auto + failed probe → undefined)', async () => {
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({}) })
    ex.internals.probeBwrap = () => false
    assert.equal(await ex.resolveSandboxMode(), undefined)
  })
  await testAsync('resolveSandboxMode(): usable bwrap → policy defaultMode', async () => {
    const ex = bareInstance(WslBashExecutor, {
      config: WslBashExecutor.Config({}),
      ctx: { sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: 'X' }), defaultMode: 'read-only' } },
    })
    ex.internals.probeBwrap = () => true
    assert.equal(await ex.resolveSandboxMode(), 'read-only')
  })
  test('bwrapArgv(): workspace root converted to /mnt/<drive>', () => {
    if (skipWithoutBwrapUtil('bwrapArgv(): workspace root converted to /mnt/<drive>')) return
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => 'Ubuntu-24.04'
    const argv = ex.bwrapArgv({
      command: 'x',
      workdir: 'G:\\LAB',
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: 'G:\\LAB\\202608' },
    })
    const idx = argv.indexOf('--')
    const bwrap = argv.slice(idx + 1)
    assert.equal(bwrap[0], 'bwrap')
    assert.deepEqual(bwrap.slice(1, 4), ['--ro-bind', '/', '/'])
    assert.ok(bwrap.includes('--bind'))
    assert.ok(bwrap.includes('/mnt/g/LAB/202608'))
    assert.ok(bwrap.includes('--tmpfs'))
    // The profile/command separator upstream uses (`sandbox-local/src/index.ts:330`):
    // without it a profile argument could be read as the command.
    const separator = bwrap.indexOf('--', 1)
    assert.ok(separator > 1, 'the profile must be followed by an explicit -- separator')
    assert.deepEqual(bwrap.slice(separator, separator + 3), ['--', 'bash', '-c'])
    // And the embedded profile is exactly the upstream builder's output, so the
    // argv stays comparable to upstream's item for item.
    assert.deepEqual(
      bwrap.slice(1, separator),
      bwrapProfileArgs({ mode: 'workspace-write', workspaceRoot: '/mnt/g/LAB/202608' }),
    )
  })
  test('bwrapArgv(): extra writable roots are validated on the host and bound in WSL form', () => {
    if (skipWithoutBwrapUtil('bwrapArgv(): extra writable roots are validated on the host and bound in WSL form')) return
    if (process.platform !== 'win32') {
      console.log('    (extra-root bind coverage runs on Windows only: the policy is host-spelled)')
      return
    }
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => undefined
    const workspace = realpathSync.native(process.cwd())
    const wslOf = (path) => {
      const normalized = path.split(String.fromCharCode(92)).join('/')
      return '/mnt/' + normalized[0].toLowerCase() + '/' + normalized.slice(3)
    }
    const extraDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-bwrap-extra-')))
    try {
      const extra = wslOf(extraDir)
      const argv = ex.bwrapArgv({
        command: 'x',
        workdir: workspace,
        sandboxPolicy: {
          mode: 'workspace-write',
          workspaceRoot: workspace,
          additionalWritableRoots: [extraDir],
        },
      })
      const bwrap = argv.slice(argv.indexOf('--') + 1)
      assert.ok(bwrap.includes(extra), 'the extra root is bound in the distro view: ' + bwrap.join(' '))
      assert.equal(bwrap.filter((arg) => arg === extra).length, 2, 'the bind operands are the root, twice')

      // Read-only ignores extra writable roots entirely.
      const readOnly = ex.bwrapArgv({
        command: 'x',
        workdir: workspace,
        sandboxPolicy: { mode: 'read-only', workspaceRoot: workspace, additionalWritableRoots: [extraDir] },
      }).slice(argv.indexOf('--') + 1)
      assert.ok(!readOnly.includes(extra), 'read-only must not bind an extra writable root')

      // A root that canonicalizes to the workspace is deduplicated by the policy.
      const duplicate = ex.bwrapArgv({
        command: 'x',
        workdir: workspace,
        sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: [workspace] },
      }).slice(argv.indexOf('--') + 1)
      assert.equal(duplicate.filter((arg) => arg === wslOf(workspace)).length, 2,
        'the workspace bind is not repeated for a duplicate extra root')

      // A nonexistent extra root is refused on the Windows side.
      assert.throws(() => ex.bwrapArgv({
        command: 'x',
        workdir: workspace,
        sandboxPolicy: {
          mode: 'workspace-write',
          workspaceRoot: workspace,
          additionalWritableRoots: [join(workspace, '.temp', 'no-such-bwrap-extra-root')],
        },
      }), /additional writable directory|cannot read|ENOENT/i)
      // A UNC workspace root has no drive-letter WSL form.
      assert.throws(() => ex.bwrapArgv({
        command: 'x',
        workdir: 'C:/',
        sandboxPolicy: { mode: 'read-only', workspaceRoot: '\\\\server\\share' },
      }), /unsupported Windows path/)
    } finally {
      rmSync(extraDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  })
  test('bwrapArgv(): read-only mode has no --bind/--tmpfs', () => {
    if (skipWithoutBwrapUtil('bwrapArgv(): read-only mode has no --bind/--tmpfs')) return
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => undefined
    const argv = ex.bwrapArgv({
      command: 'x',
      workdir: 'G:\\LAB',
      sandboxPolicy: { mode: 'read-only', workspaceRoot: 'G:\\LAB\\202608' },
    })
    assert.ok(!argv.includes('--bind'))
    assert.ok(!argv.includes('--tmpfs'))
    const bwrap = argv.slice(argv.indexOf('--') + 1)
    const separator = bwrap.indexOf('--', 1)
    assert.deepEqual(
      bwrap.slice(1, separator),
      bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/mnt/g/LAB/202608' }),
      'read-only wraps with exactly the read-only profile',
    )
    assert.deepEqual(bwrap.slice(separator, separator + 3), ['--', 'bash', '-c'])
  })
  test('bwrapArgv(): UNC/non-drive workspace root fails loud', () => {
    if (skipWithoutBwrapUtil('bwrapArgv(): UNC/non-drive workspace root fails loud')) return
    const ex = bareInstance(WslBashExecutor, { config: WslBashExecutor.Config({ wslPath: WSL_EXE }) })
    ex.distro = () => undefined
    assert.throws(() => ex.bwrapArgv({
      command: 'x',
      workdir: 'G:\\LAB',
      sandboxPolicy: { mode: 'read-only', workspaceRoot: '\\\\server\\share\\x' },
    }), /unsupported Windows path/)
  })
  if (!HAS_WSL_DISTRO) {
    skip('  … skipping real-spawn WSL tests: no usable WSL distribution on this host')
  } else {
  await testAsync('execute(): an explicitly unconfined wsl run reports the fact (sandbox: none)', async () => {
    const ex = bareInstance(WslBashExecutor, {
      ctx: fakeCtx({ subprocess: fakeSubprocess() }),
      config: WslBashExecutor.Config({ wslPath: WSL_EXE, sandbox: 'none' }),
    })
    ex.distro = () => undefined
    const result = await (await ex.execute(ex.resolve({ command: 'echo wsl-unconfined-ok', timeoutMs: 30000, stdoutMaxBytes: 4096, workdir: process.cwd() }))).result()
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout.text, /wsl-unconfined-ok/)
    assert.deepEqual(result.sandbox, { mode: 'read-only', unconfined: true })
  })
  }
}

console.log('\n[A] unit: backend ownership + background-job adapters')
{
  test('ownExecutor: constructs the backend on an isolated child fiber', () => {
    const isolated = { tag: 'isolated' }
    const isolateCalls = []
    const fiberCtx = {
      isolate: (name, label) => { isolateCalls.push([name, typeof label]); return isolated },
    }
    const specs = []
    const ctx = { plugin: (spec) => { specs.push(spec); return { ctx: fiberCtx } } }
    class FakeExecutor { constructor(c, cfg) { this.ctx = c; this.config = cfg } }

    const { executor, fiber } = ownExecutor(ctx, FakeExecutor, { bashPath: 'X' })

    assert.ok(executor instanceof FakeExecutor)
    assert.equal(executor.ctx, isolated, 'the backend never sees the tool ctx (seat isolation)')
    assert.deepEqual(executor.config, { bashPath: 'X' })
    assert.equal(fiber.ctx, fiberCtx, 'the owning fiber is handed back for teardown')
    assert.deepEqual(isolateCalls, [['shell', 'symbol']], 'only the shell scope is isolated')
    assert.deepEqual(specs[0].inject, ['subprocess', 'sandbox', 'sandboxPolicy'])
    assert.equal(typeof specs[0].apply, 'function')
  })
  test('ownExecutor: isolate key is derived from the executor class name', () => {
    const seen = []
    const fiberCtx = { isolate: (name, label) => { seen.push(label); return {} } }
    const ctx = { plugin: () => ({ ctx: fiberCtx }) }
    class NamedExecutor { constructor() {} }
    ownExecutor(ctx, NamedExecutor, {})
    assert.equal(String(seen[0]), String(Symbol('NamedExecutor')))
  })

  test('processSources: one pull source per stream, stdout first', () => {
    const sources = processSources(() => undefined)
    assert.deepEqual(sources.map((s) => s.channel), ['stdout', 'stderr'])
  })
  test('processSources: binds lazily — a read before the spawn yields nothing', () => {
    const sources = processSources(() => undefined)
    assert.deepEqual(sources[0].read(7), { text: '', nextOffset: 7, lossy: false })
    assert.deepEqual(sources[1].read(0), { text: '', nextOffset: 0, lossy: false })
  })
  test('processSources: reads through the live handle observed readers', () => {
    const seen = []
    const live = {
      observed: {
        stdout: { readFrom: (o) => { seen.push(['stdout', o]); return { text: 'out', nextOffset: 3, lossy: false } } },
        stderr: { readFrom: (o) => { seen.push(['stderr', o]); return { text: 'err', nextOffset: 4, lossy: true } } },
      },
    }
    const sources = processSources(() => live)
    assert.equal(sources[0].read(0).text, 'out')
    assert.equal(sources[1].read(0).lossy, true)
    assert.deepEqual(seen, [['stdout', 0], ['stderr', 0]], 'non-consuming observed readers, not readOutput')
  })

  await testAsync('processJob: done resolves with the outcome once the process settles', async () => {
    let killed = false
    const proc = {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: Promise.resolve(),
      kill: () => { killed = true },
    }
    const hooks = processJob(async () => proc, (p) => processOutcome(p))
    assert.equal(typeof hooks.cancel, 'function')
    assert.deepEqual(await hooks.done, { status: 'completed', detail: 'exit code: 0' })
    assert.equal(killed, false)
  })
  await testAsync('processJob: a start throw reports failed with the message', async () => {
    const hooks = processJob(async () => { throw new Error('spawn exploded') }, (p) => processOutcome(p))
    assert.deepEqual(await hooks.done, { status: 'failed', detail: 'spawn exploded' })
  })
  await testAsync('processJob: exposes the original launch failure', async () => {
    const failure = Object.assign(new Error('spawn exploded'), { code: 'ENOENT' })
    const hooks = processJob(async () => { throw failure }, (p) => processOutcome(p))
    await hooks.done
    assert.equal(hooks.failure()?.error, failure, 'the job keeps the error the starter threw')
  })
  await testAsync('processJob: a cancel before the spawn is not a launch failure', async () => {
    const hooks = processJob(async () => { throw new Error('aborted mid-preparation') }, (p) => processOutcome(p))
    hooks.cancel('stop')
    await hooks.done
    assert.equal(hooks.failure(), undefined, 'a killed preparation is not a failed launch')
  })
  await testAsync('processJob: cancel during preparation reports killed', async () => {
    const hooks = processJob(async () => { throw new Error('aborted mid-preparation') }, (p) => processOutcome(p))
    hooks.cancel('stop')
    assert.deepEqual(await hooks.done, { status: 'killed', detail: 'aborted mid-preparation' })
  })
  await testAsync('processJob: cancel after the spawn kills the live process', async () => {
    let killed = false
    let settle
    const donePromise = new Promise((r) => { settle = r })
    const proc = {
      status: 'running',
      exitCode: null,
      signal: null,
      done: donePromise,
      kill: () => { killed = true; proc.status = 'killed'; proc.signal = 'SIGTERM'; settle() },
    }
    const hooks = processJob(async () => proc, (p) => processOutcome(p))
    // Let `process = await start(...)` land before cancelling.
    await new Promise((r) => setTimeout(r, 0))
    hooks.cancel('stop')
    assert.equal(killed, true, 'the live handle is killed')
    assert.deepEqual(await hooks.done, { status: 'killed', detail: 'signal: SIGTERM' })
  })
  await testAsync('processJob: cancel is idempotent', async () => {
    const proc = { status: 'completed', exitCode: 0, signal: null, done: Promise.resolve(), kill: () => {} }
    let kills = 0
    proc.kill = () => { kills += 1 }
    const hooks = processJob(async () => proc, (p) => processOutcome(p))
    await new Promise((r) => setTimeout(r, 0))
    hooks.cancel('first')
    hooks.cancel('second')
    await hooks.done
    assert.equal(kills, 1)
  })
}

