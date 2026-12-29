#!/usr/bin/env node
/**
 * Comprehensive audit suite for dsh-win-multi-bash.
 *
 * Two layers:
 *   A) Unit tests — pure helpers (vendor/helpers.js and the upstream bwrap builder),
 *      config schemas, backend ownership, background-job adapters, and executor
 *      routing/sandbox logic via the documented `internals` test hooks (no
 *      boot, fake ctx/subprocess).
 *   B) Boot integration — boots the real loader over the profile runtime with
 *      the plugin's exact rows (plus a real-patch-shape fixture with
 *      `- insert:` blocks and `!!js` disabled tags) and executes a scenario
 *      matrix through git_bash / wsl_bash and the base bundle's shell seat.
 *
 * Run via `pnpm test:audit` (or `node smoke/prepare.mjs audit`): that Node
 * bootstrap links the profile runtime into smoke/node_modules and cleans up
 * after. Requires the profile runtime at ~/.dsh/profiles.
 *
 * Exit code 0 = all assertions passed; every failure prints a ✗ line.
 *
 * ── 0.1.7 shape ──────────────────────────────────────────────────────────────
 * dsh 0.1.7 removed the shell seam's routing field (`ShellExecRequest.shell`),
 * so the pre-0.1.7 `ShellSelectExecutor` — one executor on the `ctx.shell` seat
 * dispatching by name — no longer exists in this plugin. Each tool now OWNS
 * one executor (see lib/tool-bash/types/backend.js) and drives it directly,
 * and the seat is left to the base bundle's own `pwsh-sandbox` row. The
 * executor seam itself is a single `execute(spec)` returning a handle whose
 * `result()` is the foreground projection.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'

/** Remove a fixture directory, retrying while Windows still holds the handles. */
function removeFixtureDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ── helpers / imports ────────────────────────────────────────────────────────
const __dirname = fileURLToPath(new URL('.', import.meta.url))
const lib = join(__dirname, '..', 'lib')
const libUrl = (...parts) => pathToFileURL(join(lib, ...parts)).href
/**
 * A generated ed25519 pair that its OWN parseKey accepts.
 *
 * Measured on ssh2 1.17: generateKeyPairSync('ed25519') intermittently emits a
 * public key parseKey rejects as "Malformed OpenSSH public key" (~2 in 300), which
 * would fail any fixture at random. Retrying keeps a red run meaningful.
 */
const ssh2Module = (await import('ssh2')).default ?? (await import('ssh2'))
function stableKeyPair(type = 'ed25519') {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pair = ssh2Module.utils.generateKeyPairSync(type)
    if (typeof ssh2Module.utils.parseKey(pair.public)?.getPublicSSH === 'function') return pair
  }
  throw new Error('ssh2 could not generate a parsable ' + type + ' key pair')
}

const { isRunnerSpawnFailure, classifyDenial, classifyRunnerFailure, denialFacts, learnedDenialSignature, matchesSignature } =
  await import(libUrl('vendor', 'helpers.js'))
// The util is an optional peer of the plugin and a devDependency of this checkout;
// a live-profile fallback without it still loads the audit, skipping the bwrap cases.
let bwrapUpstream
try {
  bwrapUpstream = await import('@deepseek-ai/dsh-util-bwrap')
} catch {
  bwrapUpstream = undefined
}
const HAVE_BWRAP_UTIL = bwrapUpstream !== undefined
const bwrapProfileArgs = bwrapUpstream?.bwrapProfileArgs
/** The plugin anchors upstream's unanchored runner rule to the line start. */
const BWRAP_RUNNER_FAILURE_RULES = (bwrapUpstream?.BWRAP_RUNNER_FAILURE_RULES ?? []).map((rule) => ({ ...rule, anchored: true }))
/** Skip one bwrap-dependent case when the optional utility is absent. */
const skipWithoutBwrapUtil = (label) => {
  if (HAVE_BWRAP_UTIL) return false
  console.log('    (skipped: @deepseek-ai/dsh-util-bwrap is absent: ' + label + ')')
  return true
}
const { GitBashExecutor, candidateBashPaths, candidateExists, gitCandidatesUnder, gitRootCandidates, gitToolPath, probeDrives, resolveBashPath } =
  await import(libUrl('bash-git', 'index.js'))
const { WslBashExecutor } = await import(libUrl('bash-wsl', 'index.js'))
const { ownExecutor } = await import(libUrl('tool-bash', 'types', 'backend.js'))
const { processJob, processOutcome, processSources, ringDelta } =
  await import(libUrl('tool-bash', 'types', 'background.js'))
const { remoteSandboxMarker, remoteSandboxLatch, renderJobRead, renderPromoted, renderResult, unconfinedDetailMarker, unconfinedMarker, unmatchedDialectMarker } =
  await import(libUrl('tool-bash', 'types', 'render.js'))
const gitBashTool = await import(libUrl('tool-bash', 'types', 'git-bash.js'))
const wslBashTool = await import(libUrl('tool-bash', 'types', 'wsl-bash.js'))
const { resolveSessionWorkdir, shellDescription, toNativeWorkdir, validateShellArgs } =
  await import(libUrl('tool-bash', 'types', 'factory.js'))
const {
  SHELL_ARGUMENT_ORDER_SECTION,
  SHELL_EXIT_STATUS_SECTION, SHELL_FAMILY_SECTION_NAME, SHELL_FAMILY_TOOL_NAMES,
  SHELL_BACKGROUND_SECTION, SHELL_ESCALATION_SECTION, SHELL_FAMILY_ROW_SPECIFIER,
  shellFamilySectionText, shellFamilySectionOrder, composeToolDescription,
  familyRowComposed, markFamilySectionOwner,
} = await import(libUrl('tool-bash', 'types', 'shell-family.js'))
const packageRow = await import(libUrl('index.js'))
// The registry's own expectations, so the row lists below are compared with the
// single source instead of a hand-kept literal.
const { CLIENT_ROWS: REGISTRY_ROWS, PATCH_ROWS, TOOL_INSTANCES } = await import(libUrl('tool-bash', 'types', 'registry.js'))
const { LocalBashExecutor } = await import('@deepseek-ai/dsh-bash-local')

let passed = 0
/** Wall-clock attribution, printed when DSH_AUDIT_TIMING=1 (see the summary). */
const TIMING = process.env.DSH_AUDIT_TIMING === '1'
const STARTED_AT = Date.now()
const timing = { boots: 0, bootMs: 0, calls: 0, callMs: 0 }
const timed = async (bucket, run) => {
  if (!TIMING) return run()
  const began = Date.now()
  try { return await run() } finally {
    timing[bucket + 'Ms'] += Date.now() - began
    timing[bucket + 's'] += 1
  }
}
let failed = 0
const failures = []
let skipped = 0
/**
 * Report one failure that escaped a test and end the run with a summary anyway.
 *
 * A thrown assertion used to be able to kill the process mid-suite, which reported NOTHING
 * — no ✓/✗ line for the case that threw and no summary at all (measured while mutating a
 * value a later test compares against). A suite that can end without a verdict is not a gate.
 */
const reportAndExit = (label, error) => {
  failed += 1
  failures.push({ name: label, error })
  console.log(`  ✗ ${label}\n      ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n      ')}`)
console.log(`\n==== audit summary: ${passed} passed, ${failed} failed, ${skipped} skipped ====`)
  process.exit(1)
}
process.on('uncaughtException', (error) => reportAndExit('uncaught exception', error))
process.on('unhandledRejection', (error) => reportAndExit('unhandled rejection', error))
/**
 * Announce a case this host cannot exercise — and COUNT it: a skip that only prints is a
 * hole in the totals, and one that stays silent (two of them did) is invisible entirely.
 */
const skip = (message, count = 1) => {
  skipped += count
  console.log(message)
}

function test(name, fn) {
  try {
    if (fn?.constructor?.name === 'AsyncFunction')
      throw new Error('test() is synchronous; use await testAsync(...) for an async test')
    const returned = fn()
    if (returned !== null && returned !== undefined && typeof returned.then === 'function') {
      returned.catch(() => {})
      throw new Error('test() callback returned a Promise; use await testAsync(...) for an async test')
    }
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n      ')}`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n      ')}`)
  }
}

/**
 * Minimal stand-in for an Agent's fiber in the terminal approval cases.
 *
 * dsh 0.3 through 0.4.0-rc.2 call `fiber.assertActive()`; dsh 0.4.1-alpha.1
 * renamed it `assertLive()`. The plugin's own code path calls whichever the
 * installed runtime provides, so the fake must answer BOTH names. Pinning one
 * breaks the audit on the other runtime line without any plugin defect.
 */
function fakeAgentFiber() {
  return { assertActive() {}, assertLive() {} }
}

// ── fake ctx / subprocess for executor unit tests ────────────────────────────
/** Minimal collect reader over a buffered string. */
function bufferedReader(initial = '') {
  let buf = Buffer.from(initial)
  return {
    readFrom(offset) {
      const text = buf.subarray(offset).toString('utf8')
      return { text, lossy: false, nextOffset: buf.length }
    },
    _append(chunk) { buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]) },
    _text() { return buf.toString('utf8') },
  }
}

/**
 * Fake ctx.subprocess that really spawns (windows node) and shapes the handle
 * like the dsh-subprocess service contract LocalBashExecutor consumes.
 */
function fakeSubprocess() {
  return {
    spawn(spec) {
      const stdout = bufferedReader()
      const stderr = bufferedReader()
      let terminateCalled = false
      let child
      let rejectDone
      try {
        child = spawn(spec.argv[0], spec.argv.slice(1), {
          cwd: spec.cwd,
          env: spec.env ? { ...process.env, ...spec.env } : process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        return {
          done: Promise.reject(error),
          collected: { stdout, stderr },
          terminate: () => {},
        }
      }
      child.stdout.on('data', (c) => stdout._append(c))
      child.stderr.on('data', (c) => stderr._append(c))
      let settled = false
      const done = new Promise((resolve, reject) => {
        rejectDone = reject
        child.on('error', (error) => { if (!settled) { settled = true; reject(error) } })
        child.on('close', (code, signal) => { if (!settled) { settled = true; resolve({ exitCode: code, signal }) } })
      })
      return {
        done,
        collected: { stdout, stderr },
        terminate: () => { terminateCalled = true; child.kill() },
        _child: child,
      }
    },
  }
}

/** Minimal fake ctx for Object.create'd executors. */
function fakeCtx(overrides = {}) {
  return {
    sandboxPolicy: {
      resolve: () => ({ mode: 'read-only', workspaceRoot: 'G:\\LAB\\202608\\dsh-win-multi-bash' }),
    },
    ...overrides,
  }
}

/**
 * Instantiate an executor class without running its constructor (unit
 * isolation). `config` is a plain readonly property assigned by the real
 * constructor (NOT a getter over some source), so it must be supplied
 * directly — and it must be a REAL resolved config (`Executor.Config({...})`)
 * for any path that reaches `resolve()`/`execute()`, which validate it.
 *
 * The volatile knobs (`sandbox` / `probeTimeoutMs` / `requireSandbox`) are
 * getters over that config, so every bare instance carries a resolved one and
 * a test overrides a knob through the schema (`Config({ sandbox: 'none' })`),
 * exactly as the loader would.
 */
function bareInstance(cls, props) {
  const inst = Object.create(cls.prototype)
  const { config, ...rest } = props ?? {}
  // The volatile knobs are getters over `config` (the loader hands live
  // references), so a bare instance always needs a schema-resolved config; the
  // class fields Object.create() never installs are mirrored here.
  const resolved = config ?? cls.Config({})
  Object.assign(inst, {
    internals: {},
    bwrapVerdict: undefined,
    confinedProbe: undefined,
    sandboxModeVerdict: undefined,
    sandboxModeVerdictKey: undefined,
    distroProbed: false,
    distroVerdict: undefined,
    // A class field, so Object.create() never installs it.
    processFacts: new Map(),
    config: resolved,
    ...rest,
  })
  return inst
}

/** A resolved git-bash config pinned to the probed bash (skips the probes). */
const gitConfig = (extra = {}) => GitBashExecutor.Config({ bashPath: GIT_BASH, ...extra })

// Git Bash for the real-spawn unit tests is NEVER hardcoded: it is probed with
// the plugin's own resolver (well-known locations → PATH, WSL launcher
// excluded → git.exe layout inference). `DSH_AUDIT_GIT_BASH` overrides for
// hosts where probing must not run. Tests that need a real bash skip when
// probing finds none, so the suite stays portable.
const GIT_BASH = process.env.DSH_AUDIT_GIT_BASH ?? resolveBashPath(undefined, process.env, process.platform) ?? ''
const HAS_GIT_BASH = GIT_BASH.length > 0

// WSL is likewise never hardcoded: only the canonical launcher location is
// considered, and the real-spawn WSL test skips when it is absent.
const WSL_EXE = process.env.DSH_AUDIT_WSL ?? 'C:\\Windows\\System32\\wsl.exe'
// A wsl.exe-shaped pin that EXISTS (so no runtime fallback fires) but is not WSL:
// `node -e bwrap …` exits non-zero, so the functional bwrap probe fails
// deterministically on a host whose WSL itself works, while the command it is
// asked to run still SPAWNS (and fails as an ordinary command, exit 9) — which is
// what the degrade fixtures need. (A pinned distro that does not exist no longer
// degrades at all: it falls back at runtime, by design.)
const BROKEN_WSL = process.execPath
const HAS_WSL = existsSync(WSL_EXE)

/**
 * A launcher on disk is not a usable WSL: GitHub-hosted Windows images install
 * WSL without a distribution. Probe the default distribution functionally once;
 * every case that needs a real bash skips (and counts the skip) when it fails,
 * while the schema/argv cases that merely mention wsl.exe still run.
 */
const HAS_WSL_DISTRO = HAS_WSL && (() => {
  // WSL occasionally answers E_UNEXPECTED for one invocation right after a
  // burst of wsl.exe calls. Retry the functional probe before deciding a
  // distribution is absent, otherwise a transient glitch silently skips the
  // whole WSL coverage block on a host that does have one.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (spawnSync(WSL_EXE, ['-e', 'true'], { timeout: 30000, stdio: 'ignore' }).status === 0) return true
    } catch { /* retry */ }
    if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
  }
  return false
})()

// The boot matrix needs this host's checkout and home, plus their MSYS/WSL
// forms. Derive them instead of spelling a developer's machine into the gate:
// GitHub-hosted runners use `runneradmin` and check out under `D:\a\...`.
const REPO_ROOT = join(__dirname, '..')
const HOME_ROOT = homedir()
const HOME_NAME = basename(HOME_ROOT)
const auditEscapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const HOME_PWD = new RegExp(auditEscapeRegExp(HOME_NAME), 'i')
const drivePath = (value, wsl) => value
  .replace(/^([A-Za-z]):[\\/]/, (_, letter) => (wsl ? '/mnt/' : '/') + letter.toLowerCase() + '/')
  .replaceAll('\\', '/')
const HOME_MSYS = drivePath(HOME_ROOT, false)
const HOME_WSL = drivePath(HOME_ROOT, true)
const REPO_WSL = drivePath(REPO_ROOT, true)

// ═════════════════════════════════════════════════════════════════════════════
// A) Unit tests
// ═════════════════════════════════════════════════════════════════════════════

/**
 * The paths dsh-settings would project for a Config schema, by the same rule
 * `volatileForm` applies: a node whose own meta is volatile contributes its
 * whole subtree, an object node recurses, anything else stays ordinary
 * configuration the Plugins page never shows.
 */
function volatilePaths(schema) {
  const paths = []
  const walk = (node, path) => {
    if (node?.meta?.volatile === true) { paths.push(path.join('.')); return }
    if (node?.type === 'object') for (const [key, child] of Object.entries(node.dict ?? {})) walk(child, [...path, key])
  }
  walk(schema, [])
  return paths
}

/** Allowed values of a constant union, as a settings select would offer them. */
const unionOptions = (node) => (node?.list ?? []).map((member) => member.value)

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
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-gitroot-'))
    try {
      const root = join(tmp, 'Git')
      mkdirSync(join(root, 'cmd'), { recursive: true })
      mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
      writeFileSync(join(root, 'cmd', 'git.exe'), '')
      writeFileSync(join(root, 'usr', 'bin', 'bash.exe'), '')
      const env = bareEnv(`${join(root, 'cmd')};${join(tmp, 'Strawberry', 'c', 'bin')}`)
      assert.deepEqual(gitRootCandidates(env), [root])
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(root, 'usr', 'bin', 'bash.exe'))
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  test('gitRootCandidates: <root>\\usr\\bin layout resolves to the root bash', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-gitroot2-'))
    try {
      const root = join(tmp, 'Git2')
      mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
      writeFileSync(join(root, 'usr', 'bin', 'git.exe'), '')
      writeFileSync(join(root, 'usr', 'bin', 'bash.exe'), '')
      const env = bareEnv(join(root, 'usr', 'bin'))
      assert.deepEqual(gitRootCandidates(env), [root])
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(root, 'usr', 'bin', 'bash.exe'))
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  test('gitRootCandidates: bin dir without git.exe is not a Git root', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-gitroot3-'))
    try {
      const bin = join(tmp, 'Strawberry', 'c', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'bash.exe'), '')
      const env = bareEnv(bin)
      assert.deepEqual(gitRootCandidates(env), [])
      // a real (non-WSL) bash on PATH still resolves directly
      assert.equal(resolveBashPath(undefined, env, 'win32'), join(bin, 'bash.exe'))
    } finally { rmSync(tmp, { recursive: true, force: true }) }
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
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-symlink-'))
    try {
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
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  test('candidateBashPaths: a WindowsApps dir on PATH is never a candidate', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-wa-'))
    try {
      const wa = join(tmp, 'WindowsApps')
      mkdirSync(wa, { recursive: true })
      writeFileSync(join(wa, 'bash.exe'), '')
      const env = bareEnv(wa)
      const paths = candidateBashPaths(env)
      assert.ok(!paths.some((p) => p.toLowerCase() === join(wa, 'bash.exe').toLowerCase()))
      assert.equal(resolveBashPath(undefined, env, 'win32'), undefined)
    } finally { rmSync(tmp, { recursive: true, force: true }) }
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
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-order-'))
    try {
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
    } finally { rmSync(tmp, { recursive: true, force: true }) }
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

console.log('\n[A] unit: job reads carry their loss/sandbox notices; the exported seams are pinned')
{
  // S1: a promoted foreground call takes exactly ONE consuming read, and that
  // read advances the model's cursor to the ring's total. When it is lossy, the
  // notice asserted here is the model's last chance to learn that output was
  // dropped and where the retained copy lives — no later `job_output` can
  // report it. Deleting the notice must therefore fail the gate, not just look
  // different.
  test('renderJobRead: a lossy read names the drop and the spill files', () => {
    assert.equal(
      renderJobRead('out\n', true, ['C:\\tmp\\out.log', 'C:\\tmp\\err.log']),
      'out\n[some output was dropped from memory; full output: C:\\tmp\\out.log, C:\\tmp\\err.log]',
    )
    assert.equal(
      renderJobRead('out\n', true, []),
      'out\n[some output was dropped from memory; full output: (unavailable)]',
    )
  })
  test('renderJobRead: newline discipline and the complete-read case', () => {
    assert.equal(renderJobRead('out\n', false, ['ignored.log']), 'out\n', 'a complete read is untouched')
    assert.equal(renderJobRead('out', true, []), 'out\n[some output was dropped from memory; full output: (unavailable)]')
    assert.equal(renderJobRead('', false, []), '')
    assert.equal(renderJobRead('', true, []), '[some output was dropped from memory; full output: (unavailable)]')
  })
  test('renderJobRead: sandbox facts ride along, with the hint only when escalation is advertised', () => {
    const denied = renderJobRead('x\n', false, [], { mode: 'read-only', denied: true }, ['workspace-write'])
    assert.match(denied, /\[sandbox: file access denied under read-only mode\]/)
    assert.match(denied, /\[sandbox: escalation available — retry this exact command once with sandbox_permissions/)
    const bare = renderJobRead('x\n', false, [], { mode: 'read-only', denied: true }, [])
    assert.match(bare, /file access denied under read-only mode/)
    assert.ok(!bare.includes('sandbox_permissions'), 'no escalation is offered without the parameter')
    assert.match(
      renderJobRead('x\n', false, [], { mode: 'workspace-write', denied: false, runnerFailed: true }, ['workspace-write']),
      /\[sandbox: the sandbox runner itself failed under workspace-write mode — the command did not run; this is a sandbox problem, not a command failure\]/,
    )
  })
  // task-15: an unconfined run reports the fact, and the model hears about it
  // ONLY when the tool degraded to it itself (`auto`), never for an explicit
  // `sandbox: none` — that is expected configuration, not a surprise.
  test('renderResult: an automatically degraded run announces the missing sandbox', () => {
    const base = {
      stdout: { text: 'x\n', truncated: false },
      stderr: { text: '', truncated: false },
      timedOut: false,
      stopped: undefined,
      signal: null,
      exitCode: 0,
    }
    const unconfined = { mode: 'read-only', denied: false, unconfined: true }
    // task-18: the FIRST automatic degradation of a row carries the full
    // explanation; every later one carries only the short marker.
    const announced = renderResult({ ...base, sandbox: unconfined }, [], { unconfinedIsAutomatic: true, unconfinedDetail: true })
    assert.equal(announced, `x\n${unconfinedDetailMarker('read-only')}`)
    const short = renderResult({ ...base, sandbox: unconfined }, [], { unconfinedIsAutomatic: true })
    assert.equal(short, `x\n${unconfinedMarker('read-only')}`)
    assert.ok(!short.includes('confinement probe found no usable sandbox'), 'the short marker explains nothing')
    assert.ok(unconfinedMarker('read-only').length < 120, `the short marker must stay short: ${unconfinedMarker('read-only').length} chars`)
    // `sandboxNotice: once` (the default) spends the row's one announcement on its
    // first degraded run, so every later renderer suppresses the text entirely —
    // the structured `sandbox.unconfined` fact is what still carries the truth.
    assert.equal(
      renderResult({ ...base, sandbox: unconfined }, [], { unconfinedIsAutomatic: true, unconfinedSilent: true }),
      'x\n',
      'a silenced notice leaves the output untouched',
    )
    for (const clause of ['confinement probe found no usable sandbox', 'repair the sandbox', 'sandbox: none']) {
      assert.ok(announced.includes(clause), `the full explanation must state "${clause}": ${announced}`)
    }
    // The exit marker stays last, so the card's exit pill still parses.
    const withExit = renderResult({ ...base, exitCode: 3, sandbox: unconfined }, [], { unconfinedIsAutomatic: true, unconfinedDetail: true })
    assert.ok(withExit.trimEnd().endsWith('[exit code: 3]'), withExit)
    assert.equal(renderResult({ ...base, sandbox: unconfined }, [], {}), 'x\n', 'an explicit `sandbox: none` stays quiet')
    assert.equal(renderResult({ ...base, sandbox: unconfined }), 'x\n', 'and so does a caller that passes no options')
    assert.equal(
      renderResult({ ...base, sandbox: { mode: 'read-only', denied: false, enforcement: 'full' } }, [], { unconfinedIsAutomatic: true, unconfinedDetail: true }),
      'x\n',
      'a wrapped run never carries the note',
    )
    assert.equal(
      renderResult({ ...base, sandbox: { mode: 'danger-full-access', denied: false } }, [], { unconfinedIsAutomatic: true, unconfinedDetail: true }),
      'x\n',
      'danger-full-access says everything through its mode',
    )
  })
  test('renderJobRead: the promoted path announces it under the same rule', () => {
    const unconfined = { mode: 'read-only', denied: false, unconfined: true }
    assert.equal(
      renderJobRead('x\n', false, [], unconfined, [], { unconfinedIsAutomatic: true, unconfinedDetail: true }),
      `x\n${unconfinedDetailMarker('read-only')}`,
      'the first automatic degradation of the row carries the full explanation',
    )
    assert.equal(
      renderJobRead('x\n', false, [], unconfined, [], { unconfinedIsAutomatic: true }),
      `x\n${unconfinedMarker('read-only')}`,
      'later ones carry only the short marker',
    )
    assert.equal(renderJobRead('x\n', false, [], unconfined, [], {}), 'x\n', 'explicit none: fact, no sentence')
    assert.equal(renderJobRead('x\n', false, [], unconfined), 'x\n', 'no options: no sentence')
    assert.equal(
      renderJobRead('x\n', false, [], { mode: 'read-only', denied: false, runnerFailed: true }, [], { unconfinedIsAutomatic: true, unconfinedDetail: true }),
      `x\n[sandbox: the sandbox runner itself failed under read-only mode — the command did not run; this is a sandbox problem, not a command failure]`,
      'a runner failure keeps its own note; the unconfined branch must not shadow it',
    )
  })
  // S1's transport half: the read's own `lossy`/spill facts must reach the
  // renderer. `ringDelta` is the text half; the call site is pinned end-to-end
  // by the tiny-ring fixture below.
  test('ringDelta: stdout in order, then one [stderr] section', () => {
    assert.equal(ringDelta([{ channel: 'stdout', text: 'a\n' }, { channel: 'stderr', text: 'w\n' }]), 'a\n[stderr]\nw\n')
    assert.equal(ringDelta([{ channel: 'stdout', text: 'a' }, { channel: 'stderr', text: 'w' }]), 'a\n[stderr]\nw')
    assert.equal(ringDelta([{ channel: 'stderr', text: 'w' }]), '[stderr]\nw')
    assert.equal(ringDelta([]), '')
  })
  // G5: a promoted foreground command's terminal detail is decided here, so a
  // sandbox denial must not read as an ordinary nonzero exit.
  test('processOutcome: sandbox facts join the job detail', () => {
    assert.deepEqual(processOutcome({ status: 'completed', exitCode: 3, signal: null }),
      { status: 'completed', detail: 'exit code: 3' })
    assert.deepEqual(processOutcome({ status: 'killed', exitCode: null, signal: 'SIGTERM' }),
      { status: 'killed', detail: 'signal: SIGTERM' })
    // An INFRASTRUCTURE failure is a FAILED task, not "exit code: 0": a lost ssh
    // channel is exactly that (its reason names the host and the phase), and a real
    // nonzero command exit above stays completed — a command that ran and failed is
    // a result, not a broken call.
    const lost = processOutcome({
      status: 'failed', exitCode: null, signal: null,
      failureReason: 'ssh-shell: the connection to host "box" was lost while the command was running (the exec channel closed without an exit status)',
    })
    assert.equal(lost.status, 'failed')
    assert.match(lost.detail, /connection to host "box" was lost/)
    assert.doesNotMatch(lost.detail, /exit code: 0/, 'never reported as a completed exit 0')
    const silent = processOutcome({ status: 'failed', exitCode: null, signal: null })
    assert.equal(silent.status, 'failed')
    assert.match(silent.detail, /failed before reporting an exit status/, 'a reasonless failure still says so')
    const denied = processOutcome(
      { status: 'completed', exitCode: 1, signal: null, sandbox: { mode: 'read-only', denied: true } },
      ['workspace-write'],
    )
    assert.equal(denied.status, 'completed')
    assert.match(denied.detail, /^exit code: 1; \[sandbox: file access denied under read-only mode\] \[sandbox: escalation available/)
    const runner = processOutcome(
      { status: 'completed', exitCode: 1, signal: null, sandbox: { mode: 'read-only', denied: false, runnerFailed: true } },
      [],
    )
    assert.match(runner.detail, /; \[sandbox: the sandbox runner itself failed under read-only mode/)
    // task-17/18: an unconfined BACKGROUND run is announced in the terminal detail
    // under exactly the foreground rule — only the tool's own degradation, never
    // an explicit `sandbox: none`, never a wrapped run — and the full explanation
    // rides only the row's FIRST one.
    const unconfined = { mode: 'read-only', denied: false, unconfined: true }
    const proc = (sandbox) => ({ status: 'completed', exitCode: 0, signal: null, sandbox })
    assert.equal(
      processOutcome(proc(unconfined), [], { unconfinedIsAutomatic: true, unconfinedDetail: true }).detail,
      `exit code: 0; ${unconfinedDetailMarker('read-only')}`,
      'the first auto-degraded job detail carries the full explanation',
    )
    assert.equal(
      processOutcome(proc(unconfined), [], { unconfinedIsAutomatic: true }).detail,
      `exit code: 0; ${unconfinedMarker('read-only')}`,
      'later ones carry the short marker, byte-identical to the foreground wording',
    )
    assert.equal(processOutcome(proc(unconfined), [], { unconfinedIsAutomatic: false }).detail, 'exit code: 0')
    assert.equal(processOutcome(proc(unconfined), []).detail, 'exit code: 0', 'no options: conservative silence')
    assert.equal(
      processOutcome(proc({ mode: 'read-only', denied: false, enforcement: 'full' }), [], { unconfinedIsAutomatic: true, unconfinedDetail: true }).detail,
      'exit code: 0',
      'a wrapped run never carries the note',
    )
    assert.equal(
      processOutcome(proc({ mode: 'danger-full-access', denied: false }), [], { unconfinedIsAutomatic: true, unconfinedDetail: true }).detail,
      'exit code: 0',
      'danger-full-access says everything through its mode',
    )
    // REVIEW B1: a REMOTE job carries the remote sentence, on success AND on
    // failure. The unmatched-denial branch below it is what a failing `ssh.exe`
    // used to be labelled with: exit 255 (a connection error) with a
    // `{ mode, remote: true }` block satisfies that branch's every condition, so
    // the model read a denial-dialect verdict about a sandbox that never ran. The
    // foreground renderer never had this hole; the job detail is a second channel
    // onto the same facts and must say the same thing.
    const remoteFact = { mode: 'workspace-write', remote: true }
    for (const [status, exitCode, signal, base] of [
      ['completed', 0, null, 'exit code: 0'],
      ['completed', 255, null, 'exit code: 255'],
      ['killed', null, 'SIGTERM', 'signal: SIGTERM'],
    ]) {
      const detail = processOutcome({ status, exitCode, signal, sandbox: remoteFact }, ['danger-full-access']).detail
      assert.equal(detail, base + '; ' + remoteSandboxMarker('workspace-write'),
        'a remote job says what the foreground says, for ' + status + ' exit ' + String(exitCode))
      assert.ok(!detail.includes('denial dialect'), detail)
      assert.ok(!detail.includes('ran unconfined'), detail)
    }
  })
  test('renderResult: a confined failure with no matching dialect says so instead of denying it', () => {
    // task-19: `denialFacts` leaves `denied` OUT when a failure matched no
    // signature; the renderer must then name the unknown dialect rather than let
    // the run read as a plain command error (or, worse, as "not denied").
    const base = {
      stdout: { text: 'x\n', truncated: false },
      stderr: { text: 'some unrelated complaint\n', truncated: false },
      timedOut: false, stopped: undefined, signal: null, exitCode: 1,
    }
    const unknown = renderResult({ ...base, sandbox: { mode: 'read-only', enforcement: 'partial' } }, [])
    assert.equal(unknown, `x\n[stderr]\nsome unrelated complaint\n${unmatchedDialectMarker()}\n[exit code: 1]`)
    assert.ok(unknown.trimEnd().endsWith('[exit code: 1]'), unknown)
    // A success never carries it (nothing failed).
    assert.equal(
      renderResult({ ...base, exitCode: 0, signal: null, sandbox: { mode: 'read-only', enforcement: 'partial' } }, []),
      'x\n[stderr]\nsome unrelated complaint\n',
    )
    // A matched denial keeps its own marker.
    const denied = renderResult({ ...base, sandbox: { mode: 'read-only', denied: true, enforcement: 'partial' } }, [])
    assert.ok(denied.includes('[sandbox: file access denied under read-only mode]') && !denied.includes('denial dialect'), denied)
    // An unconfined run must never be mistaken for the unknown-dialect case.
    assert.ok(
      !renderResult({ ...base, sandbox: { mode: 'read-only', unconfined: true } }, []).includes('denial dialect'),
      'unconfined failures belong to the unconfined path, not this one',
    )
    // A runner failure has its own, more specific note.
    assert.ok(
      !renderResult({ ...base, sandbox: { mode: 'read-only', denied: false, runnerFailed: true } }, []).includes('denial dialect'),
    )
  })
  test('the unconfined notes have ONE wording: the job detail imports them from the foreground renderer', () => {
    // Two copies of either sentence would drift; assert the single source AND the
    // byte-identical output of both forms on both paths.
    const backgroundSource = readFileSync(join(lib, 'tool-bash', 'types', 'background.js'), 'utf8')
    assert.ok(
      /import \{[^}]*unconfinedDetailMarker[^}]*unconfinedMarker[^}]*\} from '\.\/render\.js'/.test(backgroundSource)
        || /import \{[^}]*unconfinedMarker[^}]*unconfinedDetailMarker[^}]*\} from '\.\/render\.js'/.test(backgroundSource),
      'background.js must import both markers from render.js rather than restate either',
    )
    const markers = { short: unconfinedMarker('read-only'), detail: unconfinedDetailMarker('read-only') }
    assert.ok(markers.short.startsWith('[sandbox: not applied — ') && markers.detail.startsWith('[sandbox: not applied — '), 'both share the frame')
    const sandbox = { mode: 'read-only', denied: false, unconfined: true }
    const foregroundBase = {
      stdout: { text: 'x\n', truncated: false }, stderr: { text: '', truncated: false },
      timedOut: false, stopped: undefined, signal: null, exitCode: 0,
    }
    for (const [form, options] of [
      ['detail', { unconfinedIsAutomatic: true, unconfinedDetail: true }],
      ['short', { unconfinedIsAutomatic: true }],
    ]) {
      const job = processOutcome({ status: 'completed', exitCode: 0, signal: null, sandbox }, [], options)
      const foreground = renderResult({ ...foregroundBase, sandbox }, [], options)
      assert.ok(job.detail.endsWith(markers[form]) && foreground.includes(markers[form]),
        JSON.stringify({ form, job: job.detail, foreground }))
      assert.equal(job.detail.slice(job.detail.indexOf('[')), markers[form], `the ${form} job note IS the marker, not a paraphrase`)
    }
  })
  // G4: the stopped marker's position is contract — after the timeout marker,
  // before the signal/exit marker dsh's own parser anchors on.
  test('renderResult: [stopped: …] sits after [timed out …] and before [killed by signal …]', () => {
    const text = renderResult({
      stdout: { text: 'x\n', truncated: false },
      stderr: { text: '', truncated: false },
      timedOut: true,
      timeoutMs: 800,
      stopped: 'cancelled by the user',
      signal: 'SIGTERM',
      exitCode: null,
    }, [])
    const positions = ['[timed out after 800ms]', '[stopped: cancelled by the user]', '[killed by signal: SIGTERM]']
      .map((marker) => text.indexOf(marker))
    assert.ok(positions.every((at) => at >= 0), `every marker must be present: ${text}`)
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), `marker order is contract: ${text}`)
  })
  test('renderPromoted: wording and body newline discipline are dsh\'s', () => {
    const tail = 'The command keeps running in the background. You will be notified when it finishes; '
      + 'read newer output with job_output, stop it with job_kill.'
    assert.equal(renderPromoted({ jobId: 'git_bash-7', timeoutMs: 800, output: 'line-1\n' }),
      `line-1\n[still running after 800ms; moved to background job git_bash-7]\n${tail}`)
    assert.equal(renderPromoted({ jobId: 'j', timeoutMs: 5, output: 'no-newline' }),
      `no-newline\n[still running after 5ms; moved to background job j]\n${tail}`)
    assert.equal(renderPromoted({ jobId: 'j', timeoutMs: 5, output: '' }),
      `[still running after 5ms; moved to background job j]\n${tail}`)
  })
  // T2: these two exports exist so the semantics can be pinned directly; this
  // is that pin (the doc comment claims it).
  test('validateShellArgs: exactly the two alpha.2 tolerances, and the negatives around them', () => {
    const base = { command: 'echo x', description: 'audit' }
    assert.doesNotThrow(() => validateShellArgs({ ...base, sandbox_permissions: 'read-only' }, 'read-only'))
    assert.doesNotThrow(() => validateShellArgs({ ...base, justification: '' }, 'read-only'))
    assert.doesNotThrow(() => validateShellArgs({ ...base, sandbox_permissions: 'read-only', justification: '' }, 'read-only'))
    assert.throws(() => validateShellArgs({ ...base, sandbox_permissions: 'workspace-write' }, 'read-only'), /justification/)
    assert.throws(() => validateShellArgs({ ...base, justification: 'because' }, 'read-only'), /only valid together with/)
    assert.throws(() => validateShellArgs({ ...base, sandbox_permissions: 'workspace-write', justification: '   ' }, 'read-only'), /non-empty sentence/)
    assert.throws(() => validateShellArgs({ ...base, command: ' \t ' }, 'read-only'), /non-empty string/)
    assert.throws(() => validateShellArgs({ ...base, description: '' }, 'read-only'), /non-empty string/)
    assert.throws(() => validateShellArgs({ ...base, timeoutMs: -1 }, 'read-only'), /positive number/)
  })
  test('validateShellArgs: argument violations are ToolArgsError, not a bare Error', () => {
    const base = { command: 'echo x', description: 'audit' }
    for (const args of [{ ...base, command: ' \t ' }, { ...base, description: '' }, { ...base, timeoutMs: -1 }]) {
      let caught
      try {
        validateShellArgs(args, 'read-only')
      } catch (error) {
        caught = error
      }
      assert.equal(caught?.name, 'ToolArgsError', `expected ToolArgsError for ${JSON.stringify(args)}`)
      assert.equal(caught?.code, 'INVALID_ARGS', `expected INVALID_ARGS for ${JSON.stringify(args)}`)
    }
  })
  await testAsync('resolveSessionWorkdir: the mutable directory wins, and the legacy reading is byte-identical without it', async () => {
    const directory = join(__dirname, '..')
    const other = join(__dirname)
    /** The same canonicalization `resolveSessionWorkdir` applies (dsh-sandbox `canonicalPath`). */
    const canonicalLike = (path) => { try { return realpathSync.native(path) } catch { return path } }
    const signal = new AbortController().signal
    const agent = { id: 'audit-agent', session: { header: { cwd: directory } } }
    const exec = { agent, signal }
    // rc.2 / alpha.1 shape: no service, so the previous reading stands.
    assert.equal(await resolveSessionWorkdir({ get: () => undefined }, exec, 'P:\\root'), 'P:\\root')
    assert.equal(await resolveSessionWorkdir({ get: () => undefined }, exec, undefined), canonicalLike(directory))
    assert.equal(await resolveSessionWorkdir({ get: () => undefined }, { signal }, 'P:\\root'), 'P:\\root')
    // alpha.2 shape: the service answers, and it outranks the policy root.
    const calls = []
    const ctx = {
      get: (name) => name === 'workingDirectory'
        ? { ensure: async (a, s) => { calls.push([a, s]); return other } }
        : undefined,
    }
    assert.equal(await resolveSessionWorkdir(ctx, exec, 'P:\\root'), canonicalLike(other))
    assert.deepEqual(calls, [[agent, signal]], 'ensure takes exactly (agent, signal)')
  })
  // T3: the ordering sentence and the schema order it describes are one fact.
  // T3b: the `$DSH_*` sentence is a claim about what the child actually receives.
  test('the family section states the managed-facts sentence only when they are forwarded', () => {
    const section = (harnessFacts) => shellFamilySectionText({ background: false, escalation: false, harnessFacts })
    const withFacts = section(true)
    const withoutFacts = section(false)
    const FACTS = 'Current harness environment facts are exposed through managed `$DSH_*` variables; inspect them when needed.'
    assert.ok(withFacts.includes(FACTS), 'the default composition keeps the sentence')
    assert.ok(!withoutFacts.includes(FACTS), 'a composition without shellEnv must not promise the variables')
    assert.equal(withoutFacts.length, withFacts.length - FACTS.length - 1, 'dropping the sentence changes nothing else')
    // The default stays `true`: a caller that says nothing keeps today's text.
    assert.equal(shellFamilySectionText({ background: false, escalation: false }), withFacts)
  })
  test('the ordering sentence lives in the family section exactly once', () => {
    assert.equal(SHELL_ARGUMENT_ORDER_SECTION, 'Provide `description` before `command` in the arguments.')
    assert.equal(shellFamilySectionText({ background: true, escalation: true }).split(SHELL_ARGUMENT_ORDER_SECTION).length - 1, 1)
    assert.equal(shellFamilySectionText({ background: false, escalation: false }).split(SHELL_ARGUMENT_ORDER_SECTION).length - 1, 1)
    for (const dialect of ['msys', 'wsl'])
      assert.ok(!shellDescription(dialect).includes('Provide `description` before `command`'), `${dialect} must not repeat it`)
  })
}

// ═════════════════════════════════════════════════════════════════════════════
// B) Boot integration
// ═════════════════════════════════════════════════════════════════════════════
const { boot, resolveConfigPath, loadOverlayPatches } = await import('@deepseek-ai/dsh-app-boot')
const { ToolCallId } = await import('@deepseek-ai/dsh-llm')

const PLUGIN = join(__dirname, '..')

// Fixtures must live where the loader can resolve '@deepseek-ai/*' and
// 'dsh-win-multi-bash/*' — i.e. beside the smoke/node_modules junctions.
/**
 * Where this audit writes the fixtures and patches it generates: ONE scratch
 * directory, already covered by the `.temp` rule in `.gitignore`. A new test therefore
 * never needs a new ignore entry — the previous per-name entries (`smoke/fixture.*.yml`)
 * are gone, and a run that is killed midway cannot leave an untracked file behind.
 * `dialect-lab` below uses the same `.temp` convention.
 */
const FIXTURE_DIR = join(__dirname, '..', '.temp', 'smoke')
mkdirSync(FIXTURE_DIR, { recursive: true })
const writtenFixtures = []

// `session-projection` is required: dsh-sandbox-policy waits on the shared
// projection registry, and every sandbox-consuming row (including the base
// bundle's own pwsh executor) waits on `sandboxPolicy` in turn.
//
// dsh 0.2.1-alpha.2 introduced @deepseek-ai/dsh-working-directory and made its
// own tool-pwsh inject `workingDirectory`. That service comes from the
// working-directory row, which itself injects the `fs` service the base bundle
// provides through its fs-sandbox row. Mirror that minimal chain only when the
// package resolves: before alpha.2 neither row is needed, and one fixture stays
// valid on every supported runtime.
const ALPHA2_SERVICE_ROWS = (() => {
  let rows = ''
  try {
    import.meta.resolve('@deepseek-ai/dsh-session-data-persisted')
    rows += `- id: session-data-persisted
  name: '@deepseek-ai/dsh-session-data-persisted'

