// Split from smoke/audit.test.mjs (2465-3985).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  spawnSync,
  createHash,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  removeFixtureDir,
  tmpdir,
  join,
  libUrl,
  stableKeyPair,
  GitBashExecutor,
  WslBashExecutor,
  processOutcome,
  remoteSandboxMarker,
  remoteSandboxLatch,
  renderJobRead,
  renderResult,
  unmatchedDialectMarker,
  shellDescription,
  SHELL_FAMILY_SECTION_NAME,
  SHELL_FAMILY_TOOL_NAMES,
  shellFamilySectionText,
  composeToolDescription,
  PATCH_ROWS,
  fakeCtx,
  GIT_BASH,
  HAS_GIT_BASH,
  volatilePaths,
  unionOptions,
  boot,
  toolSchemas,
  bootFixture,
  runTests,
  CORE_ROW_ONLY,
  callTool,
  sleep,
  withBootFixture,
  test,
  testAsync,
  skip,
  timed,
} from '../shared.mjs'

console.log('\n[A] unit + [B] boot: the SSH dialect (remote effects, no local sandbox claim) (S4)')
{
  // The fourth dialect is the FIRST whose command does not run on this host, and
  // that is the one thing the family's sandbox contract cannot absorb: there is no
  // local file effect to fence, so 'denied', 'enforcement', 'runnerFailed' and
  // 'unconfined' would each state a fact nobody observed. These guards pin both the
  // declaration surfaces and the facts a run really reports, so a borrowed verdict
  // cannot come back. None of them needs a network: the argv/validation half is
  // pure, the fact half drives 'remoteRun' directly, and the one integration case
  // talks to TEST-NET-1, which by definition never answers.
  //
  // Windows separators are built with a constant instead of written literally, so
  // this block stays readable in a source file that must not carry stray escapes.
  const BS = String.fromCharCode(92)
  const winPath = (...parts) => parts.join(BS)
  const {
    CLIENT_ROWS: SSH_CLIENT_ROWS, PATCH_ROWS: SSH_PATCH_ROWS, EXPORT_SUBPATHS: SSH_EXPORT_SUBPATHS,
    SHELL_DIALECTS: SSH_DIALECTS, TERMINAL_BACKENDS: SSH_TERMINAL_BACKENDS,
    REMOTE_FAMILY_TOOL_NAMES, dialectById: sshDialectById,
  } = await import(libUrl('tool-bash', 'types', 'registry.js'))
  const { validateShellDialects, REGISTRY_ERROR_PREFIX } = await import(libUrl('shell-dialects.js'))
  const sshTool = await import(libUrl('tool-bash', 'types', 'ssh-shell.js'))
  const terminalTool = await import(libUrl('tool-bash', 'types', 'terminal.js'))
  const {
    DEFAULT_CONNECT_TIMEOUT_MS, SshShellExecutor, assertConnectTimeoutMs, assertSshPort, assertSshTarget, buildSshArgv,
    candidateSshPaths, connectTimeoutSeconds, declaredSshPaths, resolveSshPath,
  } = await import(libUrl('ssh-shell', 'index.js'))
  const { SHELL_REMOTE_SCOPE_SECTION, shellFamilySectionTextFor } =
    await import(libUrl('tool-bash', 'types', 'shell-family.js'))
  const { remoteSandboxMarker } = await import(libUrl('tool-bash', 'types', 'render.js'))
  const declaration = sshDialectById('ssh')
  const localSsh = candidateSshPaths().find((candidate) => existsSync(candidate))
  /** The phrase the family's local-sandbox sentence carries; asserted by presence AND absence. */
  const LOCAL_SANDBOX_PHRASE = 'file access denied under'

  /** One normalized host entry for the registry/alias cases. */
  const sshHostEntry = (alias, over = {}) => ({
    alias, host: over.sshHost ?? 'example.invalid', port: 22, user: 'tester', keyPath: 'k',
    shellTemplate: 'bash -c \'eval "$(base64 -d)"\'', connectTimeoutMs: 1000,
    acceptNewHostKeys: over.acceptNewHostKeys === true, approval: 'trusted',
    default: over.default === true,
  })
  /** A bare executor: prototype plus the config/ctx slices the hooks actually read. */
  const bareSsh = (over = {}) => Object.assign(Object.create(SshShellExecutor.prototype), {
    config: {
      // The base executor's own knobs: resolve() reads these, so the remote-workdir
      // cases stay a function of what the test states.
      cwd: { get: () => undefined },
      timeoutMs: { get: () => 120000 },
      maxTimeoutMs: { get: () => 600000 },
      maxOutputBytes: { get: () => 64000 },
      maxSpillBytes: { get: () => 64 * 1024 * 1024 },
      graceMs: { get: () => 2000 },
      // The command path resolves an ALIAS from the row's host registry (the ssh2 pool).
      hosts: { get: () => over.hosts ?? [sshHostEntry('h', { sshHost: over.sshHost, acceptNewHostKeys: over.acceptNewHostKeys, default: true })] },
      sshPath: { get: () => over.sshPath ?? 'ssh.exe' },
      sshHost: { get: () => (over.sshHost === undefined ? 'example.invalid' : over.sshHost) },
      sshUser: { get: () => over.sshUser ?? '' },
      sshPort: { get: () => over.sshPort },
      acceptNewHostKeys: { get: () => over.acceptNewHostKeys === true },
      connectTimeoutMs: { get: () => over.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS },
      sandbox: { get: () => over.sandbox ?? 'auto' },
      requireSandbox: { get: () => over.requireSandbox === true },
      probeTimeoutMs: { get: () => 4000 },
    },
    // No discovery: a pinned resolver keeps every assertion below a pure function
    // of what the test states, not of what this machine happens to have installed.
    internals: { resolveSshPath: (configured) => (configured === undefined || configured.length === 0 ? 'ssh.exe' : configured) },
    processFacts: new Map(),
    warnedAbout: new Set(),
    ctx: {
      sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: winPath('C:', 'ws') }) },
      logger: { warn: () => {} },
    },
  })
  /** A settled handle good enough for the decoration path (installable on a bare executor). */
  const remoteHandle = (result) => ({ result: async () => result })
  const okResult = () => ({
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1,
    stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false },
  })

  test('the ssh row edits ONLY the host registry and declares no terminal backend', () => {
    assert.deepEqual(declaration.fields, [{ leaf: 'hosts', kind: 'hosts' }])
    // The ssh dialect used to keep a second, session-only pin set. A persistent
    // remote PTY would bypass the host-authorization gate, so the declaration is
    // gone and there is no terminal-only projection to fall back to.
    assert.equal(declaration.terminal, undefined)
    assert.equal(declaration.terminalFields, undefined)
  })

  test('the declaration reaches every derived surface, and the row ships opt-in', () => {
    assert.equal(declaration.toolName, 'ssh_shell')
    assert.equal(sshTool.name, 'tool-ssh_shell')
    assert.ok(SHELL_FAMILY_TOOL_NAMES.includes('ssh_shell'), 'it joins the shared section family')
    assert.ok(!SHELL_FAMILY_SECTION_NAME.includes('ssh_shell'), 'the section name is not per-tool')
    assert.ok(SSH_CLIENT_ROWS.some((row) => row.rowId === 'win-mb-tool-ssh'), 'it has a Configure page')
    assert.equal(SSH_PATCH_ROWS.find((row) => row.id === 'win-mb-tool-ssh')?.disabledByDefault, true,
      'the row ships opt-in: it needs a host only a deployment can name')
    assert.ok(SSH_EXPORT_SUBPATHS['./tool-ssh-shell'], 'its subpath is exported')
    // Appended LAST: ROWS[0]/ROWS[1] stay the git and wsl rows, and the session row
    // stays last of all — nothing a reader already depends on got renumbered.
    assert.deepEqual(SSH_CLIENT_ROWS.slice(3).map((row) => row.rowId), ['win-mb-tool-ssh', 'win-mb-tool-terminal'])
    // It is NOT a terminal backend any more: remote work is one approval-gated
    // channel per call, never a persistent PTY that skips the gate.
    assert.ok(!SSH_TERMINAL_BACKENDS.some((backend) => backend.toolName === 'ssh_shell'))
    // Its facts are what tells the model this is not a local shell.
    const description = shellDescription('ssh')
    assert.match(description, /remote SSH/)
    // The command row starts no local client and pools a connection per host; the
    // facts have to say so, or the model reads "ssh <host> <command>" as a subprocess.
    assert.match(description, /pooled SSH connection/)
    assert.doesNotMatch(description, /ssh <host> <command>/, 'this row no longer spawns ssh.exe')
    assert.match(description, /remote host's own paths/)
    assert.match(description, /workdir` is a directory ON THAT HOST/)
    assert.match(description, /read on the remote host/)
    assert.match(description, /TERM, then KILL/, 'a cancelled call signals the remote process')
    assert.match(description, /verified against known_hosts/, 'the host key contract is stated')
    assert.match(description, /non-interactive/, 'and the no-stdin/no-TTY contract, so a prompt is not expected here')
    assert.doesNotMatch(description, /unknown shell dialect/)
  })

  test('the effect scope is declared once and the family reads it from there', () => {
    assert.equal(declaration.effects, 'remote')
    for (const dialect of SSH_DIALECTS.filter((entry) => entry.id !== 'ssh'))
      assert.equal(dialect.effects, 'local', dialect.id + ' runs its command on this host')
    assert.deepEqual(REMOTE_FAMILY_TOOL_NAMES, ['ssh_shell'], 'exactly one remote dialect is shipped')
    assert.equal(SshShellExecutor.remoteEffects, true)
    assert.equal(GitBashExecutor.remoteEffects, false)
    assert.equal(WslBashExecutor.remoteEffects, false)
    // A declaration that forgets to say is REFUSED at boot rather than defaulted to
    // local — that default is exactly the false claim this axis exists to prevent.
    const broken = SSH_DIALECTS.map((dialect, index) => (index === 0 ? { ...dialect, effects: undefined } : dialect))
    let error
    try { validateShellDialects(broken) } catch (caught) { error = caught }
    assert.ok(error !== undefined, 'an undeclared effect scope must be refused')
    assert.ok(String(error.message).startsWith(REGISTRY_ERROR_PREFIX), String(error.message))
    assert.match(String(error.message), /declares no effects/)
  })

  test('the one-shot argv is non-interactive by construction, with the command as ONE element', () => {
    const argv = buildSshArgv({
      sshPath: 'ssh.exe', target: 'u@h', port: undefined, connectTimeoutMs: 15000,
      acceptNewHostKeys: false, command: 'echo \"$HOME\"; ls -l',
    })
    assert.deepEqual(argv, [
      'ssh.exe', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=yes', '--', 'u@h', 'echo \"$HOME\"; ls -l',
    ])
    // ssh joins its own remaining arguments and hands the result to the REMOTE login
    // shell, so passing the command as one element is exactly right — and no local
    // shell ever parses it.
    assert.equal(argv[argv.length - 1], 'echo \"$HOME\"; ls -l')
    assert.ok(!argv.includes('-t'), 'the one-shot form never asks for a remote tty')
    // Every option is a declared field or a constant, so nothing in configuration can
    // inject an argv element; the pins only ever become their own elements.
    assert.deepEqual(buildSshArgv({
      sshPath: 'ssh.exe', target: 'h', port: 2222, connectTimeoutMs: 1500,
      acceptNewHostKeys: true, command: 'id',
    }), [
      'ssh.exe', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=1',
      '-o', 'StrictHostKeyChecking=accept-new', '-p', '2222', '--', 'h', 'id',
    ])
    // The host-key policy is emitted in BOTH states, shaped per FORM: leaving the option
    // out would let a user or system ssh_config answer instead (a `Host *` line saying
    // `no` would then silently accept a changed key for a one-shot call).
    const oneShot = (acceptNewHostKeys) => buildSshArgv({
      sshPath: 's', target: 'h', connectTimeoutMs: 1000, acceptNewHostKeys, command: 'x',
    })
    assert.ok(oneShot(false).includes('StrictHostKeyChecking=yes'), 'a one-shot call refuses an unknown host even where the config would ask')
    assert.ok(!oneShot(false).includes('StrictHostKeyChecking=accept-new'))
    assert.ok(oneShot(true).includes('StrictHostKeyChecking=accept-new'))
    assert.ok(!oneShot(true).includes('StrictHostKeyChecking=yes'))
    assert.ok(!oneShot(false).includes('-t'), 'there is no interactive argv form left')
    // The connection bound is whole seconds, rounded DOWN so the ssh-side bound stays
    // inside the configured one; a pin under one second is refused at route time
    // instead of being rounded UP into a bound nobody asked for.
    assert.equal(connectTimeoutSeconds(15000), 15)
    assert.equal(connectTimeoutSeconds(1999), 1)
    assert.equal(connectTimeoutSeconds(900), 1, 'the pure floor, which a sub-second pin never reaches')
    assert.equal(assertConnectTimeoutMs(1000), 1000)
    assert.equal(assertConnectTimeoutMs(15000), 15000)
    for (const bad of [0, 999, 500, -1, Number.NaN, 'x'])
      assert.throws(() => assertConnectTimeoutMs(bad), /at least 1000 ms/, JSON.stringify(bad))
  })

  test('the ssh executor has no interactive-terminal surface at all', () => {
    const executor = bareSsh({ sshHost: 'u@h' })
    assert.equal(Object.prototype.hasOwnProperty.call(executor, 'terminalArgv'), false,
      'the executor must not own a terminalArgv method')
    assert.ok(!SSH_TERMINAL_BACKENDS.some((backend) => backend.toolName === 'ssh_shell'))
  })

  test('a target can never be read as an option, and a port is bounded', () => {
    assert.equal(assertSshTarget('host.example', 'sshShell.sshHost'), 'host.example')
    assert.equal(assertSshTarget('me', 'sshShell.sshHost'), 'me')
    // The classic injection: an option smuggled in through the target.
    assert.throws(() => assertSshTarget('-oProxyCommand=calc', 'sshShell.sshHost'), /must not begin with \"-\"/)
    assert.throws(() => assertSshTarget('a b', 'sshShell.sshHost'), /whitespace or a control character/)
    assert.throws(() => assertSshTarget('h' + String.fromCharCode(9), 'sshShell.sshHost'), /whitespace or a control character/)
    assert.throws(() => assertSshTarget('h' + String.fromCharCode(0), 'sshShell.sshHost'), /whitespace or a control character/)
    assert.throws(() => assertSshTarget('', 'sshShell.sshHost'), /is not configured/)
    assert.throws(() => assertSshTarget(undefined, 'sshShell.sshHost'),
      /set it on the ssh_shell row/, 'the refusal names the one row that still owns the pin')
    assert.throws(() => assertSshTarget(undefined, 'sshShell.sshHost'), /is not configured/)
    assert.equal(assertSshPort(22), 22)
    assert.equal(assertSshPort(65535), 65535)
    for (const bad of [0, 65536, 22.5, Number.NaN, 'x'])
      assert.throws(() => assertSshPort(bad), /whole number between 1 and 65535/, JSON.stringify(bad))
    // The user half is validated the same way, and the two become ONE token.
    assert.equal(bareSsh({ sshHost: 'h', sshUser: 'root' }).target(), 'root@h')
    assert.equal(bareSsh({ sshHost: 'h', sshUser: '' }).target(), 'h')
    assert.throws(() => bareSsh({ sshHost: 'h', sshUser: '-l root' }).target(), /must not begin with \"-\"/)
    assert.throws(() => bareSsh({ sshHost: '' }).target(), /is not configured/)
  })
  test('client resolution prefers the declared root, and a stale pin falls back once', () => {
    const env = { SystemRoot: 'C:' + BS + 'Windows', PATH: winPath('C:', 'other') }
    assert.deepEqual(declaredSshPaths(env), [winPath('C:', 'Windows', 'System32', 'OpenSSH', 'ssh.exe')])
    // An unexpanded %VAR% never resolves; the declaration's literal fallback is what
    // keeps a host without SystemRoot working.
    assert.deepEqual(declaredSshPaths({}), [
      '%SystemRoot%' + BS + 'System32' + BS + 'OpenSSH' + BS + 'ssh.exe',
      winPath('C:', 'Windows', 'System32', 'OpenSSH', 'ssh.exe'),
    ])
    const candidates = candidateSshPaths(env)
    assert.equal(candidates[0], winPath('C:', 'Windows', 'System32', 'OpenSSH', 'ssh.exe'), 'the declared root is probed first')
    assert.ok(candidates.includes(winPath('C:', 'other', 'ssh.exe')),
      'every PATH entry is probed too, which is how a Git-for-Windows client is found')
    // The declaration's literal fallback root is a REAL probe, so a win32 answer is
    // the Windows OpenSSH path when that client is installed and `undefined` when it
    // is not — never a substitute plucked from somewhere else. Asserted as the
    // invariant instead of a fixed path, because the suite must hold on both hosts.
    const winAnswer = resolveSshPath(undefined, { SystemRoot: 'C:' + BS + 'Windows', PATH: '' }, 'win32')
    if (winAnswer === undefined) {
      console.log('    (no Windows OpenSSH client here: the win32 negative case is live on this host)')
    } else {
      assert.ok(candidateSshPaths({ SystemRoot: 'C:' + BS + 'Windows', PATH: '' }).includes(winAnswer),
        'a win32 answer must come from the probe table, never from nowhere')
      assert.ok(existsSync(winAnswer), 'and the path it answers must really exist')
    }
    assert.equal(resolveSshPath('C:' + BS + 'pinned' + BS + 'ssh.exe', env, 'win32'), 'C:' + BS + 'pinned' + BS + 'ssh.exe',
      'an explicit pin is trusted as-is')
    assert.equal(resolveSshPath(undefined, {}, 'linux'), 'ssh', 'POSIX resolves the bare client')
    // A pin that does not exist warns once and discovers instead of spawning a
    // missing program (the failure mode the Git dialect already paid for).
    const warnings = []
    const stale = bareSsh({ sshPath: winPath('C:', 'nope', 'ssh.exe') })
    stale.ctx = { sandboxPolicy: stale.ctx.sandboxPolicy, logger: { warn: (message) => warnings.push(message) } }
    stale.internals = { resolveSshPath: (configured) => (configured === undefined ? winPath('C:', 'found', 'ssh.exe') : configured) }
    assert.equal(stale.sshPath(), winPath('C:', 'found', 'ssh.exe'))
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].startsWith('ssh-shell: sshShell.sshPath \"'), warnings[0])
    assert.ok(warnings[0].includes('does not exist'), warnings[0])
    assert.equal(stale.sshPath(), winPath('C:', 'found', 'ssh.exe'))
    assert.equal(warnings.length, 1, 'the warning is once per row, not once per call')
    const missing = bareSsh()
    missing.internals = { resolveSshPath: () => undefined }
    assert.throws(() => missing.sshPath(), /no ssh client was found/)
  })
  test('program: SSH does not claim a local bash executable', () => {
    assert.equal(bareSsh({ sshPath: winPath('C:', 'found', 'ssh.exe') }).program, undefined)
  })

  test('the ssh_shell row exposes the shared knobs and its own, and nothing else', () => {
    assert.deepEqual(volatilePaths(sshTool.Config), [
      'enableRunInBackground', 'promoteOnTimeout',
      'sshShell.cwd', 'sshShell.timeoutMs', 'sshShell.maxTimeoutMs', 'sshShell.maxOutputBytes',
      'sshShell.maxSpillBytes', 'sshShell.graceMs',
      'sshShell.hosts',
      'sshShell.sandbox', 'sshShell.probeTimeoutMs', 'sshShell.requireSandbox', 'sshShell.sandboxNotice',
    ])
    // The session pins are NOT on this row's page: a command never reads them, so
    // a control here would be one that changes nothing. They must still EXIST in
    // this schema — the terminal row builds this executor and seeds them into it,
    // and the terminal row's own page is where they are edited (see the terminal
    // block, which pins that projection) — so both halves are asserted.
    for (const pin of ['sshPath', 'sshHost', 'sshUser', 'sshPort', 'acceptNewHostKeys', 'connectTimeoutMs']) {
      assert.ok(!volatilePaths(sshTool.Config).includes('sshShell.' + pin), pin + ' must not appear on the command row page')
      assert.ok(pin in sshTool.Config.dict.sshShell.dict, pin + ' must stay in the row schema: the session row seeds it')
    }
    // A seeded pin really reaches the accessors the one-shot path still uses.
    const seeded = sshTool.Config({ sshShell: { sshHost: 'seed.example', sshUser: 'u', sshPort: 2222 } })
    const reader = Object.assign(Object.create(SshShellExecutor.prototype), {
      config: { sshHost: seeded.sshShell.sshHost, sshUser: seeded.sshShell.sshUser, sshPort: seeded.sshShell.sshPort },
    })
    assert.equal(reader.pin('sshHost'), 'seed.example', 'a plain (non-volatile) pin reads as a value')
    assert.equal(reader.target(), 'u@seed.example', 'the seeded host and user still form one target token')
    assert.equal(reader.port(), 2222)
    const resolved = sshTool.Config({})
    assert.equal(resolved.sshShell.sandbox.get(), 'auto')
    assert.equal(resolved.sshShell.requireSandbox.get(), false, 'nothing is demanded by default')
    // The pins are plain fields (not volatile refs): a command row does not edit
    // them, so `Config({})` resolves them as VALUES, not as live references.
    assert.equal(resolved.sshShell.acceptNewHostKeys, false, 'no host key is ever accepted on the user behalf by default')
    assert.equal(resolved.sshShell.connectTimeoutMs, 15000)
    assert.equal(resolved.sshShell.sshPort, undefined, 'no port pin leaves ssh its own default')
    assert.equal(resolved.sshShell.sshPath, undefined, 'no client pin means discovery')
    assert.deepEqual(resolved.sshShell.hosts.get(), [], 'no hosts is the default inventory: every call then fails naming that fact')
    assert.deepEqual(unionOptions(sshTool.Config.dict.sshShell.dict.sandbox), ['auto', 'none'],
      'the vocabulary is the declaration, and bwrap is never advertised by a dialect that cannot honour it')
    assert.deepEqual(unionOptions(sshTool.Config.dict.sshShell.dict.sandbox), [...declaration.sandboxStances])
  })

  test('an old terminal row carrying sshShell session pins still parses, and the pins are ignored', () => {
    // OUR OWN PROFILE is an existing install: before 0.8.0 the terminal row held
    // sshPath/sshHost/sshUser/sshPort/acceptNewHostKeys/connectTimeoutMs. A strict
    // schema that dropped the partition would fail that profile at apply time, so the
    // partition stays accepted (deprecated) and `apply` warns with the migration.
    const parsed = terminalTool.Config({
      sshShell: { sshPath: 'ssh.exe', sshHost: 'win-host.example.com', sshUser: 'me', sshPort: 2222, acceptNewHostKeys: false, connectTimeoutMs: 15000 },
    })
    assert.ok(parsed.sshShell !== undefined, 'the deprecated partition is accepted, not rejected')
    assert.equal(terminalTool.Config.dict.sshShell !== undefined, true)
    // It is NOT used to build a backend: only the three local shells remain.
    assert.deepEqual(SSH_TERMINAL_BACKENDS.map((backend) => backend.toolName), ['git_bash', 'wsl_bash', 'msys2_bash'])
  })

  await testAsync('a remote run reports remote, and NONE of the borrowed verdicts', async () => {
    const executor = bareSsh({ sshHost: 'blackhole.invalid' })
    executor.internals = { resolveSshPath: () => winPath('C:', 'OpenSSH', 'ssh.exe') }
    const started = []
    executor.openChannel = async (spec, onStarted) => {
      started.push(spec)
      const proc = remoteHandle({
        exitCode: 255, signal: null, timedOut: false, aborted: false, timeoutMs: 120000,
        stdout: { text: '', truncated: false },
        stderr: { text: 'ssh: connect to host blackhole.invalid port 22: Connection timed out', truncated: false },
      })
      onStarted?.(proc)
      // The fact a PROMOTED (timed-out) call reads BEFORE settlement: it is stamped on the
      // handle itself, not only in the executor's private map.
      assert.deepEqual(proc.sandbox, { mode: 'workspace-write', remote: true },
        'the remote fact must be on the handle before `done` settles')
      return proc
    }
    const handle = await executor.remoteRun({ command: 'uname -a', workdir: winPath('C:', 'ws') },
      { mode: 'workspace-write', workspaceRoot: winPath('C:', 'ws') })
    const result = await handle.result()
    assert.deepEqual(result.sandbox, { mode: 'workspace-write', remote: true })
    for (const borrowed of ['denied', 'enforcement', 'runnerFailed', 'unconfined'])
      assert.ok(!(borrowed in result.sandbox), 'a remote run must not carry \"' + borrowed + '\"')
    assert.deepEqual(Object.keys(result.sandbox).sort(), ['mode', 'remote'], 'and nothing else either')
    // The run went through the channel path (the OpenSSH one-shot argv is gone): the
    // spec it saw is the caller's own, untouched.
    assert.deepEqual(started.map((spec) => spec.command), ['uname -a'])
  })

  test('resolve() keeps a REMOTE workdir and never falls back to the local session cwd', () => {
    const executor = bareSsh()
    const named = executor.resolve({ command: 'pwd', remoteWorkdir: '/srv/app', timeoutMs: 1000 })
    assert.equal(named.workdir, '/srv/app', 'the reported cwd is the path on the host')
    assert.equal(named.remoteWorkdir, '/srv/app', 'and the script builder gets the same path')
    const none = executor.resolve({ command: 'pwd', timeoutMs: 1000 })
    assert.equal(none.workdir, '', 'no workdir means the host login directory, reported as empty')
    assert.equal('remoteWorkdir' in none, false)
    assert.equal(none.alias, undefined)
    const win = executor.resolve({ command: 'pwd', remoteWorkdir: 'C:' + BS + 'ws' })
    assert.equal(win.remoteWorkdir, 'C:' + BS + 'ws', 'a Windows absolute workdir is legal; the family chooses cd')
    assert.equal(executor.resolve({ command: 'pwd', remoteWorkdir: 'C:/ws' }).workdir, 'C:/ws', 'forward-slash drive form is also absolute')
    assert.equal(executor.resolve({ command: 'pwd', remoteWorkdir: '\\' + BS + 'server\\share' }).workdir, '\\' + BS + 'server\\share', 'UNC is absolute')
    assert.throws(() => executor.resolve({ command: 'pwd', remoteWorkdir: 'rel/x' }), /must be an absolute path on the remote host \(POSIX \/\.\.\. or Windows X:\\\.\.\.\)/)
    assert.equal(executor.resolve({ command: 'pwd', remoteWorkdir: '   ' }).workdir, '', 'blank is absent, not a cd')
  })

  test('an alias selects its host; an omitted one needs exactly one default (spec §8.1)', () => {
    const oneDefault = bareSsh({ hosts: [sshHostEntry('one'), sshHostEntry('two', { default: true })] })
    assert.equal(oneDefault.hostFor({}).alias, 'two', 'the single default host answers a call that names no alias')
    assert.equal(oneDefault.resolve({ command: 'pwd' }).alias, undefined)
    assert.equal(oneDefault.aliasHost('one').alias, 'one', 'an explicit alias always wins over the default')
    assert.throws(() => oneDefault.aliasHost('nope'), /no host with alias "nope"; this row declares one, two/)
    assert.deepEqual(oneDefault.aliasChoices(), { aliases: ['one', 'two'] })
    assert.equal(oneDefault.resolve({ command: 'pwd', alias: 'one' }).alias, 'one', 'the spec carries the alias')

    // No default: an omitted alias is an ERROR naming the aliases, never a guess at
    // the first host — the guess would decide where a command runs.
    const noDefault = bareSsh({ hosts: [sshHostEntry('one'), sshHostEntry('two')] })
    assert.throws(() => noDefault.hostFor({}),
      /the alias is required; this row declares one, two and no host has default:true/)
    assert.equal(noDefault.aliasHost('two').alias, 'two', 'an explicit alias needs no default')

    // A BROKEN registry reports its verdict even when an alias was named: "no host
    // with alias" over an array that never parsed would hide the real cause.
    const broken = bareSsh({ hosts: [sshHostEntry('dup'), sshHostEntry('dup', { sshHost: 'other.invalid' })] })
    assert.throws(() => broken.aliasHost('dup'), /sshShell\.hosts is invalid \(duplicate alias "dup"\)/)
  })

  test('a broken host registry reports the registry verdict, once', () => {
    const warnings = []
    const executor = bareSsh({ hosts: [sshHostEntry('dup'), sshHostEntry('dup', { sshHost: 'other.invalid' })] })
    executor.ctx = { ...executor.ctx, logger: { warn: (message) => warnings.push(message) } }
    assert.deepEqual(executor.aliasChoices(), { aliases: [], error: 'duplicate alias "dup"' })
    assert.throws(() => executor.hostFor({}), /sshShell\.hosts is invalid \(duplicate alias "dup"\)/)
    assert.equal(warnings.length, 1, 'the row warns ONCE for a broken registry, not once per call')
    assert.match(warnings[0], /duplicate alias "dup"/)
  })

  test('the ssh row mounts exactly two tools through ONE sshShell partition', () => {
    // ONE patch row for the ssh specifier: a second row would mean a second executor and
    // therefore a second pool, which is the one thing Plan 2 forbids.
    const sshRows = PATCH_ROWS.filter((row) => row.name === 'dsh-win-multi-bash/tool-ssh-shell')
    assert.equal(sshRows.length, 1, 'one row serves both ssh_shell and ssh_scp')
    assert.equal(sshRows[0].id, 'win-mb-tool-ssh')
    // ONE Config partition behind those two tools: the tool module exposes a single
    // Config object whose only backend key is sshShell (the tool-layer knobs aside).
    const backendKeys = Object.keys(sshTool.Config.dict).filter((key) => key !== 'enableRunInBackground' && key !== 'promoteOnTimeout')
    assert.deepEqual(backendKeys, ['sshShell'], 'ssh_shell and ssh_scp read the same partition')
  })

  await testAsync('requireSandbox fails closed on a remote dialect, and danger-full-access is the way out', async () => {
    const demanding = bareSsh({ requireSandbox: true, sshHost: 'h' })
    demanding.openChannel = async () => { throw new Error('this must never dial or spawn') }
    await assert.rejects(
      () => demanding.remoteRun({ command: 'id' }, { mode: 'read-only', workspaceRoot: winPath('C:', 'ws') }),
      /no sandbox can be applied to a command that runs on a remote host/)
    // The documented escape hatch still runs, and still reports the remote fact.
    const allowed = bareSsh({ requireSandbox: true, sshHost: 'h' })
    allowed.internals = { resolveSshPath: () => 'ssh.exe' }
    let spawned = 0
    allowed.openChannel = async (spec, onStarted) => {
      spawned += 1
      const proc = remoteHandle(okResult())
      onStarted?.(proc)
      return proc
    }
    const result = await (await allowed.remoteRun({ command: 'id' }, { mode: 'danger-full-access', workspaceRoot: winPath('C:', 'ws') })).result()
    assert.equal(spawned, 1)
    assert.deepEqual(result.sandbox, { mode: 'danger-full-access', remote: true })
    // The advertised surface follows the same switch: a row that demands nothing
    // advertises no confinement, so it also advertises no escalation parameter.
    assert.equal(await bareSsh({ requireSandbox: false }).resolveSandboxMode(), undefined,
      'a row that demands nothing advertises nothing, so the model never sees sandbox_permissions')
    const demandingRow = bareSsh({ requireSandbox: true })
    assert.equal(await demandingRow.resolveSandboxMode(), 'workspace-write')
    assert.equal(demandingRow.sandboxMode, 'workspace-write', 'the sync getter reads the settled verdict')
    // REVIEW N3: the stance must not silently disarm the demand. Under `sandbox:
    // none` a demanding row still advertises escalation, because neither stance can
    // be honoured by a local wrapper — and without the advertisement the refusal's
    // own escape hatch (`sandbox_permissions`) is not in the parameter table, so the
    // row could neither run nor be rescued.
    assert.equal(await bareSsh({ requireSandbox: true, sandbox: 'none' }).resolveSandboxMode(), 'workspace-write',
      'a demanding row advertises the way out under `sandbox: none` too')
    assert.equal(await bareSsh({ requireSandbox: false, sandbox: 'none' }).resolveSandboxMode(), undefined,
      'and a row that demands nothing still advertises nothing')
    // The confinement hooks are explicit REFUSALS, never plausible defaults: an
    // answer of 'false' would send the family down its unconfined path and report a
    // degradation fact about a confinement that was never attempted.
    await assert.rejects(() => bareSsh().confinedUsable(), /never confines/)
    await assert.rejects(() => bareSsh().confinedRun({}, { mode: 'read-only' }), /no sandbox can be applied/)
  })

  test('the settlement hook stamps the same fact for a background job or a promoted read', () => {
    const executor = bareSsh()
    const remoteProc = {}
    executor.processFacts.set(remoteProc, { mode: 'read-only', remote: true })
    executor.onProcessDone(remoteProc, '', false)
    assert.deepEqual(remoteProc.sandbox, { mode: 'read-only', remote: true })
    // The neighbouring arm of the same expression still reports ITS fact, so the new
    // one did not swallow the existing vocabulary.
    const unwrapped = {}
    executor.processFacts.set(unwrapped, { mode: 'workspace-write', unconfined: true })
    executor.onProcessDone(unwrapped, '', false)
    assert.deepEqual(unwrapped.sandbox, { mode: 'workspace-write', unconfined: true })
    assert.equal(unwrapped.sandbox.remote, undefined, 'the remote fact is not added to a local run')
  })

  test('the rendered result carries the remote marker and never the unmatched-denial marker', () => {
    const failed = {
      exitCode: 255, signal: null, timedOut: false,
      stdout: { text: '', truncated: false },
      stderr: { text: 'ssh: connect to host h port 22: Connection timed out', truncated: false },
      sandbox: { mode: 'workspace-write', remote: true },
    }
    const text = renderResult(failed, ['danger-full-access'])
    assert.ok(text.includes(remoteSandboxMarker('workspace-write')), text)
    assert.ok(text.includes('[sandbox: not applicable'))
    assert.ok(text.includes('workspace-write'), 'the policy mode is still reported, as the configuration fact it is')
    assert.ok(text.includes('[exit code: 255]'), 'the exit marker is still last')
    // A nonzero exit whose sandbox block carries no verdict would otherwise trip the
    // unmatched-denial marker, which would blame a sandbox that was never there.
    assert.ok(!text.includes(unmatchedDialectMarker()), text)
    assert.ok(!text.includes('not applied ' + String.fromCharCode(8212)), 'and it is never announced as a degraded confinement')
    // A SUCCESSFUL remote run carries the same sentence: this is the shape of the
    // sandbox block, not a warning about a failure.
    const success = { ...failed, exitCode: 0, stderr: { text: '', truncated: false } }
    assert.ok(renderResult(success, []).includes(remoteSandboxMarker('workspace-write')))
    // The promoted path states it too, and adds no runner-failure claim.
    const promoted = renderJobRead('out', false, [], { mode: 'workspace-write', remote: true })
    assert.ok(promoted.includes(remoteSandboxMarker('workspace-write')), promoted)
    assert.ok(!promoted.includes('runner itself failed'))
  })

  test('the remote marker is announced once per executor row/process but the structured fact stays on every result', () => {
    const result = {
      exitCode: 0, signal: null, timedOut: false,
      stdout: { text: 'out\n', truncated: false },
      stderr: { text: '', truncated: false },
      sandbox: { mode: 'workspace-write', remote: true },
    }
    const rowLatch = remoteSandboxLatch()
    const first = renderResult(result, [], rowLatch(result.sandbox))
    assert.ok(first.includes(remoteSandboxMarker('workspace-write')), first)
    const second = renderResult(result, [], rowLatch(result.sandbox))
    assert.ok(!second.includes(remoteSandboxMarker('workspace-write')), 'the second run does not repeat the sentence: ' + second)
    assert.deepEqual(result.sandbox, { mode: 'workspace-write', remote: true }, 'the structured fact is untouched on every result')
    // The promoted/job-read path shares the same row latch.
    assert.equal(renderJobRead('out', false, [], result.sandbox, [], rowLatch(result.sandbox)), 'out')
    // A fresh executor row creates a fresh latch, so the first run explains again.
    const freshRow = remoteSandboxLatch()
    assert.ok(renderJobRead('out', false, [], result.sandbox, [], freshRow(result.sandbox)).includes(remoteSandboxMarker('workspace-write')))
    // The background terminal detail follows the same once rule.
    const backgroundLatch = remoteSandboxLatch()
    const backgroundFirst = processOutcome({ status: 'completed', exitCode: 0, sandbox: result.sandbox }, [], backgroundLatch(result.sandbox))
    assert.ok(backgroundFirst.detail.includes(remoteSandboxMarker('workspace-write')), backgroundFirst.detail)
    const backgroundSecond = processOutcome({ status: 'completed', exitCode: 0, sandbox: result.sandbox }, [], backgroundLatch(result.sandbox))
    assert.ok(!backgroundSecond.detail.includes(remoteSandboxMarker('workspace-write')), backgroundSecond.detail)
  })
  test('the family section drops its sandbox sentence for an all-remote set and adds the remote clause', () => {
    const local = shellFamilySectionText({ background: false, escalation: false })
    assert.ok(local.includes(LOCAL_SANDBOX_PHRASE), 'the default keeps the sentence it always had')
    assert.ok(!local.includes(SHELL_REMOTE_SCOPE_SECTION))
    const remote = shellFamilySectionText({ background: false, escalation: false, localSandbox: false, remote: true })
    assert.ok(!remote.includes(LOCAL_SANDBOX_PHRASE), 'no local file-sandbox promise over a command that runs elsewhere')
    assert.ok(remote.includes(SHELL_REMOTE_SCOPE_SECTION))
    assert.match(remote, /sandbox\.remote: true/, 'and it names the structured fact instead of inventing a verdict')
    // A MIXED composition says both, because the local tools really are sandboxed.
    const mixed = shellFamilySectionText({ background: false, escalation: false, localSandbox: true, remote: true })
    assert.ok(mixed.includes(LOCAL_SANDBOX_PHRASE) && mixed.includes(SHELL_REMOTE_SCOPE_SECTION))
    // The mounted-set resolver reads the scope, so a composition decides this from
    // what is actually loaded instead of from a name list of its own.
    const fakeCtx = (names) => ({ tools: { get: (name) => (names.includes(name) ? { name, parameters: { properties: {} } } : undefined) } })
    assert.equal(shellFamilySectionTextFor(fakeCtx([]), 's'), '')
    const gitOnly = shellFamilySectionTextFor(fakeCtx(['git_bash']), 's')
    assert.ok(gitOnly.includes(LOCAL_SANDBOX_PHRASE) && !gitOnly.includes(SHELL_REMOTE_SCOPE_SECTION))
    const sshOnly = shellFamilySectionTextFor(fakeCtx(['ssh_shell']), 's')
    assert.ok(!sshOnly.includes(LOCAL_SANDBOX_PHRASE) && sshOnly.includes(SHELL_REMOTE_SCOPE_SECTION))
    const both = shellFamilySectionTextFor(fakeCtx(['git_bash', 'ssh_shell']), 's')
    assert.ok(both.includes(LOCAL_SANDBOX_PHRASE) && both.includes(SHELL_REMOTE_SCOPE_SECTION))
    // The fallback path (no prompt section composed) must not claim a local sandbox
    // for the remote tool either — that is the whole point of the flag.
    const fallback = composeToolDescription({
      own: shellDescription('ssh'), familyPresent: false, background: false, escalation: false,
      localSandbox: false, remote: true,
    })
    assert.ok(fallback.includes(SHELL_REMOTE_SCOPE_SECTION))
    assert.ok(!fallback.includes(LOCAL_SANDBOX_PHRASE))
  })
  if (localSsh === undefined) {
    skip('  … skipping the SSH boot cases: no ssh client found on this machine')
  } else {
    /**
     * The row against TEST-NET-1 (RFC 5737, guaranteed unroutable), so the REAL
     * pool -> dial -> error -> render path is exercised with NO network and no
     * credential. The dial fails; what is asserted is that the failure is reported
     * honestly — the alias, the phase, and NO sandbox verdict for a command that
     * never reached a host.
     */
    const ssh2 = (await import('ssh2')).default ?? (await import('ssh2'))
    const keyDir = mkdtempSync(join(tmpdir(), 'dsh-wmb-pool-key-'))
    const keyPath = join(keyDir, 'id_ed25519')
    writeFileSync(keyPath, stableKeyPair().private)
    const BLACKHOLE_ROWS = () => CORE_ROW_ONLY + `
- id: win-mb-tool-ssh
  name: 'dsh-win-multi-bash/tool-ssh-shell'
  config:
    sshShell:
      hosts:
        - alias: blackhole
          host: '192.0.2.1'
          user: 'tester'
          keyPath: '${keyPath.split(BS).join(BS + BS)}'
          connectTimeoutMs: 1000
          approval: 'trusted'
          default: true
`
    const sshCall = (ctx, args) => callTool(ctx, 'ssh_shell', { description: 'audit ssh', ...args })
    /** The row's SECOND tool: same boot, same executor, same host registry. */
    const scpCall = (ctx, args, signal = new AbortController().signal) => callTool(ctx, 'ssh_scp', args, { signal })
    let ctx
    try {
      ctx = await bootFixture(BLACKHOLE_ROWS(), 'ssh-blackhole.yml')
      await runTests(ctx, [
        ['an unreachable host fails the call, naming the alias, and claims no sandbox verdict', async () => {
          const result = await sshCall(ctx, { command: 'uname -a' })
          const text = result.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
          assert.equal(result.isError, true, 'a host that never answers must fail the call: ' + text)
          assert.match(text, /blackhole/, 'the failure names the host alias: ' + text)
          assert.match(text, /connecting to host/, 'and the phase, so the reader knows the command never ran: ' + text)
          // Nothing ran, so nothing may claim a sandbox: not a verdict, not a degradation.
          assert.ok(!text.includes('[sandbox: not applicable'), text)
          assert.ok(!text.includes('denial dialect'), text)
          assert.ok(!text.includes('ran unconfined'), text)
        }],
        ['the tool serves an alias parameter from the row registry, and a typo names the declared aliases', async () => {
          const definition = ctx.tools.get('ssh_shell')
          const properties = definition.parameters?.properties ?? {}
          assert.ok(properties.alias !== undefined, 'a host-registry row advertises alias: ' + Object.keys(properties).join(','))
          assert.match(properties.alias.description, /blackhole/)
          assert.match(properties.workdir.description, /POSIX/, 'workdir is a path on the remote host')
          const result = await sshCall(ctx, { command: 'uname -a', alias: 'nope' })
          const text = result.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
          assert.equal(result.isError, true, 'an unknown alias fails the call')
          assert.match(text, /no host with alias "nope"; this row declares blackhole/, text)
        }],
        ['the ssh row registers ssh_scp from the SAME executor, with a transfer surface', async () => {
          const definition = ctx.tools.get('ssh_scp')
          assert.ok(definition !== undefined, 'ssh_scp is registered on the ssh row, not on a row of its own')
          const properties = definition.parameters?.properties ?? {}
          assert.deepEqual(properties.action.enum, ['upload', 'download'])
          for (const key of ['alias', 'localPath', 'remotePath', 'recursive', 'timeoutMs'])
            assert.ok(properties[key] !== undefined, 'ssh_scp serves the parameter ' + key)
          assert.equal(properties.run_in_background, undefined, 'a transfer is never backgrounded')
          // The three facts a caller can get wrong are in the description, not implied.
          assert.match(definition.description, /SFTP/)
          assert.match(definition.description, /danger-full-access/)
          assert.match(definition.description, /\/C:\//, 'the Windows OpenSSH remote-path form is stated')
          assert.match(definition.description, /foreground only/)
          assert.match(definition.description, /blackhole/, 'the alias hint comes from the row registry')
          const output = definition.output?.schema?.properties ?? {}
          assert.deepEqual(Object.keys(output).sort(), ['bytes', 'error', 'files', 'ok', 'outsideWorkspace', 'sandbox'])
          // Assert by NAME, not by a parameter proxy: every extra ssh_* tool this row
          // serves must show up here, including the read-only inventory.
          const sshToolNames = toolSchemas(ctx).map((tool) => tool.name).filter((name) => /^ssh_/.test(name)).sort()
          assert.deepEqual(sshToolNames, ['ssh_hosts', 'ssh_scp', 'ssh_shell'], 'the host-registry row mounts its shell, transfer and inventory tools')
          // The row still serves the shell tool and the transfer; ssh_hosts reads the
          // same registry and must not be approval-gated (no connection is opened).
          assert.ok(ctx.tools.get('ssh_shell') !== undefined)
          const hostsDefinition = ctx.tools.get('ssh_hosts')
          assert.deepEqual(Object.keys(hostsDefinition.parameters?.properties ?? {}).sort(), ['approval', 'defaultOnly', 'query'])
          assert.equal(hostsDefinition.parameters.properties.approval.enum.includes('trusted'), true)
        }],
        ['ssh_scp answers every expected refusal as a STRUCTURED result (no raw throw)', async () => {
          // 1. Unknown alias: the §8.1 rule, reported as a config-phase result.
          const unknown = await scpCall(ctx, { action: 'upload', localPath: 'a.txt', remotePath: '/tmp/a.txt', alias: 'nope' })
          const unknownText = unknown.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
          assert.equal(unknown.isError, false, 'an unknown alias is a result, not an exception: ' + unknownText)
          assert.equal(unknown.value?.ok, false)
          assert.equal(unknown.value?.bytes, 0)
          assert.equal(unknown.value?.error?.phase, 'config')
          assert.match(unknown.value?.error?.message, /no host with alias "nope"; this row declares blackhole/)
          assert.equal(typeof unknown.value?.sandbox?.mode, 'string', 'the remote fact rides on failures too')
          assert.equal(unknown.value?.sandbox?.remote, true)

          // 2. A relative remotePath is a config refusal, before any dial. Drive and
          // UNC forms are accepted (and normalized by the executor's path helper).
          const relative = await scpCall(ctx, { action: 'upload', localPath: 'a.txt', remotePath: 'relative/x.txt' })
          assert.equal(relative.isError, false)
          assert.equal(relative.value?.error?.phase, 'config')
          assert.match(relative.value?.error?.message, /must be absolute on the remote host/)

          // 3. A local path outside the session workspace is a sandbox refusal.
          const outside = await scpCall(ctx, { action: 'upload', localPath: winPath('C:', 'definitely-outside', 'x.txt'), remotePath: '/tmp/x.txt' })
          const outsideValue = outside.value
          assert.equal(outside.isError, false)
          assert.equal(outsideValue?.error?.phase, 'sandbox')
          assert.match(outsideValue?.error?.message, /\[sandbox: file access denied under .+ mode\]/, 'the family sentence, whatever the effective mode is')
          assert.equal(outsideValue?.outsideWorkspace, undefined, 'a refused path is not a transfer')

          // 4. The declared default host is unreachable here, so the real dial fails in
          //    the connect phase — still a structured result with the alias named.
          const resolved = await scpCall(ctx, { action: 'upload', localPath: 'README.md', remotePath: '/tmp/a.txt' })
          assert.equal(resolved.isError, false, 'a refused dial is a result too')
          assert.equal(resolved.value?.ok, false)
          assert.equal(resolved.value?.error?.phase, 'connect')
          assert.equal(resolved.value?.error?.alias, 'blackhole', 'the default host was resolved by the same rule')
          assert.equal(typeof resolved.value?.sandbox?.mode, 'string')
          assert.equal(resolved.value?.sandbox?.remote, true)
        }],
        ['an aborted ssh_scp call surfaces as the platform abort, like ssh_shell', async () => {
          const controller = new AbortController()
          const pending = scpCall(ctx, { action: 'upload', localPath: 'README.md', remotePath: '/tmp/abort.txt' }, controller.signal)
          setTimeout(() => controller.abort(), 50)
          const result = await pending
          assert.equal(result.isError, true, 'a cancelled call is an error result, not a transfer value')
          const text = result.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
          assert.match(text, /abort/i, 'the platform abort text: ' + text)
        }],
        ['the tool advertises no sandbox_permissions it cannot honour', async () => {
          const definition = ctx.tools.get('ssh_shell')
          assert.ok(definition !== undefined)
          const properties = definition.parameters?.properties ?? {}
          assert.equal(properties.sandbox_permissions, undefined,
            'a row that demands nothing advertises no escalation')
          assert.equal(properties.run_in_background !== undefined, true, 'and it keeps the shared background surface')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
      removeFixtureDir(keyDir)
    }
    // OPT-IN: a real round trip needs a reachable host and a credential, so it is
    // never part of the gate. Run it with
    //   DSH_AUDIT_SSH_HOST=me node smoke/prepare.mjs audit
    const liveHost = process.env.DSH_AUDIT_SSH_HOST
    if (liveHost === undefined || liveHost.length === 0) {
      skip('  … skipping the live SSH round trip: set DSH_AUDIT_SSH_HOST to run it')
    } else {
      const LIVE_ROWS = CORE_ROW_ONLY + `
- id: win-mb-tool-ssh
  name: 'dsh-win-multi-bash/tool-ssh-shell'
  config:
    sshShell:
      hosts:
        - alias: live
          host: '${liveHost}'
          user: '${process.env.DSH_AUDIT_SSH_USER ?? 'root'}'
          keyPath: '${(process.env.DSH_AUDIT_SSH_KEY ?? '~/.ssh/id_ed25519').split(BS).join(BS + BS)}'
          connectTimeoutMs: 15000
          default: true
`
      await withBootFixture(LIVE_ROWS, 'ssh-live.yml', async (liveCtx) => {
        await runTests(liveCtx, [
          ['ssh_shell really reaches ' + liveHost + ': exit status, stdout and no DSH_* leak', async () => {
            const result = await sshCall(liveCtx, { command: 'uname -sr; echo SSH-ROUNDTRIP-OK; exit 7' })
            const value = result.value
            assert.equal(value.exitCode, 7, 'the remote exit status is propagated: ' + JSON.stringify(value.stdout))
            assert.match(value.stdout.text, /SSH-ROUNDTRIP-OK/)
            assert.equal(value.sandbox.remote, true)
            const leak = await sshCall(liveCtx, { command: 'env | grep -c \"^DSH_\" || true' })
            assert.equal(leak.value.stdout.text.trim(), '0',
              'this host managed $DSH_* facts must not cross the connection: ' + leak.value.stdout.text)
          }],
        ])
      })
    }
  }
}
console.log('\n[A] unit: the ssh_shell host registry (validation, aliases, defaults) (S5)')
{
  // The registry is the ONE place a deployment names remote hosts. Everything the
  // executor reads comes through here, so these guards are what turn a malformed
  // or ambiguous inventory into a named refusal instead of a half-working row: a
  // duplicate alias, two defaults, a bad port or a missing key path each fail with
  // the FIELD and the ALIAS in the message.
  const {
    DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_PORT, DEFAULT_SHELL_TEMPLATE, HOST_ALIAS,
    defaultHost, findHost, validateHosts,
  } = await import(libUrl('ssh-shell', 'hosts.js'))

  test('a minimal host normalizes to the documented defaults, and findHost resolves it', () => {
    const good = validateHosts([
      { alias: 'prod', host: '10.0.0.5', user: 'deploy', keyPath: '~/.ssh/id_ed25519' },
    ])
    assert.equal(good.ok, true)
    assert.equal(good.hosts[0].port, 22)
    assert.equal(good.hosts[0].approval, 'session', 'asking once per session is the default, not trust')
    assert.equal(good.hosts[0].connectTimeoutMs, 30000)
    assert.equal(good.hosts[0].shellTemplate, undefined, 'blank means precise passthrough')
    assert.equal(good.hosts[0].acceptNewHostKeys, false, 'known_hosts is strict unless the host says otherwise')
    assert.equal(good.hosts[0].default, false)
    assert.equal(findHost(good.hosts, 'prod').host, '10.0.0.5')
    assert.equal(findHost(good.hosts, 'nope'), undefined)
    assert.equal(DEFAULT_PORT, 22)
    assert.equal(DEFAULT_CONNECT_TIMEOUT_MS, 30000)
    // No default launcher: blank is the precise passthrough documented in
    // channelInvocation, not a hidden bash hop.
    assert.equal(DEFAULT_SHELL_TEMPLATE, undefined)
  })

  await testAsync('ssh_hosts inventories the registry read-only, filters in order and never exposes credentials', async () => {
    const { inventoryHosts, createHostsTool } = await import(libUrl('ssh-shell', 'hosts-tool.js'))
    const base = { approval: 'session', default: false, port: 22 }
    const hosts = [
      { ...base, alias: 'alpha', host: 'alpha.example', user: 'alice', keyPath: 'C:/keys/a', passphraseEnv: 'A_PASS', startupCommand: 'export A=1', shellTemplate: 'bash -c x', description: 'build box' },
      { ...base, alias: 'beta', host: '10.0.0.2', user: 'bob', keyPath: 'C:/keys/b' },
      { ...base, alias: 'gamma', host: 'gamma.example', user: 'carol', keyPath: 'C:/keys/c', approval: 'trusted', default: true },
    ]
    const all = inventoryHosts(hosts)
    assert.deepEqual(all.hosts.map((host) => host.alias), ['alpha', 'beta', 'gamma'], 'configured order is preserved')
    assert.equal(all.total, 3)
    assert.equal(all.matched, 3)
    assert.deepEqual(Object.keys(all.hosts[0]).sort(), ['alias', 'approval', 'default', 'description', 'hasShellTemplate', 'hasStartupCommand', 'host', 'port', 'user'])
    assert.equal(all.hosts[0].hasStartupCommand, true)
    assert.equal(all.hosts[0].hasShellTemplate, true)
    assert.equal(all.hosts[1].hasStartupCommand, false)
    assert.equal(all.hosts[1].hasShellTemplate, false)
    for (const field of ['alpha', 'ALICE', 'build box', '10.0.0.2'])
      assert.equal(inventoryHosts(hosts, { query: field }).matched, 1, 'query matches alias/user/description/host: ' + field)
    assert.equal(inventoryHosts(hosts, { approval: 'trusted' }).hosts[0].alias, 'gamma')
    assert.equal(inventoryHosts(hosts, { defaultOnly: true }).hosts[0].alias, 'gamma')
    assert.equal(inventoryHosts(hosts, { query: 'no-such-host' }).matched, 0)
    assert.throws(() => inventoryHosts(hosts, { approval: 'always' }), /approval must be/)
    // The registered schema and the returned keys are the same set.
    let registered
    const ctx = { tools: { register: (definition) => { registered = definition } } }
    await createHostsTool().register(ctx, { executor: { hosts } })
    const value = await registered.execute({})
    const topSchema = registered.output.schema.properties
    const itemSchema = topSchema.hosts.items.properties
    assert.deepEqual(Object.keys(value.hosts[0]).sort(), Object.keys(itemSchema).sort())
    assert.deepEqual(Object.keys(value).sort(), Object.keys(topSchema).filter((key) => key !== 'invalid').sort(), 'invalid is the one optional top-level key')
    for (const key of ['alias', 'user', 'host', 'port', 'approval', 'default', 'description', 'hasStartupCommand', 'hasShellTemplate']) {
      assert.ok(registered.output.schema.properties.hosts.items.required.includes(key), key + ' is a required host fact')
      assert.equal(itemSchema[key].type, ['alias', 'user', 'host', 'approval', 'description'].includes(key) ? 'string' : key === 'port' ? 'integer' : 'boolean', key + ' has its declared type')
    }
    for (const key of ['hosts', 'total', 'matched']) assert.ok(registered.output.schema.required.includes(key), key + ' is required')
    assert.ok(!registered.output.schema.required.includes('invalid'), 'invalid is present only on a failed registry')
    const json = JSON.stringify(value)
    const text = registered.output.render({}, value).map((block) => block.text).join('\n')
    for (const secret of ['keyPath', 'passphraseEnv', 'C:/keys', 'A_PASS']) {
      assert.equal(json.includes(secret), false, 'JSON must not carry ' + secret)
      assert.equal(text.includes(secret), false, 'text must not carry ' + secret)
    }
    // An INVALID registry is a structured failure, not a successful empty one.
    const { validateHosts } = await import(libUrl('ssh-shell', 'hosts.js'))
    const duplicateAlias = validateHosts([
      { alias: 'dup', host: 'a.example', user: 'u', keyPath: 'C:/k' },
      { alias: 'dup', host: 'b.example', user: 'u', keyPath: 'C:/k' },
    ])
    assert.equal(duplicateAlias.ok, false)
    let invalidTool
    await createHostsTool().register({ tools: { register: (definition) => { invalidTool = definition } } }, { executor: { hostRegistry: () => duplicateAlias } })
    const invalid = await invalidTool.execute({})
    assert.deepEqual(invalid, { hosts: [], total: 0, matched: 0, invalid: duplicateAlias.error })
    assert.match(invalidTool.output.render({}, invalid)[0].text, /sshShell\.hosts is invalid/)
    const twoDefaults = validateHosts([
      { alias: 'a', host: 'a.example', user: 'u', keyPath: 'C:/k', default: true },
      { alias: 'b', host: 'b.example', user: 'u', keyPath: 'C:/k', default: true },
    ])
    assert.equal(twoDefaults.ok, false)
    const twoDefaultsInfo = { executor: { hostRegistry: () => twoDefaults } }
    let twoDefaultsTool
    await createHostsTool().register({ tools: { register: (definition) => { twoDefaultsTool = definition } } }, twoDefaultsInfo)
    assert.match((await twoDefaultsTool.execute({})).invalid, /default/i)
    const emptyInfo = { executor: { hosts: [] } }
    let emptyTool
    await createHostsTool().register({ tools: { register: (definition) => { emptyTool = definition } } }, emptyInfo)
    const empty = await emptyTool.execute({})
    assert.deepEqual(empty, { hosts: [], total: 0, matched: 0 })
    const emptyText = emptyTool.output.render({}, empty)[0].text
    assert.match(emptyText, /Add one on the SSH Configure page/)
  })
  test('a declared host keeps its own values, and optional fields normalize away', () => {
    const one = validateHosts([{
      alias: 'win-box_1', host: 'example.lan', port: 2222, user: 'root', keyPath: 'C:/keys/id_ed25519',
      passphraseEnv: 'SSH_PASS_WIN', startupCommand: 'export A=1', shellTemplate: 'C:/Git/bin/bash.exe -c "eval \\"$(base64 -d)\\""',
      connectTimeoutMs: 5000, approval: 'trusted', acceptNewHostKeys: true, default: true, description: 'the build box',
    }])
    assert.equal(one.ok, true)
    const host = one.hosts[0]
    assert.equal(host.alias, 'win-box_1', 'an underscore and a dash are legal alias characters')
    assert.equal(host.port, 2222)
    assert.equal(host.approval, 'trusted')
    assert.equal(host.acceptNewHostKeys, true)
    assert.equal(host.passphraseEnv, 'SSH_PASS_WIN', 'an environment variable NAME is what the config carries')
    assert.equal(host.startupCommand, 'export A=1')
    assert.equal(host.description, 'the build box')
    assert.equal(defaultHost(one.hosts).alias, 'win-box_1')
    // Blank optional strings are cleared rather than stored as empty values, so a
    // saved form field that the user emptied means "not set".
    const blanks = validateHosts([{ alias: 'a', host: 'h', user: 'u', keyPath: 'k', passphraseEnv: '', startupCommand: '', shellTemplate: '' }])
    assert.equal(blanks.hosts[0].passphraseEnv, undefined)
    assert.equal(blanks.hosts[0].startupCommand, undefined)
    assert.equal(blanks.hosts[0].shellTemplate, undefined)
    // Every alias the grammar advertises really validates; a leading separator does not.
    assert.ok(HOST_ALIAS.test('a'))
    assert.ok(HOST_ALIAS.test('a.b-c_1'))
    for (const bad of ['', '.a', '-a', '_a', 'a b', 'a/b', '\u00e9'])
      assert.equal(HOST_ALIAS.test(bad), false, JSON.stringify(bad))
  })

  test('a duplicate alias is refused, naming the alias', () => {
    const dup = validateHosts([
      { alias: 'a', host: 'h', user: 'u', keyPath: 'k' },
      { alias: 'a', host: 'h2', user: 'u', keyPath: 'k' },
    ])
    assert.equal(dup.ok, false)
    assert.match(dup.error, /duplicate alias "a"/)
  })

  test('two defaults are refused: a call that names no alias must be unambiguous', () => {
    const twoDefaults = validateHosts([
      { alias: 'a', host: 'h', user: 'u', keyPath: 'k', default: true },
      { alias: 'b', host: 'h', user: 'u', keyPath: 'k', default: true },
    ])
    assert.equal(twoDefaults.ok, false)
    assert.match(twoDefaults.error, /more than one default/)
    // Exactly one is fine.
    const oneDefault = validateHosts([
      { alias: 'a', host: 'h', user: 'u', keyPath: 'k', default: true },
      { alias: 'b', host: 'h', user: 'u', keyPath: 'k' },
    ])
    assert.equal(oneDefault.ok, true)
    assert.equal(defaultHost(oneDefault.hosts).alias, 'a')
  })

  test('every refusal names the field it is about, and the alias where there is one', () => {
    const badAlias = validateHosts([{ alias: 'has space', host: 'h', user: 'u', keyPath: 'k' }])
    assert.equal(badAlias.ok, false)
    assert.match(badAlias.error, /alias/)
    const badPort = validateHosts([{ alias: 'p', host: 'h', port: 70000, user: 'u', keyPath: 'k' }])
    assert.equal(badPort.ok, false)
    assert.match(badPort.error, /port/)
    for (const port of [0, 1.5, 'x'])
      assert.match(validateHosts([{ alias: 'p', host: 'h', port, user: 'u', keyPath: 'k' }]).error, /port/, JSON.stringify(port))
    assert.match(validateHosts([{ alias: 'p', host: '', user: 'u', keyPath: 'k' }]).error, /host "p" must be a non-empty hostname or IP/)
    assert.match(validateHosts([{ alias: 'p', host: 'a b', user: 'u', keyPath: 'k' }]).error, /host "p"/)
    assert.match(validateHosts([{ alias: 'p', host: 'h', user: ' ', keyPath: 'k' }]).error, /host "p" needs a user/)
    assert.match(validateHosts([{ alias: 'p', host: 'h', user: 'u', keyPath: '' }]).error, /host "p" needs a keyPath/)
    assert.match(validateHosts([{ alias: 'p', host: 'h', user: 'u', keyPath: 'k', approval: 'always' }]).error, /approval must be trusted or session/)
    // The array itself, and each entry, are checked before any field is read.
    assert.match(validateHosts('nope').error, /hosts must be an array/)
    assert.match(validateHosts([null]).error, /each host must be an object/)
    assert.match(validateHosts([42]).error, /each host must be an object/)
    assert.equal(validateHosts([]).ok, true, 'no hosts is a VALID (if useless) inventory; the call path says what it means')
    assert.deepEqual(validateHosts([]).hosts, [])
    // approvalTimeoutMs: default 120000, custom preserved, 0 = wait forever, range enforced.
    assert.equal(validateHosts([{ alias: 't', host: 'h', user: 'u', keyPath: 'k' }]).hosts[0].approvalTimeoutMs, 120000)
    assert.equal(validateHosts([{ alias: 't', host: 'h', user: 'u', keyPath: 'k', approvalTimeoutMs: 5000 }]).hosts[0].approvalTimeoutMs, 5000)
    assert.equal(validateHosts([{ alias: 't', host: 'h', user: 'u', keyPath: 'k', approvalTimeoutMs: 0 }]).hosts[0].approvalTimeoutMs, 0)
    for (const value of [999, 3_600_001, 1.5, '5000']) {
      const bad = validateHosts([{ alias: 't', host: 'h', user: 'u', keyPath: 'k', approvalTimeoutMs: value }])
      assert.equal(bad.ok, false, 'approvalTimeoutMs ' + JSON.stringify(value) + ' is refused')
      assert.match(bad.error, /approvalTimeoutMs/)
    }
  })
}

console.log('\n[A] unit: the ssh_shell known_hosts verifier (strict host keys) (S6)')
{
  // Host-key verification is the one place the design refuses to trust by default
  // (spec §7.1): a missing or changed key must fail CLOSED with both fingerprints
  // and the expected file, and only \`acceptNewHostKeys: true\` may learn an
  // unknown key — never a changed one, never a revoked one, and never by writing
  // the file. known_hosts AND known_hosts2 are read together, the way OpenSSH
  // reads them.
  const { createHash, createHmac } = await import('node:crypto')
  const ssh2 = (await import('ssh2')).default ?? (await import('ssh2'))
  const {
    candidateNames, defaultKnownHostsPath, displayName, hostFiles, hostPatternMatches, parseKnownHosts, verifyHostKey,
  } = await import(libUrl('ssh-shell', 'known-hosts.js'))

  const keypair = stableKeyPair()
  const publicKey = ssh2.utils.parseKey(keypair.public)
  const otherKey = ssh2.utils.parseKey(stableKeyPair().public)
  const blob = publicKey.getPublicSSH()
  const fingerprintOf = (buffer) => 'SHA256:' + createHash('sha256').update(buffer).digest('base64').replace(/=+$/, '')
  const entryLine = (hosts, parsed) => hosts + ' ' + parsed.type + ' ' + parsed.getPublicSSH().toString('base64')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-wmb-kh-'))
  const writeKnownHosts = (name, text) => {
    const path = join(scratch, name)
    writeFileSync(path, text)
    return path
  }
  try {
    test('the parser reads plain entries and reports markers instead of dropping them', () => {
      const text = [
        '# a comment',
        '',
        '   ',
        entryLine('alpha.example,beta.example', publicKey),
        '@cert-authority gamma.example ' + publicKey.type + ' ' + blob.toString('base64'),
        '@revoked delta.example ' + otherKey.type + ' ' + otherKey.getPublicSSH().toString('base64'),
        'malformed-line-with-no-key',
        entryLine('[bracketed.example]:2222', publicKey) + ' trailing-comment',
      ].join('\n')
      const entries = parseKnownHosts(text)
      assert.equal(entries.length, 4, 'comments, blank lines and malformed lines are not entries; markers are')
      assert.deepEqual(entries[0].hosts, ['alpha.example', 'beta.example'])
      assert.equal(entries[0].type, 'ssh-ed25519')
      assert.ok(entries[0].blob.equals(blob))
      assert.equal(entries[0].line, 4, 'the 1-based line number of the entry is reported')
      assert.equal(entries[0].marker, undefined, 'a plain entry carries no marker')
      assert.equal(entries[1].marker, 'cert-authority', 'a marker is parsed, not silently dropped')
      assert.equal(entries[2].marker, 'revoked')
      assert.equal(entries[1].line, 5)
      assert.deepEqual(entries[3].hosts, ['[bracketed.example]:2222'], 'a bracket entry keeps its port')
      assert.equal(entries[3].line, 8)
      // An empty or all-comment file parses to no entries rather than throwing.
      assert.deepEqual(parseKnownHosts(''), [])
      assert.deepEqual(parseKnownHosts('# only a comment\n'), [])
    })

    test('a matching entry is accepted, and the fingerprint is SHA256 base64 without padding', () => {
      const path = writeKnownHosts('match', entryLine('example.com,other.example', publicKey) + '\n')
      const verdict = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path })
      assert.equal(verdict.ok, true)
      assert.equal(verdict.fingerprint, fingerprintOf(blob))
      assert.equal(verdict.warning, undefined, 'a known key needs no warning')
      assert.match(verdict.fingerprint, /^SHA256:[A-Za-z0-9+/]+$/)
      assert.ok(!verdict.fingerprint.includes('='), 'no base64 padding')
      // The host list is a list, not one literal: the second name matches too.
      assert.equal(verifyHostKey({ host: 'other.example', port: 22, key: blob, knownHostsPath: path }).ok, true)
    })

    test('the candidate name is the bare host on port 22 and [host]:port otherwise', () => {
      const path = writeKnownHosts('ports', entryLine('[example.com]:2222', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'example.com', port: 2222, key: blob, knownHostsPath: path }).ok, true,
        'a non-default port is verified through its bracket form')
      const wrongPort = verifyHostKey({ host: 'example.com', port: 2200, key: blob, knownHostsPath: path })
      assert.equal(wrongPort.ok, false, 'the same host on another port is a different entry')
      assert.match(wrongPort.reason, /not found in known_hosts/)
      // The bare form is what a default-port connection looks up, and what a
      // bracket-only entry does NOT match (that is a different port's entry).
      const plain = writeKnownHosts('plain', entryLine('example.com', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: plain }).ok, true)
      assert.deepEqual(candidateNames('Example.COM', 22), ['example.com', '[example.com]:22'])
      assert.deepEqual(candidateNames('Example.COM', 2222), ['[example.com]:2222'])
    })

    test('messages name the BARE host on the default port, never the [host]:22 candidate', () => {
      // ssh-keygen -F host does not match a '[host]:22' entry, so a refusal that
      // suggested one would send the reader to an entry their own tool cannot find.
      assert.equal(displayName('Example.COM', 22), 'example.com')
      assert.equal(displayName('Example.COM', 2222), '[example.com]:2222')
      const path = writeKnownHosts('bare-label', entryLine('elsewhere.example', publicKey) + '\n')
      const refused = verifyHostKey({ host: 'Example.COM', port: 22, key: blob, knownHostsPath: path })
      assert.equal(refused.ok, false)
      assert.match(refused.reason, /for example\.com;/)
      assert.ok(!refused.reason.includes('[example.com]:22'), 'the port-22 candidate is never the name a message suggests')
      assert.ok(!refused.reason.includes('[Example.COM]'), 'and the message is lowercased')
      const accepted = verifyHostKey({ host: 'Example.COM', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys: true })
      assert.equal(accepted.ok, true)
      assert.ok(accepted.warning.includes('example.com ssh-ed25519 '), 'the suggested line uses the bare lowercased host')
      assert.ok(!accepted.warning.includes('[example.com]:22'))
    })

    test('literal host matching is case-insensitive in both directions', () => {
      const path = writeKnownHosts('mixed-literal', entryLine('EXAMPLE.com', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path }).ok, true,
        'an uppercase entry matches a lowercase connection')
      assert.equal(verifyHostKey({ host: 'Example.COM', port: 22, key: blob, knownHostsPath: path }).ok, true)
    })

    test('a hashed entry (|1|salt|hmac, HMAC-SHA1) matches its host and no other', () => {
      const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
      const hashedFor = (name, saltBuffer) => '|1|' + saltBuffer.toString('base64') + '|'
        + createHmac('sha1', saltBuffer).update(name).digest().toString('base64')
      const path = writeKnownHosts('hashed', entryLine(hashedFor('hashed.example', salt), publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'hashed.example', port: 22, key: blob, knownHostsPath: path }).ok, true)
      // ssh-keygen -H hashes the lowercased name, so a mixed-case connection spelling
      // must match the same entry.
      assert.equal(verifyHostKey({ host: 'Hashed.Example', port: 22, key: blob, knownHostsPath: path }).ok, true,
        'a mixed-case connection spelling matches a lowercased hashed entry')
      const other = verifyHostKey({ host: 'other.example', port: 22, key: blob, knownHostsPath: path })
      assert.equal(other.ok, false, 'a hashed entry must not match a different host')
      assert.match(other.reason, /not found in known_hosts/)
    })

    test('a CHANGED key is refused with both fingerprints, even with acceptNewHostKeys on', () => {
      const path = writeKnownHosts('changed', entryLine('example.com', otherKey) + '\n')
      const verdict = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys: true })
      assert.equal(verdict.ok, false, 'learning a new key must never accept a changed one')
      assert.match(verdict.reason, /mismatch/)
      assert.ok(verdict.reason.includes(fingerprintOf(blob)), 'the presented fingerprint is named')
      assert.ok(verdict.reason.includes(fingerprintOf(otherKey.getPublicSSH())), 'and the stored one is named')
      assert.ok(verdict.reason.includes('example.com'))
      assert.ok(verdict.reason.includes(path), 'and the file that disagrees is named')
    })

    test('an unknown key fails closed naming the file; acceptNewHostKeys learns it with a warning', () => {
      const path = writeKnownHosts('unknown', entryLine('elsewhere.example', publicKey) + '\n')
      const refused = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path })
      assert.equal(refused.ok, false)
      assert.match(refused.reason, /host key not found in known_hosts/)
      assert.ok(refused.reason.includes(path), 'the expected file is named')
      const accepted = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys: true })
      assert.equal(accepted.ok, true)
      assert.equal(accepted.fingerprint, fingerprintOf(blob))
      assert.match(accepted.warning, /acceptNewHostKeys/)
      assert.ok(accepted.warning.includes(path), 'the warning says where the entry belongs')
      // A file that does not exist is the same unknown-key case, not a crash.
      const missing = join(scratch, 'nope-unknown-hosts')
      const missingRefused = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: missing })
      assert.equal(missingRefused.ok, false)
      assert.ok(missingRefused.reason.includes(missing))
      const missingAccepted = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: missing, acceptNewHostKeys: true })
      assert.equal(missingAccepted.ok, true)
      assert.match(missingAccepted.warning, /acceptNewHostKeys/)
    })

    test('known_hosts and known_hosts2 are read together; one missing file is not an error', () => {
      const dir = join(scratch, 'merge')
      mkdirSync(dir, { recursive: true })
      const primary = join(dir, 'known_hosts')
      const sibling = join(dir, 'known_hosts2')
      writeFileSync(primary, entryLine('one.example', publicKey) + '\n')
      writeFileSync(sibling, entryLine('two.example', otherKey) + '\n')
      assert.deepEqual(hostFiles({ knownHostsPath: primary }), [primary, sibling])
      assert.equal(verifyHostKey({ host: 'one.example', port: 22, key: blob, knownHostsPath: primary }).ok, true)
      assert.equal(verifyHostKey({ host: 'two.example', port: 22, key: otherKey.getPublicSSH(), knownHostsPath: primary }).ok, true,
        'an entry in known_hosts2 counts for the same verification')
      // Only known_hosts2 exists: naming the missing known_hosts still works.
      const only2 = join(scratch, 'only2')
      mkdirSync(only2, { recursive: true })
      writeFileSync(join(only2, 'known_hosts2'), entryLine('two.example', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'two.example', port: 22, key: blob, knownHostsPath: join(only2, 'known_hosts') }).ok, true)
      // A custom path is never widened into its directory, and an explicit list wins.
      assert.deepEqual(hostFiles({ knownHostsPath: join(scratch, 'match') }), [join(scratch, 'match')])
      assert.deepEqual(hostFiles({ knownHostsPath: primary, knownHostsPaths: [primary] }), [primary])
      assert.deepEqual(hostFiles({}), [], 'no configured path is an empty file list, not a directory probe')
    })

    test('a @revoked key is refused unconditionally, even when a plain entry would accept it', () => {
      const path = writeKnownHosts('revoked', [
        entryLine('example.com', publicKey),
        '@revoked example.com ' + publicKey.type + ' ' + blob.toString('base64'),
      ].join('\n') + '\n')
      for (const acceptNewHostKeys of [false, true]) {
        const verdict = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys })
        assert.equal(verdict.ok, false, 'revocation outranks a plain entry and the learn switch (' + String(acceptNewHostKeys) + ')')
        assert.match(verdict.reason, /@revoked/)
        assert.ok(verdict.reason.includes(path), 'the file carrying the revocation is named')
        assert.ok(verdict.reason.includes(fingerprintOf(blob)))
      }
      // A revocation for another host does not touch this one.
      const other = writeKnownHosts('revoked-other', [
        '@revoked other.example ' + publicKey.type + ' ' + blob.toString('base64'),
        entryLine('example.com', publicKey),
      ].join('\n') + '\n')
      assert.equal(verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: other }).ok, true)
    })

    test('host patterns support wildcards, ? and ! negation, case-insensitively', () => {
      // Measured on this host against ssh-keygen 10.3p1: '*.example.com' matches
      // a.example.com, and does NOT match the bare example.com (the literal dot
      // still has to match) — so the verifier follows OpenSSH here, not a looser
      // "prefix domain" reading.
      assert.equal(hostPatternMatches('*.example.com', 'a.example.com'), true)
      assert.equal(hostPatternMatches('*.example.com', 'example.com'), false)
      assert.equal(hostPatternMatches('?x.example.com', 'ax.example.com'), true)
      assert.equal(hostPatternMatches('?x.example.com', 'abx.example.com'), false)
      assert.equal(hostPatternMatches('*.EXAMPLE.com', 'A.example.COM'), true, 'patterns are case-insensitive')
      assert.equal(hostPatternMatches('[*.example.com]:2222', '[a.example.com]:2222'), true,
        'a bracket wildcard covers a non-default port')
      assert.equal(hostPatternMatches('*', '[a.example.com]:2222'), true)
      assert.equal(hostPatternMatches('', 'example.com'), false)
      // Through the verifier: a wildcard entry is a trust statement for its names.
      const path = writeKnownHosts('wild', entryLine('*.example.com', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'a.example.com', port: 22, key: blob, knownHostsPath: path }).ok, true)
      assert.equal(verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path }).ok, false,
        'the bare domain is not covered by *.<domain>, exactly as ssh-keygen -F reports it')
    })

    test('a negated pattern excludes its host from the entry', () => {
      const path = writeKnownHosts('negated', entryLine('!bad.example.com,*.example.com', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'a.example.com', port: 22, key: blob, knownHostsPath: path }).ok, true,
        'the positive pattern still covers the other names')
      const excluded = verifyHostKey({ host: 'bad.example.com', port: 22, key: blob, knownHostsPath: path })
      assert.equal(excluded.ok, false, 'a matching negation excludes the entry for that host')
      assert.match(excluded.reason, /not found in known_hosts/)
      // A negation also excludes a later matching positive pattern: the entry is
      // simply not a statement about that host.
      const later = writeKnownHosts('negated-later', entryLine('*.example.com,!a.example.com', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'a.example.com', port: 22, key: blob, knownHostsPath: later }).ok, false)
    })

    test('a negation excludes the WHOLE entry, across the port-22 candidate pair', () => {
      // The bug this pins: the synthetic port-22 pair (bare name + '[host]:22') must
      // not let an exclusion be bypassed. On '*,!example.com' for example.com:22,
      // ssh-keygen -F example.com reports "not found"; a per-candidate reading would
      // have trusted the host through the '[example.com]:22' candidate.
      const trusted = writeKnownHosts('negated-star', entryLine('*,!example.com', publicKey) + '\n')
      const bypassed = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: trusted })
      assert.equal(bypassed.ok, false, 'any matching negation excludes the whole entry, not one candidate')
      assert.match(bypassed.reason, /not found in known_hosts/)
      // The same rule protects the OTHER direction: '*,!example.com' must not revoke
      // example.com either, so the entry is not a revocation statement about it.
      const revokedHalf = writeKnownHosts('negated-revoked', [
        '@revoked *,!example.com ' + publicKey.type + ' ' + blob.toString('base64'),
      ].join('\n') + '\n')
      const learned = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: revokedHalf, acceptNewHostKeys: true })
      assert.equal(learned.ok, true, 'a negated host is not revoked: the entry does not apply to it')
      assert.match(learned.warning, /acceptNewHostKeys/)
      const refused = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: revokedHalf })
      assert.equal(refused.ok, false)
      assert.ok(!refused.reason.includes('@revoked'), 'it is an unknown-key refusal, not a revocation')
      assert.match(refused.reason, /not found in known_hosts/)
      // A non-default port looks the host up as '[host]:port', so the negation has to
      // name that spelling to exclude it — and then it excludes it for real.
      const bracket = writeKnownHosts('negated-bracket', entryLine('*,![example.com]:2222', publicKey) + '\n')
      assert.equal(verifyHostKey({ host: 'example.com', port: 2222, key: blob, knownHostsPath: bracket }).ok, false,
        'the bracket candidate is excluded by a negation that matches it')
      assert.equal(verifyHostKey({ host: 'example.com', port: 2222, key: blob, knownHostsPath: trusted }).ok, true,
        'the bare-name negation does not cover another port, which is a different known_hosts identity')
    })

    test('@revoked * covers every host and is refused with acceptNewHostKeys off and on', () => {
      const path = writeKnownHosts('revoked-star', [
        entryLine('example.com', publicKey),
        '@revoked * ' + publicKey.type + ' ' + blob.toString('base64'),
      ].join('\n') + '\n')
      for (const acceptNewHostKeys of [false, true]) {
        const verdict = verifyHostKey({ host: 'anything.example', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys })
        assert.equal(verdict.ok, false, 'a wildcard revocation covers every hostname (' + String(acceptNewHostKeys) + ')')
        assert.match(verdict.reason, /@revoked/)
      }
      // The same wildcard covers a host that also has a plain entry: the revocation wins.
      const named = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: path, acceptNewHostKeys: true })
      assert.equal(named.ok, false)
      assert.match(named.reason, /@revoked/)
    })

    test('no known_hosts path at all is a configuration error, never a learnable host', () => {
      // A missing FILE is the unknown-key case; a missing PATH is not — verifying
      // is impossible, so accepting it would be a fail-open footgun.
      const verdict = verifyHostKey({ host: 'example.com', port: 22, key: blob })
      assert.equal(verdict.ok, false)
      // The message must name WHERE the plugin looks (there is no per-row knob to
      // point it elsewhere), or the reader is told to set something that does not exist.
      assert.match(verdict.reason, /no known_hosts file was found for this host/)
      assert.match(verdict.reason, /HOME\/USERPROFILE/)
      assert.match(verdict.reason, /~\/\.ssh\/known_hosts/)
      const learned = verifyHostKey({ host: 'example.com', port: 22, key: blob, acceptNewHostKeys: true })
      assert.equal(learned.ok, false, 'acceptNewHostKeys never bypasses a missing configuration')
      assert.match(learned.reason, /no known_hosts file was found for this host/)
    })

    test('an unreadable known_hosts file fails closed, and acceptNewHostKeys does not bypass it', () => {
      const dirPath = join(scratch, 'a-directory')
      mkdirSync(dirPath, { recursive: true })
      const verdict = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: dirPath })
      assert.equal(verdict.ok, false)
      assert.match(verdict.reason, /cannot read known_hosts/)
      assert.ok(verdict.reason.includes(dirPath))
      // The file EXISTS, so this is a configuration error, not an unknown key.
      const learned = verifyHostKey({ host: 'example.com', port: 22, key: blob, knownHostsPath: dirPath, acceptNewHostKeys: true })
      assert.equal(learned.ok, false, 'the learn switch never papers over an unreadable file')
    })

    test('defaultKnownHostsPath prefers an existing file and otherwise names the canonical one', () => {
      const home = join(scratch, 'home')
      const sshDir = join(home, '.ssh')
      // Nothing exists yet: the canonical path is answered, not a probe failure.
      assert.equal(defaultKnownHostsPath({ USERPROFILE: home }), join(sshDir, 'known_hosts'))
      mkdirSync(sshDir, { recursive: true })
      writeFileSync(join(sshDir, 'known_hosts2'), '')
      assert.equal(defaultKnownHostsPath({ USERPROFILE: home }), join(sshDir, 'known_hosts2'),
        'known_hosts2 is honoured when that is what the machine carries')
      writeFileSync(join(sshDir, 'known_hosts'), '')
      assert.equal(defaultKnownHostsPath({ USERPROFILE: home }), join(sshDir, 'known_hosts'),
        'known_hosts wins when both exist')
      // HOME is the POSIX spelling of the same fact.
      assert.equal(defaultKnownHostsPath({ HOME: home }), join(sshDir, 'known_hosts'))
    })
  } finally {
    removeFixtureDir(scratch)
  }
}

