// Shared imports, fixtures and helpers for the split audit sections.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test, testAsync, skip, timed } from "./harness.mjs"
import { probeUsableWsl } from "../shared/wsl-probe.mjs"

/** Remove a fixture directory, retrying while Windows still holds the handles. */
function removeFixtureDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}

// The original single-file audit lived in smoke/. Keep __dirname pointing at that
// directory so fixtures and lib links resolve exactly as before.
const __dirname = join(dirname(fileURLToPath(import.meta.url)), '..')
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
const HAS_WSL_DISTRO = HAS_WSL && probeUsableWsl(WSL_EXE)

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

/** Remove the generated fixture files once the boot-integration sections have run. */
function cleanupFixtures() {
  for (const path of writtenFixtures.splice(0)) rmSync(path, { force: true })
}

/** Sleep for `ms` milliseconds (protocol/timeout fixtures). */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll a cheap predicate until it answers true or the bounded deadline passes. */
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 20) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

/** Run `fn` inside a fresh temporary directory; always remove it. */
function withTempDir(prefix, fn, options = {}) {
  const base = options.base ?? tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  try {
    const result = fn(dir)
    if (result !== null && result !== undefined && typeof result.then === 'function')
      return result.finally(() => removeFixtureDir(dir))
    removeFixtureDir(dir)
    return result
  } catch (error) {
    removeFixtureDir(dir)
    throw error
  }
}

/** Boot one fixture, hand the ctx to `fn`, and always dispose it. */
async function withBootFixture(rows, name, ...rest) {
  const fn = rest.pop()
  if (typeof fn !== 'function') throw new Error('withBootFixture: callback missing')
  const ctx = await bootFixture(rows, name, rest[0])
  try { return await fn(ctx) } finally { await ctx.fiber.dispose() }
}

export {
  assert, spawn, spawnSync, createHash, createRequire, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, rmSync, removeFixtureDir,
homedir, tmpdir, basename, dirname, join, fileURLToPath, pathToFileURL, __dirname, lib, libUrl,
ssh2Module, stableKeyPair, isRunnerSpawnFailure, classifyDenial, classifyRunnerFailure, denialFacts, learnedDenialSignature, matchesSignature,
bwrapUpstream, HAVE_BWRAP_UTIL, bwrapProfileArgs, BWRAP_RUNNER_FAILURE_RULES, skipWithoutBwrapUtil,
GitBashExecutor, candidateBashPaths, candidateExists, gitCandidatesUnder, gitRootCandidates, gitToolPath, probeDrives, resolveBashPath,
WslBashExecutor, ownExecutor, processJob, processOutcome, processSources, ringDelta,
remoteSandboxMarker, remoteSandboxLatch, renderJobRead, renderPromoted, renderResult, unconfinedDetailMarker, unconfinedMarker, unmatchedDialectMarker,
gitBashTool, wslBashTool, resolveSessionWorkdir, shellDescription, toNativeWorkdir, validateShellArgs,
SHELL_ARGUMENT_ORDER_SECTION, SHELL_EXIT_STATUS_SECTION, SHELL_FAMILY_SECTION_NAME, SHELL_FAMILY_TOOL_NAMES, SHELL_BACKGROUND_SECTION, SHELL_ESCALATION_SECTION, SHELL_FAMILY_ROW_SPECIFIER, shellFamilySectionText, shellFamilySectionOrder, composeToolDescription, familyRowComposed, markFamilySectionOwner,
packageRow, REGISTRY_ROWS, PATCH_ROWS, TOOL_INSTANCES, LocalBashExecutor,
fakeAgentFiber, bufferedReader, fakeSubprocess, fakeCtx, bareInstance, gitConfig, GIT_BASH, HAS_GIT_BASH, WSL_EXE, BROKEN_WSL, HAS_WSL, HAS_WSL_DISTRO,
REPO_ROOT, HOME_ROOT, HOME_NAME, auditEscapeRegExp, HOME_PWD, drivePath, HOME_MSYS, HOME_WSL, REPO_WSL, volatilePaths, unionOptions,
boot, resolveConfigPath, loadOverlayPatches, ToolCallId, PLUGIN, FIXTURE_DIR, writtenFixtures, ALPHA2_SERVICE_ROWS, TOOL_REGISTRY_API, TOOL_REGISTRY_ROW, toolSchemas, BASE_ROWS, bootFixture, runTests, KILL_ON_TIMEOUT, KILL_ON_TIMEOUT_WSL, PLUGIN_ROWS, CORE_ROW_ONLY, SHELL_PROMPT_ONLY_ROWS, GIT_ONLY_ROWS, WSL_ONLY_ROWS, MSYS2_ROWS, assembledPrompt, callTool, execTool, execToolResult,
cleanupFixtures, sleep, waitFor, withTempDir, withBootFixture,
test, testAsync, skip, timed,
}