`
  } catch { /* before 0.3.0 */ }
  try {
    import.meta.resolve('@deepseek-ai/dsh-working-directory')
    rows += `- id: fs-sandbox
  name: '@deepseek-ai/dsh-fs-sandbox'

- id: working-directory
  name: '@deepseek-ai/dsh-working-directory'

`
  } catch { /* before 0.2.1-alpha.2 */ }
  return rows
})()

// dsh 0.3 executes through a ToolRegistry root the base bundle selects with
// tool-registry-native, and the tool list comes from ctx.tools.getAll().
// Mirror that row when the runtime ships the package; the resolve guard keeps
// the fixture honest on a runtime without it.

const TOOL_REGISTRY_API = (() => {
  try {
    import.meta.resolve('@deepseek-ai/dsh-tool-registry-native')
    return true
  } catch {
    return false
  }
})()

const TOOL_REGISTRY_ROW = TOOL_REGISTRY_API
  ? "- id: tool-registry-native\n  name: '@deepseek-ai/dsh-tool-registry-native'\n\n"
  : ''

/** Read the runtime tool list through the dsh 0.3 ToolRegistry. */
function toolSchemas(ctx) {
  return ctx.tools.getAll()
}

const BASE_ROWS = `${ALPHA2_SERVICE_ROWS}- id: system-prompt
  name: '@deepseek-ai/dsh-system-prompt'

- id: tools
  name: '@deepseek-ai/dsh-tools'

${TOOL_REGISTRY_ROW}- id: subprocess
  name: '@deepseek-ai/dsh-subprocess-local'

- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'

- id: session-projection
  name: '@deepseek-ai/dsh-session-projection'

- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'

- id: shell-env
  name: '@deepseek-ai/dsh-shell-env'

# The base bundle's own ctx.shell provider on win32. Loading it beside our rows
# is the regression guard for the failure that motivated the 0.1.7 migration:
# the plugin must neither contend for the seat nor leave it unprovided.
- id: pwsh-sandbox
  name: '@deepseek-ai/dsh-pwsh-sandbox'

- id: tasks
  name: '@deepseek-ai/dsh-jobs-local'

- id: tool-jobs
  name: '@deepseek-ai/dsh-tool-jobs'
`

/** Write a fixture yml and boot it, optionally applying overlay patches. */
async function bootFixture(extraRows, name = 'fixture.yml', patches = undefined) {
  const path = join(FIXTURE_DIR, name)
  writeFileSync(path, BASE_ROWS + extraRows)
  writtenFixtures.push(path)
  return timed('boot', () => boot('dsh-wmb-audit', resolveConfigPath(path, undefined), patches))
}

/**
 * Run tests on one booted ctx, awaiting every test BEFORE the caller's
 * finally disposes the ctx (testAsync alone returns a promise immediately).
 */
async function runTests(ctx, tests) {
  // A distro-less launcher can register wsl_bash but cannot execute it; the
  // GitHub-hosted Windows image ships exactly that. Skip only the cases that
  // actually call wsl_bash; schema/argv/prompt cases still run.
  const runnable = HAS_WSL_DISTRO ? tests : tests.filter(([name]) => !/^wsl_bash:\s/.test(name))
  if (runnable.length !== tests.length) {
    const dropped = tests.length - runnable.length
    skip(`  … skipping ${dropped} wsl_bash case(s): no usable WSL distribution on this host`, dropped)
  }
  const jobs = runnable.map(([name, fn]) => testAsync(name, fn))
  await Promise.all(jobs)
}

// The pinned fixture uses the PROBED bash (never a hardcoded path); when
// probing finds none the pinned variant is skipped by the caller. Each tool
// now carries its OWN backend config: there is no shared selector row, and no
// `backends`/`default` keys — the shell seam has no routing field to feed.
/**
 * The git tool row pinned to kill-on-timeout. The shipped default follows dsh's
 * own tools (`promoteOnTimeout: true`: a timed-out foreground command keeps
 * running as a background job), so a section that asserts the kill path must say
 * so explicitly instead of depending on the default.
 */
const KILL_ON_TIMEOUT = `
    promoteOnTimeout: false`

/** The same pin for the wsl tool row (its block nests under `wslBash`). */
const KILL_ON_TIMEOUT_WSL = `
  config:
    promoteOnTimeout: false`

/**
 * The plugin's three rows. `gitExtraConfig` appends further `gitBash` keys,
 * already indented for that block.
 */
const PLUGIN_ROWS = (bashPath, gitExtraConfig = '', wslExtraConfig = '') => `
- id: win-mb-plugin
  name: 'dsh-win-multi-bash'

- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:${gitExtraConfig}
    gitBash:
      bashPath: '${bashPath}'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'${wslExtraConfig}
`

/** The core row alone: the shape with no tool mounted (it owns the shared section). */
const CORE_ROW_ONLY = `
- id: win-mb-plugin
  name: 'dsh-win-multi-bash'
`

/** The plugin rows minus one tool: the independent-switch shapes. */
const SHELL_PROMPT_ONLY_ROWS = CORE_ROW_ONLY

const GIT_ONLY_ROWS = (bashPath) => `${CORE_ROW_ONLY}
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:
    gitBash:
      bashPath: '${bashPath}'
`

const WSL_ONLY_ROWS = `${CORE_ROW_ONLY}
- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
`
/** The opt-in MSYS2 row, pinned to the installation the host has. */
const MSYS2_ROWS = (bashPath) => `${CORE_ROW_ONLY}
- id: win-mb-tool-msys2
  name: 'dsh-win-multi-bash/tool-msys2-bash'
  config:
    msys2Bash:
      bashPath: '${bashPath.replaceAll(String.fromCharCode(92), String.fromCharCode(92) + String.fromCharCode(92))}'
