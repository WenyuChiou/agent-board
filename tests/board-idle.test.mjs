// The page server's idle exit (#1958): a board whose event loop was held a moment does not stop as idle while it
// is polled. The server's own stall tests (a preload that blocks the board while a test polls it) are in
// messaging.test.mjs, beside the start helper they use; these are the decision's case table, with synthetic clocks.
// A re-check is a chain of hops, one per loop turn (scripts/board-idle.ts); `chain` runs one hop after another.
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'

const { AWAITED_CAP_MS, IDLE_HOPS, IDLE_HOP_STALL_MS, idleStep, owedAllowance } = await import('../scripts/board-idle.ts')
// hooks/serve.ts imports its neighbours without an extension, which only the bundle build resolves.
const { idleTimeout } = await (async () => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  try { return await import('../hooks/serve.ts') } finally { loader.deregister() }
})()

const idleMs = 1_800
// The interval's reading at `now`, with the last request seen at `seen`.
const reading = (now, seen, isBusy = false) => idleStep(null, now, seen, isBusy, idleMs)
// Runs the hops after `step`, each `gaps[i]` ms after the one before, while it hops; `seenAt(i)` is the last-seen
// time hop i finds and `busyAt(i)` whether a delivery is under way then. Returns every step, the first included.
const chain = (step, start, gaps, seenAt, busyAt = () => false) => {
  const steps = [step]
  let now = start
  for (let i = 0; i < gaps.length && steps.at(-1).kind === 'hop'; i++) {
    now += gaps[i]
    steps.push(idleStep(steps.at(-1).watch, now, seenAt(i), busyAt(i), idleMs))
  }
  return steps
}
const kinds = steps => steps.map(one => one.kind)

test('idle case: a board polled within its limit stays, and no limit never stops (#1958)', () => {
  assert.deepEqual(reading(10_000, 9_000), { kind: 'stay' })
  assert.deepEqual(idleStep(null, 10_000, 0, false, 0), { kind: 'stay' })
  assert.deepEqual(idleStep({ seen: 0, at: 9_999, hops: IDLE_HOPS - 1 }, 10_000, 0, false, 0), { kind: 'stay' })
})

test('idle case: a stale reading never stops at once, it sets up a re-check (#1958)', () => {
  // The reading that ran in the timers phase right after a 2 s stall: the polls the stall held are not served yet.
  assert.deepEqual(reading(3_500, 1_500), { kind: 'hop', watch: { seen: 1_500, at: 3_500, hops: 0 } })
})

test('idle case: polls queued behind a stall are served before the re-check, and the board stays (#1958)', () => {
  // A poll on its own connection: accepted in the poll phase before the first hop, read in the one before the second.
  const steps = chain(reading(3_500, 1_500), 3_500, [1, 1, 1], i => (i === 0 ? 1_500 : 3_502))
  assert.deepEqual(kinds(steps), ['hop', 'hop', 'stay'])
})

test('idle case: a second stall after the re-check is set up starts the re-check again, and the board stays (#1958)', () => {
  // A check-phase callback after the first hop held the loop 80 ms, under any timer's lateness margin: requests that
  // came in it may wait unread, so the chain stops there and nothing is stopped.
  const short = chain(reading(3_500, 1_500), 3_500, [1, 80, 1], () => 1_500)
  assert.deepEqual(kinds(short), ['hop', 'hop', 'retry'])
  // Just over the margin is a stall too; just under it is not.
  assert.equal(chain(reading(3_500, 1_500), 3_500, [IDLE_HOP_STALL_MS + 1], () => 1_500).at(-1).kind, 'retry')
  assert.equal(chain(reading(3_500, 1_500), 3_500, [IDLE_HOP_STALL_MS], () => 1_500).at(-1).kind, 'hop')
  // A 1 s stall, the last hop included.
  assert.deepEqual(kinds(chain(reading(3_500, 1_500), 3_500, [1, 1, 1_000], () => 1_500)), ['hop', 'hop', 'hop', 'retry'])
  // The retry's new reading, after the stall's requests were served, finds the board in use.
  assert.deepEqual(reading(3_640, 3_600), { kind: 'stay' })
})

test('idle case: a board that is really idle stops once a re-check on time still finds nothing (#1958)', () => {
  const steps = chain(reading(3_500, 1_500), 3_500, Array(IDLE_HOPS).fill(1), () => 1_500)
  assert.deepEqual(kinds(steps), [...Array(IDLE_HOPS).fill('hop'), 'stop'])
  // After a stall broke a chain, the next unbroken one stops a board nobody asks.
  const again = chain(reading(4_600, 1_500), 4_600, Array(IDLE_HOPS).fill(IDLE_HOP_STALL_MS), () => 1_500)
  assert.equal(again.at(-1).kind, 'stop')
})

