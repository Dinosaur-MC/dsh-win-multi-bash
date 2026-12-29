// Audit test runtime: counters, test/testAsync wrappers, skips, timing and the final verdict.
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

function finishAudit() {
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
}

export { passed, failed, failures, skipped, TIMING, STARTED_AT, timing, timed, reportAndExit, skip, test, testAsync, finishAudit }
