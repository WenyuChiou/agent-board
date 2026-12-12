// A stand-in browser (#2140): every time the board would start a browser, it writes a "launch" line to a log, and a
// "window" line when that launch opens one, and then loads the link as the window would. No browser and no window is
// ever started. The log stays in the test's own temporary world; it holds the address of that world's board.
//   node tests/kit/open-count.mjs --log <file>      prints `windows=<n> launches=<n>`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOARD_SCRIPT } from '../../hooks/board-script.ts'

// The two places in the bundled board that decide about a window. Each must be found exactly once: a board where either
// moved is refused, so a changed bundle can never reach a real browser from here.
const PLACES = [
  ['var openInBrowser = (target, done, asApp = false) => {', 'var openInBrowser = (target, done, asApp = false) => {\n  return standInBrowser(target, done, asApp);'],
  ['var isNoWindowHere = () => Boolean(', 'var isNoWindowHere = () => false && Boolean('],
]

// What the board runs in place of starting a browser. With E2E_OPEN_FAILS set, the launch opens no window, as when
// every browser fails to start. Without it the link is loaded once: the board waits for that before it says its window
// opened, so a stand-in that only logged would add that wait to every open it measures.
const STAND_IN = `import { appendFileSync as standInLog } from 'node:fs'
function standInBrowser(target, done, asApp) {
  const line = kind => standInLog(process.env.E2E_OPEN_LOG, JSON.stringify({ kind, asApp, at: String(process.hrtime.bigint()), target: String(target) }) + '\\n')
  const fails = Boolean(process.env.E2E_OPEN_FAILS)
  line('launch')
  if (fails) return void setImmediate(() => done(false))
  line('window')
  // The board's own window carries its code after the # (#2273): the page trades it by POST, as here.
  const at = new URL(String(target))
  const code = /^#o=([\\w-]+)/.exec(at.hash)?.[1]
  const load = code ? fetch(new URL('/api/redeem', at.origin), { method: 'POST', headers: { origin: at.origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) }) : fetch(String(target))
  load.then(answer => answer.arrayBuffer()).catch(() => {}).finally(() => done(true))
}
`

export const readOpenLog = log => {
  const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  return { launches: lines.filter(one => one.kind === 'launch').length, windows: lines.filter(one => one.kind === 'window').length, lines }
}

// The board script with the stand-in in the browser's place.
export const withStandIn = (script = BOARD_SCRIPT) => {
  let changed = script
  for (const [from, to] of PLACES) {
    if (changed.split(from).length !== 2) throw new Error(`The stand-in browser cannot take this board script: \`${from}\` is not in it exactly once`)
    changed = changed.replace(from, () => to)
  }
  const shebang = /^#!.*\n/.exec(changed)?.[0] ?? ''
  return `${STAND_IN}${changed.slice(shebang.length)}`
}

// Puts the stand-in into a world of tests/e2e/lib/world.mjs. `fails: true` makes every launch fail. Set it before
// starting a board.
export const standIn = (world, { script = BOARD_SCRIPT, fails = false } = {}) => {
  const log = join(world.root, 'opened.jsonl')
  appendFileSync(log, '')
  const head = readFileSync(world.script, 'utf8').split('\n', 1)[0]
  writeFileSync(world.script, `${head}\n${withStandIn(script)}`)
  world.env.E2E_OPEN_LOG = log
  if (fails) world.env.E2E_OPEN_FAILS = '1'
  else delete world.env.E2E_OPEN_FAILS
  return { log, read: () => readOpenLog(log) }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const at = process.argv.indexOf('--log')
  const log = at < 0 ? process.env.E2E_OPEN_LOG : process.argv[at + 1]
  if (!log || !existsSync(log)) {
    process.stderr.write('Name the log: node tests/kit/open-count.mjs --log <file>\n')
    process.exitCode = 1
  } else {
    const { launches, windows } = readOpenLog(log)
    process.stdout.write(`windows=${windows} launches=${launches}\n`)
  }
}
