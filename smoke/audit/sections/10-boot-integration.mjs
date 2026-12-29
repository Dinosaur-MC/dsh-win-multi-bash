// Split from smoke/audit.test.mjs (13681-14950).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  spawnSync,
  createRequire,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  dirname,
  join,
  __dirname,
  lib,
  WslBashExecutor,
  unconfinedDetailMarker,
  unconfinedMarker,
  shellDescription,
  SHELL_ARGUMENT_ORDER_SECTION,
  SHELL_EXIT_STATUS_SECTION,
  SHELL_FAMILY_SECTION_NAME,
  SHELL_FAMILY_TOOL_NAMES,
  SHELL_BACKGROUND_SECTION,
  SHELL_ESCALATION_SECTION,
  SHELL_FAMILY_ROW_SPECIFIER,
  shellFamilySectionText,
  shellFamilySectionOrder,
  composeToolDescription,
  familyRowComposed,
  packageRow,
  PATCH_ROWS,
  bareInstance,
  GIT_BASH,
  HAS_GIT_BASH,
  WSL_EXE,
  BROKEN_WSL,
  HAS_WSL_DISTRO,
  REPO_ROOT,
  HOME_ROOT,
  HOME_PWD,
  HOME_MSYS,
  HOME_WSL,
  REPO_WSL,
  boot,
  loadOverlayPatches,
  ToolCallId,
  PLUGIN,
  FIXTURE_DIR,
  writtenFixtures,
  toolSchemas,
  bootFixture,
  runTests,
  KILL_ON_TIMEOUT,
  KILL_ON_TIMEOUT_WSL,
  PLUGIN_ROWS,
  CORE_ROW_ONLY,
  SHELL_PROMPT_ONLY_ROWS,
  GIT_ONLY_ROWS,
  WSL_ONLY_ROWS,
  assembledPrompt,
  callTool,
  execTool,
  execToolResult,
  sleep,
  withBootFixture,
  test,
  skip,
  timed,
} from '../shared.mjs'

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
    await withBootFixture(PLUGIN_ROWS(GIT_BASH, KILL_ON_TIMEOUT, KILL_ON_TIMEOUT_WSL), 'default.yml', async (ctx) => {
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
    })
  }
}

console.log('\n[B] boot integration: promote-on-timeout (shipped default, SERIAL ctx)')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping promote fixture: no Git Bash probed on this host')
  } else {
    // Its own fixture on the SHIPPED default (`promoteOnTimeout: true`), and
    // deliberately serial: with promotion every foreground call registers a
    // job the moment it starts, and the registry caps concurrent jobs per
    // owner (dsh-jobs-local default 10). The 18-case fixture above therefore
    // pins kill-on-timeout on both tool rows instead of depending on this
    // default — an agentless concurrent rig would otherwise exhaust the cap
    // and the background cases would starve for want of a job id.
    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'promote.yml', async (ctx) => {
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
    })
  }
}

