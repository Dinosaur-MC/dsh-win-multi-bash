// Split from smoke/audit.test.mjs (1432-1779, 2022-2464).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  spawn,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
  removeFixtureDir,
  tmpdir,
  join,
  __dirname,
  lib,
  libUrl,
  denialFacts,
  GitBashExecutor,
  candidateExists,
  WslBashExecutor,
  processOutcome,
  ringDelta,
  remoteSandboxMarker,
  renderJobRead,
  renderPromoted,
  renderResult,
  unconfinedDetailMarker,
  unconfinedMarker,
  unmatchedDialectMarker,
  resolveSessionWorkdir,
  shellDescription,
  toNativeWorkdir,
  validateShellArgs,
  SHELL_ARGUMENT_ORDER_SECTION,
  SHELL_FAMILY_SECTION_NAME,
  SHELL_FAMILY_TOOL_NAMES,
  SHELL_FAMILY_ROW_SPECIFIER,
  shellFamilySectionText,
  composeToolDescription,
  familyRowComposed,
  markFamilySectionOwner,
  PATCH_ROWS,
  TOOL_INSTANCES,
  bareInstance,
  boot,
  bootFixture,
  runTests,
  MSYS2_ROWS,
  execTool,
  withTempDir,
  withBootFixture,
  test,
  testAsync,
  skip,
  timed,
} from '../shared.mjs'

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
  const { currentClientRegistry, renderClientRegistry, spliceClientRegistry } = await import(new URL('../../gen-client-registry.mjs', import.meta.url).href)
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
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
    assert.deepEqual(manifest.exports, EXPORT_SUBPATHS)
    // The three subpaths a third party needs to reuse the skeleton (R1):
    for (const subpath of ['./factory', './shell-family', './registry'])
      assert.ok(manifest.exports[subpath], `${subpath} must be exported`)
  })

  test('cordis.patch.yml declares exactly the derived rows, in order (and the right gate)', () => {
    const yml = readFileSync(new URL('../../../cordis.patch.yml', import.meta.url), 'utf8')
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
    const source = readFileSync(new URL('../../../lib/client.js', import.meta.url), 'utf8')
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
    withTempDir('dsh-wmb-s2-symlink-', (tmp) => {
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
    })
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
    await withBootFixture(MSYS2_ROWS(MSYS2_BASH), 'msys2-roundtrip.yml', async (ctx) => {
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
    })
  }
}

