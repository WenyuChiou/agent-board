import assert from 'node:assert/strict'
import { join } from 'node:path'

// A hook gives the message store 120 ms and a running board 150 ms. A slower answer defers the
// turn by design, and the next turn does the work (#902). Tests accept one deferred turn and
// check that it really was one; they never raise those limits.

// `mailbox` is hookMailbox's result; `status` reads the message's status from the store.
export const turnOrDeferred = async (mailbox, args, status, beforeNext = () => {}) => {
  const first = await mailbox.turn(...args)
  if (first !== null) return first
  assert.equal(mailbox.hasDeferred, true, 'a turn with no message was not deferred')
  assert.equal(status(), 'queued')
  beforeNext()
  return mailbox.turn(...args)
}

// A mailbox whose take waits for the board's answer however late it comes, for a test about what the answer does and
// not about the hook's 150 ms (#2115). It uses the gate a test names (#2551): the wait ends early only when the test
// writes the file `takeGate` names. The gate is read once, as the mailbox is made.
export const takeGate = directory => join(directory, 'take-gate')
export const patientMailbox = (hookMailbox, directory) => {
  const kept = { AGENT_BOARD_TEST_PID: process.env.AGENT_BOARD_TEST_PID, AGENT_BOARD_TEST_TAKE_GATE: process.env.AGENT_BOARD_TEST_TAKE_GATE }
  process.env.AGENT_BOARD_TEST_PID = String(process.pid)
  process.env.AGENT_BOARD_TEST_TAKE_GATE = takeGate(directory)
  try { return hookMailbox(directory, Infinity) } finally {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
}

// `run` starts a hook process and resolves to its { status, stdout, stderr }.
export const hookOrDeferred = async (run, isDone) => {
  let result = await run()
  assert.equal(result.status, 0, result.stderr)
  if (await isDone(result)) return result
  assert.match(result.stderr, /^board: mailbox deferred$/m)
  result = await run()
  assert.equal(result.status, 0, result.stderr)
  return result
}
