// Split from smoke/audit.test.mjs (15055-15249).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawnSync,
  createHash,
  existsSync,
  readFileSync,
  readdirSync,
  join,
  lib,
  PLUGIN,
  test,
} from '../shared.mjs'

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

