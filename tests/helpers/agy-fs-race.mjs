import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

// Loaded with --import into a board script that a test starts (tests/antigravity-stop-route.test.mjs): one agy write that lands
// between two of the hook's own file reads, an ordering no test can cause from outside the hook (#2171). Each fires once, the
// first time it can after the test writes the file AGENT_BOARD_TEST_FS_RACE_TRIGGER, which it then removes.
// `fold-first-mark`: agy folds the conversation's write-ahead log into its database as the hook reads the log's size for a mark,
// after it read the database's: the database grows and the log goes.
// `log-after-size`: agy writes the trigger file's text into cli.log just after the hook took the log's size for a look.
const mode = process.env.AGENT_BOARD_TEST_FS_RACE
const trigger = process.env.AGENT_BOARD_TEST_FS_RACE_TRIGGER
const real = { lstatSync: fs.lstatSync, openSync: fs.openSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync, unlinkSync: fs.unlinkSync, existsSync: fs.existsSync, readFileSync: fs.readFileSync }
// The trigger's text once the test wrote it, removing it; null until then, and after.
const fire = () => {
  if (!trigger || !real.existsSync(trigger)) return null
  try {
    const text = real.readFileSync(trigger, 'utf8')
    real.unlinkSync(trigger)
    return text
  } catch { return null }
}
if (mode === 'fold-first-mark') {
  fs.lstatSync = (path, ...rest) => {
    const file = String(path)
    if (file.endsWith('.db-wal') && fire() !== null) {
      fs.appendFileSync(file.slice(0, -'-wal'.length), 'f'.repeat(8192))
      real.unlinkSync(file)
    }
    return real.lstatSync(path, ...rest)
  }
  syncBuiltinESMExports()
}
if (mode === 'log-after-size') {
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
    const text = log === undefined ? null : fire()
    if (text !== null) fs.appendFileSync(log, text)
    return stat
  }
  syncBuiltinESMExports()
}