console.log('\n[A] unit: the ssh_shell remote script builder (POSIX, base64 payload) (S7)')
{
  // The remote command line is the host's STATIC shellTemplate; the command itself
  // travels as a base64 POSIX script on the channel's stdin (spec §8.2), so no
  // command text is ever interpolated into a shell string. This builder is the ONE
  // place that decides the script's shape, which is why its exact bytes are pinned:
  // a missing trailing newline silently changes the last command, and a workdir
  // that is not single-quote escaped is a shell injection.
  const { buildScript, quoteShell, explainFailure, channelInvocation, classifyShellFamily, buildCmdPassthrough, buildPassthroughCommand, STARTUP_FAILED_MARKER } = await import(libUrl('ssh-shell', 'script.js'))

  test('a plain command becomes the script itself, newline-terminated', () => {
    const built = buildScript({ command: 'uname -a' })
    assert.equal(built.script, 'uname -a\n')
    assert.equal(built.payload, Buffer.from('uname -a\n', 'utf8').toString('base64'))
    // A command that already ends with a newline keeps exactly one.
    assert.equal(buildScript({ command: 'uname -a\n' }).script, 'uname -a\n')
  })

  test('an empty command is still one newline, never a malformed payload', () => {
    const built = buildScript({ command: '' })
    assert.equal(built.script, '\n')
    assert.equal(Buffer.from(built.payload, 'base64').toString('utf8'), '\n')
  })

  test('startup runs first in a group that CLOSES ON ITS OWN LINE', () => {
    // The one-line form '{ cmd; }' breaks three legal POSIX snippets under real
    // bash: a trailing comment swallows the closing brace, a here-document needs
    // its terminator alone on a line, and an empty body leaves '{ ; }'. The pinned
    // bytes below are the shape that survives all of them.
    assert.equal(buildScript({ command: 'echo hi', startupCommand: 'export A=1' }).script,
      '{ export A=1\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\necho hi\n')
    // A comment at the end of the snippet runs; the command MUST still execute.
    assert.equal(buildScript({ command: 'echo $PROBE', startupCommand: 'export PROBE=42 # setup' }).script,
      '{ export PROBE=42 # setup\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\necho $PROBE\n')
    // A here-document keeps its terminator line intact.
    assert.equal(buildScript({ command: 'echo hi', startupCommand: 'cat <<EOF\nheredoc-body\nEOF' }).script,
      '{ cat <<EOF\nheredoc-body\nEOF\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\necho hi\n')
    // A backgrounded snippet is still one group statement.
    assert.equal(buildScript({ command: 'echo hi', startupCommand: 'sleep 0 &' }).script,
      '{ sleep 0 &\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\necho hi\n')
    // A configured trailing semicolon is normalised away (a doubled one is a
    // syntax error), and a snippet with NO body after normalisation omits the guard.
    assert.equal(buildScript({ command: 'x', startupCommand: 'export A=1;' }).script,
      '{ export A=1\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\nx\n')
    assert.equal(buildScript({ command: 'x', startupCommand: 'export A=1 ;' }).script,
      '{ export A=1\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\nx\n')
    // A body that is ONLY comments leaves an EMPTY brace group, which bash rejects
    // (measured: rc=2), so it is "no startup" like any blank snippet.
    for (const startupCommand of [undefined, '', '   ', '\t', ';', ';;', ' ; ', '# disabled', '#   disabled  ', '# one\n# two'])
      assert.equal(buildScript({ command: 'x', startupCommand }).script, 'x\n', JSON.stringify(startupCommand))
    // A comment NEXT TO a real command still runs that command inside the group.
    assert.equal(buildScript({ command: 'x', startupCommand: '# note\nexport A=1' }).script,
      '{ # note\nexport A=1\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\nx\n')
  })

  test('a workdir is cd -- single-quote escaped, and only when one is given', () => {
    assert.equal(buildScript({ command: 'ls', workdir: '/srv/app' }).script,
      "cd -- '/srv/app' || exit $?\nls\n")
    // The classic injection: a quote in the path must not end the quoted word.
    assert.equal(buildScript({ command: 'ls', workdir: "/tmp/it's here" }).script,
      "cd -- '/tmp/it'\\''s here' || exit $?\nls\n")
    // A value that is nothing but a quote: '/a' + \' + '' — the reopened empty
    // quote is easy to drop when the expectation is hand-written.
    assert.equal(buildScript({ command: 'ls', workdir: "/a'" }).script,
      "cd -- '/a'\\''' || exit $?\nls\n")
    assert.equal(quoteShell("it's"), "'it'\\''s'")
    assert.equal(quoteShell('/plain'), "'/plain'")
    assert.equal(quoteShell(undefined), "''")
    // Both guard lines, in spec order: startup (two-line group), then the directory.
    assert.equal(buildScript({ command: 'x', startupCommand: 'export A=1', workdir: '/w' }).script,
      `{ export A=1\n} || { __dsh_startup_rc=$?; printf "\\036DSH-STARTUP-FAILED\\036\\n" >&2; exit $__dsh_startup_rc; }\ncd -- '/w' || exit $?\nx\n`)
    // The value is quoted EXACTLY: a trailing space is part of the directory name,
    // so trimming it would cd somewhere else without saying so.
    assert.equal(buildScript({ command: 'ls', workdir: '/tmp/trim ' }).script,
      "cd -- '/tmp/trim ' || exit $?\nls\n")
    assert.equal(buildScript({ command: 'ls', workdir: ' /tmp/lead' }).script,
      "cd -- ' /tmp/lead' || exit $?\nls\n")
    // Whitespace-only is a CONFIGURED directory that does not exist: attempt the cd
    // (and fail honestly at runtime) instead of silently running elsewhere.
    assert.equal(buildScript({ command: 'ls', workdir: '   ' }).script,
      "cd -- '   ' || exit $?\nls\n")
  })

  test('a startup failure is identified by field and alias without leaking the marker; exit code is preserved', () => {
    const build = buildScript
    const explain = explainFailure
    const marker = STARTUP_FAILED_MARKER
    // A real shell: the startup group fails with its own status and emits the marker.
    if (HAS_GIT_BASH) {
      const built = build({ command: 'echo NEVER', startupCommand: "printf 'boom\\n' >&2; (exit 42)" })
      const failed = spawnSync(GIT_BASH, ['-s'], { input: built.script, encoding: 'utf8', timeout: 30000 })
      assert.equal(failed.status, 42, 'the startup status is preserved')
      assert.match(failed.stderr, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      assert.doesNotMatch(failed.stdout, /NEVER/, 'the command never ran after the guard failed')
      const explained = explain({ alias: 'prod', stderr: failed.stderr, exitCode: failed.status, shellTemplate: "bash -c 'eval \"$(base64 -d)\"'" })
      assert.equal(explained.field, 'startupCommand')
      assert.match(explained.text, /host "prod" started, but its 启动命令 \(startupCommand\) failed: boom/)
      assert.equal(explained.text.includes(marker), false, 'the sentinel is consumed')
    }
    // An ordinary command failure keeps its own stderr unchanged.
    const normal = 'probe: command not found\n'
    const plain = explain({ alias: 'h', stderr: normal, exitCode: 127, shellTemplate: "bash -c 'eval \"$(base64 -d)\"'" })
    assert.equal(plain.field, null)
    assert.equal(plain.text, normal)
    // The channel command line itself cannot run: name the template's first word.
    const template = "D:\\Program Files\\Git\\bin\\bash.exe -c 'eval \"$(base64 -d)\"'"
    const templateErr = '/bin/bash: line 1: D:Program: command not found\n'
    const named = explain({ alias: 'prod', stderr: templateErr, exitCode: 127, shellTemplate: template })
    assert.equal(named.field, 'shellTemplate')
    assert.match(named.text, /could not start its shell template \(D:\\Program\)/)
    assert.match(named.text, /D:Program: command not found/)
  })
  test('a blank shellTemplate is precise passthrough: the script text is the channel command, no base64 or bash', () => {
    const built = buildScript({ command: 'echo hi' })
    const direct = channelInvocation({ shellTemplate: undefined, built })
    assert.equal(direct.passthrough, true)
    assert.equal(direct.command, built.script, 'the built script is the command line')
    assert.equal(direct.stdin, undefined, 'nothing is written to stdin')
    assert.doesNotMatch(direct.command, /base64|eval|\bbash\b/, 'no hidden wrapper in passthrough')
    // A Windows cmd-style command is passed through as text; cmd would print it.
    const win = buildScript({ command: 'echo %COMSPEC%' })
    const winDirect = channelInvocation({ shellTemplate: '', built: win })
    assert.equal(winDirect.command, 'echo %COMSPEC%\n')
    // Workdir keeps the quoted cd line before the command.
    const withDir = buildScript({ command: 'ls', workdir: '/srv/it is here' })
    const dirDirect = channelInvocation({ shellTemplate: '   ', built: withDir })
    assert.equal(dirDirect.command, "cd -- '/srv/it is here' || exit $?\nls\n")
    assert.equal(dirDirect.stdin, undefined)
    // An explicit template is an opt-in wrapper: unchanged base64/stdin behaviour.
    const wrapped = channelInvocation({ shellTemplate: `bash -c 'eval "$(base64 -d)"'`, built })
    assert.equal(wrapped.passthrough, false)
    assert.equal(wrapped.command, `bash -c 'eval "$(base64 -d)"'`)
    assert.equal(wrapped.stdin, built.payload)
    assert.equal(Buffer.from(wrapped.stdin, 'base64').toString('utf8'), built.script)
  })
  test('shell-family classification and cmd passthrough join parts with &&, not LF', () => {
    assert.equal(classifyShellFamily('__DSH_SHELL__C:\\Windows\\system32\\cmd.exe\n'), 'cmd')
    assert.equal(classifyShellFamily('__DSH_SHELL__%COMSPEC%__\n'), 'posix')
    assert.equal(classifyShellFamily('C:\\Windows\\cmd.exe\n'), 'posix', 'only the marker form counts')
    const joined = buildCmdPassthrough({
      startupCommand: 'echo A\necho B',
      workdir: 'D:\\Program Files\\tool dir',
      command: 'echo C\necho D',
    })
    assert.doesNotMatch(joined, /\n/, 'cmd gets one physical line')
    assert.match(joined, /^chcp 65001>nul && /)
    assert.match(joined, /echo A && echo B/)
    assert.match(joined, /cd \/d "D:\\Program Files\\tool dir"/)
    assert.match(joined, /echo C && echo D/)
    // A cmd-like fixture: it stops at the first LF and honours &&. The LF script
    // would only execute its first line; the joined line reaches every part.
    const runCmdLike = (line) => {
      const first = line.split('\n')[0]
      const out = []
      for (const part of first.split(' && ')) {
        if (part.startsWith('echo ')) out.push(part.slice(5))
        else if (part.startsWith('cd /d ')) out.push('CD ' + part.slice(6).replace(/"/g, ''))
        else if (part !== 'chcp 65001>nul') out.push('CMD ' + part)
      }
      return out
    }
    assert.match(joined, /cd \/d "D:\\Program Files\\tool dir"/)
    const simple = buildCmdPassthrough({ startupCommand: 'echo A\necho B', command: 'echo C\necho D' })
    assert.deepEqual(runCmdLike(simple), ['A', 'B', 'C', 'D'], 'the joined line reaches every part')
    const lfScript = buildScript({ startupCommand: 'echo A\necho B', workdir: 'D:\\Program Files\\tool dir', command: 'echo C\necho D' }).script
    assert.deepEqual(runCmdLike(lfScript), ['CMD { echo A'], 'the LF form runs only its first line under cmd')
    // Posix passthrough is byte-identical to buildScript; cmd replaces cd with /d.
    const built = buildScript({ startupCommand: 'echo A', workdir: '/srv/app', command: 'echo C' })
    assert.equal(buildPassthroughCommand({ family: 'posix', startupCommand: 'echo A', workdir: '/srv/app', command: 'echo C', built }), built.script)
    // A POSIX host is not refused locally for a Windows path; its shell reports the error.
    const winBuilt = buildScript({ workdir: 'C:\\Users\\me', command: 'pwd' })
    assert.match(buildPassthroughCommand({ family: 'posix', workdir: 'C:\\Users\\me', command: 'pwd', built: winBuilt }), /cd -- 'C:\\Users\\me'/)
    assert.match(buildCmdPassthrough({ startupCommand: '', workdir: 'C:\\x', command: 'dir' }), /cd \/d "C:\\x" && dir$/)
    // cmd cannot cd /d into UNC; the refusal names the way out (pushd in the command).
    assert.throws(
      () => buildCmdPassthrough({ startupCommand: '', workdir: '\\\\server\\share\\dir', command: 'dir' }),
      /UNC path.*pushd/,
    )
  })

  await testAsync('the cmd-family probe is cached per client, re-probes after replacement, and falls back to posix', async () => {
    const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
    const executor = Object.create(SshShellExecutor.prototype)
    const probeClient = (output) => {
      let calls = 0
      const client = {
        get calls() { return calls },
        exec(_command, callback) {
          calls += 1
          const listeners = {}
          const stream = {
            on(event, handler) { (listeners[event] ??= []).push(handler) },
            stderr: { on() {} },
            end() { queueMicrotask(() => { for (const handler of listeners.data ?? []) handler(output); for (const handler of listeners.close ?? []) handler() }) },
            close() {},
          }
          callback(null, stream)
        },
      }
      return client
    }
    const host = { alias: 'probe-host' }
    const cmdClient = probeClient('__DSH_SHELL__C:\\Windows\\system32\\cmd.exe\n')
    assert.equal(await executor.shellFamilyFor(cmdClient, host), 'cmd')
    assert.equal(await executor.shellFamilyFor(cmdClient, host), 'cmd')
    assert.equal(cmdClient.calls, 1, 'one probe per connection')
    const posixClient = probeClient('__DSH_SHELL__%COMSPEC%__\n')
    assert.equal(await executor.shellFamilyFor(posixClient, host), 'posix', 'a replacement connection re-probes')
    assert.equal(posixClient.calls, 1)
    // A FAILED probe is not a classification: it reports posix for THIS call only
    // and is not cached, so the next call on the same connection re-probes.
    let flakyCalls = 0
    const flaky = {
      exec(_command, callback) {
        flakyCalls += 1
        if (flakyCalls === 1) return callback(new Error('probe failed'))
        const listeners = {}
        const stream = {
          on(event, handler) { (listeners[event] ??= []).push(handler) },
          stderr: { on() {} },
          end() { queueMicrotask(() => { for (const handler of listeners.data ?? []) handler('__DSH_SHELL__C:\\Windows\\system32\\cmd.exe\n'); for (const handler of listeners.close ?? []) handler() }) },
          close() {},
        }
        callback(null, stream)
      },
    }
    assert.equal(await executor.shellFamilyFor(flaky, { alias: 'flaky' }), 'posix', 'a probe failure is posix, never an error')
    assert.equal(await executor.shellFamilyFor(flaky, { alias: 'flaky' }), 'cmd', 'the failure was not cached: the next call re-probes and classifies cmd')
    assert.equal(flakyCalls, 2)
    assert.equal(await executor.shellFamilyFor(flaky, { alias: 'flaky' }), 'cmd')
    assert.equal(flakyCalls, 2, 'the successful classification IS cached')
  })
  test('the payload is base64 of the script, UTF-8 safe and round-tripping', () => {
    const command = "printf '%s\\n' 'héllo wörld'; echo \"quoted\";\nls -l"
    const built = buildScript({ command, startupCommand: 'export LANG=C.UTF-8', workdir: '/tmp/ünïcode' })
    assert.equal(Buffer.from(built.payload, 'base64').toString('utf8'), built.script)
    assert.ok(built.script.includes("'héllo wörld'"), 'the command body is passed through untouched')
    assert.ok(built.script.includes('/tmp/ünïcode'), 'a non-ASCII workdir survives the UTF-8 payload')
    // No newlines in the payload itself: base64 -d reads one line happily.
    assert.ok(!built.payload.includes('\n'))
    assert.ok(built.script.endsWith('\n'), 'every script ends with one newline')
  })

  test('the command is never quoted or escaped: it IS the script body', () => {
    // A quote, a $, a command substitution and a newline must reach the remote
    // shell exactly as written — the channel's stdin is the script, not an argument.
    const command = 'echo "$HOME" $(date); echo \'single\'\necho last'
    const built = buildScript({ command })
    assert.equal(built.script, command + '\n')
    assert.equal(built.payload, Buffer.from(command + '\n', 'utf8').toString('base64'))
  })

  // The S7 cases above are string assertions; a shell-syntax mistake would still pass
  // them. This one hands the generated text to the real Git Bash with -n (parse, run
  // nothing), so a future layout regression fails HERE and not on a live host.
  if (!HAS_GIT_BASH) {
    skip('  … skipping the shell-syntax matrix: no Git Bash on this host')
  } else {
    test('the generated scripts parse under the resolved bash (bash -n matrix)', () => {
      const scripts = [
        ['plain', buildScript({ command: 'echo hi' })],
        ['comment-only startup', buildScript({ command: 'echo hi', startupCommand: '# disabled' })],
        ['heredoc startup', buildScript({ command: 'echo hi', startupCommand: 'cat <<EOF\nheredoc-body\nEOF' })],
        ['background startup', buildScript({ command: 'echo hi', startupCommand: 'sleep 0 &' })],
        ['empty body', buildScript({ command: 'echo hi', startupCommand: ';' })],
        ['workdir with a trailing space', buildScript({ command: 'pwd', workdir: '/tmp/trim ' })],
        ['startup + workdir + command', buildScript({ command: 'echo x', startupCommand: 'export A=1', workdir: '/w' })],
      ]
      for (const [name, built] of scripts) {
        const result = spawnSync(GIT_BASH, ['-n'], { input: built.script, encoding: 'utf8', timeout: 30000 })
        assert.equal(result.error, undefined, name + ': could not run bash -n: ' + String(result.error))
        assert.equal(result.status, 0, name + ': bash -n rejected the script: ' + String(result.stderr || result.signal))
        assert.equal(String(result.stderr).trim(), '', name + ': bash -n must be silent')
      }
    })
  }
}

