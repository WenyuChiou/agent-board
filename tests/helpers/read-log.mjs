import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'

// Loaded with --import into a board script that a test starts (tests/grok-stop-hold*.test.mjs): every read of Grok's window list
// (active_sessions.json), the board's lock (server.lock) and the row (progress.md, named in AGENT_BOARD_TEST_READ_ROW) is
// appended to AGENT_BOARD_TEST_READ_LOG as `ms pid list|lock|row ok|<error code>`, so a test counts the hold's polls and sees
// what each one could not read. The read itself is unchanged.
const log = process.env.AGENT_BOARD_TEST_READ_LOG
if (log) {
  const real = fs.readFileSync, append = fs.appendFileSync
  const row = process.env.AGENT_BOARD_TEST_READ_ROW
  const kindOf = path => {
    const one = resolve(path).toLowerCase()
    if (one.endsWith('active_sessions.json')) return 'list'
    if (one.endsWith('server.lock')) return 'lock'
    return row && one === resolve(row).toLowerCase() ? 'row' : null
  }
  fs.readFileSync = (path, ...rest) => {
    const kind = typeof path === 'string' ? kindOf(path) : null
    if (kind === null) return real(path, ...rest)
    const at = Date.now()
    try {
      const out = real(path, ...rest)
      append(log, `${at} ${process.pid} ${kind} ok\n`)
      return out
    } catch (error) {
      append(log, `${at} ${process.pid} ${kind} ${error.code ?? 'ERR'}\n`)
      throw error
    }
  }
  syncBuiltinESMExports()
}
