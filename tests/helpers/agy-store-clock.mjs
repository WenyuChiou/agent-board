import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'

// Loaded with --import into a board script that a test starts (tests/antigravity-stop-route.test.mjs): the hook's clock is the
// test's, so how long a store claim takes never depends on the runner (#2128). `Date.now` starts at AGENT_BOARD_TEST_CLOCK_AT and
// moves only when one of the hook's timers fires (by that timer's delay) and when the hook claims the message store (the rename of
// its pending claim), by AGENT_BOARD_TEST_CLAIM_JUMPS: one number of milliseconds per claim, the last one for every later claim. A
// claim whose rename Windows refuses is tried again under the same name and still counts once.
// A request's own time limit (a timer set right after the request) moves the clock by its delay too, but waits up to ten real
// seconds for the answer: the stand-in board runs in the test's process, and a slow runner can keep it past the hook's 250 ms.
// At each claim, the status of the first stored message is added to AGENT_BOARD_TEST_CLAIM_LOG; at the first claim,
// AGENT_BOARD_TEST_CLAIM_LOCK (a pid) is written as a running board's lock, and AGENT_BOARD_TEST_CLAIM_ESC_LINE is added to
// agy's log AGENT_BOARD_TEST_CLAIM_ESC_LOG.
const env = process.env
const jumps = (env.AGENT_BOARD_TEST_CLAIM_JUMPS ?? '0').split(',').map(Number)
let now = Number(env.AGENT_BOARD_TEST_CLOCK_AT)
const claimed = new Set()
Date.now = () => now
const realTimeout = globalThis.setTimeout
let isAsking = false
const request = http.request
http.request = (...args) => {
  isAsking = true
  queueMicrotask(() => { isAsking = false })
  return request(...args)
}
globalThis.setTimeout = (run, delay, ...args) => realTimeout(() => { now += delay ?? 0; run(...args) }, isAsking ? 10_000 : delay)

const rename = fs.renameSync
fs.renameSync = (from, to) => {
  const pending = basename(String(from))
  if (pending.startsWith('.message-pending-') && !claimed.has(pending)) {
    const isFirst = claimed.size === 0
    const folder = dirname(String(from))
    let status = 'none'
    try { status = JSON.parse(fs.readFileSync(join(folder, 'messages.json'), 'utf8')).messages[0]?.status ?? 'none' } catch {}
    if (env.AGENT_BOARD_TEST_CLAIM_LOG) fs.appendFileSync(env.AGENT_BOARD_TEST_CLAIM_LOG, `${status}\n`)
    if (isFirst && env.AGENT_BOARD_TEST_CLAIM_LOCK) fs.writeFileSync(join(folder, 'server.lock'), env.AGENT_BOARD_TEST_CLAIM_LOCK)
    if (isFirst && env.AGENT_BOARD_TEST_CLAIM_ESC_LOG) fs.appendFileSync(env.AGENT_BOARD_TEST_CLAIM_ESC_LOG, `${env.AGENT_BOARD_TEST_CLAIM_ESC_LINE}\n`)
    now += jumps[Math.min(claimed.size, jumps.length - 1)]
    claimed.add(pending)
  }
  return rename(from, to)
}
syncBuiltinESMExports()
