// Split from smoke/audit.test.mjs (3986-6124).
// Shared imports come from ../shared.mjs; test wrappers are re-exported there.
import {
  assert,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  removeFixtureDir,
  tmpdir,
  join,
  libUrl,
  stableKeyPair,
  processOutcome,
  processSources,
  fakeCtx,
  sleep,
  waitFor,
  test,
  testAsync,
  skip,
  timed,
} from '../shared.mjs'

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