console.log('\n[B] boot integration: a promoted call whose read lost output reports it (S1)')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping lossy-promote fixture: no Git Bash probed on this host')
  } else {
    // The real registry with a deliberately tiny ring: the promoted call's one
    // consuming read then falls behind whatever the command already printed, so
    // `lossy` is true deterministically (dsh-jobs-local `retainBytes`). This is
    // the shape that used to hand the model a truncated prefix with no notice
    // and no pointer to the retained output.
    const patchPath = join(FIXTURE_DIR, 'tiny-ring.patch.yml')
    writeFileSync(patchPath, '- id: tasks\n  config:\n    retainBytes: 32\n')
    writtenFixtures.push(patchPath)
    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'tiny-ring.yml', loadOverlayPatches('dsh-wmb-audit', patchPath), async (ctx) => {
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
    })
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
    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-auto.yml', async (ctx) => {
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
    })

    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      sandbox: none`), 'unconfined-none.yml', async (noneCtx) => {
      await runTests(noneCtx, [
        ['sandbox: none carries the fact but never the note', async () => {
          const result = await rawCall(noneCtx, { command: 'echo explicit-none' })
          assert.equal(result.value.sandbox.unconfined, true)
          assert.ok(!rawText(result).includes('not applied'), `expected no sandbox note: ${rawText(result)}`)
          assert.match(rawText(result), /explicit-none/)
        }],
      ])
    })

    if (!WSL_BWRAP_OK) {
      skip('  … skipping wrapped-shape case: this host\'s WSL has no usable bwrap')
    } else {
      await withBootFixture(WSL_ROW(''), 'unconfined-wrapped.yml', async (wrapped) => {
        await runTests(wrapped, [
          ['a wrapped run is byte-identical to before: no `unconfined`, and no note', async () => {
            const result = await rawCall(wrapped, { command: 'echo wrapped-ok' })
            assert.deepEqual(result.value.sandbox, { mode: 'read-only', denied: false, enforcement: 'full' })
            assert.ok(!rawText(result).includes('not applied'))
            assert.match(rawText(result), /wrapped-ok/)
          }],
        ])
      })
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
    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'
      sandboxNotice: always`), 'unconfined-bg-first.yml', async (bgFirst) => {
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
    })

    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'
      sandboxNotice: always`), 'unconfined-fg-first.yml', async (fgFirst) => {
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
    })

    // The default level is `once`: the row explains itself on its FIRST degraded
    // run and stays silent afterwards. The structured `sandbox.unconfined` fact is
    // what carries the truth from then on, which is why the sentence no longer has
    // to repeat itself into the context window on every call.
    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-fg-once.yml', async (fgOnce) => {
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
    })

    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      wslPath: '${BROKEN_WSL}'`), 'unconfined-bg-once.yml', async (bgOnce) => {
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
    })

    await withBootFixture(WSL_ROW(`
  config:
    wslBash:
      sandbox: none`), 'unconfined-bg-none.yml', async (none) => {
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
    })

    if (!HAS_GIT_BASH) {
      skip('  … skipping the wrapped/danger-full-access regression: no Git Bash probed on this host')
    } else {
      await withBootFixture('', 'unconfined-wrapped-regression.yml', async (wrapped) => {
        await runTests(wrapped, [
          ['wrapped runs and danger-full-access never carry either marker', async () => {
            const wrappedRun = await execTool(wrapped, 'git_bash', { command: 'echo wrapped-ok' })
            assert.ok(!wrappedRun.includes('not applied'), `a wrapped run must stay unannounced: ${wrappedRun}`)
            const fullAccess = await execTool(wrapped, 'git_bash', { command: 'echo full-access-ok', sandbox_permissions: 'danger-full-access', justification: 'audit regression check' })
            assert.ok(!fullAccess.includes('not applied'), `danger-full-access must stay unannounced: ${fullAccess}`)
          }],
        ])
      })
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

    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'jobs-toolcall.yml', async (ctx) => {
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
    })

    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'jobs-toolcall-degrade.yml', async (degrade) => {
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
    })
  }
}

console.log('\n[B] boot integration: no job registry — foreground-only schema, the call fails loud')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping no-registry fixture: no Git Bash probed on this host')
  } else {
    // Deterministic reproduction of the regression this section guards: with
    // the registry disabled, an apply-time `ctx.get('jobs')` read is false on
    // every run, so the old latch dropped `run_in_background` from the schema
    // and silently turned promotion off (first seen as a 1-in-N flake under
    // load, because with the registry present the read races its mount).
    const patchPath = join(FIXTURE_DIR, 'no-jobs.patch.yml')
    writeFileSync(patchPath, '- id: tasks\n  disabled: true\n\n- id: tool-jobs\n  disabled: true\n')
    writtenFixtures.push(patchPath)
    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'no-jobs.yml', loadOverlayPatches('dsh-wmb-audit', patchPath), async (ctx) => {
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
    })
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
    await withBootFixture(PLUGIN_ROWS(GIT_BASH), 'no-jobs-dynamic.yml', loadOverlayPatches('dsh-wmb-audit', patchPath), async (ctx) => {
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
    })
  }
}

console.log('\n[B] boot integration: enableRunInBackground false — ToolArgsError, not a bare Error')
{
  if (!HAS_GIT_BASH) {
    skip('  … skipping no-background fixture: no Git Bash probed on this host')
  } else {
    await withBootFixture(PLUGIN_ROWS(GIT_BASH, '\n    enableRunInBackground: false'), 'no-background.yml', async (ctx) => {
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
    })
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
  await withBootFixture(NO_PIN_ROWS, 'nopin.yml', async (ctx) => {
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
  })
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
  await withBootFixture('', 'patch-overlay.yml', patches, async (ctx) => {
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
  })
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
    await withBootFixture(rows(), `prompt-state-${label.replace(/[^a-z0-9]+/gi, '-')}.yml`, patches, async (ctx) => {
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
    })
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
  await withBootFixture(`${SHELL_PROMPT_ONLY_ROWS}
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'

- id: win-mb-tool-wsl
  name: 'dsh-win-multi-bash/tool-wsl-bash'

- id: settings
  name: '@deepseek-ai/dsh-settings'
`, 'settings-rows.yml', async (ctx) => {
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
  })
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
    await withBootFixture(`
- id: win-mb-tool-git
  name: 'dsh-win-multi-bash/tool-git-bash'
  config:
    gitBash:
      bashPath: '${GIT_BASH}'
`, 'no-prompt-row.yml', async (ctx) => {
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
    })
  }
}