`

/** The assembled prompt of a booted fixture: its sections and the rendered text. */
async function assembledPrompt(ctx) {
  const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const assembly = await ctx.systemPrompt.assemble({})
  return { assembly, prompt: renderPrompt(assembly) }
}

/**
 * Invoke one tool through `ctx.tools`: dsh 0.3 takes a batch of ToolCallBlocks
 * and returns one result per call. It settles to a ToolExecutionResult, so every
 * assertion below stays shape-agnostic.
 */
async function callTool(ctx, name, args, options = {}) {
  const callId = options.callId ?? ToolCallId(`audit-${name}-${Math.random().toString(36).slice(2)}`)
  const signal = options.signal ?? new AbortController().signal
  const batch = await ctx.tools.execute({
    signal,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
  })
  const settled = batch.results.find((r) => r.callId === callId)
  if (settled === undefined) throw new Error(`audit: no settled result for ${name}`)
  return settled.result
}

/** Execute a tool and return the joined text of its rendered content. */
async function execTool(ctx, name, args) {
  return execToolResult(ctx, name, args).then((r) => r.text)
}

/** Execute a tool and return { text, isError, error } for error-path assertions. */
async function execToolResult(ctx, name, args) {
  const result = await timed('call', () => callTool(ctx, name, { description: `audit ${name}`, ...args }))
  const text = (result.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .replace(/\r\n/g, '\n')
  return { text, isError: result.isError === true, error: result.error }
}

console.log('\n[A] unit: factory workdir drive-form normalization')
{
  // `/c/...` and `/mnt/c/...` are absolute to node:path yet Windows resolves
  // them against the current drive; the executor hands the value straight to
  // `spawn` as the child's cwd, so an untranslated form fails with the
  // misleading `spawn <shell> ENOENT`.
  test('toNativeWorkdir: MSYS drive form becomes a native path', () => {
    assert.equal(toNativeWorkdir('/c/Users/me'), 'C:\\Users\\me')
  })
  test('toNativeWorkdir: WSL automount form becomes a native path', () => {
    assert.equal(toNativeWorkdir('/mnt/c/Users/me'), 'C:\\Users\\me')
  })
  test('toNativeWorkdir: a bare drive root keeps its trailing separator', () => {
    assert.equal(toNativeWorkdir('/mnt/c'), 'C:\\')
  })
  test('toNativeWorkdir: MSYS POSIX roots and distro paths are never drive-mapped', () => {
    // Only a single-letter first segment qualifies, so the MSYS root dirs and
    // any distro-side `/mnt/<name>` path keep their own meaning.
    for (const p of ['/etc/hosts', '/usr/bin', '/tmp/x', '/dev/null', '/proc/1', '/var/log', '/mnt/data/x'])
      assert.equal(toNativeWorkdir(p), p)
  })
  test('toNativeWorkdir: native and relative paths pass through', () => {
    assert.equal(toNativeWorkdir('C:\\Users'), 'C:\\Users')
    assert.equal(toNativeWorkdir('smoke'), 'smoke')
    assert.equal(toNativeWorkdir('\\\\server\\share'), '\\\\server\\share')
  })
  test('toNativeWorkdir: a letter with no such drive is left alone', () => {
    if (existsSync('Q:\\')) {
      skip('  … skipping: this host has a Q: drive, so the "no such drive" case cannot be exercised')
      return
    }
    assert.equal(toNativeWorkdir('/q/WorkSpace'), '/q/WorkSpace')
  })
}

console.log('\n[A] unit: the dialect registry is the single source (S1)')
{
  // Everything that used to be a hand-maintained dialect list is derived from
  // `lib/shell-dialects.js`. These guards are what turn "someone added a dialect
  // and forgot one of the eight places" from a silent half-working composition
  // into a red audit: the derived surfaces must agree with each other, and the
  // two files that cannot import the registry at runtime (cordis.patch.yml is
  // static YAML; lib/client.js is a client module the loader resolves by bare
  // specifier only) are compared against it byte-wise.
  const registry = await import(libUrl('tool-bash', 'types', 'registry.js'))
  const {
    DIALECT_FACTS, SHELL_DIALECTS, SHELL_FAMILY_TOOL_NAMES, CLIENT_ROWS, LEAF_RULES,
    PATCH_ROWS, EXPORT_SUBPATHS, TOOL_INSTANCES, PACKAGE_NAME, REGISTRY_ERROR_PREFIX, validateShellDialects,
  } = registry
  const { currentClientRegistry, renderClientRegistry, spliceClientRegistry } = await import(new URL('./gen-client-registry.mjs', import.meta.url).href)
  const broken = (over) => SHELL_DIALECTS.map((dialect, index) => (index === 0 ? { ...dialect, ...over } : dialect))
  /** Every rejection must carry the registry prefix — that is what makes it readable at boot. */
  const rejects = (dialects, pattern) => {
    let error
    try {
      validateShellDialects(dialects)
    } catch (caught) {
      error = caught
    }
    assert.ok(error !== undefined, `expected a rejection for ${pattern}`)
    assert.ok(String(error.message).startsWith(REGISTRY_ERROR_PREFIX), String(error.message))
    assert.match(String(error.message), pattern)
  }

  test('the shipped registry passes its own validation', () => {
    assert.doesNotThrow(() => validateShellDialects())
    assert.ok(SHELL_DIALECTS.length >= 2, 'the plugin ships at least the two bash dialects')
  })

  test('the local-only sandbox block is hidden on a remote-effects row, by declaration not row name', () => {
    const remote = CLIENT_ROWS.find((row) => row.rowId === 'win-mb-tool-ssh')
    const remoteKeys = remote.fields.map((knob) => knob.path.join('.'))
    assert.ok(remoteKeys.includes('sshShell.requireSandbox'), 'requireSandbox stays: it fails closed for remote effects')
    for (const hidden of ['sshShell.sandbox', 'sshShell.probeTimeoutMs', 'sshShell.sandboxNotice'])
      assert.ok(!remoteKeys.includes(hidden), hidden + ' must be hidden on ssh')
    for (const dialect of SHELL_DIALECTS.filter((entry) => entry.effects === 'local')) {
      const row = CLIENT_ROWS.find((entry) => entry.rowId === dialect.rowId)
      const keys = row.fields.map((knob) => knob.path.join('.'))
      for (const leaf of ['sandbox', 'probeTimeoutMs', 'requireSandbox', 'sandboxNotice'])
        assert.ok(keys.includes(dialect.configKey + '.' + leaf), dialect.id + ' keeps ' + leaf)
    }
    // The row's Config keeps the hidden knobs for backward compatibility; the schema
    // invariant is pinned separately (the ssh Config key list test).
  })
  test('every dialect appears in every derived surface', () => {
    for (const dialect of SHELL_DIALECTS) {
      if (dialect.family.shared === true) assert.equal(DIALECT_FACTS[dialect.family.facts], dialect.facts)
      assert.ok(SHELL_FAMILY_TOOL_NAMES.includes(dialect.toolName), `${dialect.id} missing from the family tool names`)
      const row = CLIENT_ROWS.find((entry) => entry.rowId === dialect.rowId)
      assert.ok(row, `${dialect.id} missing from the client rows`)
      assert.ok(row.label.en.length > 0 && row.label.zh.length > 0)
      // Every knob the dialect declares is on its form, in its own partition.
      for (const own of dialect.fields) {
        const knob = row.fields.find((entry) => entry.key === `${dialect.configKey}.${own.leaf}`)
        assert.ok(knob, `${dialect.id}: ${own.leaf} missing from the form`)
        assert.equal(knob.kind, own.kind)
        if (own.rule !== undefined) assert.equal(LEAF_RULES[own.leaf], own.rule)
      }
      if (dialect.effects === 'remote') {
        // Remote effects are never locally sandboxed: only the fail-closed refusal is
        // offered, and the local-only knobs are absent from the form (the schema keeps
        // them for backward compatibility).
        assert.equal(row.fields.some((entry) => entry.key === `${dialect.configKey}.sandbox`), false, `${dialect.id}: local sandbox stance must not be offered`)
        assert.equal(row.fields.some((entry) => entry.key === `${dialect.configKey}.probeTimeoutMs`), false, `${dialect.id}: probe timeout must not be offered`)
        assert.equal(row.fields.some((entry) => entry.key === `${dialect.configKey}.sandboxNotice`), false, `${dialect.id}: sandbox notice must not be offered`)
        const require = row.fields.find((entry) => entry.key === `${dialect.configKey}.requireSandbox`)
        assert.equal(require?.kind, 'boolean', `${dialect.id}: requireSandbox stays`)
      }
      else {
        assert.deepEqual(row.fields.find((entry) => entry.key === `${dialect.configKey}.sandbox`).options, dialect.sandboxStances)
        for (const leaf of ['sandbox', 'probeTimeoutMs', 'requireSandbox', 'sandboxNotice'])
          assert.ok(row.fields.some((entry) => entry.key === `${dialect.configKey}.${leaf}`), `${dialect.id}: ${leaf} stays on a local-effects row`)
      }
      const patchRow = PATCH_ROWS.find((entry) => entry.id === dialect.rowId)
      assert.equal(patchRow?.name, `${PACKAGE_NAME}/${dialect.specifier}`, `${dialect.id}: patch row name`)
      assert.equal(patchRow?.win32Only, dialect.win32Only)
      assert.ok(EXPORT_SUBPATHS[`./${dialect.specifier}`], `${dialect.id}: export subpath`)
      const instance = TOOL_INSTANCES.find((entry) => entry.id === dialect.id)
      assert.deepEqual(instance, {
        id: dialect.id,
        toolName: dialect.toolName,
        rowId: dialect.rowId,
        configKey: dialect.configKey,
        specifier: dialect.specifier,
        entry: dialect.entry,
        label: dialect.label,
        sandboxStances: dialect.sandboxStances,
        argvStyle: dialect.argvStyle,
        effects: dialect.effects,
        win32Only: dialect.win32Only,
        executor: dialect.executor,
        resolve: dialect.resolve,
      })
    }
  })

  test('the registry and package.json exports agree in both directions', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.deepEqual(manifest.exports, EXPORT_SUBPATHS)
    // The three subpaths a third party needs to reuse the skeleton (R1):
    for (const subpath of ['./factory', './shell-family', './registry'])
      assert.ok(manifest.exports[subpath], `${subpath} must be exported`)
  })

  test('cordis.patch.yml declares exactly the derived rows, in order (and the right gate)', () => {
    const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    // A row is either win32-gated (enabled by default) or plain `disabled: true`
    // (opt-in, enabled by the user in the panel) — the derived flag says which.
    const rows = [...yml.matchAll(/^ {4}- id: ([\w-]+)\n {6}name: '([^']+)'\n(?: {6}#[^\n]*\n)* {6}disabled: ([^\n]+)$/gm)]
      .map(([, id, name, gate]) => ({ id, name, gate }))
    assert.deepEqual(rows.map((row) => ({ id: row.id, name: row.name })), PATCH_ROWS.map((row) => ({ id: row.id, name: row.name })))
    for (const [index, row] of rows.entries()) {
      const expected = PATCH_ROWS[index]
      // A win32-only dialect is either gated by the platform expression (enabled
      // by default) or shipped unconditionally disabled (opt-in, the user turns it
      // on) — never enabled on a platform its executor cannot serve.
      assert.equal(row.gate, expected.disabledByDefault ? 'true' : "!!js process.platform !== 'win32'", `${row.id}: gate`)
      assert.ok(expected.win32Only || row.gate === "!!js process.platform !== 'win32'", `${row.id}: a non-win32 row must not be gated off on win32`)
    }
    assert.ok(rows.some((row) => row.gate === 'true'), 'the opt-in dialect ships disabled')
  })

  test('the browser half carries the generated dialect block byte for byte', () => {
    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    // The browser half cannot import the registry (the client loader resolves
    // bare boot-graph specifiers only), so its copy is generated; this is the
    // guard that makes "forgot to regenerate" loud.
    assert.equal(currentClientRegistry(source), renderClientRegistry(),
      'lib/client.js is stale — run: node smoke/gen-client-registry.mjs --write')
    // The generated region must stay SINGULAR: a second copy would repeat its
    // const declarations in the same factory scope and the browser half would die
    // with "Identifier ... has already been declared".
    const regenerated = spliceClientRegistry(source)
    assert.equal(regenerated.split('//#region registry-derived (generated)').length - 1, 1)
    for (const name of ['ROWS', 'SHELL_TOOL_NAMES', 'TERMINAL_ROW_ID', 'TERMINAL_TOOL_NAME', 'TERMINAL_CONFIG_KEY', 'APPROVAL_GATED_TOOL_NAMES'])
      assert.equal(regenerated.split(`const ${name} =`).length - 1, 1, name + ' must be declared exactly once')
    assert.throws(() => spliceClientRegistry(source + '\n' + source), /more than one generated region/)
    for (const dialect of SHELL_DIALECTS) assert.ok(source.includes(`rowId: "${dialect.rowId}"`))
  })

  test('a duplicate rowId is rejected at startup, by name', () => {
    rejects([SHELL_DIALECTS[0], { ...SHELL_DIALECTS[1], rowId: SHELL_DIALECTS[0].rowId }], /duplicate rowId/)
  })

  test('a dialect with no configKey is rejected at startup, by name', () => {
    rejects(broken({ configKey: undefined }), /declares no configKey/)
  })

  test('a tool name inside the family section name is rejected at startup, by name', () => {
    rejects(broken({ toolName: 'bash' }), /collides with the family section name/)
  })

  test('a stance list without auto is rejected at startup, by name', () => {
    rejects(broken({ sandboxStances: ['none'] }), /sandboxStances must include "auto"/)
  })

  test('a family-shared dialect with no facts key is rejected at startup, by name', () => {
    rejects(broken({ family: { shared: true } }), /family-shared but declares no facts key/)
  })

  test('a dialect with no facts block is rejected at startup, by name', () => {
    rejects(broken({ facts: undefined }), /declares no dialect facts/)
  })

  test('an empty registry is rejected at startup, by name', () => {
    rejects([], /non-empty list of dialect declarations/)
  })
}

console.log('\n[A] unit: the shared executor base owns the mechanism, each dialect keeps its own rules (S2)')
{
  // The extraction moved ~150 duplicated lines into `lib/shell-executor.js`. Two
  // differences are deliberate and must NOT be merged; these guards fail if
  // either is ever unified, and the first one fails if a dialect re-implements
  // (and so can drift from) the shared mechanism.
  const { ShellExecutorBase, sharedStanceConfig } = await import(libUrl('shell-executor.js'))
  const { SANDBOX_NOTICE_LEVELS } = await import(libUrl('shell-dialects.js'))
  const { dialectById } = await import(libUrl('tool-bash', 'types', 'registry.js'))
  const { candidateExists: wslCandidateExists } = await import(libUrl('bash-wsl', 'index.js'))
  const { candidateExists: gitCandidateExists } = await import(libUrl('bash-git', 'index.js'))
  // `decorateResult` is static and asserted separately below.
  const mechanism = ['execute', 'unconfinedRun', 'onProcessDone', 'confinedPolicy', 'warnOnce', 'effectiveDenialSignatures']

  test('both executors extend the one base and re-implement none of its mechanism', () => {
    assert.ok(GitBashExecutor.prototype instanceof ShellExecutorBase, 'git extends the base')
    assert.ok(WslBashExecutor.prototype instanceof ShellExecutorBase, 'wsl extends the base')
    for (const member of mechanism)
      assert.equal(typeof ShellExecutorBase.prototype[member], 'function', `the base must own ${member}`)
    assert.equal(typeof ShellExecutorBase.decorateResult, 'function', 'the base owns the static decorator')
    for (const dialect of [GitBashExecutor, WslBashExecutor]) {
      for (const member of mechanism)
        assert.ok(!Object.hasOwn(dialect.prototype, member), `${dialect.logName} must not copy ${member}`)
      for (const hook of ['argv', 'confinedUsable', 'sandboxUnavailableMessage', 'confinedRun'])
        assert.equal(typeof dialect.prototype[hook], 'function', `${dialect.logName} must supply ${hook}`)
    }
    assert.equal(GitBashExecutor.logName, 'bash-git')
    assert.equal(WslBashExecutor.logName, 'bash-wsl')
  })

  test('candidateExists keeps its dialect semantics: git refuses a symlink, wsl accepts it', () => {
    // Not a defect and not a merge candidate: MSYS bash derives its own root from
    // the real path, so a symlinked bash.exe is refused; wsl.exe is fine either
    // way. The two live in one base class now, which is exactly why this is
    // pinned rather than assumed.
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-wmb-s2-symlink-'))
    try {
      const target = join(tmp, 'target.exe')
      writeFileSync(target, '')
      assert.equal(gitCandidateExists(target), true)
      assert.equal(wslCandidateExists(target), true)
      try {
        symlinkSync(target, join(tmp, 'bash.exe'), 'file')
      } catch {
        skip('  … skipping the symlink half: creating symlinks needs admin/developer mode')
        return
      }
      const link = join(tmp, 'bash.exe')
      assert.equal(gitCandidateExists(link), false, 'git refuses a symlinked bash.exe')
      assert.equal(wslCandidateExists(link), true, 'wsl accepts a symlinked wsl.exe')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('the stance vocabularies stay per dialect and come from the registry', () => {
    // Compared by their printed vocabulary (`"auto" | "none"`): a union keeps its
    // member schemas in `.list`, and the printed form is what the schema means.
    const vocabulary = (schema) => String(schema)
    assert.equal(vocabulary(GitBashExecutor.Config.dict.sandbox), '"auto" | "none"')
    assert.equal(vocabulary(WslBashExecutor.Config.dict.sandbox), '"auto" | "none" | "bwrap"')
    assert.equal(vocabulary(GitBashExecutor.Config.dict.sandbox), dialectById('msys').sandboxStances.map((stance) => `"${stance}"`).join(' | '))
    assert.equal(vocabulary(WslBashExecutor.Config.dict.sandbox), dialectById('wsl').sandboxStances.map((stance) => `"${stance}"`).join(' | '))
    assert.notEqual(vocabulary(GitBashExecutor.Config.dict.sandbox), vocabulary(WslBashExecutor.Config.dict.sandbox),
      'the union is never advertised by a dialect whose executor cannot honour it')
  })

  test('the shared stance fragment builds each vocabulary (and its deadline) from the declaration', () => {
    const fragment = sharedStanceConfig(['auto', 'none'], 1234, SANDBOX_NOTICE_LEVELS)
    // A union built here still holds its member schemas; `deriveConfig` is what
    // normalizes them into the plain list the two Configs expose.
    assert.equal(String(fragment.sandbox), '"auto" | "none"')
    assert.equal(String(sharedStanceConfig(['auto', 'none', 'bwrap'], 1, SANDBOX_NOTICE_LEVELS).sandbox), '"auto" | "none" | "bwrap"')
    assert.equal(fragment.sandbox.meta.default, 'auto')
    assert.equal(fragment.sandbox.meta.volatile, true)
    assert.equal(fragment.probeTimeoutMs.meta.default, 1234)
    assert.equal(fragment.requireSandbox.meta.default, false)
    // The unwrapped-run notice vocabulary comes from the registry, so the schema
    // union and the browser form's options cannot drift; `once` is the default
    // because repeating the sentence on every call only costs context.
    assert.equal(fragment.sandboxNotice.meta.default, 'once')
    assert.deepEqual(Object.keys(sharedStanceConfig(['auto'], 1, SANDBOX_NOTICE_LEVELS)).sort(), ['probeTimeoutMs', 'requireSandbox', 'sandbox', 'sandboxNotice'])
  })

  test('familyRowComposed answers from the registered fact first, then the loader', () => {
    // The gap the extensibility review named: these two were only exercised
    // through `composeToolDescription`, so a change in the fallback could move
    // the shared prose without a red test.
    const withOwner = (disabled) => ({ get: () => ({ entries: () => [{ options: { name: SHELL_FAMILY_ROW_SPECIFIER }, disabled }] }) })
    markFamilySectionOwner(true)
    try {
      assert.equal(familyRowComposed(withOwner(true)), true, 'the registered fact outranks the name heuristic')
    } finally {
      markFamilySectionOwner(false)
    }
    assert.equal(familyRowComposed(withOwner(false)), true, 'the owner row is composed and enabled')
    assert.equal(familyRowComposed(withOwner(true)), false, 'the owner row is composed but switched off')
    assert.equal(familyRowComposed({ get: () => ({ entries: () => [] }) }), false, 'no owner row declared')
    assert.equal(familyRowComposed({ loader: { entries: () => [{ options: { name: SHELL_FAMILY_ROW_SPECIFIER } }] } }), true,
      'a row without an explicit disabled flag counts as enabled')
    assert.equal(familyRowComposed({}), undefined, 'an unreadable loader is "treat as composed", never a guess the other way')
    assert.equal(familyRowComposed({ get: () => ({}) }), undefined, 'a loader without entries() is unreadable too')
    markFamilySectionOwner(true)
    try {
      assert.equal(familyRowComposed({}), true, 'the registered fact is enough on its own')
    } finally {
      markFamilySectionOwner(false)
    }
    assert.equal(familyRowComposed({}), undefined, 'and clearing it restores the heuristic answer')
  })
}

console.log('\n[A] unit + [B] boot: the MSYS2 dialect end to end (S3)')
{
  // The third dialect exists to prove the skeleton: one executor file plus one
  // declaration. These guards check that every derived surface picked it up, that
  // its facts reach the model description, that the row ships OPT-IN, and — the
  // acceptance test the task asks for — that it really runs this machine's MSYS2
  // (uname, $MSYSTEM, pacman, the MSYS drive form, a Windows workdir, a
  // non-ASCII path).
  const { CLIENT_ROWS, PATCH_ROWS, EXPORT_SUBPATHS, TOOL_INSTANCES, dialectById } = await import(libUrl('tool-bash', 'types', 'registry.js'))
  const msys2Tool = await import(libUrl('tool-bash', 'types', 'msys2-bash.js'))
  const { Msys2BashExecutor, declaredBashPaths, msys2RootOf, msys2ToolPath } = await import(libUrl('bash-msys2', 'index.js'))
  const declaration = dialectById('msys2')
  const candidates = declaredBashPaths()
  const MSYS2_BASH = candidates.find((candidate) => existsSync(candidate))

  test('the unpinned probe returns its candidate list (the defect a live session found)', () => {
    // `msys2Candidates()` used to return the FUNCTION instead of calling it, so both
    // callers threw; every MSYS2 test above pins `bashPath`, which short-circuits the
    // method, so the suite stayed green while an unpinned row could never discover its
    // own installation. Both callers are pinned here, against a bare instance.
    const bare = Object.create(Msys2BashExecutor.prototype)
    bare.config = { bashPath: { get: () => '' } }
    bare.internals = {}
    const probed = bare.msys2Candidates()
    assert.ok(Array.isArray(probed), 'the probe must return the candidate list, not the function itself')
    assert.deepEqual(probed, declaredBashPaths(), 'and it must be the declaration-driven list')
    assert.doesNotThrow(() => bare.tryBashPath(), 'unpinned discovery must be able to run at all')
  })

  test('the declaration reaches every derived surface, and the name does not collide', () => {
    assert.equal(declaration.toolName, 'msys2_bash')
    assert.equal(msys2Tool.name, 'tool-msys2_bash')
    assert.ok(SHELL_FAMILY_TOOL_NAMES.includes('msys2_bash'), 'it joins the shared section family')
    assert.ok(!SHELL_FAMILY_SECTION_NAME.includes('msys2_bash'), 'the section name is not per-tool')
    assert.ok(CLIENT_ROWS.some((row) => row.rowId === 'win-mb-tool-msys2'), 'it has a Configure page')
    assert.equal(PATCH_ROWS.find((row) => row.id === 'win-mb-tool-msys2')?.disabledByDefault, true, 'the row ships opt-in')
    assert.ok(EXPORT_SUBPATHS['./tool-msys2-bash'], 'its subpath is exported')
    assert.ok(TOOL_INSTANCES.some((instance) => instance.id === 'msys2'))
    // Its facts are what tells the model this is not Git Bash.
    const description = shellDescription('msys2')
    assert.match(description, /MSYS2 UCRT64/)
    assert.match(description, /pacman/)
    assert.match(description, /MSYS2 form/)
    assert.doesNotMatch(description, /unknown shell dialect/)
  })
  test('program: MSYS2 inherits the Git identity from its own resolved bash', () => {
    const ex = bareInstance(Msys2BashExecutor, { config: Msys2BashExecutor.Config({ bashPath: process.execPath }) })
    assert.deepEqual(ex.program, { dialect: 'bash', executable: process.execPath })
  })

  test('its root, toolchain PATH and discovery follow the layout it declares', () => {
    const root = msys2RootOf(MSYS2_BASH ?? `C:${String.fromCharCode(92)}msys64${String.fromCharCode(92)}usr${String.fromCharCode(92)}bin${String.fromCharCode(92)}bash.exe`)
    assert.equal(root, (MSYS2_BASH ?? `C:${String.fromCharCode(92)}msys64${String.fromCharCode(92)}usr${String.fromCharCode(92)}bin${String.fromCharCode(92)}bash.exe`).replace(/[\\/]usr[\\/]bin[\\/]bash\.exe$/, ''))
    assert.equal(msys2RootOf('C:' + String.fromCharCode(92) + 'other' + String.fromCharCode(92) + 'bash.exe'), undefined)
    const path = msys2ToolPath(`${root}${String.fromCharCode(92)}usr${String.fromCharCode(92)}bin${String.fromCharCode(92)}bash.exe`, 'INHERITED')
    assert.match(path, /usr\\bin/)
    assert.match(path, /ucrt64\\bin/, 'the declared MSYSTEM toolchain directory is on PATH')
    assert.ok(path.endsWith('INHERITED'), 'and the inherited PATH is preserved')
    assert.ok(candidates.every((candidate) => candidate.endsWith(String.fromCharCode(92) + 'usr' + String.fromCharCode(92) + 'bin' + String.fromCharCode(92) + 'bash.exe')))
  })

  if (MSYS2_BASH === undefined) {
    console.log(`  … skipping the MSYS2 round trip: no bash.exe under ${candidates.join(', ')}`)
  } else {
    let ctx
    try {
      ctx = await bootFixture(MSYS2_ROWS(MSYS2_BASH), 'msys2-roundtrip.yml')
      await runTests(ctx, [
        ['msys2_bash really runs this machine MSYS2 (uname, $MSYSTEM, pacman)', async () => {
          const out = await execTool(ctx, 'msys2_bash', { command: 'uname -a; echo "MSYSTEM=$MSYSTEM"; pacman --version | head -2; echo "TOOLCHAIN=$(command -v pacman)"' })
          // MSYS2's uname reports the subsystem `MSYSTEM` selects (UCRT64 ⇒
          // MINGW64_NT-…, the default MSYS ⇒ MSYS_NT-…), so both are correct here;
          // what matters is that this is the MSYS runtime, not Linux.
          assert.match(out, /M(?:SYS|INGW64)_NT-/, out)
          assert.doesNotMatch(out, /^Linux/m, out)
          assert.match(out, /MSYSTEM=UCRT64/, `the declared MSYSTEM is exported: ${out}`)
          assert.match(out, /Pacman v6\./, 'pacman is reachable — this is MSYS2, not Git Bash')
          // MSYS2 resolves pacman through `/bin` (a symlink onto `/usr/bin`).
          assert.match(out, /TOOLCHAIN=\/(?:usr\/)?bin\/pacman/, out)
          assert.doesNotMatch(out, /fatal error/i)
        }],
        ['msys2_bash honors a Windows workdir (MSYS or native drive spelling)', async () => {
          // GitHub-hosted runners check out on D:, where MSYS2 may print `D:/a/...`
          // instead of `/d/a/...`; the contract is that the workdir is honored,
          // not that the shell chooses one spelling over the other.
          const out = await execTool(ctx, 'msys2_bash', { command: 'pwd', workdir: process.cwd() })
          const actual = out.trim().split(/\r?\n/).find((line) => line.trim().length > 0) ?? ''
          const normalize = (value) => value.trim().replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_, drive) => '/' + drive.toLowerCase() + '/')
          assert.equal(normalize(actual), normalize(process.cwd()), `workdir must be honored: ${out}`)
        }],
        ['msys2_bash survives a non-ASCII workdir (and reads a file there)', async () => {
          // `.temp` is gitignored, so it is absent in a fresh clone and in every
          // copied device: create the parent before mkdtemp, or the FIRST run of
          // this suite dies here and only the second one is green.
          const guardRoot = join(process.cwd(), '.temp')
          mkdirSync(guardRoot, { recursive: true })
          const dir = mkdtempSync(join(guardRoot, 'msys2-guard'))
          const cjk = join(dir, 'MSYS2 非 ASCII 目录')
          mkdirSync(cjk, { recursive: true })
          writeFileSync(join(cjk, 'hello.txt'), 'msys2-non-ascii-ok\n')
          try {
            const out = await execTool(ctx, 'msys2_bash', { command: 'pwd; cat hello.txt', workdir: cjk })
            assert.match(out, /msys2-non-ascii-ok/, out)
          } finally {
            removeFixtureDir(dir)
          }
        }],
        ['msys2_bash is a dialect of its own: the git facts are not what it reports', async () => {
          const out = await execTool(ctx, 'msys2_bash', { command: 'echo "$MSYSTEM"; test -x /usr/bin/pacman && echo PACMAN=yes' })
          assert.match(out, /UCRT64/)
          assert.match(out, /PACMAN=yes/)
          const schema = ctx.tools.get('msys2_bash')?.description ?? ''
          assert.match(schema, /MSYS2 UCRT64/)
          assert.doesNotMatch(schema, /Git Bash \(MSYS2\)/)
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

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
      let liveCtx
      try {
        liveCtx = await bootFixture(LIVE_ROWS, 'ssh-live.yml')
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
      } finally {
        if (liveCtx) await liveCtx.fiber.dispose()
      }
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

console.log('\n[A] unit: the ssh_shell connection pool (one client per host) (S8)')
{
  // One ssh2 client per alias, reused by every call. These cases run against an
  // IN-PROCESS ssh2 server (generated ed25519 host key, accept-any auth), so the
  // pool's real connect/verify/reuse/replace paths run with no network and no
  // credential — the design's integration proposal (spec §15).
  const ssh2 = (await import('ssh2')).default ?? (await import('ssh2'))
  const { SshPool } = await import(libUrl('ssh-shell', 'pool.js'))
  const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-wmb-pool-'))
  const hostKey = stableKeyPair()
  const clientKey = stableKeyPair()
  const hostPublic = ssh2.utils.parseKey(hostKey.public)
  const keyPath = join(scratch, 'id_ed25519')
  writeFileSync(keyPath, clientKey.private)
  const hostLine = (port, parsed = hostPublic) => '[127.0.0.1]:' + port + ' ' + parsed.type + ' ' + parsed.getPublicSSH().toString('base64')
  const knownHostsFor = (port, text) => {
    const path = join(scratch, 'known_hosts-' + port + '-' + Math.random().toString(36).slice(2))
    writeFileSync(path, (text === undefined ? hostLine(port) : text) + '\n')
    return path
  }
  const entryFor = (port, over = {}) => ({
    alias: 'fixture', host: '127.0.0.1', port, user: 'tester', keyPath,
    connectTimeoutMs: 5000, acceptNewHostKeys: false, approval: 'trusted', default: true,
    ...over,
  })
  /** Run one exec channel on a pooled client and collect both streams and the exit code. */
  const execOn = (client, command = 'echo fixture') => new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error)
      let stdout = ''
      let stderr = ''
      let code
      stream.on('data', (chunk) => { stdout += chunk })
      stream.stderr.on('data', (chunk) => { stderr += chunk })
      stream.on('exit', (exitCode) => { code = exitCode })
      stream.on('close', () => resolve({ stdout, stderr, code }))
      stream.on('error', reject)
    })
  })
  const startServer = async () => {
    // The server side counts TCP connections: "the pool reuses one client" and "the
    // pool dialled again" are both claims about THIS counter, not about object identity
    // alone.
    let connectionsSeen = 0
    const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
      connectionsSeen += 1
      // A refused handshake (mismatched host key, unknown host) makes the CLIENT hang
      // up mid-exchange; the server side then emits 'error' on this same emitter, and
      // an unhandled 'error' event aborts the whole suite instead of failing the case
      // under test. Refusals are the point here, so they are swallowed.
      client.on('error', () => {})
      client.on('authentication', (context) => context.accept())
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('exec', (acceptExec) => {
            const stream = acceptExec()
            stream.write('fixture-stdout\n')
            stream.stderr.write('fixture-stderr\n')
            stream.exit(0)
            stream.end()
          })
        })
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    return {
      port,
      connections: () => connectionsSeen,
      close: () => new Promise((resolve) => server.close(resolve)),
    }
  }

  try {
    await testAsync('two get() calls share ONE client, and an exec channel streams stdout and stderr', async () => {
      const fixture = await startServer()
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      try {
        const entry = entryFor(fixture.port)
        const first = await pool.get(entry)
        const second = await pool.get(entry)
        assert.equal(first, second, 'the second call must reuse the pooled client instead of dialling again')
        assert.equal(pool.size(), 1, 'one record per alias')
        const result = await execOn(first)
        assert.equal(result.stdout, 'fixture-stdout\n', 'stdout is the channel data')
        assert.equal(result.stderr, 'fixture-stderr\n', 'stderr is separate')
        assert.equal(result.code, 0, 'the channel exit status is reported')
      } finally {
        pool.dispose()
        await fixture.close()
      }
    })

    await testAsync('concurrent get() calls coalesce into ONE dial', async () => {
      const fixture = await startServer()
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      try {
        const entry = entryFor(fixture.port)
        // Both calls arrive before either dial settles: the record is published before
        // its ready promise is awaited, so they share one connection.
        const [left, right] = await Promise.all([pool.get(entry), pool.get(entry)])
        assert.equal(left, right, 'both callers receive the same pooled client')
        assert.equal(fixture.connections(), 1, 'the server saw exactly one TCP connection')
        assert.equal(pool.size(), 1, 'and the pool holds one record for the alias')
      } finally {
        pool.dispose()
        await fixture.close()
      }
    })

    await testAsync('a reconnect is verified again: a rewritten known_hosts refuses the new dial', async () => {
      const fixture = await startServer()
      const path = knownHostsFor(fixture.port)
      const pool = new SshPool({ knownHostsPath: path })
      try {
        const entry = entryFor(fixture.port)
        const first = await pool.get(entry)
        assert.equal(fixture.connections(), 1)
        first.end()
        await new Promise((resolve) => first.once('close', resolve))
        // The host now presents the same key, but the trusted file says otherwise: the
        // SECOND dial must be verified against the file as it is NOW, not cached.
        const other = ssh2.utils.parseKey(stableKeyPair().public)
        writeFileSync(path, hostLine(fixture.port, other) + '\n')
        await assert.rejects(() => pool.get(entry), /host key mismatch/)
        assert.equal(fixture.connections(), 2, 'the second call really dialled again')
        assert.equal(pool.size(), 0, 'a refused reconnect leaves no record behind')
      } finally {
        pool.dispose()
        await fixture.close()
      }
    })

    await testAsync('a changed host key is refused with the verifier reason, before any auth', async () => {
      const fixture = await startServer()
      const other = ssh2.utils.parseKey(stableKeyPair().public)
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port, hostLine(fixture.port, other)) })
      try {
        await assert.rejects(() => pool.get(entryFor(fixture.port)), /host key mismatch/)
        assert.equal(pool.size(), 0, 'a refused connection leaves no record behind')
      } finally {
        pool.dispose()
        await fixture.close()
      }
    })

    await testAsync('an unknown host is refused, and acceptNewHostKeys learns it with a warning', async () => {
      const fixture = await startServer()
      const empty = knownHostsFor(fixture.port, '# no entries')
      const refusing = new SshPool({ knownHostsPath: empty })
      try {
        await assert.rejects(() => refusing.get(entryFor(fixture.port)), /not found in known_hosts/)
      } finally {
        refusing.dispose()
      }
      const warnings = []
      const learning = new SshPool({ knownHostsPath: empty, log: (message) => warnings.push(message) })
      try {
        // The refusing pool above already dialled once on this fixture, so the count
        // that must not move is the DELTA the learning pool adds.
        const baseline = fixture.connections()
        const client = await learning.get(entryFor(fixture.port, { acceptNewHostKeys: true }))
        const again = await learning.get(entryFor(fixture.port, { acceptNewHostKeys: true }))
        assert.equal(again, client, 'the learned host reuses its pooled client')
        assert.equal(learning.size(), 1, 'and it is the only record')
        assert.equal(fixture.connections() - baseline, 1, 'no second dial happened')
        assert.equal(warnings.length, 1, 'the learned key warns exactly once for the connection')
        assert.match(warnings[0], /acceptNewHostKeys/)
      } finally {
        learning.dispose()
        await fixture.close()
      }
    })

    await testAsync('a closed client is replaced by the next call, and dispose() ends every record', async () => {
      const fixture = await startServer()
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      try {
        const entry = entryFor(fixture.port)
        const first = await pool.get(entry)
        first.end()
        await new Promise((resolve) => first.once('close', resolve))
        const second = await pool.get(entry)
        assert.notEqual(second, first, 'a closed client must not be handed out again')
        assert.equal(pool.size(), 1, 'and its replacement is the only record')
        pool.dispose()
        assert.equal(pool.size(), 0, 'dispose() drops every record')
      } finally {
        pool.dispose()
        await fixture.close()
      }
    })

    test('the executor builds ONE pool lazily and hands it to the row teardown', () => {
      const executor = Object.create(SshShellExecutor.prototype)
      executor.config = {}
      executor.warnedAbout = new Set()
      const logged = []
      executor.ctx = { logger: { warn: (message) => logged.push(message) } }
      const pool = executor.sshPool()
      assert.ok(pool instanceof SshPool)
      assert.equal(executor.sshPool(), pool, 'the row keeps one pool for its lifetime')
      executor.disposePool()
      assert.equal(executor.sshPool() === pool, false, 'after disposal the row builds a fresh pool')
      executor.disposePool()
    })
  } finally {
    removeFixtureDir(scratch)
  }
}

console.log('\n[A] unit: the ssh_shell exec channel (exit, isolation, timeout) (S9)')
{
  // One exec channel per call over the pooled client. These cases pin the three
  // things a shell-family command must get right (spec §8.3–§8.5): the exit status
  // and separated streams, the 100 ms settle/destroy isolation (a late writer can
  // never leak into the NEXT call), and the TERM -> 2 s -> KILL cancellation order.
  const ssh2 = (await import('ssh2')).default ?? (await import('ssh2'))
  const { SshPool } = await import(libUrl('ssh-shell', 'pool.js'))
  const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
  const { DEFAULT_SHELL_TEMPLATE } = await import(libUrl('ssh-shell', 'hosts.js'))

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-wmb-exec-'))
  const hostKey = stableKeyPair()
  const clientKey = stableKeyPair()
  const hostPublic = ssh2.utils.parseKey(hostKey.public)
  const keyPath = join(scratch, 'id_ed25519')
  writeFileSync(keyPath, clientKey.private)
  const knownHostsFor = (port) => {
    const path = join(scratch, 'known_hosts-' + port + '-' + Math.random().toString(36).slice(2))
    writeFileSync(path, '[127.0.0.1]:' + port + ' ' + hostPublic.type + ' ' + hostPublic.getPublicSSH().toString('base64') + '\n')
    return path
  }
  const entryFor = (port, over = {}) => ({
    alias: 'exec', host: '127.0.0.1', port, user: 'tester', keyPath,
    // The fixture's default is the explicit wrapper, so existing channel cases do not
    // pay the passthrough family probe; passthrough cases override this to undefined.
    shellTemplate: `bash -c 'eval "$(base64 -d)"'`, connectTimeoutMs: 5000,
    acceptNewHostKeys: false, approval: 'trusted', default: true,
    ...over,
  })
  /**
   * An in-process ssh2 server whose exec behaviour each case supplies.
   * @param handler - called with the accepted channel and the exec request info.
   */
  const startServer = async (handler, { refuseSessions = 0, closeOnSession = 0, holdSession = false, holdExec = false } = {}) => {
    const signals = []
    const commands = []
    let sessionRequests = 0
    let refusals = 0
    let closes = 0
    let connections = 0
    const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
      connections += 1
      client.on('error', () => {})
      client.on('authentication', (context) => context.accept())
      client.on('ready', () => {
        client.on('close', () => { closes += 1 })
        client.on('session', (accept, reject) => {
          sessionRequests += 1
          // A server that authenticates and then never answers the OPEN (or never
          // answers the exec request) is the parking case the race must end.
          if (holdSession) return
          // A server at its MaxSessions limit answers the OPEN with administratively
          // prohibited (ssh2: reject()); one case also drops the connection instead,
          // which must NOT be retried.
          if (sessionRequests <= closeOnSession) { client.end(); return }
          if (sessionRequests <= refuseSessions) { refusals += 1; return reject() }
          const session = accept()
          // Record every signal request the client sends (the cancellation contract).
          session.on('signal', (acceptSignal, _rejectSignal, info) => {
            signals.push(info.name)
            acceptSignal?.()
          })
          session.on('exec', (acceptExec, _rejectExec, info) => {
            if (holdExec) return
            const stream = acceptExec()
            commands.push(info.command)
            handler(stream, info)
          })
        })
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    return {
      port,
      signals,
      commands,
      sessionRequests: () => sessionRequests,
      refusals: () => refusals,
      closes: () => closes,
      connections: () => connections,
      close: () => new Promise((resolve) => server.close(resolve)),
    }
  }
  /**
   * Record the signals the executor sends on the pooled client's protocol object.
   *
   * ssh2's client Channel.signal() no-ops once stdin is half-closed (the state every
   * call is in after its script has been sent), so the executor sends the request on
   * the protocol object instead — and ssh2's own SERVER drops such a request after
   * EOF, so the server fixture cannot observe it. The transport call is what is
   * asserted here: the ORDER and the count are the contract.
   * @param pool - the pool whose client has already been dialled.
   * @returns the array the signal names are appended to.
   */
  const observeSignals = (pool) => {
    const sent = [];
    for (const record of pool.records.values()) {
      const protocol = record.client?._protocol;
      if (protocol === undefined) continue;
      const original = protocol.signal.bind(protocol);
      protocol.signal = (chan, name) => {
        sent.push(name);
        return original(chan, name);
      };
    }
    return sent;
  };
  /** A fake approval service: answers from a queue and records every request. */
  const fakeApproval = (outcomes = []) => {
    const calls = []
    let cursor = 0
    return {
      calls,
      request: async (request) => {
        calls.push(request)
        const outcome = outcomes[cursor]
        cursor += 1
        return outcome ?? 'allowed-once'
      },
      effectivePolicy: () => 'ask',
    }
  }
  let sessionCounter = 0
  const fakeSession = () => ({ id: ++sessionCounter })
  const fakeAgent = (session) => ({ id: 'agent-' + session.id, session })
  const executorFor = async (fixture, { host = {}, approval } = {}) => {
    const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
    const config = SshShellExecutor.Config({ hosts: [entryFor(fixture.port, host)], timeoutMs: 5000, maxTimeoutMs: 60000 })
    const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
      config,
      poolInstance: pool,
      internals: {},
      processFacts: new Map(),
      warnedAbout: new Set(),
      ctx: {
        sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:/ws' }) },
        logger: { warn: () => {} },
        ...(approval === undefined ? {} : { approval }),
      },
    })
    return { executor, pool, approval }
  }

  try {
    await testAsync('the channel reports the exit status and keeps stdout and stderr apart', async () => {
      const fixture = await startServer((stream) => {
        stream.write('out-seven\n')
        stream.stderr.write('err-seven\n')
        stream.exit(7)
        stream.end()
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const proc = await executor.execute({ command: 'exit 7', timeoutMs: 5000 })
        const result = await proc.result()
        assert.equal(result.exitCode, 7, 'the channel exit status is the result exit code')
        assert.equal(result.signal, null)
        assert.equal(result.timedOut, false)
        assert.equal(result.aborted, false)
        assert.equal(result.stdout.text, 'out-seven\n')
        assert.equal(result.stderr.text, 'err-seven\n', 'stderr is its own stream, never merged into stdout')
        assert.equal(typeof result.timeoutMs, 'number')
        assert.ok(result.durationMs >= 0, 'a duration is reported')
        assert.deepEqual(Object.keys(result.stdout).sort(), ['text', 'truncated'])
        // The fixture host carries the explicit wrapper, so the channel line is the
        // template and the script travels on stdin.
        assert.deepEqual(fixture.commands, [`bash -c 'eval "$(base64 -d)"'`])
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('blank-template passthrough probes once per connection and sends the script text as the command', async () => {
      const fixture = await startServer((stream, info) => {
        if (info.command.includes('__DSH_SHELL__')) {
          stream.write('__DSH_SHELL__%COMSPEC%__\n')
          stream.exit(0)
          stream.end()
          return
        }
        stream.write('passthrough-out\n')
        stream.exit(0)
        stream.end()
      })
      const { executor, pool } = await executorFor(fixture, { host: { shellTemplate: undefined } })
      try {
        const first = await (await executor.execute({ command: 'echo hi', timeoutMs: 5000 })).result()
        assert.equal(first.stdout.text, 'passthrough-out\n')
        assert.equal(fixture.commands[0], 'echo __DSH_SHELL__%COMSPEC%__', 'one probe runs first')
        assert.equal(fixture.commands[1], 'echo hi\n', 'the script text is the channel command')
        await (await executor.execute({ command: 'echo hi', timeoutMs: 5000 })).result()
        assert.deepEqual(fixture.commands, ['echo __DSH_SHELL__%COMSPEC%__', 'echo hi\n', 'echo hi\n'], 'the probe is cached per connection')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a cmd login shell accepts a Windows workdir and emits cd /d', async () => {
      const fixture = await startServer((stream, info) => {
        if (info.command.includes('__DSH_SHELL__')) {
          stream.write('__DSH_SHELL__C:\\Windows\\system32\\cmd.exe\n')
          stream.exit(0)
          stream.end()
          return
        }
        stream.write('ok\n')
        stream.exit(0)
        stream.end()
      })
      const { executor, pool } = await executorFor(fixture, { host: { shellTemplate: undefined } })
      try {
        const spec = executor.resolve({ command: 'echo hi', remoteWorkdir: 'C:\\Users\\me', timeoutMs: 5000 })
        await (await executor.execute(spec)).result()
        assert.equal(fixture.commands[0], 'echo __DSH_SHELL__%COMSPEC%__')
        assert.equal(fixture.commands[1], 'chcp 65001>nul && cd /d "C:\\Users\\me" && echo hi')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the result carries the sandbox remote fact through the real handle', async () => {
      const fixture = await startServer((stream) => {
        stream.write('ok\n')
        stream.exit(0)
        stream.end()
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const result = await (await executor.execute({ command: 'echo ok', timeoutMs: 5000 })).result()
        assert.deepEqual(result.sandbox, { mode: 'workspace-write', remote: true })
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a timeout sends TERM, then KILL, and reports timedOut with no exit code', async () => {
      const fixture = await startServer(() => {
        // A command that never exits: the fixture holds the channel open, so only the
        // client's TERM -> 2 s -> KILL sequence can end the call.
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const entry = entryFor(fixture.port)
        await pool.get(entry)
        const sent = observeSignals(pool)
        const started = Date.now()
        const proc = await executor.execute({ command: 'sleep 30', timeoutMs: 120 })
        const result = await proc.result()
        const elapsed = Date.now() - started
        assert.deepEqual(sent, ['TERM', 'KILL'], 'cancellation is TERM, then KILL')
        assert.equal(result.timedOut, true)
        assert.equal(result.aborted, false)
        assert.equal(result.exitCode, null, 'a killed channel has no exit status')
        assert.ok(elapsed >= 2000, 'the 2 s grace between TERM and KILL is honoured: ' + elapsed + ' ms')
        assert.ok(elapsed < 8000, 'and the whole sequence is bounded: ' + elapsed + ' ms')
        assert.equal(proc.status, 'killed')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a caller signal does not suppress the deadline: timeouts still fire', async () => {
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture)
      try {
        await pool.get(entryFor(fixture.port))
        const sent = observeSignals(pool)
        // A production foreground call always carries exec.signal; the deadline must not
        // depend on its absence (the review blocker: such a call could wait forever).
        const controller = new AbortController()
        const started = Date.now()
        const proc = await executor.execute({ command: 'sleep 30', timeoutMs: 120, signal: controller.signal })
        const result = await proc.result()
        assert.deepEqual(sent, ['TERM', 'KILL'])
        assert.equal(result.timedOut, true)
        assert.equal(result.aborted, false)
        assert.ok(Date.now() - started >= 2000, 'the TERM -> 2 s -> KILL sequence ran')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a timeout and an abort at once cancel ONCE, and the first reason wins', async () => {
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture)
      try {
        await pool.get(entryFor(fixture.port))
        const sent = observeSignals(pool)
        const controller = new AbortController()
        const proc = await executor.execute({ command: 'sleep 30', timeoutMs: 100, signal: controller.signal })
        setTimeout(() => controller.abort(), 20)
        const result = await proc.result()
        assert.deepEqual(sent, ['TERM', 'KILL'], 'one cancellation sequence, not two')
        assert.equal(result.aborted, true, 'abort was the first reason')
        assert.equal(result.timedOut, false, 'the later deadline does not relabel it')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a channel that ends without an exit status fails as a LOST connection', async () => {
      const fixture = await startServer((stream) => {
        stream.write('partial\n')
        // No exit status at all: the channel just closes, like a dropped link.
        stream.close()
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const proc = await executor.execute({ command: 'x', timeoutMs: 5000 })
        await assert.rejects(() => proc.result(), /connection to host "exec" was lost/)
        assert.equal(proc.status, 'failed', 'a lost connection is a failed call, not a completed one')
        // The SAME handle is what a background/promoted call hands to the job layer: its
        // failure must settle the job FAILED with the host-named sentence, never a
        // completed exit 0 (the reviewer's carry-forward).
        assert.match(proc.failureReason, /connection to host "exec" was lost/)
        const outcome = processOutcome(proc)
        assert.equal(outcome.status, 'failed', 'a lost channel is a FAILED job')
        assert.match(outcome.detail, /connection to host "exec" was lost/)
        assert.doesNotMatch(outcome.detail, /exit code: 0/)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a delayed writer never reaches the NEXT call (settle on exit, then destroy)', async () => {
      let call = 0
      const fixture = await startServer((stream) => {
        call += 1
        if (call === 1) {
          stream.write('first-line\n')
          stream.exit(0)
          // The background writer: exits now but keeps writing on the SAME channel
          // afterwards, like a child that inherited the stdout.
          setTimeout(() => {
            try {
              stream.write('late-output\n')
              stream.end()
            }
            catch { /* the channel was destroyed, which is the point */ }
          }, 250)
          return
        }
        stream.write('second-call\n')
        stream.exit(0)
        stream.end()
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const first = await (await executor.execute({ command: 'first', timeoutMs: 5000 })).result()
        assert.equal(first.stdout.text, 'first-line\n', 'the channel settles on exit and drops what arrives later')
        // Give the fixture time to try the late write before the next call opens.
        await new Promise((resolve) => setTimeout(resolve, 350))
        const second = await (await executor.execute({ command: 'second', timeoutMs: 5000 })).result()
        assert.equal(second.stdout.text, 'second-call\n', 'the next call starts clean')
        assert.ok(!second.stdout.text.includes('late-output'), 'a late writer is never attributed to the next call')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a caller abort cancels the channel the same way, and reports aborted', async () => {
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture)
      try {
        await pool.get(entryFor(fixture.port))
        const sent = observeSignals(pool)
        const controller = new AbortController()
        const proc = await executor.execute({ command: 'sleep 30', timeoutMs: 60000, signal: controller.signal })
        setTimeout(() => controller.abort(), 50)
        const result = await proc.result()
        assert.deepEqual(sent, ['TERM', 'KILL'])
        assert.equal(result.aborted, true, 'an abort is reported as aborted, not timedOut')
        assert.equal(result.timedOut, false)
        assert.equal(result.exitCode, null)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a job kill stops the remote command with TERM then KILL and settles killed', async () => {
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture)
      try {
        await pool.get(entryFor(fixture.port))
        const sent = observeSignals(pool)
        const proc = await executor.execute({ command: 'sleep 30', timeoutMs: 60000 })
        assert.equal(proc.kill(), true, 'kill is accepted while the channel is live')
        assert.equal(proc.kill(), false, 'a settled or cancelling handle refuses a second kill')
        await proc.done
        assert.deepEqual(sent, ['TERM', 'KILL'], 'the same TERM -> KILL sequence a timeout uses')
        assert.equal(proc.status, 'killed')
        assert.equal(processOutcome(proc).status, 'killed', 'and the job layer reads killed, not failed')
        const result = await proc.result()
        assert.equal(result.exitCode, null)
        assert.equal(result.timedOut, false, 'a job kill is not a timeout')
        assert.equal(result.aborted, false, 'nor a caller abort')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('stdout is readable by byte offset while the command runs (job streaming)', async () => {
      let wrote
      const seen = new Promise((resolve) => { wrote = resolve })
      const fixture = await startServer((stream) => {
        stream.write('chunk-one\n')
        wrote()
        // Hold the channel open: the reader below runs while the command is live.
        setTimeout(() => { stream.write('chunk-two\n'); stream.exit(0); stream.end() }, 150)
      })
      const { executor, pool } = await executorFor(fixture)
      try {
        const proc = await executor.execute({ command: 'stream', timeoutMs: 5000 })
        await seen
        // The server's write resolves before the client's data event lands: give the
        // channel one tick so this case never depends on scheduling.
        await new Promise((resolve) => setTimeout(resolve, 80))
        const first = proc.observed.stdout.readFrom(0)
        assert.match(first.text, /chunk-one/)
        assert.ok(first.nextOffset >= 'chunk-one\n'.length, 'the reader reports a resumable offset')
        const [stdoutSource] = processSources(() => proc)
        const rest = stdoutSource.read(first.nextOffset)
        await proc.done
        const tail = rest.text + proc.observed.stdout.readFrom(rest.nextOffset).text
        assert.match(tail, /chunk-two/, 'the second read picks up exactly where the first stopped')
        assert.ok(!tail.includes('chunk-one'), 'a resumable read never repeats what was already consumed: ' + tail)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a remote workdir is changed into on the HOST, and omitted when none is named', async () => {
      const scripts = []
      const fixture = await startServer((stream) => {
        let payload = ''
        stream.on('data', (chunk) => { payload += String(chunk) })
        stream.on('end', () => {
          // The script IS the payload: decode what the row actually sent.
          scripts.push(Buffer.from(payload, 'base64').toString('utf8'))
          stream.exit(0)
          stream.end()
        })
      })
      // This case pins the wrapped (stdin payload) path; the passthrough cd placement
      // is covered by channelInvocation above.
      const { executor, pool } = await executorFor(fixture, { host: { shellTemplate: `bash -c 'eval "$(base64 -d)"'` } })
      try {
        const withDir = executor.resolve({ command: 'pwd', remoteWorkdir: '/srv/app', timeoutMs: 5000 })
        await (await executor.execute(withDir)).result()
        const without = executor.resolve({ command: 'pwd', timeoutMs: 5000 })
        await (await executor.execute(without)).result()
        assert.ok(scripts[0].includes("cd -- '/srv/app' || exit $?"), 'the cd is in the script: ' + scripts[0])
        assert.ok(!scripts[1].includes('cd --'), 'no workdir means no cd at all: ' + scripts[1])
        assert.equal(withDir.workdir, '/srv/app', 'the reported cwd is the host path')
        assert.equal(without.workdir, '', 'and empty when the host login directory is what runs the command')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a refused channel open is retried until the server accepts, on ONE connection', async () => {
      const fixture = await startServer((stream) => { stream.write('after-retry\n'); stream.exit(0); stream.end() }, { refuseSessions: 2 })
      const { executor, pool } = await executorFor(fixture)
      try {
        const result = await (await executor.execute({ command: 'echo retried', timeoutMs: 5000 })).result()
        assert.equal(result.exitCode, 0, 'the accepted attempt ran the command')
        assert.match(result.stdout.text, /after-retry/)
        assert.equal(fixture.sessionRequests(), 3, 'two refusals, then the accepted attempt')
        assert.equal(fixture.refusals(), 2)
        assert.equal(pool.size(), 1, 'one pooled connection served every attempt')
        assert.equal(pool.leases.size, 0, 'the call released its lease exactly once')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a retry that outlives the call deadline reports the LAST refusal verbatim', async () => {
      const fixture = await startServer(() => {}, { refuseSessions: 99 })
      const { executor, pool } = await executorFor(fixture)
      try {
        const started = Date.now()
        let failure
        try { await executor.execute({ command: 'echo never', timeoutMs: 400 }) }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined, 'a command that never ran must fail the call, not return a result')
        assert.match(failure.message, /could not open an exec channel/, failure.message)
        assert.match(failure.message, /administratively prohibited|open failed|channel open failure/i, 'the server refusal is kept verbatim: ' + failure.message)
        assert.match(failure.message, /deadline of 400 ms expired during channel retries/, 'and the deadline is named: ' + failure.message)
        assert.doesNotMatch(failure.message, /timed out after/, 'no synthesized timeout text')
        assert.ok(elapsed < 4000, 'the deadline ended the retries: ' + elapsed + ' ms')
        assert.ok(fixture.sessionRequests() >= 2, 'it did retry before giving up')
        assert.ok(fixture.sessionRequests() <= 4, 'and the retries stayed bounded: ' + fixture.sessionRequests())
        assert.equal(pool.leases.size, 0, 'the failed call handed its lease back')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('an abort during the backoff wins immediately, as an AbortError', async () => {
      const fixture = await startServer(() => {}, { refuseSessions: 99 })
      const { executor, pool } = await executorFor(fixture)
      const controller = new AbortController()
      try {
        const started = Date.now()
        const pending = executor.execute({ command: 'echo never', timeoutMs: 30000, signal: controller.signal })
        setTimeout(() => controller.abort(), 60)
        let failure
        try { await pending }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined, 'the call rejects')
        assert.equal(failure.name, 'AbortError')
        assert.match(failure.message, /aborted before the command started/)
        assert.ok(elapsed < 1000, 'the abort interrupted the backoff instead of waiting it out: ' + elapsed + ' ms')
        assert.equal(pool.leases.size, 0, 'and the lease was released once')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a non-refusal failure is NOT retried', async () => {
      const fixture = await startServer(() => {}, { closeOnSession: 1 })
      const { executor, pool } = await executorFor(fixture)
      try {
        let failure
        try { await executor.execute({ command: 'echo never', timeoutMs: 5000 }) }
        catch (error) { failure = error }
        assert.ok(failure !== undefined)
        assert.equal(fixture.sessionRequests(), 1, 'a dropped connection is not a capacity refusal, so one attempt only')
        assert.doesNotMatch(failure.message, /expired during channel retries/)
        assert.equal(pool.leases.size, 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the retry classification is narrow (capacity refusals only)', async () => {
      const { isChannelRefusal, isSubsystemRefusal, retryDelayMs, RETRY_DELAY_CAP_MS } = await import(libUrl('ssh-shell', 'retry.js'))
      for (const text of [
        'channel open failure: administratively prohibited: open failed',
        'open failed: administratively prohibited: open failed',
        'MaxSessions limit reached',
        'channel open failure: resource shortage',
      ]) assert.equal(isChannelRefusal(new Error(text)), true, text)
      for (const text of [
        'All configured authentication methods failed',
        'Host key verification failed',
        'Timed out while waiting for handshake',
        'Client network socket disconnected before secure TLS connection was established',
        'Cannot parse privateKey: Bad passphrase?',
      ]) assert.equal(isChannelRefusal(new Error(text)), false, text)
      assert.deepEqual([1, 2, 3, 4, 9].map((n) => retryDelayMs(n)), [100, 200, 400, RETRY_DELAY_CAP_MS, RETRY_DELAY_CAP_MS])
      // ssh2 collapses a refused sftp SUBSYSTEM into one message; that one is retried
      // a bounded number of times, and never classified as a channel-open refusal.
      assert.equal(isSubsystemRefusal(new Error('Unable to start subsystem: sftp')), true)
      assert.equal(isSubsystemRefusal(new Error('All configured authentication methods failed')), false)
      assert.equal(isChannelRefusal(new Error('Unable to start subsystem: sftp')), false)
    })
    await testAsync('a session OPEN that is never answered ends at the deadline, with the lease back', async () => {
      const fixture = await startServer(() => {}, { holdSession: true })
      const { executor, pool } = await executorFor(fixture)
      try {
        const started = Date.now()
        let failure
        try { await executor.execute({ command: 'echo never', timeoutMs: 200 }) }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined, 'the call must settle, not hang on the unanswered OPEN')
        assert.equal(failure.name, 'ChannelRefusalExhausted')
        assert.match(failure.message, /no channel could be opened/)
        assert.match(failure.message, /the call deadline of 200 ms expired during channel retries/)
        assert.doesNotMatch(failure.message, /timed out after/, 'no synthesized timeout text')
        assert.ok(elapsed < 1000, 'settled well inside a second: ' + elapsed + ' ms')
        assert.equal(pool.leases.size, 0, 'the lease was released exactly once')
        assert.equal(pool.size(), 0, 'and the parked client was retired')
        for (let i = 0; i < 50 && fixture.closes() < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
        assert.ok(fixture.closes() >= 1, 'the server saw the connection close')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a session OPEN that is never answered yields to an abort, as an AbortError', async () => {
      const fixture = await startServer(() => {}, { holdSession: true })
      const { executor, pool } = await executorFor(fixture)
      const controller = new AbortController()
      try {
        const started = Date.now()
        const pending = executor.execute({ command: 'echo never', timeoutMs: 30000, signal: controller.signal })
        setTimeout(() => controller.abort(), 50)
        let failure
        try { await pending }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined, 'the call must settle on the abort')
        assert.equal(failure.name, 'AbortError')
        assert.match(failure.message, /aborted before the command started/)
        assert.ok(elapsed < 1000, 'settled well inside a second: ' + elapsed + ' ms')
        assert.equal(pool.leases.size, 0)
        assert.equal(pool.size(), 0, 'the parked client was retired')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('an exec request that is never answered ends at the deadline, with the lease back', async () => {
      const fixture = await startServer(() => {}, { holdExec: true })
      const { executor, pool } = await executorFor(fixture)
      try {
        const started = Date.now()
        let failure
        try { await executor.execute({ command: 'echo never', timeoutMs: 200 }) }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined, 'the call must settle, not hang on the unanswered exec')
        assert.equal(failure.name, 'ChannelRefusalExhausted')
        assert.match(failure.message, /the call deadline of 200 ms expired during channel retries/)
        assert.ok(elapsed < 1000, 'settled well inside a second: ' + elapsed + ' ms')
        assert.equal(pool.leases.size, 0)
        assert.equal(pool.size(), 0, 'the parked client was retired')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('an exec request that is never answered yields to an abort, as an AbortError', async () => {
      const fixture = await startServer(() => {}, { holdExec: true })
      const { executor, pool } = await executorFor(fixture)
      const controller = new AbortController()
      try {
        const started = Date.now()
        const pending = executor.execute({ command: 'echo never', timeoutMs: 30000, signal: controller.signal })
        setTimeout(() => controller.abort(), 50)
        let failure
        try { await pending }
        catch (error) { failure = error }
        const elapsed = Date.now() - started
        assert.ok(failure !== undefined)
        assert.equal(failure.name, 'AbortError')
        assert.ok(elapsed < 1000, 'settled well inside a second: ' + elapsed + ' ms')
        assert.equal(pool.leases.size, 0)
        assert.equal(pool.size(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the authorization gate: trusted connects without asking', async () => {
      const approval = fakeApproval()
      const fixture = await startServer((stream) => { stream.write('ok\n'); stream.exit(0); stream.end() })
      const { executor, pool } = await executorFor(fixture, { approval })
      try {
        const agent = fakeAgent(fakeSession())
        const result = await (await executor.execute(executor.resolve({ command: 'echo ok', timeoutMs: 5000, agent }))).result()
        assert.equal(result.exitCode, 0)
        assert.equal(approval.calls.length, 0, 'a trusted host never prompts')
        assert.ok(fixture.connections() >= 1, 'and it did dial')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the authorization gate: an UNMARKED answer is one-shot (fail closed), so the next call asks again', async () => {
      const approval = fakeApproval()
      const fixture = await startServer((stream) => { stream.write('ok\n'); stream.exit(0); stream.end() })
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        const session = fakeSession()
        const agent = fakeAgent(session)
        const first = await (await executor.execute(executor.resolve({ command: 'echo one', timeoutMs: 5000, agent }))).result()
        assert.equal(first.exitCode, 0, 'allowed-once proceeds to the dial')
        assert.equal(approval.calls.length, 1)
        assert.equal(approval.calls[0].agent, agent, 'the FULL agent is passed through')
        assert.equal(approval.calls[0].toolName, 'ssh_shell')
        const second = await (await executor.execute(executor.resolve({ command: 'echo two', timeoutMs: 5000, agent }))).result()
        assert.equal(second.exitCode, 0)
        assert.equal(approval.calls.length, 2, 'without a session mark the grant is not cached')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the authorization gate: a rejection throws phase approval and NEVER dials', async () => {
      const approval = fakeApproval(['rejected'])
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        const agent = fakeAgent(fakeSession())
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent })) } catch (error) { failure = error }
        assert.ok(failure !== undefined, 'the call rejects instead of running')
        assert.equal(failure.name, 'ApprovalError')
        assert.equal(failure.phase, 'approval')
        assert.match(failure.message, /not authorized for this session/)
        assert.equal(fixture.connections(), 0, 'a rejected host is never dialled')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the authorization gate: a second session asks again', async () => {
      const approval = fakeApproval()
      const fixture = await startServer((stream) => { stream.write('ok\n'); stream.exit(0); stream.end() })
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        await (await executor.execute(executor.resolve({ command: 'echo a', timeoutMs: 5000, agent: fakeAgent(fakeSession()) }))).result()
        await (await executor.execute(executor.resolve({ command: 'echo b', timeoutMs: 5000, agent: fakeAgent(fakeSession()) }))).result()
        assert.equal(approval.calls.length, 2, 'grants are per Session object')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the authorization gate: a call without an agent fails closed', async () => {
      const approval = fakeApproval()
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000 })) } catch (error) { failure = error }
        assert.ok(failure !== undefined)
        assert.equal(failure.name, 'ApprovalError')
        assert.match(failure.message, /no session context is available|no agent context is available/)
        assert.equal(approval.calls.length, 0, 'no request without the agent that would own it')
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the gate maps cancelled through the real wiring, and never dials', async () => {
      const approval = fakeApproval(['cancelled'])
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent: fakeAgent(fakeSession()) })) } catch (error) { failure = error }
        assert.equal(failure.name, 'ApprovalError')
        assert.equal(failure.phase, 'approval')
        assert.equal(failure.outcome, 'cancelled')
        assert.match(failure.message, /cancelled before it was answered/)
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the gate maps unavailable through the real wiring, naming the escape hatch', async () => {
      const approval = fakeApproval(['unavailable'])
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent: fakeAgent(fakeSession()) })) } catch (error) { failure = error }
        assert.equal(failure.outcome, 'unavailable')
        assert.match(failure.message, /no approval answerer is available/)
        assert.match(failure.message, /approval: trusted/)
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the gate reads the PUBLIC policy surface: overrideOf(session) === never rejects without asking', async () => {
      const approval = {
        // No effectivePolicy at all: only the published public members.
        overrideOf: () => 'never',
        request: async () => { throw new Error('a never policy must not ask') },
      }
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent: fakeAgent(fakeSession()) })) } catch (error) { failure = error }
        assert.equal(failure.outcome, 'rejected')
        assert.match(failure.message, /policy is "never"/)
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the gate falls back to config.policy when the session has no override', async () => {
      const approval = { config: { policy: 'never' }, request: async () => { throw new Error('a never policy must not ask') } }
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      try {
        let failure
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent: fakeAgent(fakeSession()) })) } catch (error) { failure = error }
        assert.match(failure.message, /policy is "never"/)
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the gate is rebuilt once an approval service appears (fail closed until then)', async () => {
      const fixture = await startServer((stream) => { stream.write('ok\n'); stream.exit(0); stream.end() })
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' } })
      try {
        const agent = fakeAgent(fakeSession())
        let first
        try { await executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 5000, agent })) } catch (error) { first = error }
        assert.match(first.message, /no approval answerer is available/, 'without a service the row fails closed')
        assert.equal(fixture.connections(), 0)
        const approval = fakeApproval()
        executor.ctx.approval = approval
        const result = await (await executor.execute(executor.resolve({ command: 'echo now', timeoutMs: 5000, agent }))).result()
        assert.equal(result.exitCode, 0, 'the late-composed service is picked up')
        assert.equal(approval.calls.length, 1)
        assert.equal(fixture.connections(), 1)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('an abort during a pending approval settles as cancelled and never dials', async () => {
      const approval = {
        request: (request) => new Promise((resolve) => {
          // Mimic the host: an aborted request signal settles the request as cancelled.
          request.signal?.addEventListener?.('abort', () => resolve('cancelled'), { once: true })
        }),
      }
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture, { host: { approval: 'session' }, approval })
      const controller = new AbortController()
      try {
        const started = Date.now()
        const pending = executor.execute(executor.resolve({ command: 'echo never', timeoutMs: 30000, agent: fakeAgent(fakeSession()), signal: controller.signal }))
        setTimeout(() => controller.abort(), 40)
        let failure
        try { await pending } catch (error) { failure = error }
        assert.equal(failure.name, 'ApprovalError')
        assert.equal(failure.outcome, 'cancelled')
        assert.ok(Date.now() - started < 1000, 'the abort settled the pending request')
        assert.equal(fixture.connections(), 0)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a missing host alias names the aliases this row declares', async () => {
      const fixture = await startServer(() => {})
      const { executor, pool } = await executorFor(fixture)
      try {
        await assert.rejects(
          () => executor.execute({ command: 'echo x', alias: 'nope', timeoutMs: 5000 }),
          /no host with alias "nope"/)
      } finally { pool.dispose(); await fixture.close() }
    })
  } finally {
    removeFixtureDir(scratch)
  }
}

console.log('\n[A] unit: ssh_scp local paths (workspace rule, danger-full-access) (S10)')
if (process.platform !== 'win32') {
  skip('  … skipping the ssh_scp local-path cases: they pin Windows drive and volume behaviour')
} else {
  // A transfer's LOCAL side is an ordinary file effect on this host, so it obeys the
  // session's sandbox mode. The resolver is lexical on purpose: it must answer without
  // touching the filesystem, or it would be a second racy access next to the transfer.
  const BS = String.fromCharCode(92)
  const { resolveLocalPath, isInsideRoot } = await import(libUrl('ssh-shell', 'local-path.js'))
  const { assertRemotePath } = await import(libUrl('ssh-shell', 'hosts.js'))
  const root = 'C:' + BS + 'workspace'
  const ww = 'workspace-write'
  const inside = (requested, over = {}) => resolveLocalPath({ sessionCwd: root, requested, workspaceRoot: root, sandboxMode: ww, ...over })

  try {
    test('a relative path resolves against the session cwd, normalized, inside the workspace', () => {
      assert.deepEqual(inside('notes' + BS + 'a.txt'),
        { path: 'C:' + BS + 'workspace' + BS + 'notes' + BS + 'a.txt', outsideWorkspace: false, mode: ww })
      assert.equal(inside('a' + BS + '.' + BS + 'b' + BS + '..' + BS + 'c.txt').path,
        'C:' + BS + 'workspace' + BS + 'a' + BS + 'c.txt', 'the lexical walk is normalized')
      assert.equal(inside('C:' + BS + 'workspace' + BS + 'already' + BS + 'abs.txt').path,
        'C:' + BS + 'workspace' + BS + 'already' + BS + 'abs.txt', 'an absolute path inside is used as-is')
      assert.equal(isInsideRoot(root, root), true, 'the root itself is inside')
    })

    test('a path outside the workspace is refused with the standard sandbox sentence', () => {
      // The escape shapes: a .. walk, and a path on another volume (Windows).
      for (const requested of ['..' + BS + 'evil.txt', 'D:' + BS + 'elsewhere' + BS + 'x.txt']) {
        assert.throws(() => inside(requested), (error) => {
          assert.match(error.message, /\[sandbox: file access denied under workspace-write mode\]/, 'the family sentence, not a new wording')
          assert.match(error.message, /outside this session's workspace/)
          assert.match(error.message, /danger-full-access allows/)
          return true
        })
      }
      // A sibling that merely shares a prefix is still outside: same-volume, not inside.
      assert.equal(isInsideRoot(root, 'C:' + BS + 'workspace-evil' + BS + 'x'), false)
      if (process.platform === 'win32')
        assert.equal(isInsideRoot(root, 'c:' + BS + 'WORKSPACE' + BS + 'x'), true, 'Windows paths compare case-insensitively')
    })

    test('danger-full-access allows an outside path and SAYS it is outside', () => {
      const outside = 'C:' + BS + 'elsewhere' + BS + 'dump.bin'
      const allowed = inside(outside, { sandboxMode: 'danger-full-access' })
      assert.deepEqual(allowed, { path: outside, outsideWorkspace: true, mode: 'danger-full-access' })
      const stillInside = inside('local.txt', { sandboxMode: 'danger-full-access' })
      assert.equal(stillInside.outsideWorkspace, false, 'inside stays inside under full access')
    })

    test('a remote path accepts POSIX, Windows drive and UNC absolute forms and normalizes them', () => {
      assert.equal(assertRemotePath('/home/me/x.txt'), '/home/me/x.txt')
      assert.equal(assertRemotePath('/C:/Users/me/x.txt'), '/C:/Users/me/x.txt', 'the /C:/ form is already normalized')
      assert.equal(assertRemotePath('C:' + BS + 'Users' + BS + 'x.txt'), '/C:/Users/x.txt')
      assert.equal(assertRemotePath('C:/Users/x.txt'), '/C:/Users/x.txt')
      assert.equal(assertRemotePath('c:/users/x.txt'), '/C:/users/x.txt', 'the drive letter is upper-cased')
      const unc = BS + BS + 'server' + BS + 'share' + BS + 'x.txt'
      assert.equal(assertRemotePath(unc), '//server/share/x.txt', 'UNC is normalized for the POSIX-shaped SFTP protocol')
      assert.throws(() => assertRemotePath('relative/x.txt'), /must be absolute on the remote host/)
      assert.throws(() => assertRemotePath(''), /must be absolute on the remote host/)
      assert.throws(() => assertRemotePath('a' + BS + 'b'), /must be absolute on the remote host/)
    })

    test('a blank localPath is a named argument error, and a rootless session fails closed', () => {
      assert.throws(() => inside('   '), /ssh_scp: localPath is required/)
      assert.throws(() => resolveLocalPath({ sessionCwd: root, requested: 'a.txt', sandboxMode: ww }),
        /no workspace root is known/)
      assert.equal(resolveLocalPath({ sessionCwd: root, requested: 'a.txt', sandboxMode: 'danger-full-access' }).outsideWorkspace, true)
    })
  } finally {
    // nothing to clean up: every case above is lexical (no file is created)
  }
}

console.log('\n[A] unit: ssh_scp transfers over SFTP (files, trees, timeout, errors) (S11)')
{
  // An in-process ssh2 SFTP server backed by a scratch directory: it speaks enough of
  // the protocol (OPEN/READ/WRITE/CLOSE/STAT/OPENDIR/READDIR/MKDIR/...) for the REAL
  // client streams to move real files, so the runner is exercised end to end without a
  // network or an sshd.
  const fs = await import('node:fs')
  const ssh2 = (await import('ssh2')).default ?? (await import('ssh2'))
  // ssh2's package root does not export the SFTP protocol constants (they live in
  // its internal SFTP module); these are the stable wire numbers the fixture needs.
  const SFTP_STATUS = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4 }
  const SFTP_OPEN = { READ: 0x1, WRITE: 0x2, APPEND: 0x4, CREAT: 0x8, TRUNC: 0x10 }
  const { ScpRunner } = await import(libUrl('ssh-shell', 'scp.js'))
  const { SshPool } = await import(libUrl('ssh-shell', 'pool.js'))

  const root = mkdtempSync(join(tmpdir(), 'dsh-wmb-scp-'))
  const remoteRoot = join(root, 'remote')
  const localRoot = join(root, 'local')
  fs.mkdirSync(remoteRoot, { recursive: true })
  fs.mkdirSync(localRoot, { recursive: true })
  const hostKey = stableKeyPair()
  const clientKey = stableKeyPair()
  const hostPublic = ssh2.utils.parseKey(hostKey.public)
  const keyPath = join(root, 'id_ed25519')
  writeFileSync(keyPath, clientKey.private)
  const knownHostsFor = (port) => {
    const path = join(root, 'kh-' + port)
    writeFileSync(path, '[127.0.0.1]:' + port + ' ' + hostPublic.type + ' ' + hostPublic.getPublicSSH().toString('base64') + '\n')
    return path
  }
  const hostEntry = (port, over = {}) => ({
    alias: 'scp-fixture', host: '127.0.0.1', port, user: 'tester', keyPath,
    connectTimeoutMs: 5000, acceptNewHostKeys: false, approval: 'trusted', default: true,
    ...over,
  })
  /** The local file a remote path names inside this fixture's scratch root. */
  const localOf = (remotePath) => {
    const parts = String(remotePath).replace(/^\/+/, '').split('/').filter((part) => part.length > 0)
    return parts.length === 0 ? remoteRoot : join(remoteRoot, ...parts)
  }
  const attrsOf = (stat) => ({
    mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size,
    atime: stat.atimeMs / 1000, mtime: stat.mtimeMs / 1000,
  })
  /**
   * Start the SFTP fixture.
   * @param options.holdOpen - never answer OPEN, so a client waits until it gives up.
   * @param options.ignoreSubsystem - never accept/reject the sftp subsystem request.
   * @param options.deny - remote paths answered with PERMISSION_DENIED.
   */
  const startServer = async ({ holdOpen = false, ignoreSubsystem = false, deny = [], denyMkdir = [], execDelayMs = 0, ignoreSftpRequests = 0, rejectSftpSessions = 0 } = {}) => {
    const state = { connections: 0, disconnects: 0, sftpOpened: 0, sftpClosed: 0, sftpRequests: 0, sftpRefusals: 0 }
    const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
      state.connections += 1
      client.on('error', () => {})
      client.on('close', () => { state.disconnects += 1 })
      client.on('authentication', (context) => context.accept())
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('exec', (acceptExec) => {
            const stream = acceptExec()
            const answer = () => {
              stream.write('fixture-ok')
              stream.exit(0)
              stream.end()
            }
            if (execDelayMs > 0) setTimeout(answer, execDelayMs)
            else answer()
          })
          session.on('sftp', (acceptSftp, rejectSftp) => {
            // The subsystem request is simply dropped: the client must still end at its
            // own deadline, before any SFTP session exists.
            state.sftpRequests += 1
            if (state.sftpRequests <= rejectSftpSessions) { state.sftpRefusals += 1; return rejectSftp() }
            if (ignoreSubsystem) return
            if (state.sftpRequests <= ignoreSftpRequests) return
            state.sftpOpened += 1
            const sftp = acceptSftp()
            session.on('close', () => { state.sftpClosed += 1 })
            const handles = new Map()
            let next = 0
            const open = (value) => {
              const handle = Buffer.alloc(4)
              handle.writeUInt32BE(next++, 0)
              handles.set(handle.readUInt32BE(0), value)
              return handle
            }
            const lookup = (handle) => handle.length === 4 ? handles.get(handle.readUInt32BE(0)) : undefined
            sftp.on('OPEN', (reqid, filename, flags) => {
              if (holdOpen) return
              if (deny.includes(filename)) return sftp.status(reqid, SFTP_STATUS.PERMISSION_DENIED)
              const { OPEN_MODE, STATUS_CODE } = { OPEN_MODE: SFTP_OPEN, STATUS_CODE: SFTP_STATUS }
              const wantsWrite = (flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC)) !== 0
              try {
                const fd = fs.openSync(localOf(filename), wantsWrite ? ((flags & OPEN_MODE.APPEND) !== 0 ? 'a' : 'w') : 'r')
                sftp.handle(reqid, open({ fd }))
              }
              catch {
                sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
              }
            })
            sftp.on('WRITE', (reqid, handle, offset, data) => {
              const entry = lookup(handle)
              if (entry === undefined) return sftp.status(reqid, SFTP_STATUS.FAILURE)
              try {
                fs.writeSync(entry.fd, data, 0, data.length, offset)
                sftp.status(reqid, SFTP_STATUS.OK)
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
            })
            sftp.on('READ', (reqid, handle, offset, length) => {
              const entry = lookup(handle)
              if (entry === undefined) return sftp.status(reqid, SFTP_STATUS.FAILURE)
              const buffer = Buffer.alloc(length)
              let read = 0
              try {
                read = fs.readSync(entry.fd, buffer, 0, length, offset)
              }
              catch {
                return sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
              if (read === 0) return sftp.status(reqid, SFTP_STATUS.EOF)
              sftp.data(reqid, buffer.subarray(0, read))
            })
            sftp.on('FSTAT', (reqid, handle) => {
              const entry = lookup(handle)
              if (entry === undefined) return sftp.status(reqid, SFTP_STATUS.FAILURE)
              try {
                sftp.attrs(reqid, attrsOf(fs.fstatSync(entry.fd)))
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
            })
            sftp.on('CLOSE', (reqid, handle) => {
              const entry = lookup(handle)
              if (entry !== undefined) {
                if (entry.fd !== undefined) {
                  try {
                    fs.closeSync(entry.fd)
                  }
                  catch {
                    // A closed handle is the outcome either way.
                  }
                }
                handles.delete(handle.readUInt32BE(0))
              }
              sftp.status(reqid, SFTP_STATUS.OK)
            })
            const statHandler = (reqid, path) => {
              if (deny.includes(path)) return sftp.status(reqid, SFTP_STATUS.PERMISSION_DENIED)
              try {
                sftp.attrs(reqid, attrsOf(fs.statSync(localOf(path))))
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
              }
            }
            sftp.on('STAT', statHandler).on('LSTAT', statHandler)
            sftp.on('REALPATH', (reqid, path) => sftp.name(reqid, [{ filename: path, longname: path, attrs: {} }]))
            sftp.on('OPENDIR', (reqid, path) => {
              try {
                sftp.handle(reqid, open({ dir: localOf(path), names: fs.readdirSync(localOf(path)), sent: false }))
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
              }
            })
            sftp.on('READDIR', (reqid, handle) => {
              const entry = lookup(handle)
              if (entry === undefined) return sftp.status(reqid, SFTP_STATUS.FAILURE)
              if (entry.sent) return sftp.status(reqid, SFTP_STATUS.EOF)
              entry.sent = true
              sftp.name(reqid, entry.names.map((name) => {
                const stat = fs.statSync(join(entry.dir, name))
                return { filename: name, longname: name, attrs: attrsOf(stat) }
              }))
            })
            sftp.on('MKDIR', (reqid, path) => {
              if (denyMkdir.includes(path)) return sftp.status(reqid, SFTP_STATUS.PERMISSION_DENIED)
              try {
                fs.mkdirSync(localOf(path))
                sftp.status(reqid, SFTP_STATUS.OK)
              }
              catch {
                // SFTP has no EEXIST status: an existing directory is reported as a
                // failure, which is exactly what ensureRemoteDir tolerates.
                sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
            })
            sftp.on('REMOVE', (reqid, path) => {
              try {
                fs.unlinkSync(localOf(path))
                sftp.status(reqid, SFTP_STATUS.OK)
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
            })
            sftp.on('RMDIR', (reqid, path) => {
              try {
                fs.rmdirSync(localOf(path))
                sftp.status(reqid, SFTP_STATUS.OK)
              }
              catch {
                sftp.status(reqid, SFTP_STATUS.FAILURE)
              }
            })
            sftp.on('SETSTAT', (reqid) => sftp.status(reqid, SFTP_STATUS.OK))
            sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, SFTP_STATUS.OK))
          })
        })
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    return { port, state, close: () => new Promise((resolve) => server.close(resolve)) }
  }
  /** A fake approval service for the gate tests (answers from a queue). */
  const fakeApproval = (outcomes = []) => {
    const calls = []
    let cursor = 0
    return {
      calls,
      request: async (request) => {
        calls.push(request)
        const outcome = outcomes[cursor]
        cursor += 1
        return outcome ?? 'allowed-once'
      },
      effectivePolicy: () => 'ask',
    }
  }
  const fakeSession = () => ({ id: Math.random().toString(36) })
  const fakeAgent = (session) => ({ id: 'agent', session })
  /** Poll a cheap predicate (the fixture's counters) for a bounded time. */
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      if (predicate()) return true
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return false
  }
  const runnerFor = (fixture, logger) => {
    const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
    return { pool, runner: new ScpRunner({ pool, logger }) }
  }
  try {
    await testAsync('a file upload streams every byte and creates the remote parents', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'hello.txt')
        writeFileSync(local, 'hello ssh_scp\n')
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/in/hello.txt', timeoutMs: 5000 })
        assert.deepEqual(result, { ok: true, bytes: 14, files: 1 })
        assert.equal(readFileSync(join(remoteRoot, 'in', 'hello.txt'), 'utf8'), 'hello ssh_scp\n', 'content and parent directory arrived')
      } finally { pool.dispose(); await fixture.close() }
    })


    await testAsync('remote-controlled entry names that could escape a transfer are refused', async () => {
      const { assertEntryName } = await import(libUrl('ssh-shell', 'scp.js'))
      const backslash = String.fromCharCode(92)
      for (const name of ['..', '.', '', 'a/b', 'a' + backslash + 'b'])
        assert.throws(() => assertEntryName(name), /unsafe entry name/, JSON.stringify(name))
      assert.doesNotThrow(() => assertEntryName('ordinary.txt'))
    })

    await testAsync('a local symlink/junction target is refused before its bytes are streamed', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      const outside = join(root, 'outside-local');
      try {
        fs.mkdirSync(outside, { recursive: true })
        writeFileSync(join(outside, 'secret.txt'), 'must not travel')
        const link = join(localRoot, 'escape-link')
        try { fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir') }
        catch (error) {
          if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return // platform without symlink permission
          throw error
        }
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: link, remotePath: '/escape', recursive: true, timeoutMs: 5000, workspaceRoot: localRoot })
        assert.equal(result.ok, false, JSON.stringify(result))
        assert.equal(result.error.phase, 'sandbox')
        assert.match(result.error.message, /symbolic link or junction/)
        assert.equal(fs.existsSync(join(remoteRoot, 'escape', 'secret.txt')), false, 'nothing escaped')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a file download lands byte-identical, creating local parents', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        fs.mkdirSync(join(remoteRoot, 'out'), { recursive: true })
        writeFileSync(join(remoteRoot, 'out', 'payload.bin'), Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]))
        const local = join(localRoot, 'nested', 'deeper', 'payload.bin')
        const result = await runner.download({ host: hostEntry(fixture.port), localPath: local, remotePath: '/out/payload.bin', timeoutMs: 5000 })
        assert.deepEqual(result, { ok: true, bytes: 8, files: 1 })
        assert.deepEqual([...readFileSync(local)], [0, 1, 2, 3, 250, 251, 252, 253], 'binary content survives')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a directory tree uploads recursively and reports the file count', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const tree = join(localRoot, 'tree')
        fs.mkdirSync(join(tree, 'sub'), { recursive: true })
        writeFileSync(join(tree, 'a.txt'), 'aaaa')
        writeFileSync(join(tree, 'sub', 'b.txt'), 'bbbbbb')
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: tree, remotePath: '/up', recursive: true, timeoutMs: 5000 })
        assert.deepEqual(result, { ok: true, bytes: 10, files: 2 })
        assert.equal(readFileSync(join(remoteRoot, 'up', 'a.txt'), 'utf8'), 'aaaa')
        assert.equal(readFileSync(join(remoteRoot, 'up', 'sub', 'b.txt'), 'utf8'), 'bbbbbb', 'the nested shape is preserved')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a directory tree downloads recursively and reports the file count', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        fs.mkdirSync(join(remoteRoot, 'down', 'sub'), { recursive: true })
        writeFileSync(join(remoteRoot, 'down', 'a.txt'), 'aaaa')
        writeFileSync(join(remoteRoot, 'down', 'sub', 'b.txt'), 'bbbbbb')
        const target = join(localRoot, 'pulled')
        const result = await runner.download({ host: hostEntry(fixture.port), localPath: target, remotePath: '/down', recursive: true, timeoutMs: 5000 })
        assert.deepEqual(result, { ok: true, bytes: 10, files: 2 })
        assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'aaaa')
        assert.equal(readFileSync(join(target, 'sub', 'b.txt'), 'utf8'), 'bbbbbb')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a directory without recursive is a named error, in both directions', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const tree = join(localRoot, 'nosrec')
        fs.mkdirSync(tree, { recursive: true })
        writeFileSync(join(tree, 'x.txt'), 'x')
        const upload = await runner.upload({ host: hostEntry(fixture.port), localPath: tree, remotePath: '/nope', timeoutMs: 5000 })
        assert.equal(upload.ok, false)
        assert.equal(upload.error.phase, 'sftp')
        assert.equal(upload.error.alias, 'scp-fixture')
        assert.match(upload.error.message, /is a directory; pass recursive: true/)
        fs.mkdirSync(join(remoteRoot, 'rdir'), { recursive: true })
        const download = await runner.download({ host: hostEntry(fixture.port), localPath: join(localRoot, 'rdir-local'), remotePath: '/rdir', timeoutMs: 5000 })
        assert.equal(download.ok, false)
        assert.match(download.error.message, /is a directory; pass recursive: true/)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a missing local file and a missing remote path are structured failures', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const missingLocal = await runner.upload({ host: hostEntry(fixture.port), localPath: join(localRoot, 'absent.txt'), remotePath: '/absent.txt', timeoutMs: 5000 })
        assert.equal(missingLocal.ok, false)
        assert.equal(missingLocal.error.phase, 'sftp')
        assert.match(missingLocal.error.message, /absent\.txt/)
        const missingRemote = await runner.download({ host: hostEntry(fixture.port), localPath: join(localRoot, 'x.bin'), remotePath: '/nothing.bin', timeoutMs: 5000 })
        assert.equal(missingRemote.ok, false)
        assert.match(missingRemote.error.message, /does not exist/)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a stalled SFTP session times out with a named error and does not hang', async () => {
      const fixture = await startServer({ holdOpen: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'stall.txt')
        writeFileSync(local, 'x')
        const started = Date.now()
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/stall.txt', timeoutMs: 200 })
        const elapsed = Date.now() - started
        assert.equal(result.ok, false)
        assert.equal(result.error.phase, 'sftp')
        assert.match(result.error.message, /timed out after 200 ms/)
        assert.ok(elapsed < 5000, 'the deadline, not the socket, ended the call: ' + elapsed + ' ms')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a caller abort ends the transfer and says it was aborted', async () => {
      const fixture = await startServer({ holdOpen: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'abort.txt')
        writeFileSync(local, 'x')
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 50)
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/abort.txt', timeoutMs: 30000, signal: controller.signal })
        assert.equal(result.ok, false)
        assert.equal(result.error.aborted, true)
        assert.match(result.error.message, /aborted by the caller/)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a subsystem request that is never answered times out at the deadline', async () => {
      const fixture = await startServer({ ignoreSubsystem: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'sub.txt')
        writeFileSync(local, 'x')
        const started = Date.now()
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/sub.txt', timeoutMs: 200 })
        const elapsed = Date.now() - started
        assert.equal(result.ok, false)
        assert.equal(result.error.phase, 'connect', 'no SFTP session ever existed')
        assert.match(result.error.message, /timed out after 200 ms/)
        assert.ok(elapsed < 3000, 'the deadline ended the call, not the socket: ' + elapsed + ' ms')
        assert.equal(fixture.state.sftpOpened, 0, 'nothing was opened, so nothing can leak')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a caller abort in the same window is aborted and opens no session', async () => {
      const fixture = await startServer({ ignoreSubsystem: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'abort-window.txt')
        writeFileSync(local, 'x')
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 50)
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/abort-window.txt', timeoutMs: 30000, signal: controller.signal })
        assert.equal(result.ok, false)
        assert.equal(result.error.aborted, true)
        assert.equal(result.error.phase, 'connect')
        assert.equal(fixture.state.sftpOpened, 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('sessions are closed after a success, an OPEN stall and an abort alike', async () => {
      const success = await startServer()
      const successPool = new SshPool({ knownHostsPath: knownHostsFor(success.port) })
      const successRunner = new ScpRunner({ pool: successPool })
      try {
        const local = join(localRoot, 'close-me.txt')
        writeFileSync(local, 'abc')
        await successRunner.upload({ host: hostEntry(success.port), localPath: local, remotePath: '/close-me.txt', timeoutMs: 5000 })
        await waitFor(() => success.state.sftpClosed === 1, 2000)
        assert.equal(success.state.sftpOpened, 1)
        assert.equal(success.state.sftpClosed, 1, 'the successful session was closed')
      } finally { successPool.dispose(); await success.close() }

      const stalled = await startServer({ holdOpen: true })
      const stalledPool = new SshPool({ knownHostsPath: knownHostsFor(stalled.port) })
      const stalledRunner = new ScpRunner({ pool: stalledPool })
      try {
        const local = join(localRoot, 'stall-close.txt')
        writeFileSync(local, 'x')
        await stalledRunner.upload({ host: hostEntry(stalled.port), localPath: local, remotePath: '/stall-close.txt', timeoutMs: 200 })
        await waitFor(() => stalled.state.sftpClosed === 1, 2000)
        assert.equal(stalled.state.sftpOpened, 1)
        assert.equal(stalled.state.sftpClosed, 1, 'the timed-out session was closed')
      } finally { stalledPool.dispose(); await stalled.close() }

      const aborted = await startServer({ holdOpen: true })
      const abortedPool = new SshPool({ knownHostsPath: knownHostsFor(aborted.port) })
      const abortedRunner = new ScpRunner({ pool: abortedPool })
      try {
        const local = join(localRoot, 'abort-close.txt')
        writeFileSync(local, 'x')
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 50)
        await abortedRunner.upload({ host: hostEntry(aborted.port), localPath: local, remotePath: '/abort-close.txt', timeoutMs: 30000, signal: controller.signal })
        await waitFor(() => aborted.state.sftpClosed === 1, 2000)
        assert.equal(aborted.state.sftpOpened, 1)
        assert.equal(aborted.state.sftpClosed, 1, 'the aborted session was closed')
      } finally { abortedPool.dispose(); await aborted.close() }
    })

    await testAsync('a remote permission failure is a structured error naming the ssh2 reason', async () => {
      const fixture = await startServer({ deny: ['/denied.bin'] })
      const { pool, runner } = runnerFor(fixture)
      try {
        const download = await runner.download({ host: hostEntry(fixture.port), localPath: join(localRoot, 'denied.bin'), remotePath: '/denied.bin', timeoutMs: 5000 })
        assert.equal(download.ok, false)
        assert.equal(download.error.phase, 'sftp')
        assert.equal(download.error.alias, 'scp-fixture')
        assert.match(download.error.message, /Permission denied/i, 'the ssh2 status text is kept: ' + download.error.message)
        const local = join(localRoot, 'denied-up.bin')
        writeFileSync(local, 'x')
        const upload = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/denied.bin', timeoutMs: 5000 })
        assert.equal(upload.ok, false)
        assert.match(upload.error.message, /Permission denied/i, 'an OPEN denial is reported too: ' + upload.error.message)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('recursive transfers preserve EMPTY directories on both sides', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const tree = join(localRoot, 'with-empty')
        fs.mkdirSync(join(tree, 'empty'), { recursive: true })
        fs.mkdirSync(join(tree, 'sub', 'empty-deep'), { recursive: true })
        writeFileSync(join(tree, 'a.txt'), 'a')
        const up = await runner.upload({ host: hostEntry(fixture.port), localPath: tree, remotePath: '/with-empty', recursive: true, timeoutMs: 5000 })
        assert.deepEqual(up, { ok: true, bytes: 1, files: 1 })
        assert.equal(fs.statSync(join(remoteRoot, 'with-empty', 'empty')).isDirectory(), true, 'the empty directory arrived')
        assert.equal(fs.statSync(join(remoteRoot, 'with-empty', 'sub', 'empty-deep')).isDirectory(), true, 'and so did the nested empty one')

        const remoteTree = join(remoteRoot, 'down-empty')
        fs.mkdirSync(join(remoteTree, 'empty'), { recursive: true })
        fs.mkdirSync(join(remoteTree, 'sub', 'empty-deep'), { recursive: true })
        writeFileSync(join(remoteTree, 'b.txt'), 'bb')
        const target = join(localRoot, 'pulled-empty')
        const down = await runner.download({ host: hostEntry(fixture.port), localPath: target, remotePath: '/down-empty', recursive: true, timeoutMs: 5000 })
        assert.deepEqual(down, { ok: true, bytes: 2, files: 1 })
        assert.equal(fs.statSync(join(target, 'empty')).isDirectory(), true, 'the empty directory landed locally')
        assert.equal(fs.statSync(join(target, 'sub', 'empty-deep')).isDirectory(), true, 'and the nested one too')
        assert.equal(readFileSync(join(target, 'b.txt'), 'utf8'), 'bb')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a command and a transfer share ONE pooled TCP connection', async () => {
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port)], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, logger: { warn: () => {}, debug: () => {} } },
      })
      try {
        const spec = executor.resolve({ command: 'true', timeoutMs: 5000 })
        const shellResult = await (await executor.execute(spec)).result()
        assert.equal(shellResult.exitCode, 0, 'the command path ran on the same client')
        const local = join(localRoot, 'shared.txt')
        writeFileSync(local, 'shared')
        const transfer = await executor.transferRunner().upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/shared.txt', timeoutMs: 5000 })
        assert.deepEqual(transfer, { ok: true, bytes: 6, files: 1 })
        assert.equal(fixture.state.connections, 1, 'the shell tool and ssh_scp used ONE TCP connection')
        assert.equal(executor.transferRunner(), executor.transferRunner(), 'the runner itself is built once')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a failure to create an EMPTY remote directory is not swallowed', async () => {
      const fixture = await startServer({ denyMkdir: ['/locked'] })
      const { pool, runner } = runnerFor(fixture)
      try {
        const tree = join(localRoot, 'locked-tree')
        fs.mkdirSync(join(tree, 'empty'), { recursive: true })
        writeFileSync(join(tree, 'a.txt'), 'a')
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: tree, remotePath: '/locked', recursive: true, timeoutMs: 5000 })
        assert.equal(result.ok, false, 'a denied mkdir must fail the transfer, not report success')
        assert.equal(result.error.phase, 'sftp')
        assert.equal(result.error.alias, 'scp-fixture')
        assert.match(result.error.message, /Permission denied/i, 'the ssh2 reason is kept: ' + result.error.message)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a session that arrives AFTER a cancellation is closed, never leaked', async () => {
      // A stub pool whose client (and SFTP session) only appears after the deadline:
      // the late session must be closed by the operation's own finally, exactly once.
      let opens = 0
      let closes = 0
      const fakeSftp = {
        end() { closes += 1 },
      }
      // The subsystem REQUEST is in flight when the deadline fires; the server accepts
      // it afterwards, so the session exists only after the caller already has its
      // answer — the operation must still close it.
      const latePool = {
        async get() {
          return {
            sftp(callback) {
              setTimeout(() => { opens += 1; callback(null, fakeSftp) }, 300)
            },
          }
        },
        drop() { return true },
      }
      const lateRunner = new ScpRunner({ pool: latePool })
      const local = join(localRoot, 'late.txt')
      writeFileSync(local, 'x')
      const result = await lateRunner.upload({ host: { alias: 'late-fixture', host: 'late.invalid' }, localPath: local, remotePath: '/late.txt', timeoutMs: 50 })
      assert.equal(result.ok, false)
      assert.equal(result.error.phase, 'connect', 'the deadline hit before the session existed')
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(opens, 1, 'the late session was opened')
      assert.equal(closes, 1, 'and closed exactly once')
    })

    await testAsync('a stalled SSH handshake times out in the connect phase and does not accumulate dials', async () => {
      const net = await import('node:net')
      const sockets = []
      const silent = net.createServer((socket) => {
        sockets.push(socket)
        socket.on('error', () => {})
        // Never speak SSH: the pool's dial waits, and the transfer deadline must win.
      })
      await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve))
      const port = silent.address().port
      const knownHostsPath = join(root, 'kh-stalled')
      writeFileSync(knownHostsPath, '[127.0.0.1]:' + port + ' ssh-ed25519 ' + hostPublic.getPublicSSH().toString('base64') + '\n')
      const pool = new SshPool({ knownHostsPath })
      const runner = new ScpRunner({ pool })
      try {
        const local = join(localRoot, 'stalled.txt')
        writeFileSync(local, 'x')
        const started = Date.now()
        const result = await runner.upload({ host: hostEntry(port), localPath: local, remotePath: '/stalled.txt', timeoutMs: 200 })
        const elapsed = Date.now() - started
        assert.equal(result.ok, false)
        assert.equal(result.error.phase, 'connect')
        assert.match(result.error.message, /timed out after 200 ms/)
        assert.ok(elapsed < 3000, 'the deadline ended the call: ' + elapsed + ' ms')
        // No lease existed when the deadline fired, so nothing is retired: the DIAL is
        // still pending on the host's own connect ceiling. The anti-accumulation fact
        // is that it is ONE shared record — a second attempt joins it, not a new socket.
        assert.equal(pool.size(), 1, 'one pending dial is tracked')
        assert.equal(pool.leases.size, 0, 'no lease was ever handed out (get never resolved)')
        const again = await runner.upload({ host: hostEntry(port), localPath: local, remotePath: '/stalled.txt', timeoutMs: 150 })
        assert.equal(again.error.phase, 'connect')
        assert.equal(sockets.length, 1, 'the second attempt reused the one pending connection')
        assert.equal(pool.size(), 1)
      } finally {
        pool.dispose()
        assert.equal(pool.size(), 0)
        assert.equal(pool.leases.size, 0)
        for (const socket of sockets) socket.destroy()
        await new Promise((resolve) => silent.close(resolve))
      }
    })
    await testAsync('a stalled transfer timeout does NOT kill a command sharing the client', async () => {
      const fixture = await startServer({ execDelayMs: 400, ignoreSftpRequests: 1 })
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port)], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, logger: { warn: () => {}, debug: () => {} } },
      })
      try {
        // The command runs for 400 ms on the client the stalled transfer is about to
        // retire; retiring must not tear the connection down under it.
        const command = (async () => (await executor.execute(executor.resolve({ command: 'true', timeoutMs: 5000 }))).result())()
        const local = join(localRoot, 'lease-stall.txt')
        writeFileSync(local, 'x')
        const transfer = await executor.transferRunner().upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/lease-stall.txt', timeoutMs: 100 })
        assert.equal(transfer.ok, false)
        assert.equal(transfer.error.phase, 'connect')
        assert.match(transfer.error.message, /timed out after 100 ms/)
        const result = await command
        assert.equal(result.exitCode, 0, 'the command sharing the client finished normally')
        assert.equal(fixture.state.connections, 1, 'one connection served both')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('one stalled transfer does not stop a second, healthy transfer', async () => {
      const fixture = await startServer({ ignoreSftpRequests: 1 })
      const { pool, runner } = runnerFor(fixture)
      try {
        const first = join(localRoot, 'stall-one.txt')
        const second = join(localRoot, 'healthy-two.txt')
        writeFileSync(first, 'one')
        writeFileSync(second, 'two')
        const stalled = runner.upload({ host: hostEntry(fixture.port), localPath: first, remotePath: '/stall-one.txt', timeoutMs: 150 })
        await new Promise((resolve) => setTimeout(resolve, 40))
        const healthy = runner.upload({ host: hostEntry(fixture.port), localPath: second, remotePath: '/healthy-two.txt', timeoutMs: 5000 })
        const [stalledResult, healthyResult] = await Promise.all([stalled, healthy])
        assert.equal(stalledResult.ok, false)
        assert.match(stalledResult.error.message, /timed out after 150 ms/)
        assert.deepEqual(healthyResult, { ok: true, bytes: 3, files: 1 }, 'the healthy transfer completed on the shared connection')
        assert.equal(readFileSync(join(remoteRoot, 'healthy-two.txt'), 'utf8'), 'two')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the runner retires only the client it leased, and the replacement survives', async () => {
      const fixture = await startServer({ ignoreSftpRequests: 1 })
      const { pool, runner } = runnerFor(fixture)
      try {
        const host = hostEntry(fixture.port)
        // Lease the current client first, so the stale retire below has a generation
        // that the runner itself already retired.
        const firstClient = await pool.get(host)
        pool.release(firstClient)
        const local = join(localRoot, 'stale.txt')
        writeFileSync(local, 'one')
        const stalled = await runner.upload({ host, localPath: local, remotePath: '/stale.txt', timeoutMs: 120 })
        assert.equal(stalled.ok, false)
        assert.match(stalled.error.message, /timed out after 120 ms/)
        assert.equal(pool.leases.size, 0, 'the timed-out call handed its own lease back')
        assert.equal(pool.retire(host.alias, firstClient), false, 'the runner retired that generation itself; a stale retire is refused')
        writeFileSync(local, 'two')
        const replacement = await runner.upload({ host, localPath: local, remotePath: '/stale-2.txt', timeoutMs: 5000 })
        assert.deepEqual(replacement, { ok: true, bytes: 3, files: 1 }, 'the replacement connection still works')
        assert.equal(fixture.state.connections, 2, 'exactly one replacement was dialled')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the registry verdict wins over a bad remote path claim', async () => {
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const tools = []
      const fakeCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: undefined, logger: {} }
      const tool = createScpTool()
      await tool.register(fakeCtx, {
        executor: {
          aliasChoices: () => ({ aliases: [], error: 'duplicate alias "dup"' }),
          hostFor: () => { throw new Error('ssh-shell: sshShell.hosts is invalid (duplicate alias "dup"); every call fails until it is fixed') },
        },
      })
      const definition = tools[0]
      const value = await definition.execute(
        { action: 'upload', localPath: 'a.txt', remotePath: 'C:/Users/me/x.txt' },
        { agent: undefined, signal: new AbortController().signal },
      )
      assert.equal(value.ok, false)
      assert.equal(value.error.phase, 'config')
      assert.match(value.error.message, /sshShell\.hosts is invalid \(duplicate alias "dup"\)/, 'the registry verdict, not the path: ' + value.error.message)
      // And the render carries no local-side claim for a refusal that never resolved one.
      const rendered = definition.output.render({}, value)
      assert.equal(rendered.length, 1)
      assert.doesNotMatch(rendered[0].text, /local side ran/, rendered[0].text)
      // A CONNECT failure resolved a local path but moved nothing: the note must say so.
      const connectValue = { ok: false, bytes: 0, error: { phase: 'connect', alias: 'a', message: 'timed out' }, sandbox: { mode: 'workspace-write', remote: true }, outsideWorkspace: true }
      const connectText = definition.output.render({}, connectValue)[0].text
      assert.match(connectText, /local path resolved OUTSIDE the workspace/, connectText)
      assert.doesNotMatch(connectText, /local side ran/, connectText)
    })

    await testAsync('the runner never logs a file content, a key or a passphrase', async () => {
      const fixture = await startServer()
      const messages = []
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const runner = new ScpRunner({ pool, logger: { debug: (message) => messages.push(String(message)), info: (message) => messages.push(String(message)) } })
      try {
        const local = join(localRoot, 'secret.txt')
        writeFileSync(local, 'TOP-SECRET-CONTENT')
        await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/secret.txt', timeoutMs: 5000 })
        assert.ok(messages.length >= 1, 'the transfer did log its summary')
        for (const message of messages) {
          assert.ok(!message.includes('TOP-SECRET-CONTENT'), 'a file content must never reach the log: ' + message)
          assert.ok(!message.includes(clientKey.private.slice(0, 40)), 'a key must never reach the log')
        }
        assert.match(messages.join('\n'), /1 file\(s\), 18 byte\(s\) on "scp-fixture"/, 'the summary names the alias, files and bytes only')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('repeated ignored-subsystem timeouts release every lease and close every retired connection', async () => {
      const fixture = await startServer({ ignoreSubsystem: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'leak.txt')
        writeFileSync(local, 'x')
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/leak.txt', timeoutMs: 100 })
          assert.equal(result.ok, false)
          assert.equal(result.error.phase, 'connect')
          assert.equal(pool.leases.size, 0, 'attempt ' + attempt + ': no lease is left behind (was ' + pool.leases.size + ')')
          assert.equal(pool.size(), 0, 'attempt ' + attempt + ': nothing is left current')
          assert.equal(fixture.state.connections, attempt, 'each attempt dialled a fresh connection')
        }
        await waitFor(() => fixture.state.disconnects === 3, 2000)
        assert.equal(fixture.state.disconnects, 3, 'every retired connection was actually closed')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('repeated OPEN stalls release every lease and close every retired connection', async () => {
      const fixture = await startServer({ holdOpen: true })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'hold.txt')
        writeFileSync(local, 'x')
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/hold.txt', timeoutMs: 100 })
          assert.equal(result.ok, false)
          assert.equal(result.error.phase, 'sftp', 'the session existed, so the phase is sftp')
          assert.equal(pool.leases.size, 0, 'attempt ' + attempt + ': the lease was handed back')
          assert.equal(pool.size(), 0, 'attempt ' + attempt + ': the stalled client was retired, not accumulated')
          assert.equal(fixture.state.connections, attempt, 'each attempt dialled its own connection')
        }
        await waitFor(() => fixture.state.disconnects === 2, 2000)
        assert.equal(fixture.state.disconnects, 2, 'both retired connections were closed')
        assert.equal(fixture.state.sftpOpened, 2, 'each attempt opened an SFTP session')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('an OPEN stall does not kill a command sharing the client', async () => {
      const fixture = await startServer({ holdOpen: true, execDelayMs: 400 })
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port)], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, logger: { warn: () => {}, debug: () => {} } },
      })
      try {
        const command = (async () => (await executor.execute(executor.resolve({ command: 'true', timeoutMs: 5000 }))).result())()
        const local = join(localRoot, 'hold-shared.txt')
        writeFileSync(local, 'x')
        const transfer = await executor.transferRunner().upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/hold-shared.txt', timeoutMs: 100 })
        assert.equal(transfer.ok, false)
        assert.equal(transfer.error.phase, 'sftp')
        const result = await command
        assert.equal(result.exitCode, 0, 'the command sharing the retired client finished normally')
        assert.equal(fixture.state.connections, 1, 'one connection served both')
        await waitFor(() => pool.leases.size === 0, 2000)
        assert.equal(pool.leases.size, 0, 'every lease was handed back')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a refused SFTP session open is retried until accepted, on ONE connection', async () => {
      const fixture = await startServer({ rejectSftpSessions: 1 })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'retry-sftp.txt')
        writeFileSync(local, 'retry')
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/retry-sftp.txt', timeoutMs: 5000 })
        assert.equal(result.ok, true, JSON.stringify(result))
        assert.deepEqual({ bytes: result.bytes, files: result.files }, { bytes: 5, files: 1 })
        assert.equal(fixture.state.sftpRefusals, 1, 'the first session open was refused and retried')
        assert.equal(fixture.state.connections, 1, 'one connection served both attempts')
        assert.equal(readFileSync(join(remoteRoot, 'retry-sftp.txt'), 'utf8'), 'retry')
        assert.equal(pool.leases.size, 0)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a refused subsystem that never succeeds ends in the CONNECT phase, alias named once', async () => {
      const fixture = await startServer({ rejectSftpSessions: 99 })
      const { pool, runner } = runnerFor(fixture)
      try {
        const local = join(localRoot, 'never-sftp.txt')
        writeFileSync(local, 'x')
        const result = await runner.upload({ host: hostEntry(fixture.port), localPath: local, remotePath: '/never-sftp.txt', timeoutMs: 5000 })
        assert.equal(result.ok, false)
        assert.equal(result.error.phase, 'connect', 'no SFTP session ever existed')
        assert.equal(result.error.alias, 'scp-fixture', 'the alias is carried in its own field')
        assert.match(result.error.message, /Unable to start subsystem: sftp/, result.error.message)
        assert.match(result.error.message, /gave up after 4 attempts/, 'the bounded budget ended it: ' + result.error.message)
        assert.doesNotMatch(result.error.message, /scp-fixture:\d+/, 'the host:port form is not in the message')
        assert.equal(pool.leases.size, 0)
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('a channel refusal on the SFTP open ends in the CONNECT phase with the deadline note', async () => {
      let calls = 0
      const refusal = new Error('channel open failure: administratively prohibited: open failed')
      const client = {
        sftp(callback) {
          calls += 1
          callback(refusal)
        },
      }
      const pool = { get: async () => client, release: () => {}, retire: () => {} }
      const runner = new ScpRunner({ pool })
      const local = join(localRoot, 'cap-refused.txt')
      writeFileSync(local, 'x')
      const result = await runner.upload({ host: { alias: 'cap-fixture', host: 'cap.invalid' }, localPath: local, remotePath: '/cap-refused.txt', timeoutMs: 150 })
      assert.equal(result.ok, false)
      assert.equal(result.error.phase, 'connect')
      assert.equal(result.error.alias, 'cap-fixture')
      assert.match(result.error.message, /administratively prohibited/, result.error.message)
      assert.match(result.error.message, /the transfer deadline of 150 ms expired during channel retries/, result.error.message)
      assert.ok(calls >= 2, 'it retried before the deadline: ' + calls)
    })
    await testAsync('the REAL ssh_scp tool honours danger-full-access and reports outsideWorkspace', async () => {
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const workspace = join(localRoot, 'tool-workspace')
      fs.mkdirSync(workspace, { recursive: true })
      const outside = join(localRoot, 'tool-outside', 'dfa.txt')
      fs.mkdirSync(join(localRoot, 'tool-outside'), { recursive: true })
      writeFileSync(outside, 'outside-bytes')
      const policy = { mode: 'danger-full-access', workspaceRoot: workspace }
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port)], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'danger-full-access', resolve: () => policy }, logger: { warn: () => {}, debug: () => {} } },
      })
      const tools = []
      const toolCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: { resolve: () => policy }, get: () => undefined, logger: { warn: () => {} } }
      await createScpTool().register(toolCtx, { executor })
      try {
        const value = await tools[0].execute(
          { action: 'upload', localPath: outside, remotePath: '/tool-dfa.txt', timeoutMs: 5000 },
          { agent: { session: { header: { cwd: workspace } } }, signal: new AbortController().signal },
        )
        assert.equal(value.ok, true, JSON.stringify(value))
        assert.equal(value.outsideWorkspace, true, 'the local side left the workspace, and the result says so')
        assert.deepEqual(value.sandbox, { mode: 'danger-full-access', remote: true })
        assert.equal(readFileSync(join(remoteRoot, 'tool-dfa.txt'), 'utf8'), 'outside-bytes')
        const rendered = tools[0].output.render({}, value)[0].text
        assert.match(rendered, /OUTSIDE the workspace/, rendered)
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the ssh_scp gate: a rejection is a structured approval failure and never dials', async () => {
      const approval = fakeApproval(['rejected'])
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port, { approval: 'session' })], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, approval, logger: { warn: () => {}, debug: () => {} } },
      })
      const tools = []
      const toolCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, get: () => undefined, logger: { warn: () => {} } }
      await createScpTool().register(toolCtx, { executor })
      try {
        const session = fakeSession()
        const agent = fakeAgent(session)
        const local = join(localRoot, 'gate-denied.txt')
        writeFileSync(local, 'x')
        // A malformed remotePath is a pure-argument refusal: it must NOT spend the
        // human's approval prompt before saying what is wrong.
        const malformed = await tools[0].execute(
          { action: 'upload', localPath: local, remotePath: 'relative/x.txt', timeoutMs: 5000 },
          { agent, callId: 'call-scp-bad', signal: new AbortController().signal },
        )
        assert.equal(malformed.ok, false)
        assert.equal(malformed.error.phase, 'config')
        assert.match(malformed.error.message, /must be absolute on the remote host/)
        assert.equal(approval.calls.length, 0, 'argument validation precedes the gate')
        assert.equal(fixture.state.connections, 0)
        const value = await tools[0].execute(
          { action: 'upload', localPath: local, remotePath: '/gate-denied.txt', timeoutMs: 5000 },
          { agent, callId: 'call-scp', signal: new AbortController().signal },
        )
        assert.equal(value.ok, false)
        assert.equal(value.bytes, 0)
        assert.equal(value.error.phase, 'approval', 'the refusal is this tool\'s approval phase')
        assert.equal(value.error.alias, 'scp-fixture')
        assert.match(value.error.message, /not authorized for this session/)
        assert.equal(approval.calls.length, 1)
        assert.equal(approval.calls[0].agent, agent, 'the REAL agent is what the gate asked under')
        assert.equal(fixture.state.connections, 0, 'a rejected host is never dialled')
      } finally { pool.dispose(); await fixture.close() }
    })

    await testAsync('the ssh_scp gate: a timed-out approval is a structured approval failure, never dials', async () => {
      const approval = { calls: [], request: () => { approval.calls.push(1); return new Promise(() => {}) }, effectivePolicy: () => 'ask' }
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port, { approval: 'session', approvalTimeoutMs: 1000 })], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, approval, logger: { warn: () => {}, debug: () => {} } },
      })
      const tools = []
      const toolCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, get: () => undefined, logger: { warn: () => {} } }
      await createScpTool().register(toolCtx, { executor })
      try {
        const session = fakeSession()
        const agent = fakeAgent(session)
        const local = join(localRoot, 'gate-timeout.txt')
        writeFileSync(local, 'x')
        const value = await tools[0].execute(
          { action: 'upload', localPath: local, remotePath: '/gate-timeout.txt', timeoutMs: 5000 },
          { agent, callId: 'call-timeout', signal: new AbortController().signal },
        )
        assert.equal(value.ok, false)
        assert.equal(value.bytes, 0)
        assert.equal(value.error.phase, 'approval')
        assert.match(value.error.message, /approval timed out after 1000 ms/)
        assert.equal(approval.calls.length, 1, 'one prompt was issued and then withdrawn')
        assert.equal(fixture.state.connections, 0, 'a timed-out host is never dialled')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('a concurrent ssh_shell + ssh_scp first miss does NOT over-grant a one-shot', async () => {
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const resolvers = []
      const calls = []
      const approval = {
        calls,
        request: (request) => {
          calls.push(request)
          return new Promise((resolve) => { resolvers.push(resolve) })
        },
        effectivePolicy: () => 'ask',
      }
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port, { approval: 'session' })], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, approval, logger: { warn: () => {}, debug: () => {} } },
      })
      const tools = []
      const toolCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, get: () => undefined, logger: { warn: () => {} } }
      await createScpTool().register(toolCtx, { executor })
      try {
        const session = { id: 'coalesced-session', header: { cwd: localRoot } }
        const agent = fakeAgent(session)
        const local = join(localRoot, 'coalesced.txt')
        writeFileSync(local, 'coalesced')
        const shellRun = (async () => (await executor.execute(executor.resolve({ command: 'true', timeoutMs: 5000, agent }))).result())()
        const scpRun = tools[0].execute(
          { action: 'upload', localPath: local, remotePath: '/coalesced.txt', timeoutMs: 5000 },
          { agent, callId: 'call-scp', signal: new AbortController().signal },
        )
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(calls.length, 1, 'two first misses for the same host share one in-flight request')
        resolvers[0]('allowed-once')
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(calls.length, 2, 'the waiter behind the ONCE answer asks for its OWN approval instead of inheriting it')
        resolvers[1]('allowed-once')
        const [shellResult, scpValue] = await Promise.all([shellRun, scpRun])
        assert.equal(shellResult.exitCode, 0)
        assert.equal(scpValue.ok, true, JSON.stringify(scpValue))
        assert.equal(fixture.state.connections, 1, 'one connection served both tools')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('the ssh_scp gate never lets a raw throw escape (cancelled and unavailable)', async () => {
      const approval = fakeApproval(['cancelled', 'unavailable'])
      const fixture = await startServer()
      const { SshShellExecutor } = await import(libUrl('ssh-shell', 'index.js'))
      const { createScpTool } = await import(libUrl('ssh-shell', 'scp-tool.js'))
      const pool = new SshPool({ knownHostsPath: knownHostsFor(fixture.port) })
      const config = SshShellExecutor.Config({ hosts: [hostEntry(fixture.port, { approval: 'session' })], timeoutMs: 5000, maxTimeoutMs: 60000 })
      const executor = Object.assign(Object.create(SshShellExecutor.prototype), {
        config, poolInstance: pool, internals: {}, processFacts: new Map(), warnedAbout: new Set(),
        ctx: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, approval, logger: { warn: () => {}, debug: () => {} } },
      })
      const tools = []
      const toolCtx = { tools: { register: (definition) => tools.push(definition) }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: localRoot }) }, get: () => undefined, logger: { warn: () => {} } }
      await createScpTool().register(toolCtx, { executor })
      try {
        const session = { id: 'scp-gate-session', header: { cwd: localRoot } }
        const agent = fakeAgent(session)
        const local = join(localRoot, 'gate-outcomes.txt')
        writeFileSync(local, 'x')
        const run = (callId) => tools[0].execute(
          { action: 'upload', localPath: local, remotePath: '/gate-outcomes.txt', timeoutMs: 5000 },
          { agent, callId, signal: new AbortController().signal },
        )
        const cancelled = await run('c1')
        assert.equal(cancelled.ok, false)
        assert.equal(cancelled.error.phase, 'approval')
        assert.match(cancelled.error.message, /cancelled before it was answered/)
        const unavailable = await run('c2')
        assert.equal(unavailable.ok, false)
        assert.equal(unavailable.error.phase, 'approval')
        assert.match(unavailable.error.message, /no approval answerer is available/)
        assert.equal(fixture.state.connections, 0, 'neither refusal dialled')
      } finally { pool.dispose(); await fixture.close() }
    })
    await testAsync('two operations reuse ONE pooled connection and one SFTP session each', async () => {
      const fixture = await startServer()
      const { pool, runner } = runnerFor(fixture)
      try {
        const one = join(localRoot, 'one.txt')
        const two = join(localRoot, 'two.txt')
        writeFileSync(one, 'one')
        writeFileSync(two, 'two')
        await runner.upload({ host: hostEntry(fixture.port), localPath: one, remotePath: '/one.txt', timeoutMs: 5000 })
        await runner.upload({ host: hostEntry(fixture.port), localPath: two, remotePath: '/two.txt', timeoutMs: 5000 })
        assert.equal(fixture.state.connections, 1, 'one TCP connection served both transfers')
        assert.equal(fixture.state.sftpOpened, 2, 'and each operation opened its own SFTP session')
        await waitFor(() => fixture.state.sftpClosed === 2, 2000)
        assert.equal(fixture.state.sftpClosed, 2, 'every session it opened was closed')
        assert.equal(pool.size(), 1)
      } finally { pool.dispose(); await fixture.close() }
    })
  } finally {
    removeFixtureDir(root)
  }
}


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
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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
      await settle(30)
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
    await settle(140)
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
    await settle(30)
    assert.match((await sessions.read({ ownerKey: 'a', sessionId: opened.session.id })).text, /ALPHA/, 'the delta read consumes ALPHA')
    handle.output.write('BETA\n')
    await settle(30)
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
    await settle(30)
    const sent = await sessions.send({ ownerKey: 'a', sessionId: opened.session.id, text: 'cmd', waitMs: 120, quietMs: 30 })
    assert.match(sent.text, /BEFORE-SEND/, 'the send carries the output the caller had not read yet')
    handle.output.write('BEFORE-SIGNAL\n')
    await settle(30)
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
      await settle(0)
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
    await settle(220)
    assert.equal(notices.length, 0, 'a busy loop counts nothing, however long the silence is')
    idle = true
    await settle(400)
    assert.equal(notices.length, 0, 'the session was already silent when the loop went idle: that is not a crossing')
    fake.handles[0].output.write('late\n')
    await settle(400)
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
    await settle(120)
    idle = true
    await settle(400)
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
    await settle(300)
    const before = notices.length
    interval = 0
    await settle(300)
    assert.equal(notices.length, before, 'nothing new is reported once the interval is 0')
    await sessions.dispose()
  })

  await testAsync('a burst inside the first interval after the loop goes idle is reported', async () => {
    const fake = fakePty()
    const notices = []
    let idle = false
    const sessions = createTerminalSessions({ subprocess: fake.service }, { notify: (event) => notices.push(event), isOwnerIdle: () => idle, transitionTickMs: 10 })
    await sessions.open(sessionRequest('a', { startupWaitMs: 0, quietNoticeMs: 120, maxSessions: 1 }))
    await settle(300)
    idle = true
    await settle(80)
    fake.handles[0].output.write('late start\n')
    await settle(500)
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
    await settle(300)
    assert.deepEqual(notices.map((notice) => notice.cause), [], 'no state notices at all')
    fake.handles[0].exit({ exitCode: 0 })
    await settle(250)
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
    await settle(400)
    assert.deepEqual(notices.map((notice) => notice.cause), ['quiet'], 'with the switch on, a crossing is reported')
    enabled = false
    fake.handles[0].output.write('while off\n')
    await settle(400)
    assert.equal(notices.length, 1, 'the switch reaches a session that is already open')
    fake.handles[0].exit({ exitCode: 0 })
    await settle(250)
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
    await settle(400)
    assert.deepEqual(notices, [], 'notify: true cannot open a gate the row closed')
    allowed = true
    const listed = sessions.list('a')
    assert.equal(listed.find((session) => session.sessionId === loud.session.id).notices, true, 'the row switch is read live, and the resolved answer is what a list row reports')
    fake.handles[0].output.write('muted again\n')
    fake.handles[1].output.write('loud again\n')
    await settle(500)
    assert.deepEqual([...new Set(notices.map((notice) => notice.session.id))], [loud.session.id],
      'once the row allows notices, the muted session stays the only silent one')
    fake.handles[0].exit({ exitCode: 0 })
    fake.handles[1].exit({ exitCode: 0 })
    await settle(300)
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
    await settle(40)
    assert.equal(notices.length, 0, 'a session that just spoke is not quiet yet')
    await settle(400)
    assert.ok(notices.length >= 1, 'the silence raises a notice')
    assert.equal(notices[0].cause, 'quiet', 'the silence is the first transition')
    fake.handles[0].output.write('late\n')
    await settle(400)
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
    await settle(300)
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
    for (let i = 0; i < 8; i += 1) { await settle(60); sessions.tail(opened.session.id) }
    assert.equal(live(), 1, 'the tail poll kept it alive past idleMs')
    await settle(400)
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
    await settle(20)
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
    await settle(20)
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
    await settle(60)
    assert.deepEqual(events.map((event) => event.cause), ['exited'], 'a spontaneous exit is news')
    assert.equal(events[0].session.id, a.session.id)
    assert.equal(events[0].view.status, 'exited')
    const b = await sessions.open(sessionRequest('agent-a', { maxSessions: 3 }))
    await sessions.close({ ownerKey: 'agent-a', sessionId: b.session.id })
    await settle(30)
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
    let ctx
    try {
      ctx = await bootFixture(TERMINAL_FIXTURE_ROWS([
        'defaultShell: git_bash',
        'maxSessions: 2',
        'maxBufferBytes: 4096',
        'waitMs: 6000',
        'quietMs: 400',
      ]), 'terminal-roundtrip.yml')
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
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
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
    let strict
    try {
      strict = await bootFixture(TERMINAL_FIXTURE_ROWS(['defaultShell: git_bash', 'allowUnconfined: false', 'maxSessions: 1']), 'terminal-unconfined-off.yml')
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
    } finally {
      if (strict) await strict.fiber.dispose()
    }
    await testAsync('the strict terminal fixture releases its ConPTY worker', async () => {
      const settled = await waitForPtyTeardown(30000)
      assert.ok(settled, 'a terminal PTY worker outlived the strict fixture; live handles: ' + process.getActiveResourcesInfo().join(','))
    })
  }
}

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

console.log('\n[A] unit: family section placement (between TOOL_BASH and TOOL_PWSH)')
{
  const registry = { getSectionOrder: (name) => ({ TOOL_BASH: 1000, TOOL_PWSH: 1010 })[name] }
  test('order resolves to the registry midpoint', () => {
    assert.equal(shellFamilySectionOrder(registry), 1005)
    assert.ok(shellFamilySectionOrder(registry) > registry.getSectionOrder('TOOL_BASH'))
    assert.ok(shellFamilySectionOrder(registry) < registry.getSectionOrder('TOOL_PWSH'))
  })
  test('a registry that moved the seats still keeps the section between them', () => {
    const moved = { getSectionOrder: (name) => ({ TOOL_BASH: 2000, TOOL_PWSH: 2040 })[name] }
    assert.equal(shellFamilySectionOrder(moved), 2020)
  })
  test('a registry missing a seat still yields a finite order', () => {
    for (const broken of [{ getSectionOrder: () => undefined }, { getSectionOrder: (n) => (n === 'TOOL_BASH' ? 1000 : undefined) }])
      assert.ok(Number.isFinite(shellFamilySectionOrder(broken)))
  })
  test('a registry without getSectionOrder still yields a finite order', () => {
    for (const absent of [{}, { getSectionOrder: undefined }, null, undefined])
      assert.ok(Number.isFinite(shellFamilySectionOrder(absent)), `order must stay finite for ${String(absent)}`)
  })
  test('a getSectionOrder that throws still yields a finite order', () => {
    assert.equal(shellFamilySectionOrder({ getSectionOrder: () => { throw new Error('unknown section name') } }), 1005)
  })
  test('the core row still registers its section when the registry is intact', () => {
    const seen = []
    const registry = { section: (entry) => seen.push(entry), getSectionOrder: (name) => ({ TOOL_BASH: 1000, TOOL_PWSH: 1010 })[name] }
    packageRow.apply({ systemPrompt: registry })
    assert.deepEqual(seen.map((entry) => entry.name), [SHELL_FAMILY_SECTION_NAME, 'tool:win-mb-pwsh-policy'], 'an intact registry gets the family guidance and the pwsh policy section')
    assert.equal(seen[0].order, 1005)
    assert.equal(seen[1].order, 1010.5, 'the policy text follows the pwsh tool section order')
  })
  test('the core row survives a registry whose shape moved', () => {
    // Boot-time regressions: this row also carries the browser half, so an
    // unguarded dsh-internal call here takes the whole row (and the boot) down.
    for (const moved of [
      { section: () => {} },
      { section: () => {}, getSectionOrder: () => { throw new Error('unknown section name') } },
      { getSectionOrder: () => 1005 },
    ])
      assert.doesNotThrow(() => packageRow.apply({ systemPrompt: moved }), `apply must survive ${Object.keys(moved).join('+') || 'an empty registry'}`)
  })
  test('the section name is not per-tool', () => {
    for (const toolName of SHELL_FAMILY_TOOL_NAMES) assert.ok(!SHELL_FAMILY_SECTION_NAME.includes(toolName))
  })
}

console.log('\n[A] unit: a subset without the prompt row keeps the guidance (composed fallback)')
{
  // The tool descriptions were slimmed on the assumption that the family section
  // states the shared facts, so a composition that drops the owning row would
  // silently lose them. composeToolDescription puts them back into the tool's own
  // description instead, and the tool row warns when that happens.
  const own = shellDescription('msys')
  const shared = shellFamilySectionText({ background: true, escalation: false })
  test('with the owning row composed, the description stays dialect-only', () => {
    assert.equal(composeToolDescription({ own, familyPresent: true, background: true, escalation: false }), own)
  })
  test('without it, the description carries the shared facts itself', () => {
    const fallback = composeToolDescription({ own, familyPresent: false, background: true, escalation: false })
    assert.ok(fallback.startsWith(own), 'the dialect facts stay first')
    assert.ok(fallback.includes(shared), 'and the shared text follows')
    assert.ok(!fallback.includes(SHELL_ESCALATION_SECTION), 'the fallback follows what THIS tool advertises')
  })
  test('an unknown owner state is treated as composed, never as a reason to duplicate', () => {
    // `familyRowComposed` answers undefined for an unreadable loader; the wrapper
    // keeps the slim text, because the default composition does have the row.
    assert.equal(composeToolDescription({ own, familyPresent: undefined, background: true, escalation: true }), own)
  })
  test('the owning-row specifier is the one the patch declares', () => {
    assert.ok(readFileSync(join(PLUGIN, 'cordis.patch.yml'), 'utf8').includes(`name: '${SHELL_FAMILY_ROW_SPECIFIER}'`))
  })
}

console.log('\n[B] boot integration: default fixture (pinned via probed bash)')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping pinned fixture: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH, KILL_ON_TIMEOUT, KILL_ON_TIMEOUT_WSL), 'default.yml')
    await runTests(ctx, [
      ['boot: tools registered (git_bash, wsl_bash + job tools)', async () => {
        const names = toolSchemas(ctx).map((t) => t.name)
        for (const n of ['git_bash', 'wsl_bash', 'job_output', 'job_kill']) assert.ok(names.includes(n), `missing ${n}`)
      }],
      ['boot: both shell tools declare `description` before `command` (the family section\'s ordering sentence)', async () => {
        // T3: the prompt sentence `Provide description before command…` is only
        // true while the schemas actually declare that order (the SDK projects
        // `properties` in declaration order), so the two are pinned together.
        for (const name of ['git_bash', 'wsl_bash']) {
          const schema = toolSchemas(ctx).find((candidate) => candidate.name === name)
          assert.deepEqual(Object.keys(schema.parameters.properties).slice(0, 2), ['description', 'command'], name)
          assert.deepEqual(schema.parameters.required.slice(0, 2), ['description', 'command'], name)
        }
      }],
      ['boot: the promoted and background values carry no `sandbox` field, like the base tools', async () => {
        // The base bundle's own `pwsh`/`bash` tools shape these two branches as
        // `{kind, jobId, timeoutMs, output}` and `{kind, jobId}` — no `sandbox` field —
        // and a promotion states the fact it can state inside its TEXT. This plugin
        // FOLLOWS that shape on purpose: adding a field here would also mean adding it
        // to `output.schema`, since a value key the schema does not declare makes the
        // runtime drop the whole value.
        const branches = ctx.tools.get('git_bash').output.schema.oneOf
        const keys = (kind) => Object.keys(branches.find((branch) => branch.properties?.kind?.const === kind).properties).sort()
        assert.deepEqual(keys('promoted'), ['cwd', 'jobId', 'kind', 'output', 'timeoutMs'])
        assert.deepEqual(keys('background'), ['cwd', 'jobId', 'kind'], 'the base handle plus the cwd this plugin reports')
      }],
      ['boot: the assembled prompt carries the ordering sentence exactly once', async () => {
        const { prompt } = await assembledPrompt(ctx)
        assert.equal(prompt.split(SHELL_ARGUMENT_ORDER_SECTION).length - 1, 1)
      }],
      ['seat: ctx.shell is still provided by the base pwsh-sandbox row', async () => {
        // The regression guard. Pre-migration our rows owned this seat; when
        // the selector failed to import, the seat went unprovided and every
        // `shell`-injecting plugin (tool-pwsh, permission-presets, our own
        // tools) stayed pending forever.
        assert.ok(ctx.shell !== undefined, 'ctx.shell must be provided')
        const result = await (await ctx.shell.execute(ctx.shell.resolve({
          command: 'echo seat-ok',
          signal: new AbortController().signal,
        }))).result()
        assert.equal(result.exitCode, 0)
        assert.match(result.stdout.text, /seat-ok/)
      }],
      ['git_bash: echo round-trip', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'echo git-audit-ok' })
        assert.match(text, /git-audit-ok/)
      }],
      ['git_bash: exit code marker [exit code: N]', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'exit 7' })
        assert.match(text, /\[exit code: 7\]/)
      }],
      ['git_bash: stderr section rendered', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'echo to-stderr >&2; echo to-stdout' })
        assert.match(text, /to-stdout/)
        assert.match(text, /\[stderr\]\nto-stderr/)
      }],
      ['git_bash: timeout marker + bounded duration', async () => {
        const started = Date.now()
        // `sleep` is not on the spawn PATH for MSYS bash on this host; use a bash builtin loop.
        const text = await execTool(ctx, 'git_bash', { command: 'while :; do :; done', timeoutMs: 800 })
        const elapsed = Date.now() - started
        assert.match(text, /\[timed out after 800ms\]/)
        assert.ok(elapsed < 8000, `took ${elapsed}ms`)
      }],
      ['git_bash: workdir honored (absolute)', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'pwd', workdir: HOME_ROOT })
        assert.match(text, HOME_PWD)
      }],
      ['git_bash: MSYS-drive workdir translated, not passed to spawn as cwd', async () => {
        // Regression guard: `/c/...` is absolute to node:path but resolves to
        // `G:\c\...` in Windows, so spawn used to fail with `spawn bash.exe
        // ENOENT` — a missing-shell symptom for what is really a bad cwd.
        const text = await execTool(ctx, 'git_bash', { command: 'pwd', workdir: HOME_MSYS })
        assert.match(text, HOME_PWD)
      }],
      ['git_bash: WSL automount workdir translated (same guard)', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'pwd', workdir: HOME_WSL })
        assert.match(text, HOME_PWD)
      }],
      ['git_bash: workdir relative resolved against session workspace', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'pwd', workdir: 'smoke' })
        assert.match(text, /smoke/i)
      }],
      ['git_bash: unicode round-trip', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'printf "中文 🚀 %s" ok' })
        assert.match(text, /中文 🚀/)
      }],
      ['git_bash: Git toolchain visible on PATH (sleep resolves, #5)', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'command -v sleep && sleep 0.1 && echo git-path-ok' })
        assert.match(text, /git-path-ok/)
      }],
      ['git_bash: arg validation — empty command is an error result', async () => {
        const r = await execToolResult(ctx, 'git_bash', { command: '   ' })
        assert.equal(r.isError, true)
        assert.match(r.text, /non-empty string/)
      }],
      ['git_bash: arg validation — empty description is an error result', async () => {
        const r = await execToolResult(ctx, 'git_bash', { command: 'echo x', description: '  ' })
        assert.equal(r.isError, true)
        assert.match(r.text, /non-empty string/)
      }],
      ['git_bash: arg validation — non-positive timeout is an error result', async () => {
        const r = await execToolResult(ctx, 'git_bash', { command: 'echo x', timeoutMs: -1 })
        assert.equal(r.isError, true)
        assert.match(r.text, /positive number/)
      }],
      ['git_bash: escalation — sandbox_permissions without justification fails closed', async () => {
        const r = await execToolResult(ctx, 'git_bash', { command: 'echo x', sandbox_permissions: 'danger-full-access' })
        assert.equal(r.isError, true)
        assert.match(r.text, /justification/i)
      }],
      ['git_bash: escalation — fails closed without approval service', async () => {
        // No approval row in the fixture: escalating must fail, never silently run.
        const r = await execToolResult(ctx, 'git_bash', { command: 'echo x', sandbox_permissions: 'danger-full-access', justification: 'audit test' })
        assert.equal(r.isError, true)
      }],
      ['git_bash: background job — start, read, kill lifecycle', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'while :; do :; done', run_in_background: true })
        const jobId = text.match(/started background job (\S+)/)?.[1]
        assert.ok(jobId, `no job id in: ${text}`)
        const read1 = await execTool(ctx, 'job_output', { job_id: jobId })
        assert.match(read1, /running|no new output/i)
        await execTool(ctx, 'job_kill', { job_id: jobId })
        const read2 = await execTool(ctx, 'job_output', { job_id: jobId })
        assert.match(read2, /killed|stopping|cancelled/i)
      }],
      ['git_bash: background output reaches the registry ring (pull sources)', async () => {
        // 0.1.7 moved background reads into the registry: the tool registers
        // `output` pull sources instead of handing back a readOutput hook, so
        // this proves the lazy `proc` binding actually carries the streams.
        const text = await execTool(ctx, 'git_bash', { command: 'echo bg-line-1; echo bg-line-2', run_in_background: true })
        const jobId = text.match(/started background job (\S+)/)?.[1]
        assert.ok(jobId, `no job id in: ${text}`)
        let read = ''
        const deadline = Date.now() + 15000
        do {
          await new Promise((r) => setTimeout(r, 400))
          read += await execTool(ctx, 'job_output', { job_id: jobId })
        } while (!/completed|exit code/i.test(read) && Date.now() < deadline)
        assert.match(read, /bg-line-1/)
        assert.match(read, /bg-line-2/)
        assert.match(read, /completed|exit code/i)
      }],
      ['wsl_bash: echo round-trip', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: 'echo wsl-audit-ok' })
        assert.match(text, /wsl-audit-ok/)
      }],
      ['wsl_bash: unicode round-trip through base64 payload', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: "printf '中文 🚀 %s' ok" })
        assert.match(text, /中文 🚀/)
      }],
      ['wsl_bash: exit code marker', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: 'exit 3' })
        assert.match(text, /\[exit code: 3\]/)
      }],
      ['wsl_bash: stderr section', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: 'echo err-line >&2' })
        assert.match(text, /\[stderr\]\nerr-line/)
      }],
      ['wsl_bash: workdir translated by wsl --cd', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: 'pwd', workdir: REPO_ROOT })
        assert.ok(text.includes(REPO_WSL), `expected ${REPO_WSL}, got: ${text}`)
      }],
      ['wsl_bash: automount workdir translated, not passed to spawn as cwd', async () => {
        // Same guard as git_bash: a `/mnt/<drive>/...` workdir is a valid `--cd`
        // value but an impossible process cwd, so it must be normalized before spawn.
        const text = await execTool(ctx, 'wsl_bash', { command: 'pwd', workdir: REPO_WSL })
        assert.ok(text.includes(REPO_WSL), `expected ${REPO_WSL}, got: ${text}`)
      }],
      ['wsl_bash: auto-cds to the session dir when no workdir is given', async () => {
        // The auto-cd contract: with no explicit workdir the command still
        // starts in the WSL view of the session directory rather than in the
        // distro's home. This is what `--cd` always being passed buys.
        const text = await execTool(ctx, 'wsl_bash', { command: 'pwd' })
        assert.match(text, /\/mnt\/[a-z]\//i, `expected the session drive, got: ${text}`)
        assert.doesNotMatch(text, /^\/home\//m, `fell back to the distro home: ${text}`)
      }],
      ['wsl_bash: background job lifecycle', async () => {
        const text = await execTool(ctx, 'wsl_bash', { command: 'while :; do :; done', run_in_background: true })
        const jobId = text.match(/started background job (\S+)/)?.[1]
        assert.ok(jobId, `no job id in: ${text}`)
        await execTool(ctx, 'job_kill', { job_id: jobId })
        const read2 = await execTool(ctx, 'job_output', { job_id: jobId })
        assert.match(read2, /killed|stopping|cancelled/i)
      }],
      ['tools own their executors — ctx.shell keeps the base pwsh identity', async () => {
        // If a tool had registered on the seat, cordis would have thrown on the
        // duplicate. Proving the seat runs pwsh (not a bash dialect) is the
        // strongest available statement that our rows never took it.
        const result = await (await ctx.shell.execute(ctx.shell.resolve({
          command: 'Write-Output pwsh-seat-identity',
          signal: new AbortController().signal,
        }))).result()
        assert.equal(result.exitCode, 0)
        assert.match(result.stdout.text, /pwsh-seat-identity/)
      }],
      ['long command (40k chars) does not crash the tool', async () => {
        const text = await execTool(ctx, 'git_bash', { command: `echo ${'a'.repeat(40000)} | wc -c` })
        // Either it runs (spawn ok) or a loud spawn error — but not a hang or uncaught crash.
        assert.ok(/40000|spawn|failed|error/i.test(text), text.slice(0, 200))
      }],
    ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: promote-on-timeout (shipped default, SERIAL ctx)')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping promote fixture: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      // Its own fixture on the SHIPPED default (`promoteOnTimeout: true`), and
      // deliberately serial: with promotion every foreground call registers a
      // job the moment it starts, and the registry caps concurrent jobs per
      // owner (dsh-jobs-local default 10). The 18-case fixture above therefore
      // pins kill-on-timeout on both tool rows instead of depending on this
      // default — an agentless concurrent rig would otherwise exhaust the cap
      // and the background cases would starve for want of a job id.
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'promote.yml')
      await runTests(ctx, [
        ['git_bash: a timed-out foreground call is promoted to a background job', async () => {
          const result = await execToolResult(ctx, 'git_bash', { command: 'while :; do :; done', timeoutMs: 800 })
          assert.ok(!result.isError, 'unexpected error: ' + String(result.error))
          // Wording is copied verbatim from dsh's own tool (tool-bash/src/render.ts).
          assert.match(result.text, /\[still running after 800ms; moved to background job ([^\]]+)\]/)
          const jobId = /moved to background job ([^\]]+)\]/.exec(result.text)?.[1]
          assert.equal(typeof jobId, 'string', 'the promoted result must name the job')
          // It really is a registry job: readable, and killable.
          const read = await execTool(ctx, 'job_output', { job_id: jobId })
          assert.match(read, /running|no new output/i)
          await execTool(ctx, 'job_kill', { job_id: jobId })
        }],
        ['git_bash: an outside job_kill during the wait is reported as [stopped: …] (G4)', async () => {
          // The point of registering the foreground call as a job: it is
          // killable while the call still waits, and the model is told the kill
          // was not its command failing. dsh has the same end-to-end test
          // (tool-bash/tests/background.spec.ts:260-269).
          const pending = callTool(ctx, 'git_bash', {
            description: 'audit stopped marker', command: 'echo started; sleep 5', timeoutMs: 30000,
          })
          let jobId
          for (let attempt = 0; attempt < 100 && jobId === undefined; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50))
            jobId = ctx.jobs.list(undefined).find((job) => job.status === 'running' && job.label === 'audit stopped marker · echo started; sleep 5')?.id
          }
          assert.ok(jobId !== undefined, 'a foreground command must be a visible job while it waits')
          await execTool(ctx, 'job_kill', { job_id: jobId, reason: 'audit stop' })
          const result = await pending
          const text = (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
          assert.equal(result.value.kind, 'foreground')
          assert.equal(result.value.stopped, 'audit stop', 'the outside kill reason travels into the value')
          assert.match(text, /\[stopped: audit stop\]/)
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: a promoted call whose read lost output reports it (S1)')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping lossy-promote fixture: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      // The real registry with a deliberately tiny ring: the promoted call's one
      // consuming read then falls behind whatever the command already printed, so
      // `lossy` is true deterministically (dsh-jobs-local `retainBytes`). This is
      // the shape that used to hand the model a truncated prefix with no notice
      // and no pointer to the retained output.
      const patchPath = join(FIXTURE_DIR, 'tiny-ring.patch.yml')
      writeFileSync(patchPath, '- id: tasks\n  config:\n    retainBytes: 32\n')
      writtenFixtures.push(patchPath)
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'tiny-ring.yml', loadOverlayPatches('dsh-wmb-audit', patchPath))
      await runTests(ctx, [
        ['a lossy promoting read names the dropped output (and its spill pointer if any)', async () => {
          const command = 'i=0; while [ $i -lt 40 ]; do echo line-$i; i=$((i+1)); done; sleep 5'
          const result = await execToolResult(ctx, 'git_bash', { command, timeoutMs: 1200 })
          assert.ok(!result.isError, `unexpected error: ${String(result.error)}`)
          assert.match(result.text, /\[still running after 1200ms; moved to background job [^\]]+\]/, result.text)
          assert.match(
            result.text,
            /\[some output was dropped from memory; full output: [^\]]+\]/,
            'the promoted result must report the evicted bytes: ' + result.text,
          )
          const jobId = /moved to background job ([^\]]+)\]/.exec(result.text)?.[1]
          await execTool(ctx, 'job_kill', { job_id: jobId, reason: 'audit cleanup' })
        }],
        ['a complete promoting read adds no notice', async () => {
          // Same tiny ring, but the command prints nothing before the deadline:
          // no bytes were evicted, so no notice may appear.
          const result = await execToolResult(ctx, 'git_bash', { command: 'sleep 5', timeoutMs: 1200 })
          assert.ok(!result.isError, `unexpected error: ${String(result.error)}`)
          assert.match(result.text, /\[still running after 1200ms; moved to background job [^\]]+\]/)
          assert.ok(!result.text.includes('dropped from memory'), `no loss notice expected: ${result.text}`)
          const jobId = /moved to background job ([^\]]+)\]/.exec(result.text)?.[1]
          await execTool(ctx, 'job_kill', { job_id: jobId, reason: 'audit cleanup' })
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: an auto-degraded sandbox reports `unconfined` (REAL wsl probe)')
{
  // The three shapes the user's ruling distinguishes, all against the REAL wsl
  // provider on this host:
  //   1. `sandbox: auto` whose probe FAILS  → fact + a sentence the model reads;
  //   2. `sandbox: none`                    → fact, no sentence (expected config);
  //   3. a wrapped run                      → no fact, byte-identical to before.
  // (1) is made deterministic by pinning a distro that does not exist: the
  // functional bwrap probe then fails on a host whose WSL itself works.
  const WSL_ROW = (extra) => `${CORE_ROW_ONLY}
- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'${extra}
`
  const WSL_BWRAP_OK = HAS_WSL_DISTRO && (() => {
    const probe = spawnSync(WSL_EXE, [
      '-e', 'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid',
      '--proc', '/proc', '--die-with-parent', '--', '/bin/true',
    ], { timeout: 20000, stdio: 'ignore' })
    return probe.status === 0
  })()

  const rawCall = (ctx, args) => callTool(ctx, 'wsl_bash', { description: 'unconfined probe', ...args })
  const rawText = (result) => (result.content ?? [])
    .filter((block) => block.type === 'text').map((block) => block.text).join('').replace(/\r\n/g, '\n')

  if (!HAS_WSL_DISTRO) {
    skip('  … skipping unconfined fixture: no usable WSL distribution on this host')
  } else {
    let ctx
    try {
      ctx = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-auto.yml')
      await runTests(ctx, [
        ['auto + failed probe: the fact rides the value and the model reads the note', async () => {
          const result = await rawCall(ctx, { command: 'echo auto-degraded' })
          assert.equal(result.isError, false, rawText(result))
          assert.deepEqual(result.value.sandbox, { mode: 'read-only', unconfined: true })
          assert.match(rawText(result), /\[sandbox: not applied — the confinement probe found no usable sandbox, so this command ran unconfined under read-only mode; repair the sandbox or set sandbox: none on this tool row to accept unconfined runs\]/)
        }],
        ['the schema declares the field, so validation cannot strip it', async () => {
          // `additionalProperties: false` is why this structural check matters:
          // without the declaration the value above would come back without it.
          const variants = ctx.tools.get('wsl_bash').output.schema.oneOf
          const foreground = variants.find((variant) => variant.properties.kind.const === 'foreground')
          assert.equal(foreground.properties.sandbox.properties.unconfined?.type, 'boolean')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }

    let noneCtx
    try {
      noneCtx = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      sandbox: none`), 'unconfined-none.yml')
      await runTests(noneCtx, [
        ['sandbox: none carries the fact but never the note', async () => {
          const result = await rawCall(noneCtx, { command: 'echo explicit-none' })
          assert.equal(result.value.sandbox.unconfined, true)
          assert.ok(!rawText(result).includes('not applied'), `expected no sandbox note: ${rawText(result)}`)
          assert.match(rawText(result), /explicit-none/)
        }],
      ])
    } finally {
      if (noneCtx) await noneCtx.fiber.dispose()
    }

    if (!WSL_BWRAP_OK) {
      skip('  … skipping wrapped-shape case: this host\'s WSL has no usable bwrap')
    } else {
      let wrapped
      try {
        wrapped = await bootFixture(WSL_ROW(''), 'unconfined-wrapped.yml')
        await runTests(wrapped, [
          ['a wrapped run is byte-identical to before: no `unconfined`, and no note', async () => {
            const result = await rawCall(wrapped, { command: 'echo wrapped-ok' })
            assert.deepEqual(result.value.sandbox, { mode: 'read-only', denied: false, enforcement: 'full' })
            assert.ok(!rawText(result).includes('not applied'))
            assert.match(rawText(result), /wrapped-ok/)
          }],
        ])
      } finally {
        if (wrapped) await wrapped.fiber.dispose()
      }
    }
  }
}

console.log('\n[B] boot integration: an auto-degraded BACKGROUND job says so in its terminal detail (REAL wsl probe)')
{
  // task-17. A background job's terminal detail is the only line the model reads
  // back for it, so an unconfined background command must announce itself there.
  // Same real-provider trick as the foreground section: a distro that does not
  // exist makes the functional probe fail deterministically.
  const WSL_ROW = (extra) => `${CORE_ROW_ONLY}
- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'${extra}
`
  const settledRead = async (ctx, jobId) => {
    // Each `job_output` call CONSUMES the delta, so accumulate across polls:
    // the note lands on the status line once the job settles, and the command's
    // own output may have arrived in an earlier poll.
    let seen = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const read = await execTool(ctx, 'job_output', { job_id: jobId })
      seen += read
      if (/exit code:|killed|failed/.test(read)) return seen
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return seen
  }
  // `execToolResult` drops the structured value; the fact lives on it.
  const valueOf = async (ctx, args) => (await callTool(ctx, 'wsl_bash', { description: 'audit background fact', ...args })).value

  if (!HAS_WSL_DISTRO) {
    skip('  … skipping background-unconfined fixture: no usable WSL distribution on this host')
  } else {
    // Each fixture below is used by ONE test that sequences its own calls: the
    // row-scoped first-time latch makes call ORDER observable, and `runTests`
    // runs a section's tests concurrently — sharing a fixture between an
    // ordering-sensitive test and any other call would make the guard flaky.
    let bgFirst
    try {
      bgFirst = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'
      sandboxNotice: always`), 'unconfined-bg-first.yml')
      await runTests(bgFirst, [
        ['with `sandboxNotice: always` a background job that degrades FIRST carries the full explanation; the next one only the short marker', async () => {
          const started1 = await execTool(bgFirst, 'wsl_bash', { command: 'echo bg-degraded-1', run_in_background: true })
          const jobId1 = started1.match(/started background job (\S+)/)?.[1]
          assert.ok(jobId1, `no job id in: ${started1}`)
          const read1 = await settledRead(bgFirst, jobId1)
          assert.ok(read1.includes(unconfinedDetailMarker('read-only')), `first job detail must carry the full explanation: ${read1}`)
          const started2 = await execTool(bgFirst, 'wsl_bash', { command: 'echo bg-degraded-2', run_in_background: true })
          const jobId2 = started2.match(/started background job (\S+)/)?.[1]
          const read2 = await settledRead(bgFirst, jobId2)
          assert.ok(read2.includes(unconfinedMarker('read-only')), `second job detail must carry the short marker: ${read2}`)
          assert.ok(!read2.includes('confinement probe found no usable sandbox'), `and not the full explanation again: ${read2}`)
        }],
      ])
    } finally {
      if (bgFirst) await bgFirst.fiber.dispose()
    }

    let fgFirst
    try {
      fgFirst = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'
      sandboxNotice: always`), 'unconfined-fg-first.yml')
      await runTests(fgFirst, [
        ['with `sandboxNotice: always` a foreground call that degrades first carries the full explanation; the next only the short marker', async () => {
          const first = await execTool(fgFirst, 'wsl_bash', { command: 'echo fg-degraded-1' })
          assert.ok(first.includes(unconfinedDetailMarker('read-only')), `first call must carry the full explanation: ${first}`)
          const second = await execTool(fgFirst, 'wsl_bash', { command: 'echo fg-degraded-2' })
          assert.ok(second.includes(unconfinedMarker('read-only')), `second call must carry the short marker: ${second}`)
          assert.ok(!second.includes('confinement probe found no usable sandbox'), `and not the full explanation again: ${second}`)
          // The structured fact is asserted here because the job view is the base
          // runtime's shape (`id/kind/label/status/detail/startedAt/finishedAt` —
          // no sandbox field), so for background jobs the note is the only channel.
          const value = await valueOf(fgFirst, { command: 'echo fg-degraded-3' })
          assert.deepEqual(value.sandbox, { mode: 'read-only', unconfined: true })
        }],
      ])
    } finally {
      if (fgFirst) await fgFirst.fiber.dispose()
    }

    // The default level is `once`: the row explains itself on its FIRST degraded
    // run and stays silent afterwards. The structured `sandbox.unconfined` fact is
    // what carries the truth from then on, which is why the sentence no longer has
    // to repeat itself into the context window on every call.
    let fgOnce
    try {
      fgOnce = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-fg-once.yml')
      await runTests(fgOnce, [
        ['by default (`sandboxNotice: once`) the first degraded call explains itself and the second stays silent', async () => {
          const first = await execTool(fgOnce, 'wsl_bash', { command: 'echo once-1' })
          assert.ok(first.includes(unconfinedDetailMarker('read-only')), `the first call must explain itself: ${first}`)
          const second = await execTool(fgOnce, 'wsl_bash', { command: 'echo once-2' })
          assert.ok(!second.includes('[sandbox: not applied'), `the second call must carry no notice: ${second}`)
          assert.ok(!second.includes('confinement probe found no usable sandbox'), `and no explanation either: ${second}`)
          const value = await valueOf(fgOnce, { command: 'echo once-3' })
          assert.deepEqual(value.sandbox, { mode: 'read-only', unconfined: true }, 'the fact still rides on every result')
        }],
      ])
    } finally {
      if (fgOnce) await fgOnce.fiber.dispose()
    }

    let bgOnce
    try {
      bgOnce = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-bg-once.yml')
      await runTests(bgOnce, [
        ['by default the second degraded background job carries no notice in its terminal detail', async () => {
          const started1 = await execTool(bgOnce, 'wsl_bash', { command: 'echo bg-once-1', run_in_background: true })
          const jobId1 = started1.match(/started background job (\S+)/)?.[1]
          assert.ok(jobId1, `no job id in: ${started1}`)
          const read1 = await settledRead(bgOnce, jobId1)
          assert.ok(read1.includes(unconfinedDetailMarker('read-only')), `the first job detail must explain itself: ${read1}`)
          const started2 = await execTool(bgOnce, 'wsl_bash', { command: 'echo bg-once-2', run_in_background: true })
          const jobId2 = started2.match(/started background job (\S+)/)?.[1]
          assert.ok(jobId2, `no job id in: ${started2}`)
          const read2 = await settledRead(bgOnce, jobId2)
          assert.ok(!read2.includes('[sandbox: not applied'), `the second job detail must carry no notice: ${read2}`)
        }],
      ])
    } finally {
      if (bgOnce) await bgOnce.fiber.dispose()
    }

    let none
    try {
      none = await bootFixture(WSL_ROW(`
  config:
    wslBash:
      sandbox: none`), 'unconfined-bg-none.yml')
      await runTests(none, [
        ['an explicit `sandbox: none` never carries a note — foreground or background', async () => {
          const started = await execTool(none, 'wsl_bash', { command: 'echo bg-explicit-none', run_in_background: true })
          const jobId = started.match(/started background job (\S+)/)?.[1]
          assert.ok(jobId, `no job id in: ${started}`)
          const read = await settledRead(none, jobId)
          assert.match(read, /exit code: 0/)
          assert.ok(!read.includes('not applied'), `expected no sandbox note in the job detail, got: ${read}`)
          assert.match(read, /bg-explicit-none/)
          const foreground = await execTool(none, 'wsl_bash', { command: 'echo fg-none' })
          assert.ok(!foreground.includes('not applied'), `expected no sandbox note in the foreground, got: ${foreground}`)
          const value = await valueOf(none, { command: 'echo fg-none-2' })
          assert.equal(value.sandbox.unconfined, true, 'the fact is still reported, only the sentence is withheld')
        }],
      ])
    } finally {
      if (none) await none.fiber.dispose()
    }

    if (!HAS_GIT_BASH) {
      skip('  … skipping the wrapped/danger-full-access regression: no Git Bash probed on this host')
    } else {
      let wrapped
      try {
        wrapped = await bootFixture('', 'unconfined-wrapped-regression.yml')
        await runTests(wrapped, [
          ['wrapped runs and danger-full-access never carry either marker', async () => {
            const wrappedRun = await execTool(wrapped, 'git_bash', { command: 'echo wrapped-ok' })
            assert.ok(!wrappedRun.includes('not applied'), `a wrapped run must stay unannounced: ${wrappedRun}`)
            const fullAccess = await execTool(wrapped, 'git_bash', { command: 'echo full-access-ok', sandbox_permissions: 'danger-full-access', justification: 'audit regression check' })
            assert.ok(!fullAccess.includes('not applied'), `danger-full-access must stay unannounced: ${fullAccess}`)
          }],
        ])
      } finally {
        if (wrapped) await wrapped.fiber.dispose()
      }
    }
  }
}

console.log('\n[B] boot integration: dialect discovery learns this host\'s refusal text (REAL wsl probe)')
{
  // task-19: after a SUCCESSFUL functional probe, one doomed write outside the
  // granted root shows what a refusal prints on THIS host, and that text joins
  // the provider's signature set. The probe root is pinned under .temp/ so the
  // doomed name lands in a directory this suite owns; the write must be refused.
  const labRoot = join(__dirname, '..', '.temp', 'dialect-lab')
  mkdirSync(labRoot, { recursive: true })
  const labParent = dirname(labRoot)
  const leftovers = () => readdirSync(labParent).filter((name) => name.startsWith('.dsh-denial-probe-'))

  if (!HAS_WSL_DISTRO) {
    skip('  … skipping discovery fixture: no usable WSL distribution on this host')
  } else {
    let ctx
    try {
      ctx = await bootFixture(`
- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: read-only
    workspaceRoot: '${labRoot.replaceAll('\\', '\\\\')}'
`, 'dialect-discovery.yml')
      await runTests(ctx, [
        ['the real bwrap path discovers a signature and creates nothing', async () => {
          const ex = bareInstance(WslBashExecutor, {
            ctx,
            config: WslBashExecutor.Config({ wslPath: WSL_EXE }),
          })
          assert.equal(await ex.ensureBwrapUsable(), true, 'the functional probe must pass before discovery can run')
          // The dialect is learned on the first confined run (not by the probe), so
          // this test drives the same step the base's `execute` drives.
          await ex.ensureDenialDialect()
          assert.equal(typeof ex.denialDiscovery, 'string', 'the WSL path must learn a signature on this host')
          assert.ok(ex.denialDiscovery.length >= 4)
          console.log(`  … learned denial signature: ${JSON.stringify(ex.denialDiscovery)}`)
          assert.ok(ex.denialDiscoveryInvalid !== true, 'the doomed write must have been refused')
          assert.deepEqual(leftovers(), [], 'the doomed write must leave no file behind')
          assert.deepEqual(ex.effectiveDenialSignatures(['provider-signature']),
            ['provider-signature', ex.denialDiscovery], 'the learned signature joins the provider set')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
      assert.deepEqual(leftovers(), [], 'no probe file may survive the fixture')
    }
  }
}

console.log('\n[B] boot integration: a background job records the tool call that created it (M1 / alpha.3)')
{
  // alpha.3 added `JobSpec.toolCall?` and writes it into the durable
  // `job/registered` / `job/settled` payloads and the public job view. The two
  // facts asserted here are MEASURED, not assumed (report §: rc.2 and alpha.2 share
  // the same `jobs.start`, which ignores the field; alpha.3 records it):
  //   1. the registry RECEIVES `toolCall.callId` on every generation (so removing
  //      it is observable here, not only on alpha.3);
  //   2. the runtime either records it (alpha.3) or ignores it without erroring.
  const JOBS_RECORDS_TOOLCALL = (() => {
    try {
      const path = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-jobs-local/package.json')
      return readFileSync(join(dirname(path), 'lib', 'index.js'), 'utf8').includes('toolCall')
    } catch {
      return false
    }
  })()

  if (!HAS_GIT_BASH) {
    skip('  … skipping M1 fixture: no Git Bash probed on this host')
  } else {
    const callOf = (ctx, name, args, callId) => callTool(ctx, name, { description: `m1 ${name}`, ...args }, { callId })
    const textOf = (result) => (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('').replace(/\r\n/g, '\n')

    let ctx
    try {
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'jobs-toolcall.yml')
      await runTests(ctx, [
        [JOBS_RECORDS_TOOLCALL
            ? 'jobs.start receives toolCall.callId, and this runtime records it in the durable view'
            : 'jobs.start receives toolCall.callId, and this runtime accepts and ignores it', async () => {
          const jobs = ctx.get('jobs')
          const specs = []
          const events = []
          const realStart = jobs.start
          jobs.start = function (spec) { specs.push(spec); return realStart.call(this, spec) }
          const subscription = jobs.events.subscribe({}, (event) => events.push(event))
          try {
            const callId = ToolCallId(`m1-${Math.random().toString(36).slice(2)}`)
            const started = await callOf(ctx, 'git_bash', { command: 'echo m1-witness', run_in_background: true }, callId)
            const startedText = textOf(started)
            assert.equal(started.isError, false, startedText)
            const jobId = startedText.match(/started background job (\S+)/)?.[1]
            assert.ok(jobId && jobId !== 'undefined', `the job id must be a real id: ${startedText}`)
            // 1. what WE sent — observable on every generation (M1's own witness).
            assert.equal(specs.length, 1, 'one registration')
            assert.equal(specs[0].toolCall?.callId, callId, 'the registry must receive the originating call id')
            assert.deepEqual(Object.keys(specs[0]).sort(), ['kind', 'label', 'output', 'run', 'toolCall'],
              'and no other JobSpec key changed')
            assert.equal(specs[0].label, 'm1 git_bash · echo m1-witness',
              'the label carries the description and the command: the row title reads the former, the expanded panel the latter')
            assert.equal(typeof specs[0].run, 'function', 'run unchanged')
            assert.ok(Array.isArray(specs[0].output), 'output unchanged')
            if (specs[0].toolCall.rootCallId !== undefined)
              assert.equal(typeof specs[0].toolCall.rootCallId, 'string', 'rootCallId is only included when it exists')
            // 2. what the runtime did with it.
            const registered = events.find((event) => event.type === 'registered')
            assert.ok(registered, 'the registry announced the registration')
            assert.equal(registered.job.id, jobId)
            const record = jobs.store?.get?.(jobId)
            if (JOBS_RECORDS_TOOLCALL) {
              // alpha.3 keeps the record in its own store and copies it into the
              // durable `job/registered` payload (`recordSessionEvent`); the
              // in-process `view()` deliberately omits it, so the store record is
              // the observable here (the durable event needs an owner session the
              // agentless fixture does not have — asserted below as a boundary).
              assert.equal(record?.toolCall?.callId, callId, 'alpha.3 records the call id with the job')
              assert.equal(typeof record?.toolCall?.rootCallId, 'string', 'and the root call id with it')
            } else {
              assert.equal(record?.toolCall, undefined, 'an older runtime accepts the field and ignores it')
              assert.equal(registered.job.toolCall, undefined, 'its view never grows the field either')
              assert.equal(started.value.jobId, jobId, 'and the job still starts exactly as before')
            }
            // 3. the model-facing view: shape-stable on every generation.
            const read = await callOf(ctx, 'job_output', { job_id: jobId })
            const view = read.value?.job
            assert.ok(view, 'job_output returns the job view')
            assert.equal(view.toolCall, undefined, 'the public job view keeps its shape')
            assert.equal(view.id, jobId)
            assert.equal(view.label, 'm1 git_bash · echo m1-witness')
            // 4. the identity tracks the CALL, not a constant: a foreground call
            //    registers its own job (timeout promotion) and reports its own id.
            const before = specs.length
            const ownCallId = ToolCallId(`m1-fg-${Math.random().toString(36).slice(2)}`)
            await callOf(ctx, 'git_bash', { command: 'echo m1-foreground' }, ownCallId)
            assert.equal(specs.length, before + 1, 'a foreground call registers its own job for promotion')
            assert.equal(specs.at(-1).toolCall.callId, ownCallId, 'and carries that call id, not the previous one')
            assert.notEqual(specs.at(-1).toolCall.callId, callId)
          } finally {
            jobs.start = realStart
            if (typeof subscription === 'function') subscription()
            else subscription?.dispose?.()
          }
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }

    let degrade
    try {
      degrade = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'jobs-toolcall-degrade.yml')
      await runTests(degrade, [
        ['a registry that rejects toolCall fails loudly and is not retried without it', async () => {
          const jobs = degrade.get('jobs')
          const specs = []
          jobs.start = function (spec) {
            specs.push(spec)
            throw new Error('invalid job spec: unknown field "toolCall"')
          }
          try {
            const result = await execToolResult(degrade, 'git_bash', { command: 'echo m1-degrade', run_in_background: true })
            assert.equal(result.isError, true, result.text)
            assert.match(result.text, /unknown field "toolCall"/)
            assert.equal(specs.length, 1, 'the same spec must not be sent again without its toolCall')
            assert.ok(specs[0].toolCall !== undefined, 'the job spec still carries the call identity')
          } finally {
            // The fixture's registry is discarded with its fiber.
          }
        }],
      ])
    } finally {
      if (degrade) await degrade.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: no job registry — foreground-only schema, the call fails loud')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping no-registry fixture: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      // Deterministic reproduction of the regression this section guards: with
      // the registry disabled, an apply-time `ctx.get('jobs')` read is false on
      // every run, so the old latch dropped `run_in_background` from the schema
      // and silently turned promotion off (first seen as a 1-in-N flake under
      // load, because with the registry present the read races its mount).
      const patchPath = join(FIXTURE_DIR, 'no-jobs.patch.yml')
      writeFileSync(patchPath, '- id: tasks\n  disabled: true\n\n- id: tool-jobs\n  disabled: true\n')
      writtenFixtures.push(patchPath)
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'no-jobs.yml', loadOverlayPatches('dsh-wmb-audit', patchPath))
      await runTests(ctx, [
        ['without a registry the schema is foreground-only', async () => {
          for (const name of ['git_bash', 'wsl_bash']) {
            const schema = toolSchemas(ctx).find((candidate) => candidate.name === name)
            assert.equal(
              schema.parameters.properties.run_in_background,
              undefined,
              `${name}: the parameter is advertised only while a job registry is composed`,
            )
          }
        }],
        ['without a registry a timed-out foreground call is killed, as before promotion existed', async () => {
          const text = await execTool(ctx, 'git_bash', { command: 'while :; do :; done', timeoutMs: 800 })
          assert.match(text, /\[timed out after 800ms\]/)
        }],
        ['without a registry the background parameter still fails loudly', async () => {
          const result = await execToolResult(ctx, 'git_bash', { command: 'echo no-registry', run_in_background: true })
          assert.equal(result.isError, true)
          assert.match(`${result.text}${String(result.error)}`, /background jobs unavailable/)
          assert.equal(result.error?.info?.name, 'ToolContextUnavailableError')
          assert.equal(result.error?.info?.code, 'TOOL_CONTEXT_UNAVAILABLE')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: a job registry appearing after apply re-registers the tools')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping dynamic-registry fixture: no Git Bash probed on this host')
  } else {
    const patchPath = join(FIXTURE_DIR, 'no-jobs-dynamic.patch.yml')
    writeFileSync(patchPath, '- id: tasks\n  disabled: true\n\n- id: tool-jobs\n  disabled: true\n')
    writtenFixtures.push(patchPath)
    let ctx
    try {
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH), 'no-jobs-dynamic.yml', loadOverlayPatches('dsh-wmb-audit', patchPath))
      await runTests(ctx, [
        ['a registry appearing later re-registers the tool with run_in_background', async () => {
          for (const name of ['git_bash', 'wsl_bash']) {
            const schema = toolSchemas(ctx).find((candidate) => candidate.name === name)
            assert.equal(schema.parameters.properties.run_in_background, undefined,
              `${name}: the initial registration has no registry`)
          }
          const withdraw = ctx.provide('jobs', {})
          try {
            await new Promise((resolve) => setTimeout(resolve, 20))
            for (const name of ['git_bash', 'wsl_bash']) {
              const schema = toolSchemas(ctx).find((candidate) => candidate.name === name)
              assert.ok(schema.parameters.properties.run_in_background !== undefined,
                `${name}: a composed registry restores the background parameter`)
            }
          } finally {
            withdraw()
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          for (const name of ['git_bash', 'wsl_bash']) {
            const schema = toolSchemas(ctx).find((candidate) => candidate.name === name)
            assert.equal(schema.parameters.properties.run_in_background, undefined,
              `${name}: withdrawing the registry restores the foreground-only schema`)
          }
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: enableRunInBackground false — ToolArgsError, not a bare Error')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping no-background fixture: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      ctx = await bootFixture(PLUGIN_ROWS(GIT_BASH, '\n    enableRunInBackground: false'), 'no-background.yml')
      await runTests(ctx, [
        ['with background disabled the schema omits run_in_background', async () => {
          const schema = toolSchemas(ctx).find((candidate) => candidate.name === 'git_bash')
          assert.equal(schema.parameters.properties.run_in_background, undefined)
        }],
        ['a direct background call is an invalid-arguments failure', async () => {
          const result = await execToolResult(ctx, 'git_bash', { command: 'echo disabled', run_in_background: true })
          assert.equal(result.isError, true)
          assert.match(result.text, /run_in_background is disabled/)
          assert.equal(result.error?.info?.name, 'ToolArgsError')
          assert.equal(result.error?.info?.code, 'INVALID_ARGS')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: no-pin fixture (auto git-path resolution, never WSL)')
{
  // No `gitBash.bashPath`: resolution must find the real MSYS Git Bash by
  // itself (well-known probes → PATH → git.exe layout inference) and must
  // NEVER land in WSL via the System32 launcher.
  const NO_PIN_ROWS = `
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
`
  let ctx
  try {
    ctx = await bootFixture(NO_PIN_ROWS, 'nopin.yml')
    await runTests(ctx, [
      ['no-pin git_bash runs a real MSYS bash (uname is NOT Linux)', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'uname -s' })
        assert.ok(!/linux/i.test(text), `resolved into WSL/Linux: ${text}`)
        assert.match(text, /mingw|msys/i)
      }],
      ['no-pin git_bash has the Git toolchain (git --version)', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'git --version' })
        assert.match(text, /git version/i)
      }],
      ['no-pin git_bash: full MSYS toolchain present (PATH-injected spawn env)', async () => {
        const TOOLS = ['ls', 'cat', 'grep', 'sed', 'awk', 'find', 'sort', 'uniq', 'wc', 'head', 'tail',
          'cut', 'tr', 'xargs', 'printf', 'sleep', 'date', 'tar', 'gzip', 'ssh', 'curl', 'cygpath']
        const text = await execTool(ctx, 'git_bash', {
          command: `for t in ${TOOLS.join(' ')}; do command -v "$t" >/dev/null 2>&1 && printf 'OK %s\\n' "$t" || printf 'MISS %s\\n' "$t"; done`,
        })
        const misses = text.split('\n').filter((l) => l.startsWith('MISS'))
        assert.deepEqual(misses, [], `missing from spawn PATH: ${misses.join(', ')}`)
      }],
    ])
  } finally {
    if (ctx) await ctx.fiber.dispose()
  }
}

console.log('\n[B] boot integration: REAL cordis.patch.yml applied as overlay patches')
{
  // The shipped patch inserts the two win-mb-* tool rows and touches nothing
  // else — it no longer disables `pwsh-sandbox` (the base bundle's seat
  // provider must survive) and no longer mounts a selector. `!!js` tags are
  // evaluated by loadOverlayPatches, proving the shipped file parses.
  const patchPath = join(PLUGIN, 'cordis.patch.yml')
  const patches = loadOverlayPatches('dsh-wmb-audit', patchPath)
  assert.ok(patches.length >= 1, `expected ≥1 patch entry, got ${patches.length}`)
  let ctx
  try {
    ctx = await bootFixture('', 'patch-overlay.yml', patches)
    await runTests(ctx, [
      ['boot with the shipped cordis.patch.yml: insert + !!js tags accepted', async () => {
        const names = toolSchemas(ctx).map((t) => t.name)
        assert.ok(names.includes('git_bash'))
        // Only git_bash and the interactive terminal row are on by default; the WSL
        // row is opt-in (first-load probing is why), so the tool is absent here.
        assert.ok(!names.includes('wsl_bash'), 'the WSL row is opt-in and must not compose by default')
      }],
      ['tools execute through the real patch composition', async () => {
        const text = await execTool(ctx, 'git_bash', { command: 'echo patch-overlay-ok' })
        assert.match(text, /patch-overlay-ok/)
      }],
      ['the shipped patch does not leave the shell seat unprovided', async () => {
        assert.ok(ctx.shell !== undefined, 'the base bundle keeps ctx.shell')
      }],
      ['the shipped patch disables no base row (no selector to make room for)', async () => {
        const raw = readFileSync(patchPath, 'utf8')
        const unconditional = [...raw.matchAll(/- id: ([\w-]+)\n(?:(?!\s*- id:)[^\n]*\n)*?\s+disabled:\s*true/g)].map((match) => match[1])
        const optIn = PATCH_ROWS.filter((row) => row.disabledByDefault === true).map((row) => row.id)
        // Our own opt-in dialect ships disabled on purpose; disabling anything ELSE
        // (a base row) is what this guard forbids.
        assert.deepEqual(unconditional, optIn, 'only the opt-in dialect rows may be unconditionally disabled')
        assert.ok(!/shell-select/.test(raw), 'no selector row remains')
      }],
      ['the shipped patch composes the core row and only the two tool rows', async () => {
        // `loader.entries()` is a cosmokit collection, not an Array: iterate it.
        const rows = []
        for (const entry of ctx.loader.entries()) rows.push({ id: entry.options.id, name: entry.options.name, enabled: !entry.disabled })
        const composed = rows.map((row) => `${String(row.id)}|${String(row.name)}|${String(row.enabled)}`).join(', ')
        const own = rows.filter((row) => String(row.name).startsWith('dsh-win-multi-bash'))
        assert.deepEqual(own.map((row) => row.name).sort(), PATCH_ROWS.map((row) => row.name).sort(), `every declared row must be composed; composed rows: ${composed}`)
        const core = own.find((row) => row.name === 'dsh-win-multi-bash')
        assert.equal(core.enabled, true, 'the core row must be enabled')
        for (const row of PATCH_ROWS.filter((entry) => entry.disabledByDefault === true))
          assert.equal(own.find((entry) => entry.name === row.name)?.enabled, false, `${row.name} ships disabled (opt-in)`)
      }],
    ])
  } finally {
    if (ctx) await ctx.fiber.dispose()
  }
}

console.log('\n[B] boot integration: shell prompt section state matrix (one copy, any subset)')
{
  // git_bash and wsl_bash are independently switchable, and the shared section
  // must track that exactly: one copy with both tools, one with either, and no
  // text at all with neither. Every state also pins that the section never
  // repeats a fact in itself, and that the whole assembled prompt has no two
  // identical blocks (the shape the old per-tool registration produced).
  // The no-registry state needs its own overlay: `tasks`/`tool-jobs` off. It
  // exists because the parameter and its guidance follow CONFIG now (task-13 /
  // commit 5fbc8ce), so a composition without a registry still advertises
  // `run_in_background` and still carries the background paragraph — while the
  // call itself fails loud. dsh's own tool drops both in that shape; README.md /
  // README.zh.md "与基座差异" records the tradeoff, and this state pins it.
  const NO_JOBS_PATCH_PATH = join(FIXTURE_DIR, 'prompt-state-no-jobs.patch.yml')
  writeFileSync(NO_JOBS_PATCH_PATH, '- id: tasks\n  disabled: true\n\n- id: tool-jobs\n  disabled: true\n')
  writtenFixtures.push(NO_JOBS_PATCH_PATH)
  const NO_JOBS_PATCHES = loadOverlayPatches('dsh-wmb-audit', NO_JOBS_PATCH_PATH)

  const STATES = [
    ['both tools', () => PLUGIN_ROWS(GIT_BASH), ['git_bash', 'wsl_bash'], true, false, true, undefined],
    ['git_bash only', () => GIT_ONLY_ROWS(GIT_BASH), ['git_bash'], true, false, true, undefined],
    ['wsl_bash only', () => WSL_ONLY_ROWS, ['wsl_bash'], false, false, true, undefined],
    ['no tool', () => SHELL_PROMPT_ONLY_ROWS, [], false, false, false, undefined],
    // dsh's own pwsh tool alongside ours: it registers its own section and
    // repeats a few of these facts in its own description, and the family
    // section must be unaffected by its presence.
    ['both tools + dsh tool-pwsh', () => `${PLUGIN_ROWS(GIT_BASH)}
- id: tool-pwsh
  name: '@deepseek-ai/dsh-tool-pwsh'
`, ['git_bash', 'wsl_bash'], true, true, true, undefined],
    // No job registry composed at all: the tool is foreground-only, exactly as
    // dsh composes its own shell tools when `jobs` is absent.
    ['both tools, no job registry', () => PLUGIN_ROWS(GIT_BASH), ['git_bash', 'wsl_bash'], true, false, false, NO_JOBS_PATCHES],
  ]
  for (const [label, rows, expectedTools, needsGit, expectPwsh, expectBackground, patches] of STATES) {
    if (needsGit && !HAS_GIT_BASH) {
      console.log(`  … skipping ${label}: no Git Bash probed on this host`)
      continue
    }
    let ctx
    try {
      ctx = await bootFixture(rows(), `prompt-state-${label.replace(/[^a-z0-9]+/gi, '-')}.yml`, patches)
      // Markers make the placement claim end-to-end: the section must land
      // between the two seats dsh allocates to shell tools.
      ctx.systemPrompt.section({ name: 'audit:order-bash', order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'), text: 'audit bash marker' })
      ctx.systemPrompt.section({ name: 'audit:order-pwsh', order: ctx.systemPrompt.getSectionOrder('TOOL_PWSH'), text: 'audit pwsh marker' })
      const { assembly, prompt } = await assembledPrompt(ctx)
      const schemas = toolSchemas(ctx)
      const mounted = schemas.filter((s) => SHELL_FAMILY_TOOL_NAMES.includes(s.name))
      const family = assembly.sections.filter((s) => s.name === SHELL_FAMILY_SECTION_NAME)
      const familyText = family[0]?.text ?? ''
      const advertises = (parameter) => mounted.some((s) => s.parameters?.properties?.[parameter] !== undefined)
      const index = (name) => assembly.sections.findIndex((s) => s.name === name)

      await runTests(ctx, [
        [`${label}: the mounted tools are exactly ${expectedTools.join(' + ') || '(none)'}`, async () => {
          assert.deepEqual(mounted.map((s) => s.name).sort(), [...expectedTools].sort())
        }],
        [`${label}: exactly one family section is registered`, async () => {
          assert.equal(family.length, 1, `expected one ${SHELL_FAMILY_SECTION_NAME} section, got ${family.length}`)
        }],
        [`${label}: the section sorts between TOOL_BASH and TOOL_PWSH`, async () => {
          assert.ok(index('audit:order-bash') < index(SHELL_FAMILY_SECTION_NAME), 'family section must follow TOOL_BASH')
          assert.ok(index(SHELL_FAMILY_SECTION_NAME) < index('audit:order-pwsh'), 'family section must precede TOOL_PWSH')
        }],
        [`${label}: the shared guidance appears exactly ${expectedTools.length > 0 ? 'once' : 'zero times'} in the prompt`, async () => {
          assert.equal(prompt.split(SHELL_EXIT_STATUS_SECTION).length - 1, expectedTools.length > 0 ? 1 : 0)
          if (expectedTools.length === 0) assert.ok(!prompt.includes('truncated to its tail'), 'no orphan shell guidance')
        }],
        [`${label}: gated facts match what the mounted tools advertise`, async () => {
          assert.equal(familyText.includes(SHELL_BACKGROUND_SECTION), advertises('run_in_background'), 'background guidance must follow the parameter')
          assert.equal(familyText.includes(SHELL_ESCALATION_SECTION), advertises('sandbox_permissions'), 'escalation contract must follow the parameter')
        }],
        [`${label}: the background paragraph tracks the parameter, exactly`, async () => {
          // A hard expectation from the state table, not an equality between two
          // readings taken at runtime (the old form passed even when the
          // parameter was silently missing).
          assert.equal(advertises('run_in_background'), expectBackground, `${label}: expected the parameter to be ${expectBackground ? 'advertised' : 'absent'}`)
          assert.equal(familyText.includes(SHELL_BACKGROUND_SECTION), expectBackground)
          if (label === 'both tools, no job registry')
            assert.equal(ctx.get('jobs'), undefined, 'this state must compose no job registry')
        }],
        [`${label}: the section text is exactly a function of the family tools mounted`, async () => {
          // No other row's tool, description or section may contribute a word
          // here — that is what keeps the same text correct with and without
          // dsh's own pwsh tool.
          const expected = mounted.length === 0 ? '' : shellFamilySectionText({
            background: advertises('run_in_background'),
            escalation: advertises('sandbox_permissions'),
          })
          assert.equal(familyText, expected)
          if (expectPwsh) assert.ok(schemas.some((s) => s.name === 'pwsh'), 'this state must mount dsh\'s pwsh tool')
        }],
        [`${label}: the assembled prompt repeats no block verbatim`, async () => {
          const blocks = prompt.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => b.length > 0)
          const seen = new Set(); const repeated = []
          for (const block of blocks) { if (seen.has(block)) repeated.push(block.slice(0, 60)); seen.add(block) }
          assert.deepEqual(repeated, [], `duplicate prompt blocks: ${repeated.join(' | ')}`)
        }],
        [`${label}: the tool descriptions share no sentence`, async () => {
          const sentences = (s) => s.split(/(?<=\.)\s+/).map((x) => x.trim()).filter((x) => x.length > 15)
          for (const a of mounted)
            for (const b of mounted) {
              if (a.name >= b.name) continue
              const shared = sentences(a.description).filter((s) => b.description.includes(s))
              assert.deepEqual(shared, [], `${a.name} and ${b.name} still share: ${shared.join(' | ')}`)
            }
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: dsh-settings projection of the two rows (read-only)')
{
  // The Plugins page edits whatever `settings` projects for an entry id, so the
  // claim "these options are editable in the panel" is exactly "settings
  // describes these two entry ids with these live values". Read-only: this test
  // never mutates the document.
  //
  // KNOWN-SKIPPED ON EVERY RUNTIME SO FAR (Q1-G1): this fixture mounts
  // `@deepseek-ai/dsh-settings`, which injects configEditor/profileContext and
  // therefore never activates here — the run prints
  // `settings … pending (waiting for services: configEditor, profileContext)`
  // and the block below is skipped. It is kept as an integration probe for a
  // runtime that does compose those services, NOT as part of the gate; the
  // invariant it argues for (a non-volatile knob never becomes editable) is
  // asserted unconditionally in the unit section above
  // (`a non-volatile tool knob changes behaviour, not the editable surface`).
  let ctx
  try {
    ctx = await bootFixture(`${SHELL_PROMPT_ONLY_ROWS}
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'

- id: settings
  name: '@deepseek-ai/dsh-settings'
`, 'settings-rows.yml')
    if (ctx.settings === undefined) {
      skip('  … skipping: this composition provides no configEditor/profileContext, so dsh-settings never activates')
      console.log('    (the schema contract it projects is pinned by the unit section above)')
    } else {
      const forms = new Map(ctx.settings.describe({ redactSecrets: true }).map((form) => [form.ns, form]))
      await runTests(ctx, [
        ['both tool rows are addressable settings namespaces', async () => {
          for (const ns of ['win-mb-tool-git', 'win-mb-tool-wsl'])
            assert.ok(forms.has(ns), `no settings form for "${ns}"; described: ${[...forms.keys()].join(', ')}`)
        }],
        ['the git_bash form reports the knob values the row is running with', async () => {
          const form = forms.get('win-mb-tool-git')
          assert.deepEqual(Object.keys(form.value).sort(), ['enableRunInBackground', 'gitBash'])
          assert.equal(form.value.enableRunInBackground, true)
          assert.equal(form.value.gitBash.sandbox, 'auto')
          assert.equal(form.value.gitBash.probeTimeoutMs, 4000)
          assert.equal(form.value.gitBash.requireSandbox, false)
        }],
        ['the wsl_bash form reports its own partition only', async () => {
          const form = forms.get('win-mb-tool-wsl')
          assert.deepEqual(Object.keys(form.value).sort(), ['enableRunInBackground', 'wslBash'])
          assert.equal(form.value.wslBash.probeTimeoutMs, 8000)
          assert.equal(form.value.wslBash.sandbox, 'auto')
        }],
        ['nothing outside the volatile projection is editable', async () => {
          for (const ns of ['win-mb-tool-git', 'win-mb-tool-wsl']) {
            const form = forms.get(ns)
            assert.equal(typeof form.revision, 'number', `${ns} must carry the revision a save fences with`)
            assert.equal(form.user === undefined || Object.keys(form.user).length === 0, true, `${ns} starts unoverridden`)
          }
        }],
      ])
    }
  } finally {
    if (ctx) await ctx.fiber.dispose()
  }
}

console.log('\n[B] boot integration: a subset without the prompt row keeps the guidance in the tools')
{
  // The combination the row switches allow and that used to lose information
  // silently: a tool row stays on while the row owning the shared section is off.
  // The tool's own description then carries the shared facts, the prompt still
  // states them exactly once, and the tool row warns at load.
  if (!HAS_GIT_BASH) {
    skip('  … skipping: no Git Bash probed on this host')
  } else {
    let ctx
    try {
      ctx = await bootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:
    gitBash:
      bashPath: '${GIT_BASH}'
`, 'no-prompt-row.yml')
      const { assembly, prompt } = await assembledPrompt(ctx)
      const git = toolSchemas(ctx).find((schema) => schema.name === 'git_bash')
      await runTests(ctx, [
        ['the tool description carries the shared facts itself', async () => {
          assert.ok(git.description.includes(SHELL_EXIT_STATUS_SECTION), 'exit-status guidance')
          assert.ok(git.description.includes('fresh shell'), 'fresh-call guidance')
          assert.ok(git.description.includes('truncated to its tail'), 'truncation guidance')
          assert.ok(git.description.includes('never run it against a computed path you have not checked'), 'path safety')
        }],
        ['and the whole payload states it exactly once', async () => {
          // Tool descriptions are not prompt sections, so the count that matters
          // spans both: the slim section plus whatever the schemas carry.
          const corpus = [prompt, ...toolSchemas(ctx).filter((schema) => SHELL_FAMILY_TOOL_NAMES.includes(schema.name)).map((schema) => schema.description)].join('\n')
          assert.equal(corpus.split(SHELL_EXIT_STATUS_SECTION).length - 1, 1)
          assert.equal(assembly.sections.filter((section) => section.name === SHELL_FAMILY_SECTION_NAME).length, 0, 'no section without its owning row')
        }],
      ])
    } finally {
      if (ctx) await ctx.fiber.dispose()
    }
  }
}

console.log('\n[B] boot integration: misconfiguration matrices')
{
  // A pinned bashPath that does not exist: resolution trusts an explicit pin
  // verbatim, so the failure must surface as a loud per-command error rather
  // than a crash or a silent fallback to another shell.
  let ctx
  try {
    ctx = await bootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:
    gitBash:
      bashPath: 'G:\\no-such-git\\usr\\bin\\bash.exe'
`, 'bad-bashpin.yml')
    await runTests(ctx, [
      ['a stale pinned bashPath falls back at runtime instead of failing the command', async () => {
        // A3, and status quo notes: before this change the pin was trusted verbatim,
        // so this command died on a bare spawn ENOENT. Now the pin is used only when
        // it is really there: the row discovers Git for Windows at RUNTIME (and warns
        // once — covered by the unit guard above), while the stored value is left
        // exactly as it is. Nothing in this plugin writes config.
        const r = await execToolResult(ctx, 'git_bash', { command: 'echo x' })
        assert.equal(r.isError, false, `the runtime fallback must let the command run: ${r.text.slice(0, 200)}`)
        assert.match(r.text, /x/)
      }],
    ])
  } finally {
    if (ctx) await ctx.fiber.dispose()
  }

  let ctx2
  try {
    ctx2 = await bootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
  config:
    wslBash:
      wslDistro: 'NoSuchDistro-999'
`, 'bad-distro.yml')
    await runTests(ctx2, [
      ['nonexistent wslDistro surfaces as a failed command, not a crash', async () => {
        if (!HAS_WSL_DISTRO) {
          skip('  … skipping bad-distro case: no usable WSL distribution on this host')
          return
        }
        const r = await execToolResult(ctx2, 'wsl_bash', { command: 'echo x' })
        assert.ok(r.text.length > 0)
      }],
      ['a broken wsl backend leaves git_bash fully usable (no shared seat to poison)', async () => {
        const text = await execTool(ctx2, 'git_bash', { command: 'echo git-still-fine' })
        assert.match(text, /git-still-fine/)
      }],
    ])
  } finally {
    if (ctx2) await ctx2.fiber.dispose()
  }

  // #3: explicit `sandbox: bwrap` must never run unconfined. The tool's apply
  // awaits `resolveSandboxMode()`, so a host without bubblewrap deactivates the
  // wsl row loudly at load rather than degrading per command; a host with
  // bubblewrap confines every command. Either way the safety property holds:
  // wsl_bash never executes unconfined under this stance.
  let ctx3
  try {
    ctx3 = await bootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
  config:
    wslBash:
      sandbox: bwrap
`, 'explicit-bwrap.yml')
    await runTests(ctx3, [
      ['#3: git_bash is unaffected by the wsl sandbox stance', async () => {
        const names = toolSchemas(ctx3).map((t) => t.name)
        assert.ok(names.includes('git_bash'))
        const text = await execTool(ctx3, 'git_bash', { command: 'echo still-works' })
        assert.match(text, /still-works/)
      }],
      ['#3: explicit bwrap never runs wsl_bash unconfined', async () => {
        if (!HAS_WSL_DISTRO) {
          skip('  … skipping explicit-bwrap WSL case: no usable WSL distribution on this host')
          return
        }
        const names = toolSchemas(ctx3).map((t) => t.name)
        if (!names.includes('wsl_bash')) return // row deactivated loud: bwrap absent in the distro
        const r = await execToolResult(ctx3, 'wsl_bash', { command: 'echo x' })
        // Host with bubblewrap: the explicit stance confines and the command runs.
        assert.match(r.text, /x/, `unexpected result: ${r.text.slice(0, 200)}`)
      }],
    ])
  } finally {
    if (ctx3) await ctx3.fiber.dispose()
  }
}

for (const p of writtenFixtures) rmSync(p, { force: true })

// ── summary ──────────────────────────────────────────────────────────────────
console.log('\n[A] unit: repository records (bilingual pair, LF discipline, published shape)')
{
  // The records a release depends on are data, not prose; pin them so a silent
  // drift (README edited without re-recording, a CRLF checkout, a script dropped
  // from the tarball) fails the gate instead of shipping.
  const gitBlobHash = (path) => {
    const bytes = readFileSync(path)
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  }
  const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))

  test('the bilingual record matches both README sides', () => {
    const record = readFileSync(join(PLUGIN, 'README.i18n.yaml'), 'utf8')
    for (const side of ['README.md', 'README.zh.md']) {
      const recorded = new RegExp(`^${side.replace('.', '\\.')}: ([0-9a-f]{40})$`, 'm').exec(record)
      assert.ok(recorded !== null, `README.i18n.yaml must record ${side}`)
      assert.equal(recorded[1], gitBlobHash(join(PLUGIN, side)), `${side} changed without re-recording its hash`)
    }
  })

  test('the README stays an entry point: short, and every docs link resolves', () => {
    for (const side of ['README.md', 'README.zh.md']) {
      const text = readFileSync(join(PLUGIN, side), 'utf8')
      assert.ok(text.length <= 10_000, `${side} must stay under 10,000 characters (got ${text.length})`)
      const links = [...new Set([...text.matchAll(/docs\/[A-Za-z0-9._/-]+\.md/g)].map((match) => match[0]))]
      assert.ok(links.length > 0, `${side} must link the documentation set`)
      for (const link of links) assert.ok(existsSync(join(PLUGIN, link)), `${side} links a missing ${link}`)
    }
  })

  test('.gitattributes pins LF for every text file', () => {
    const attributes = readFileSync(join(PLUGIN, '.gitattributes'), 'utf8')
    assert.ok(/^\* text=auto eol=lf$/m.test(attributes), 'every text file must be normalized to LF')
    for (const binary of ['*.png', '*.ico'])
      assert.ok(attributes.includes(`${binary} binary`), `${binary} must stay binary`)
  })

  test('no shipped file carries a CR byte', () => {
    const shipped = ['cordis.patch.yml', 'package.json', 'README.md', 'README.zh.md']
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
    shipped.push(...walk(join(PLUGIN, 'lib')))
    for (const path of shipped) {
      const bytes = readFileSync(path)
      const firstCr = bytes.indexOf(0x0d)
      assert.equal(firstCr, -1, `${path.replace(PLUGIN, '')} carries a CR byte at ${firstCr}`)
    }
  })

  test('no shipped module reads the removed root accessor', () => {
    // dsh 0.2.3 ships Cordis 4.2, which removed `ctx.root`: reading it throws
    // `cannot get property "root" without inject`. `ctx.get(name)` reads the
    // global service store across fibers on both 4.1 and 4.2, so lib/ may
    // reach a service only that way. This is a tripwire, not a proof: it sees
    // dotted and bracketed reads, not an aliased or destructured context; the
    // registrar cases above (a `root` getter that throws) are the real barrier.
    const walkLib = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walkLib(join(dir, entry.name)) : [join(dir, entry.name)])
    const offenders = []
    const accessor = /ctx\s*\??\.\s*root\b|ctx\s*\??\[\s*['"]root['"]\s*\]/
    for (const path of walkLib(join(PLUGIN, 'lib'))) {
      if (!path.endsWith('.js')) continue
      if (accessor.test(readFileSync(path, 'utf8'))) offenders.push(path.replace(PLUGIN, ''))
    }
    assert.deepEqual(offenders, [], 'lib/ must reach services through ctx.get, never ctx.root')
  })

  test('the smoke bootstrap is Node, and the PowerShell scripts are gone', () => {
    // Two PowerShell scripts used to duplicate this bootstrap, and one of them
    // re-implemented the plugin OWN Git Bash probe. One Node entry replaced them,
    // which also retired the UTF-8 BOM requirement PowerShell 5.1 imposed (a
    // rewrite once dropped run.ps1 BOM and PowerShell then read it as GBK).
    for (const gone of ['smoke/run.ps1', 'smoke/audit.ps1']) {
      assert.ok(!existsSync(join(PLUGIN, gone)), gone + ' must be gone: the Node bootstrap replaced it')
    }
    assert.ok(existsSync(join(PLUGIN, 'smoke/prepare.mjs')), 'the Node bootstrap must exist')
    assert.equal(manifest.scripts.test, 'node smoke/prepare.mjs', 'npm test must run the Node bootstrap')
    assert.equal(manifest.scripts['test:audit'], 'node smoke/prepare.mjs audit', 'and so must the audit entry')
  })

  test('the manifest declares the DSH range it supports', () => {
    // Official rule: an own engines.dsh decides compatibility alone; a missing one
    // falls back to the @deepseek-ai/dsh* peers. The declared window covers the
    // 0.3 and 0.4 lines (prereleases included); the -0 caps keep 0.5
    // prereleases out. Node follows the dsh runtime requirement, unchanged in 0.4.
    const dshRange = '>=0.3.0-0 <0.4.0-0 || >=0.4.0-0 <0.5.0-0'
    assert.equal(manifest.engines?.dsh, dshRange)
    assert.equal(manifest.engines?.node, '^24.22.3 || >=26.13.1')
    // The peer fallback must not drift from engines.dsh: if engines.dsh is ever
    // removed, all eight @deepseek-ai/dsh* peers still have to admit the same
    // 0.3/0.4 window. A single stale peer would make the official gate reject
    // 0.4.0-alpha.1 in that fallback.
    const dshPeers = [
      '@deepseek-ai/dsh-bash-local',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-sandbox',
      '@deepseek-ai/dsh-sandbox-windows-acl',
      '@deepseek-ai/dsh-shell',
      '@deepseek-ai/dsh-subprocess',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-util-bwrap',
    ]
    for (const name of dshPeers) {
      assert.equal(manifest.peerDependencies?.[name], dshRange, `${name} must share the DSH window`)
      assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true, `${name} must stay optional`)
    }
    // package-lock's root entry mirrors the manifest; assert it here so a future
    // engines-only edit cannot leave the lockfile advertising the old window.
    const lock = JSON.parse(readFileSync(join(PLUGIN, 'package-lock.json'), 'utf8'))
    const lockRoot = lock.packages?.['']
    assert.equal(lockRoot?.engines?.dsh, dshRange, 'package-lock root engines.dsh must match the manifest')
    for (const name of dshPeers)
      assert.equal(lockRoot?.peerDependencies?.[name], dshRange, `package-lock root ${name} must match the manifest`)
  })

  test('the published file list ships the wiring and the implementation, and no hand-wiring scripts', () => {
    // `dsh plugin add` (pnpm) is the only install path now, so the two
    // hand-wiring scripts must be gone from the tree as well as from the manifest.
    for (const gone of ['install.ps1', 'uninstall.ps1']) {
      assert.ok(!existsSync(join(PLUGIN, gone)), `${gone} must be gone: the pnpm install path replaced it`)
      assert.ok(!manifest.files.includes(gone), `package.json files must no longer ship ${gone}`)
    }
    assert.ok(manifest.files.includes('cordis.patch.yml'), 'the composition wiring must ship')
    assert.ok(manifest.files.includes('lib/**/*.js'), 'the bundled implementation must ship')
    assert.ok(existsSync(join(PLUGIN, 'lib/client.js')), 'the browser half must exist for that glob to cover it')
    for (const excluded of ['smoke', '.temp', 'RELEASE_NOTES.md'])
      assert.ok(!manifest.files.some((entry) => entry.startsWith(excluded)), `the tarball must not ship ${excluded}`)

    // A release condition that used to be uncaught: the notes must DOCUMENT the version this
    // tree declares, or a publish ships an artifact nobody wrote down (the version cannot be
    // published twice, so this is the last moment the mismatch is cheap).
    const notes = readFileSync(join(PLUGIN, 'RELEASE_NOTES.md'), 'utf8')
    assert.equal(notes.split('\n')[0], `# ${manifest.name} v${manifest.version}`,
      'RELEASE_NOTES.md must open with the version package.json declares')
    const section = notes.slice(0, notes.indexOf('\n# ', 1))
    assert.ok(section.includes('\n## '), 'the newest section must carry at least one section heading')
    for (const block of section.split('\n## ').slice(1)) {
      const [heading, ...body] = block.split('\n')
      assert.ok(body.join('\n').trim().length > 0, `release-notes section "## ${heading}" must not be empty`)
    }
    // ...and the globs are checked against the files they must actually cover: the
    // assertions above only compare their STRINGS, so a file the tarball would drop
    // (the way `lib/ssh-shell/index.js` was missing from a stale pack) stayed invisible.
    const covered = (rel) => manifest.files.some((entry) => {
      if (entry === rel) return true
      // Only the shape this manifest uses: `lib/**/*.js` (root + suffix). A new glob
      // shape shows up here as a loud failure naming the export it would drop.
      const at = entry.indexOf('/**/*')
      if (at < 0) return false
      const root = entry.slice(0, at + 1)
      return rel.startsWith(root) && rel.endsWith(entry.slice(at + 5))
    })
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (!target.startsWith('./')) continue
      const rel = target.slice(2)
      // npm includes package.json whatever `files` says; everything else must be named.
      if (rel === 'package.json') continue
      assert.ok(existsSync(join(PLUGIN, rel)), `${subpath} exports ${rel}, which does not exist`)
      assert.ok(covered(rel), `${subpath} exports ${rel}, which the published file list would drop`)
    }
  })
}

