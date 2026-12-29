// Split from smoke/audit.test.mjs (377-618).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  existsSync,
  readFileSync,
  join,
  __dirname,
  lib,
  isRunnerSpawnFailure,
  classifyDenial,
  classifyRunnerFailure,
  denialFacts,
  learnedDenialSignature,
  matchesSignature,
  bwrapProfileArgs,
  BWRAP_RUNNER_FAILURE_RULES,
  skipWithoutBwrapUtil,
  GitBashExecutor,
  WslBashExecutor,
  gitBashTool,
  wslBashTool,
  packageRow,
  LocalBashExecutor,
  boot,
  test,
} from '../shared.mjs'

console.log('\n[A] unit: vendor/helpers.js')
{
  // isRunnerSpawnFailure
  test('isRunnerSpawnFailure: ENOENT with exact path+syscall', () => {
    const err = { code: 'ENOENT', path: 'C:\\runner.exe', syscall: 'spawn C:\\runner.exe' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', process.cwd()), true)
  })
  test('isRunnerSpawnFailure: EACCES with plain spawn syscall', () => {
    const err = { code: 'EACCES', path: 'C:\\runner.exe', syscall: 'spawn' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', process.cwd()), true)
  })
  test('isRunnerSpawnFailure: mismatched path rejected', () => {
    const err = { code: 'ENOENT', path: 'C:\\other.exe', syscall: 'spawn C:\\runner.exe' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', process.cwd()), false)
  })
  test('isRunnerSpawnFailure: missing path requires exact syscall', () => {
    const err = { code: 'ENOENT', syscall: 'spawn C:\\runner.exe' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', process.cwd()), true)
    const err2 = { code: 'ENOENT', syscall: 'spawn' }
    assert.equal(isRunnerSpawnFailure(err2, 'C:\\runner.exe', process.cwd()), false)
  })
  test('isRunnerSpawnFailure: non-ENOENT/EACCES code rejected', () => {
    const err = { code: 'EINVAL', path: 'C:\\runner.exe', syscall: 'spawn' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', process.cwd()), false)
  })
  test('isRunnerSpawnFailure: unusable workdir rejected', () => {
    const err = { code: 'ENOENT', path: 'C:\\runner.exe', syscall: 'spawn C:\\runner.exe' }
    assert.equal(isRunnerSpawnFailure(err, 'C:\\runner.exe', 'G:\\no-such-dir-xyz'), false)
  })
  test('isRunnerSpawnFailure: undefined runner rejected', () => {
    assert.equal(isRunnerSpawnFailure({ code: 'ENOENT', syscall: 'spawn' }, undefined, process.cwd()), false)
  })

  // classifyDenial / matchesSignature
  test('classifyDenial: exit 1 + matching stderr → denied', () => {
    assert.equal(classifyDenial({ exitCode: 1, stderr: { text: 'access denied (denied by policy)' } }, ['denied by policy']), true)
  })
  test('classifyDenial: exit 0 never denied even with signature', () => {
    assert.equal(classifyDenial({ exitCode: 0, stderr: { text: 'denied by policy' } }, ['denied by policy']), false)
  })
  test('classifyDenial: exit null (signal) never denied', () => {
    assert.equal(classifyDenial({ exitCode: null, stderr: { text: 'denied' } }, ['denied']), false)
  })
  test('matchesSignature: case-insensitive substring', () => {
    assert.equal(matchesSignature(3, 'OUTPUT DENIED BY POLICY', ['denied by policy']), true)
    assert.equal(matchesSignature(3, 'nothing here', ['denied by policy']), false)
  })

  // classifyRunnerFailure
  test('classifyRunnerFailure: exit 0 / null → undefined', () => {
    assert.equal(classifyRunnerFailure(0, 'bwrap: oops', [{ fatalSignatures: ['bwrap: '] }]), undefined)
    assert.equal(classifyRunnerFailure(null, 'bwrap: oops', [{ fatalSignatures: ['bwrap: '] }]), undefined)
  })
  test('classifyRunnerFailure: fatal line matched, detail returned', () => {
    const r = classifyRunnerFailure(1, 'line1\nbwrap: execvp failed', [{ fatalSignatures: ['bwrap: '] }])
    assert.deepEqual(r, { detail: 'bwrap: execvp failed' })
  })
  test('classifyRunnerFailure: informational lines excluded', () => {
    const rules = [{
      informationalLines: ['info line'],
      fatalSignatures: ['bwrap: '],
    }]
    assert.equal(classifyRunnerFailure(1, 'INFO LINE', rules), undefined)
    assert.notEqual(classifyRunnerFailure(1, 'info line\nbwrap: boom', rules), undefined)
  })
  test('classifyRunnerFailure: allowedExitCodes gate', () => {
    const rules = [{ allowedExitCodes: [124], fatalSignatures: ['bwrap: '] }]
    assert.equal(classifyRunnerFailure(1, 'bwrap: boom', rules), undefined)
    assert.notEqual(classifyRunnerFailure(124, 'bwrap: boom', rules), undefined)
  })
  test('classifyRunnerFailure: whitespace-only signature ignored', () => {
    const rules = [{ fatalSignatures: ['   ', 'bwrap: '] }]
    assert.notEqual(classifyRunnerFailure(1, 'bwrap: boom', rules), undefined)
    assert.equal(classifyRunnerFailure(1, 'boom', [{ fatalSignatures: ['   '] }]), undefined)
  })
  test('classifyRunnerFailure: anchored rule matches only line-start signatures', () => {
    const rules = [{ fatalSignatures: ['bwrap: '], anchored: true }]
    assert.notEqual(classifyRunnerFailure(1, 'bwrap: execvp failed', rules), undefined)
    assert.equal(classifyRunnerFailure(1, 'note: bwrap: exploded mid-line', rules), undefined)
    assert.equal(classifyRunnerFailure(1, 'nothing here', rules), undefined)
  })
}

console.log('\n[A] unit: the upstream bwrap profile builder')
{
  test('bwrapProfileArgs: read-only → ro-bind root, no tmpfs/bind', () => {
    if (skipWithoutBwrapUtil('read-only profile')) return
    const args = bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/mnt/g/LAB' })
    assert.deepEqual(args, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent'])
  })
  test('bwrapProfileArgs: both modes unshare the PID namespace', () => {
    if (skipWithoutBwrapUtil('PID namespace')) return
    // Without --unshare-pid a fresh /proc over the HOST pid namespace lets
    // procfs magic links (/proc/<pid>/root|fd|cwd) reach a host process's mount
    // view, escaping the ro-bind and the workspace-write allow-list whenever the
    // deployment's ptrace policy permits the follow (dsh commit 82db1515 made
    // the private namespace an invariant; the old vendored copy had drifted).
    for (const mode of ['read-only', 'workspace-write'])
      assert.ok(
        bwrapProfileArgs({ mode, workspaceRoot: '/mnt/g/LAB' }).includes('--unshare-pid'),
        `${mode} must unshare the PID namespace`,
      )
  })
  test('bwrapProfileArgs: workspace-write → adds --tmpfs /tmp and --bind root', () => {
    if (skipWithoutBwrapUtil('workspace-write profile')) return
    const args = bwrapProfileArgs({ mode: 'workspace-write', workspaceRoot: '/mnt/g/LAB' })
    assert.deepEqual(args.slice(-4), ['/tmp', '--bind', '/mnt/g/LAB', '/mnt/g/LAB'])
    assert.ok(args.includes('--tmpfs'))
  })
  // task-19: the `denied` fact may be absent on purpose, and a refusal can teach
  // this host's dialect.
  test('denialFacts: matched → true, success → false, unknown failure → absent', () => {
    const signatures = ['access is denied', 'read-only file system']
    assert.deepEqual(denialFacts(1, 'bash: /x: Read-only file system', signatures), { denied: true })
    assert.deepEqual(denialFacts(1, 'ACCESS IS DENIED.', signatures), { denied: true }, 'matching stays case-insensitive')
    assert.deepEqual(denialFacts(0, '', signatures), { denied: false }, 'a confined success says nothing was denied')
    assert.deepEqual(denialFacts(0, 'warning: read-only file system', signatures), { denied: false })
    assert.deepEqual(denialFacts(1, 'bash: line 3: syntax error near unexpected token', signatures), {},
      'a failure this dialect does not explain must not be reported as "not denied"')
    assert.deepEqual(denialFacts(null, '', signatures), {}, 'signal termination is not a denial either')
  })
  test('learnedDenialSignature: keeps the stable part of a refusal, refuses junk', () => {
    assert.equal(
      learnedDenialSignature(
        'bash: line 1: /g/LAB/.dsh-denial-probe-abcd1234: Read-only file system',
        ['.dsh-denial-probe-abcd1234', String.raw`G:\LAB\.dsh-denial-probe-abcd1234`, String.raw`G:\LAB`],
      ),
      'Read-only file system',
      'the probe path is stripped, the stable message survives',
    )
    assert.equal(learnedDenialSignature('denied: permission denied'), 'denied: permission denied')
    assert.equal(learnedDenialSignature(''), undefined)
    assert.equal(learnedDenialSignature('x'), undefined, 'too short to identify a dialect')
    assert.equal(learnedDenialSignature(undefined), undefined)
    assert.equal(learnedDenialSignature('a'.repeat(200)), undefined, 'too long to be a signature')
  })
  test('BWRAP_RUNNER_FAILURE_RULES matches "bwrap: " stderr lines', () => {
    if (skipWithoutBwrapUtil('runner rules')) return
    assert.notEqual(classifyRunnerFailure(1, 'bwrap: no space left', BWRAP_RUNNER_FAILURE_RULES), undefined)
    assert.equal(classifyRunnerFailure(1, 'info bwrap: no space left', BWRAP_RUNNER_FAILURE_RULES), undefined,
      'the anchored rule ignores a wrapped command echoing the same text mid-line')
  })
}

console.log('\n[A] unit: config schemas')
{
  test('GitBashExecutor.Config defaults sandbox=auto', () => {
    assert.equal(GitBashExecutor.Config({}).sandbox.get(), 'auto')
  })
  test('GitBashExecutor.Config rejects unknown sandbox stances', () => {
    assert.throws(() => GitBashExecutor.Config({ sandbox: 'bogus' }))
  })
  test('WslBashExecutor.Config accepts auto/none/bwrap', () => {
    for (const s of ['auto', 'none', 'bwrap']) assert.equal(WslBashExecutor.Config({ sandbox: s }).sandbox.get(), s)
  })
  test('WslBashExecutor.Config rejects unknown sandbox stances', () => {
    assert.throws(() => WslBashExecutor.Config({ sandbox: 'bogus' }))
  })
  test('git_bash tool Config partitions the backend under `gitBash`', () => {
    const c = gitBashTool.Config({})
    assert.equal(c.enableRunInBackground.get(), true)
    assert.equal(c.gitBash.sandbox.get(), 'auto')
    assert.equal(c.gitBash.probeTimeoutMs.get(), 4000)
    assert.equal(c.gitBash.requireSandbox.get(), false)
    assert.equal('wslBash' in c, false, 'the git tool has no wsl partition')
  })
  test('wsl_bash tool Config partitions the backend under `wslBash`', () => {
    const c = wslBashTool.Config({})
    assert.equal(c.enableRunInBackground.get(), true)
    assert.equal(c.wslBash.sandbox.get(), 'auto')
    assert.equal(c.wslBash.probeTimeoutMs.get(), 8000, 'wsl keeps its own 8e3 probe default')
    assert.equal('gitBash' in c, false)
  })
  test('git_bash tool Config merges a partial backend partition', () => {
    const c = gitBashTool.Config({ gitBash: { bashPath: 'X' } })
    assert.equal(c.gitBash.bashPath.get(), 'X')
    assert.equal(c.gitBash.probeTimeoutMs.get(), 4000, 'unspecified fields keep their defaults')
  })
  test('git_bash tool Config rejects a negative probeTimeoutMs', () => {
    assert.throws(() => gitBashTool.Config({ gitBash: { probeTimeoutMs: -1 } }))
  })
  test('tool Config keeps each backend stance set distinct', () => {
    assert.throws(() => gitBashTool.Config({ gitBash: { sandbox: 'bwrap' } }), 'bwrap is not a git-bash stance')
    assert.equal(wslBashTool.Config({ wslBash: { sandbox: 'bwrap' } }).wslBash.sandbox.get(), 'bwrap')
  })
  test('tool plugins declare the name/inject/apply/Config shape cordis needs', () => {
    for (const t of [gitBashTool, wslBashTool]) {
      assert.equal(typeof t.name, 'string')
      assert.equal(typeof t.apply, 'function')
      assert.ok(t.Config)
      // The owned executor's own requirements must be injected by the tool.
      for (const s of ['tools', 'subprocess', 'sandbox', 'sandboxPolicy']) {
        assert.ok(t.inject.includes(s), `${t.name} must inject ${s}`)
      }
      // `shellEnv` is probed per call instead: a deployment without it must lose
      // the managed `$DSH_*` facts, not the whole tool row.
      assert.ok(!t.inject.includes('shellEnv'), `${t.name} must probe shellEnv, not inject it`)
      assert.ok(!t.inject.includes('shell'), `${t.name} must NOT contend for the ctx.shell seat`)
      // The family's shared prompt section is owned by the package row (the
      // plugin's core row), so a tool row registers no section and needs no
      // systemPrompt: two rows sharing one section name would throw, and one
      // section each would be the duplication this design removes.
      assert.ok(!t.inject.includes('systemPrompt'), `${t.name} must not register a prompt section`)
    }
  })
  test('the core row (package main) declares the name/inject/apply shape cordis needs', () => {
    assert.equal(typeof packageRow.name, 'string')
    assert.equal(packageRow.name, 'dsh-win-multi-bash', 'the plugin name is the bare package specifier')
    assert.equal(typeof packageRow.apply, 'function')
    // It owns no TOOL, but it does own the deployment-wide switches: the top-level
    // self-heal switch is read here, and declaring Config is also what makes the Host
    // serve this row's namespace (the precondition for the top-level card).
    assert.ok('Config' in packageRow, 'the core row declares the top-level switches')
    assert.equal(typeof packageRow.Config, 'function')
    for (const s of ['systemPrompt', 'tools']) assert.ok(packageRow.inject.includes(s), `the core row must inject ${s}`)
  })
  test('the development-only shell-prompt row is deleted, not shimmed', () => {
    // The row never appeared in a published version (0.3.0 / 0.3.1 declared the
    // two tool rows only), so 0.4.0 carries no module and no export for it. A
    // development-era profile that still lists the row reports one inactive entry
    // and is otherwise unaffected — the tools fall back to carrying the shared
    // guidance themselves, which the "no prompt row" boot state above proves.
    const root = join(__dirname, '..')
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.ok(!Object.keys(manifest.exports).some((key) => key.includes('shell-prompt')), 'the export must be gone')
    assert.equal(existsSync(join(root, 'lib', 'tool-bash', 'shell-prompt.js')), false, 'the module must be gone')
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    assert.ok(!patch.includes('shell-prompt'), 'the wiring must not declare that row')
  })
  test('#2: git-bash Config is independent of wsl-bash (no .set() cross-pollution)', () => {
    assert.equal(GitBashExecutor.Config({}).probeTimeoutMs.get(), 4000, 'git-bash keeps its own 4e3 default')
    assert.throws(() => GitBashExecutor.Config({ sandbox: 'bwrap' }), 'bwrap is not a valid git-bash stance')
    assert.equal(WslBashExecutor.Config({}).probeTimeoutMs.get(), 8000, 'wsl-bash keeps its own 8e3 default')
    assert.equal(WslBashExecutor.Config({ sandbox: 'bwrap' }).sandbox.get(), 'bwrap')
  })
  test('#2: plugin Config derivation leaves the base LocalBashExecutor.Config pristine', () => {
    const base = LocalBashExecutor.Config({})
    assert.equal('sandbox' in base, false)
    assert.equal('probeTimeoutMs' in base, false)
  })
}