test('idle case: a delivery under way during the re-check keeps the board, and the re-check ends (#1958)', () => {
  // A send queued in the stall started a delivery: /api/messages/ calls do not count as activity, but the delivery does.
  const steps = chain(reading(3_500, 1_500), 3_500, [1, 1, 1], () => 1_500, i => i === 1)
  assert.deepEqual(kinds(steps), ['hop', 'hop', 'stay'])
  // A delivery under way at the reading itself starts no chain.
  assert.deepEqual(reading(3_500, 1_500, true), { kind: 'stay' })
})

test('idle case: a request between the reading and the re-check, even one still stale, starts the judgement again (#1958)', () => {
  // touchWaiting moved the last request forward, but not past the limit: a new chain starts from this reading.
  const first = reading(3_500, 1_500)
  const hop = idleStep({ ...first.watch, hops: IDLE_HOPS - 1 }, 3_501, 1_600, false, idleMs)
  assert.deepEqual(hop, { kind: 'hop', watch: { seen: 1_600, at: 3_501, hops: 0 } })
})

// #2624: a page server started with no --idle-minutes closes after 60 minutes with no page asking; an explicit 0 never does.
test('an omitted idle option is 60 minutes, an explicit 0 never closes, an explicit limit is kept', () => {
  assert.equal(idleTimeout(undefined), 3_600_000)
  assert.equal(idleTimeout('0'), 0)
  assert.equal(idleTimeout('30'), 1_800_000)
  assert.equal(idleTimeout('0.02'), 1200)
  for (const bad of ['abc', '-1', '', '600000']) assert.throws(() => idleTimeout(bad), /INVALID_IDLE_MINUTES/, bad)
})

// #2624: a message owed to a live session keeps the board at most AWAITED_CAP_MS from the first check that found it owed. `idleJudge`
// runs idle checks as the server's judgeIdle does, on a synthetic clock: the allowance first, then the step. Nobody asks the page
// after 0; the hops a test runs come 1 ms apart, an unbroken chain.
const idleJudge = () => {
  let first = new Map()
  return (now, owed, watch = null) => {
    const allowance = owedAllowance(first, now, owed)
    first = allowance.first
    return idleStep(watch, now, 0, allowance.isOwed, 3_600_000)
  }
}

test('a message stops keeping an idle page exactly 24 hours after it was first found owed (#2624)', () => {
  const judge = idleJudge()
  const start = 60_000
  for (let now = start; now < start + AWAITED_CAP_MS; now += 30_000) assert.equal(judge(now, ['AB-ONE']).kind, 'stay', `at ${now} ms`)
  assert.equal(judge(start + AWAITED_CAP_MS - 1, ['AB-ONE']).kind, 'stay')
  // At 86,400,000 ms it no longer counts: the check starts the re-check chain, and its last hop stops the board.
  let now = start + AWAITED_CAP_MS
  let step = judge(now, ['AB-ONE'])
  assert.equal(step.kind, 'hop')
  while (step.kind === 'hop') { now += 1; step = judge(now, ['AB-ONE'], step.watch) }
  assert.equal(step.kind, 'stop')
  // A message first owed later starts at zero, and so does an id once a check found it no longer owed.
  assert.equal(judge(now + 30_000, ['AB-LATER']).kind, 'stay')
  assert.equal(judge(now + 30_000 + AWAITED_CAP_MS - 1, ['AB-LATER']).kind, 'stay')
  assert.equal(judge(now + 30_000 + AWAITED_CAP_MS, ['AB-LATER']).kind, 'hop')
  assert.equal(judge(now + 30_000 + AWAITED_CAP_MS + 30_000, ['AB-ONE']).kind, 'stay')
})

test('a new message is owed for its own 24 hours, whatever an older message of another session used up (#2624)', () => {
  const judge = idleJudge()
  const start = 60_000
  for (let now = start; now < start + AWAITED_CAP_MS - 10_000; now += 30_000) assert.equal(judge(now, ['AB-A']).kind, 'stay', `at ${now} ms`)
  // 10 s before session A's message has used its 24 hours, session B gets a new one; A's is acknowledged soon after.
  const bAt = start + AWAITED_CAP_MS - 10_000
  assert.equal(judge(bAt, ['AB-A', 'AB-B']).kind, 'stay')
  assert.equal(judge(bAt + 5_000, ['AB-B']).kind, 'stay')
  // B's session keeps polling past A's 24 hours: B's allowance runs from B's own first owed check.
  for (let now = start + AWAITED_CAP_MS; now < bAt + AWAITED_CAP_MS; now += 30_000) assert.equal(judge(now, ['AB-B']).kind, 'stay', `at ${now} ms`)
  assert.equal(judge(bAt + AWAITED_CAP_MS - 1, ['AB-B']).kind, 'stay')
  assert.equal(judge(bAt + AWAITED_CAP_MS, ['AB-B']).kind, 'hop')
})
