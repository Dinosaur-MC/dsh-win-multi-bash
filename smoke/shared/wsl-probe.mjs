// One functional WSL probe shared by the smoke driver and the audit.
import { spawnSync } from 'node:child_process'

/** Whether a WSL launcher can really run a command (retries transient E_UNEXPECTED). */
export function probeUsableWsl(launcher = "wsl.exe") {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (spawnSync(launcher, ["-e", "true"], { timeout: 30000, stdio: "ignore" }).status === 0) return true
    } catch { /* retry */ }
    if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
  }
  return false
}
