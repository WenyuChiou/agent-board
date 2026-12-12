// The board of one progress file, stopped by setup's own request (#2146): the POST `agent-board stop` sends, `{}` to the
// board's /api/close with the token its address record holds. No file from the data folder runs, so a record someone else
// wrote can at most send that empty request to a port on this computer.
//
// Usage: node setup-stop.mjs <progress.md>. Prints one JSON line, {"board":…}:
// - "none": no record, or the process it names has ended. Nothing to stop.
// - "stopped": the board said yes and its process ended.
// - "unknown": a record is there but cannot say which board runs (it does not read, is a link or another account's, or
//   names another board while its process runs), or the board said no (409 while it sends a reply), or did not end.
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addressFileName, addressFolder, addressKey, isRunning, parseAddress } from './claude-approval.mjs'

// board-cli.ts runFolder: an XDG_RUNTIME_DIR that is a folder of this account's, closed to others; on Windows its agent-board
// folder whenever it is set.
const isOwnRuntime = dir => {
  try {
    const found = lstatSync(dir)
    return found.isDirectory() && (process.getuid === undefined || (found.uid === process.getuid() && (found.mode & 0o077) === 0))
  } catch {
    return false
  }
}

// An ended process that no parent has reaped yet (a container whose first process reaps nothing) still takes signal 0, so
// on Linux its state in /proc says whether it has ended.
const hasEnded = pid => {
  if (!isRunning(pid)) return true
  // The name in brackets may hold ") Z" itself: the state is the field after the last ")".
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(')') + 2)[0] ?? '') } catch { return false }
}

export const boardRecord = (progress, env = process.env, platform = process.platform) => {
  const key = addressKey(resolve(progress))
  const runtime = env.XDG_RUNTIME_DIR
  const folder = addressFolder(platform === 'win32', homedir(), runtime, platform === 'win32' || (runtime !== undefined && runtime !== '' && isOwnRuntime(runtime)))
  if (key === null || folder === null) return { state: 'unknown' }
  const file = join(folder, addressFileName(key))
  let found
  try { found = lstatSync(file) } catch (error) { return { state: error?.code === 'ENOENT' ? 'none' : 'unknown' } }
  if (!found.isFile() || found.isSymbolicLink() || (process.getuid !== undefined && found.uid !== process.getuid())) return { state: 'unknown' }
  let text, pid
  try { text = readFileSync(file, 'utf8'); pid = JSON.parse(text)?.pid } catch { return { state: 'unknown' } }
  if (!Number.isInteger(pid) || pid <= 0) return { state: 'unknown' }
  if (hasEnded(pid)) return { state: 'none' }
  const address = parseAddress(text, key)
  return address === null ? { state: 'unknown' } : { state: 'running', pid, ...address }
}

const sleep = ms => new Promise(done => setTimeout(done, ms))

export const stopBoard = async (progress, env = process.env, platform = process.platform) => {
  const found = boardRecord(progress, env, platform)
  if (found.state !== 'running') return found.state
  let status = 0
  try {
    const answer = await fetch(`${found.origin}/api/close`, { method: 'POST', headers: { 'x-board-token': found.token, 'content-type': 'application/json' }, body: '{}', redirect: 'error', signal: AbortSignal.timeout(3000) })
    status = answer.status
  } catch {}
  if (status !== 200) return 'unknown'
  // The board answers before it closes: it counts as stopped once its process has ended.
  for (const until = Date.now() + 5000; Date.now() < until; await sleep(100)) if (hasEnded(found.pid)) return 'stopped'
  return 'unknown'
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  stopBoard(process.argv[2] ?? '').then(board => process.stdout.write(`${JSON.stringify({ board })}\n`))
}
