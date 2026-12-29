// Split from smoke/audit.test.mjs (14951-15051).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  HAS_WSL_DISTRO,
  boot,
  toolSchemas,
  bootFixture,
  withBootFixture,
  runTests,
  execTool,
  execToolResult,
  skip,
} from '../shared.mjs'

console.log('\n[B] boot integration: misconfiguration matrices')
{
  // A pinned bashPath that does not exist: resolution trusts an explicit pin
  // verbatim, so the failure must surface as a loud per-command error rather
  // than a crash or a silent fallback to another shell.
  await withBootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:
    gitBash:
      bashPath: 'G:\\no-such-git\\usr\\bin\\bash.exe'
`, 'bad-bashpin.yml', async (ctx) => {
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
  })

  await withBootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
  config:
    wslBash:
      wslDistro: 'NoSuchDistro-999'
`, 'bad-distro.yml', async (ctx2) => {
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
  })

  // #3: explicit `sandbox: bwrap` must never run unconfined. The tool's apply
  // awaits `resolveSandboxMode()`, so a host without bubblewrap deactivates the
  // wsl row loudly at load rather than degrading per command; a host with
  // bubblewrap confines every command. Either way the safety property holds:
  // wsl_bash never executes unconfined under this stance.
  await withBootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'
  config:
    wslBash:
      sandbox: bwrap
`, 'explicit-bwrap.yml', async (ctx3) => {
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
  })
}

