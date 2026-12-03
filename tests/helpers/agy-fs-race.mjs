import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

// Loaded with --import into a board script that a test starts (tests/antigravity-stop-route.test.mjs): one agy write that lands
// between two of the hook's own file reads, an ordering no test can cause from outside the hook (#2171). Each fires once, the
// first time it can after the test writes the file AGENT_BOARD_TEST_FS_RACE_TRIGGER, which it then removes.
// `fold-first-mark`: agy folds the conversation's write-ahead log into its database as the hook reads the log's size for a mark,
// after it read the database's: the database grows and the log goes.
// `esc-after-log-size`: agy logs AGENT_BOARD_TEST_FS_RACE_LINE in cli.log just after the hook took the log's size for a look.
const mode = process.env.AGENT_BOARD_TEST_FS_RACE
const trigger = process.env.AGENT_BOARD_TEST_FS_RACE_TRIGGER
const real = { lstatSync: fs.lstatSync, openSync: fs.openSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync, unlinkSync: fs.unlinkSync, existsSync: fs.existsSync }
const fire = () => {
  if (!trigger || !real.existsSync(trigger)) return false
  try { real.unlinkSync(trigger) } catch { return false }
  return true
}
if (mode === 'fold-first-mark') {
  fs.lstatSync = (path, ...rest) => {
    const file = String(path)
    if (file.endsWith('.db-wal') && fire()) {
      fs.appendFileSync(file.slice(0, -'-wal'.length), 'f'.repeat(8192))
      real.unlinkSync(file)
    }
    return real.lstatSync(path, ...rest)
  }
  syncBuiltinESMExports()
}
if (mode === 'esc-after-log-size') {
  const logs = new Map()
  fs.openSync = (path, ...rest) => {
    const fd = real.openSync(path, ...rest)
    if (String(path).endsWith('cli.log')) logs.set(fd, String(path))
    return fd
  }
  fs.closeSync = (fd, ...rest) => {
    logs.delete(fd)
    return real.closeSync(fd, ...rest)
  }
  fs.fstatSync = (fd, ...rest) => {
    const stat = real.fstatSync(fd, ...rest)
    const log = logs.get(fd)
    if (log !== undefined && fire()) fs.appendFileSync(log, `${process.env.AGENT_BOARD_TEST_FS_RACE_LINE}\n`)
    return stat
  }
  syncBuiltinESMExports()
}
