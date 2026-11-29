// A stand-in for the kept-open PowerShell of the Codex receiver's process-list reader (#1898). It reads one query per line and
// answers each with one Windows row and the end marker the query names, so no Windows is needed. Its first argument is a mode,
// its second a log file where it writes `start <pid>` once and `query <pid>` for each query; the row of query n names `--n n`.
import { appendFileSync, closeSync, existsSync, readFileSync } from 'node:fs'

const [mode, log] = process.argv.slice(2)
const logged = kind => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith(`${kind} `)).length : 0
const start = logged('start') + 1
appendFileSync(log, `start ${process.pid}\n`)
// In `late` mode the first helper does not stop when asked (where a stop can be ignored), and writes its answer late, then exits
// and logs `late <pid>`. The replacement holds its own answer until that line is logged or the first helper is gone (on Windows a
// stop ends it at once), so the late answer and exit arrive while the replacement's read is under way.
if (mode === 'late' && start === 1) {
  process.on('SIGTERM', () => undefined)
  process.on('exit', () => appendFileSync(log, `late ${process.pid}\n`))
}
const firstPid = () => Number(/^start (\d+)$/m.exec(readFileSync(log, 'utf8'))?.[1])
const isGone = pid => { try { process.kill(pid, 0); return false } catch { return true } }
const afterFirst = then => {
  const look = () => (logged('late') > 0 || isGone(firstPid())) ? setTimeout(then, 20) : setTimeout(look, 10)
  look()
}
const row = n => `${1000 + n}|133000000000000000|codex.exe|codex.exe --n ${n}`
const answer = query => {
  const marker = /__AB_END_\d+__/.exec(query)?.[0]
  if (marker === undefined) return
  const n = logged('query') + 1
  appendFileSync(log, `query ${process.pid}\n`)
  const reply = (text = row(n)) => process.stdout.write(`${text}\r\n${marker}\r\n`)
  if (mode === 'never' || (mode === 'never-first' && start === 1)) return
  if (mode === 'die-always' || (mode === 'exit-first' && start === 1)) process.exit(0)
  if (mode === 'late' && start === 1) { setTimeout(() => { reply(); setTimeout(() => process.exit(0), 30) }, 1100); return }
  if (mode === 'late') { afterFirst(() => reply()); return }
  if (mode === 'slow-first' && n === 1) { setTimeout(reply, 400); return }
  if (mode === 'error') { reply('AB_ERR|Get-CimInstance failed'); return }
  if (mode === 'marker-in-row') { process.stdout.write(`${row(n)} ${marker}\r\n`); setTimeout(reply, 50); return }
  // The first helper answers, then closes its end of stdin and keeps running, so the reader's next write fails (EPIPE).
  if (mode === 'stdin-gone' && start === 1) { reply(); setTimeout(() => { process.stdin.destroy(); try { closeSync(0) } catch { /* Closed already. */ } setInterval(() => undefined, 60_000) }, 20); return }
  if (mode === 'exit-after') { reply(); setTimeout(() => process.exit(0), 20); return }
  reply()
}
let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  rest += chunk
  for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) { answer(rest.slice(0, at)); rest = rest.slice(at + 1) }
})
process.stdin.on('end', () => process.exit(0))