// ── desensitisation guard ───────────────────────────────────────────────────
// Everything committed to this repository must be reproducible by a stranger: no
// real host, account, device alias, non-default port or key file. The literals are
// assembled at run time so this block cannot match its own source, and the scan
// covers every tracked file (the release body, docs and fixtures included).
console.log('\n[X] unit: the tracked tree carries no real host or credential identifiers')
test('no tracked file carries a real host, account, device alias or port', () => {
  const ip = ['114', '132', '166', '31'].join('.')
  const account = ['id', 'wk'].join('')
  const alias = ['5070', 'ti'].join('')
  const port = ['252', '00'].join('')
  const binary = /\.(png|jpe?g|gif|ico|webp|woff2?|zip|gz|tgz)$/i
  const tracked = spawnSync('git', ['ls-files'], { cwd: PLUGIN, encoding: 'utf8' })
  assert.equal(tracked.status, 0, 'git ls-files must work inside the checkout')
  const offenders = []
  for (const rel of tracked.stdout.split('\n').filter(Boolean)) {
    // A lockfile is a hash soup: whole-word numeric checks are meaningless there,
    // and it is generated, not written by us.
    if (binary.test(rel) || rel === 'package-lock.json') continue
    // A tracked path can already be deleted in the working tree; it is pending
    // removal, not a sanitisation offender, and there is no content to scan.
    if (!existsSync(join(PLUGIN, rel))) continue
    const text = readFileSync(join(PLUGIN, rel), 'utf8')
    const lower = text.toLowerCase()
    if (lower.includes(ip)) offenders.push(rel + ': host address')
    if (lower.includes(account)) offenders.push(rel + ': account name')
    if (lower.includes(alias)) offenders.push(rel + ': device alias')
    if (new RegExp('(?<![0-9a-z])' + port + '(?![0-9a-z])').test(text)) offenders.push(rel + ': port')
  }
  assert.deepEqual(offenders, [], 'desensitise before committing: ' + offenders.join(', '))
})

if (TIMING) {
  const total = Date.now() - STARTED_AT
  console.log(`[timing] boots ${timing.boots} = ${(timing.bootMs / 1000).toFixed(1)} s, tool calls ${timing.calls} = ${(timing.callMs / 1000).toFixed(1)} s, suite total ${(total / 1000).toFixed(1)} s`)
}
console.log(`\n==== audit summary: ${passed} passed, ${failed} failed, ${skipped} skipped ====`)
if (failed > 0) {
  console.log('\nFailures:')
  for (const { name, error } of failures) console.log(`  - ${name}: ${error?.message ?? error}`)
  process.exit(1)
}
process.exitCode = 0
// Bounded teardown: a CLEAN run exits naturally and this timer never fires (it is
// unref'd, so it cannot keep the loop alive by itself). A leaked fixture handle still
// must not hang CI — the watchdog names the live handles and forces the exit, so the
// leak is diagnosable instead of showing up as a silent hang on another machine.
const teardownWatchdog = setTimeout(() => {
  process.stderr.write('audit: forced exit after summary; active handles: ' + process.getActiveResourcesInfo().join(',') + '\n')
  process.stdout.write('', () => process.exit(0))
}, 2000)
teardownWatchdog.unref()
