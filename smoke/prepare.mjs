#!/usr/bin/env node
/**
 * Smoke bootstrap for dsh-win-multi-bash: the ONE Node entry that replaced two
 * PowerShell scripts (`run.ps1` for the driver smoke, `audit.ps1` for the suite).
 *
 * WHY NODE. Both scripts re-implemented the same junction setup, and `run.ps1` also
 * re-implemented the PLUGIN OWN Git Bash probe in PowerShell — two copies of a strategy
 * allowed to have one. Node needs no PowerShell dialect branch either (measured on this
 * machine: PowerShell 5.1 non-recursive `Remove-Item` on a junction throws
 * `System.NullReferenceException` while 7.6 removes it, which is why the scripts had to
 * shell out to `cmd /c rmdir`), and no UTF-8 BOM in its source.
 *
 * WHAT IT DOES
 *   1. Resolves the runtime scope the packaged code resolves `@deepseek-ai/*` from. A
 *      self-contained install in the checkout wins: `npm ci` reproduces it from
 *      `package-lock.json`, so it is the pinned tree the gate is meant to exercise. A
 *      checkout without one borrows the live profile, linked in as before:
 *        <pluginRoot>/node_modules/@deepseek-ai -> <profile>/node_modules/@deepseek-ai
 *        smoke/node_modules/@deepseek-ai        -> the scope in force
 *        smoke/node_modules/dsh-win-multi-bash  -> the plugin root
 *   2. Generates the fixtures from `smoke/fixture.template.cordis.yml` into `.temp/smoke/`
 *      (covered by the `.temp` rule in `.gitignore`), substituting the runtime-conditional
 *      service rows and, for the pinned variant, the path the PLUGIN resolver finds.
 *   3. Runs the requested entry with this repository Node: the smoke driver (default) or
 *      the audit suite (`audit`).
 *   4. Tears the two `smoke/` links down in a `finally`, removing the link itself and never
 *      anything through it. The checkout's own `node_modules` is never touched: a junction
 *      this script created there is left in place, and a self-contained install is left
 *      exactly as it is. `--keep-links` skips the teardown when debugging a boot.
 *
 * Usage:
 *   node smoke/prepare.mjs               # npm test: driver smoke, default + pinned fixture
 *   node smoke/prepare.mjs audit         # npm run test:audit: the audit suite
 *   node smoke/prepare.mjs --keep-links  # leave smoke/node_modules linked afterwards
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveBashPath } from '../lib/bash-git/index.js'

const smoke = dirname(fileURLToPath(import.meta.url))
const pluginRoot = dirname(smoke)
const nmDir = join(smoke, 'node_modules')
const linkPlugin = join(nmDir, 'dsh-win-multi-bash')
const linkScope = join(nmDir, '@deepseek-ai')
const pluginScope = join(pluginRoot, 'node_modules', '@deepseek-ai')
const profileScope = join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'profiles', 'node_modules', '@deepseek-ai')
/**
 * Whether the checkout carries its own `@deepseek-ai` install (a real directory, not the
 * junction an older checkout got from the live profile). That tree comes from
 * `npm ci` over package-lock.json, so it is pinned and reproducible — the gate must run
 * against it rather than against whatever the profile happens to hold today.
 */
const selfContained = existsSync(pluginScope) && lstatSync(pluginScope).isDirectory() && !lstatSync(pluginScope).isSymbolicLink()
const runtimeScope = selfContained ? pluginScope : profileScope
const fixtureDir = join(pluginRoot, '.temp', 'smoke')
const keepLinks = process.argv.includes('--keep-links')
const mode = process.argv.slice(2).find((argument) => !argument.startsWith('-')) || 'driver'

/**
 * Whether two paths name the same location. A junction target can come back with a
 * `\\?\` prefix, which is not part of the path, so the prefix is dropped before the
 * comparison (Windows paths compare case-insensitively).
 */
const samePath = (left, right) => {
  const clean = (value) => value.split('?').pop().split('/').join('\\').toLowerCase()
  return clean(left) === clean(right)
}

/**
 * Make sure `path` is a link to `target`, creating it when absent. An existing entry that
 * is not that link is REFUSED: this script may add to a node_modules tree, never repoint
 * something a human put there.
 * @returns true when this call created the link.
 */
function ensureLink(path, target) {
  if (existsSync(path)) {
    const stats = lstatSync(path)
    if (!stats.isSymbolicLink()) throw new Error(path + ' already exists and is not a junction: refusing to touch it')
    if (!samePath(readlinkSync(path), target)) throw new Error(path + ' points at ' + readlinkSync(path) + ', not ' + target + ': refusing to repoint it')
    return false
  }
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path, 'junction')
  return true
}

