import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'

// Loaded with --import into a board script that a test starts (tests/grok-stop-hold-faults.test.mjs): removing the one file
// AGENT_BOARD_TEST_UNLINK_FAILS names fails with EPERM, an outside fault no test can cause the same way on every system.
const target = process.env.AGENT_BOARD_TEST_UNLINK_FAILS
if (target) {
  const real = fs.unlinkSync
  fs.unlinkSync = (path, ...rest) => {
    if (resolve(String(path)) === resolve(target)) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), { code: 'EPERM' })
    return real(path, ...rest)
  }
  syncBuiltinESMExports()
}