/** Run one entry with this repository Node and fail the bootstrap when it fails. */
function runEntry(label, argv) {
  console.log('\n=== ' + label + ' ===')
  const result = spawnSync(process.execPath, argv, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(label + ' exited with ' + result.status)
}

/** Remove the link itself; a non-recursive removal never descends into the target. */
function unlinkIfLink(path) {
  if (!existsSync(path)) return
  if (lstatSync(path).isSymbolicLink()) rmSync(path)
}

if (!existsSync(runtimeScope)) {
  throw new Error('runtime not found: ' + runtimeScope + ' (install or update the dsh profile runtime first)')
}
if (mode !== 'driver' && mode !== 'audit') {
  throw new Error('unknown mode: ' + mode + ' (expected "driver" or "audit")')
}

try {
  // 1. The links. A self-contained install owns the plugin-root scope already, so only a
  //    checkout that borrows the live profile gets that junction. The smoke links point
  //    at whichever scope is in force and are removed in the finally below.
  if (!selfContained) ensureLink(pluginScope, runtimeScope)
  ensureLink(linkPlugin, pluginRoot)
  ensureLink(linkScope, runtimeScope)

  // 2. The fixtures.
  mkdirSync(fixtureDir, { recursive: true })
  const template = readFileSync(join(smoke, 'fixture.template.cordis.yml'), 'utf8')
  // dsh 0.2.1-alpha.2 introduced @deepseek-ai/dsh-working-directory and made its own
  // tool-pwsh inject `workingDirectory`. That service comes from the working-directory
  // row, which injects the `fs` service the fs-sandbox row provides, so mirror that
  // minimal chain only when the runtime ships the package: one fixture stays valid on
  // every supported dsh version.
  // dsh 0.3.0 split SessionData out and made session-projection inject it;
  // without a provider the projection registry never provides sessionProjections,
  // so sandboxPolicy, fs-sandbox, tools and the registry wait forever. The
  // plugin entry is the persisted service (the bare data package exports a class).
  const sessionDataRows = existsSync(join(runtimeScope, 'dsh-session-data-persisted'))
    ? "- id: session-data-persisted\n  name: '@deepseek-ai/dsh-session-data-persisted'\n\n"
    : ''
  const alpha2Rows = sessionDataRows + (existsSync(join(runtimeScope, 'dsh-working-directory'))
    ? "- id: fs-sandbox\n  name: '@deepseek-ai/dsh-fs-sandbox'\n\n- id: working-directory\n  name: '@deepseek-ai/dsh-working-directory'\n"
    : '')
  // dsh 0.2.3-alpha.3 replaced the tool executor package with a ToolRegistry root;
  // without the row ctx.tools.execute throws ToolRegistryUnavailableError.
  const toolRegistryRows = existsSync(join(runtimeScope, 'dsh-tool-registry-native'))
    ? "- id: tool-registry-native\n  name: '@deepseek-ai/dsh-tool-registry-native'\n"
    : ''
  // dsh 0.2.2-rc.1 separated tool execution from tool registration; the base bundle
  // loads tool-executor-native and ctx.tools.execute takes a batch. Mirror that row
  // when the runtime ships the package (0.2.3-alpha.3 replaced it with the registry).
  const toolExecutorRows = existsSync(join(runtimeScope, 'dsh-tool-executor-native'))
    ? "- id: tool-executor\n  name: '@deepseek-ai/dsh-tool-executor-native'\n"
    : ''
  // Anchored to the placeholder's own line: the template also mentions it in the header
  // comment, and a multi-line replacement there would comment out only its first line
  // and leave the rest as broken YAML (that is exactly how the driver smoke broke once
  // the self-contained install made these rows non-empty).
  const withRows = template
    .replace(/^__ALPHA2_SERVICE_ROWS__$/m, alpha2Rows.replace(/\n$/, ''))
    .replace(/^__TOOL_REGISTRY_ROWS__$/m, toolRegistryRows.replace(/\n$/, ''))
    .replace(/^__TOOL_EXECUTOR_ROWS__$/m, toolExecutorRows.replace(/\n$/, ''))

  if (mode === 'audit') {
    runEntry('audit suite', [join(smoke, 'audit.test.mjs')])
  } else {
    const defaultFixture = join(fixtureDir, 'fixture.default.cordis.yml')
    writeFileSync(defaultFixture, withRows.replaceAll('__BASH_PATH__', ''))
    runEntry('driver: default (schema-default bash resolution)', [join(smoke, 'driver.mjs'), defaultFixture])
    // The pinned variant pins what the PLUGIN resolver finds, never a hardcoded path.
    const gitBash = process.env.DSH_AUDIT_GIT_BASH || resolveBashPath(undefined, process.env, process.platform) || ''
    if (gitBash.length > 0) {
      const pinnedFixture = join(fixtureDir, 'fixture.pinned.cordis.yml')
      writeFileSync(pinnedFixture, withRows.replaceAll('__BASH_PATH__', gitBash))
      runEntry('driver: pinned (explicit gitBash.bashPath -> ' + gitBash + ')', [join(smoke, 'driver.mjs'), pinnedFixture])
    } else {
      console.log('\n=== pinned (skipped: no Git Bash found on this machine) ===')
    }
  }
} finally {
  if (keepLinks) {
    console.log('\n(--keep-links: smoke/node_modules left linked)')
  } else {
    unlinkIfLink(linkPlugin)
    unlinkIfLink(linkScope)
    try { if (readdirSync(nmDir).length === 0) rmdirSync(nmDir) } catch { /* leave whatever is there */ }
  }
}
