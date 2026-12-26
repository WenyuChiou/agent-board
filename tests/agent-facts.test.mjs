import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
const { agentFacts, factsLine, isMendedByMessage } = await import('../hooks/agent-facts.ts')
const { confirmKey, confirmTask, scanBlocks } = await import('../hooks/blocks.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
loader.deregister()

const now = Date.parse('2026-12-22T12:00:00Z')
const at = minutes => new Date(now - minutes * 60_000).toISOString()
const block = (agent, minutes, session = 'a1b2c3d4') => [`<!-- auto session=${session} agent=${agent} state=working updated=${at(minutes)} -->`, '### Work', '- [~] Step', `<!-- /auto session=${session} -->`]
const facts = ({ lines = [], ...more } = {}) => agentFacts({ agent: 'cursor', isSetUp: true, isBroken: false, installed: true, trust: undefined, blocks: scanBlocks(lines), log: '', queued: [], routes: RECEIVER_ROUTES, now, ...more })
const failed = (minutes, rest = 'cursor REPORTER_FAILED LOCK_BUSY') => `${at(minutes)} ${rest}`

test('an AI with only an old block and no hook installed is not set up, and nothing is said about answers (#2684)', () => {
  const found = facts({ isSetUp: false, installed: null, lines: block('cursor', 90_000) })
  assert.deepEqual(found, { reports: { kind: 'notSetUp' }, receives: null })
})

test('the first rule that holds names the reports: repair, set up again, approval, not checked, stopped, yes, not yet (#2684)', () => {
  const lines = block('cursor', 5)
  const log = failed(1)
  assert.equal(facts({ isBroken: true, trust: false, lines, log }).reports.kind, 'needsRepair')
  // A setup would change its files: one is missing, or they are another version's. What Claude Code's plugin keeps cannot be set up from here.
  assert.equal(facts({ installed: false, trust: false, lines, log }).reports.kind, 'setupAgain')
  assert.equal(facts({ installed: false, isManaged: true, lines, log }).reports.kind, 'needsRepair')
  // A setup that would refuse is no offer to set it up again.
  assert.equal(facts({ installed: false, blocked: 'INSTALL_CONFLICT', lines, log }).reports.kind, 'needsRepair')
  assert.equal(facts({ trust: false, lines, log }).reports.kind, 'approval')
  assert.equal(facts({ trust: 'unknown', lines, log }).reports.kind, 'unchecked')
  assert.equal(facts({ installed: null, lines, log }).reports.kind, 'unchecked')
  assert.equal(facts({ lines, log }).reports.kind, 'stopped')
  assert.deepEqual(facts({ lines }).reports, { kind: 'yes', at: Date.parse(at(5)) })
  assert.deepEqual(facts().reports, { kind: 'notYet' })
  // A week without use is not stopped: the line shows the time.
  assert.deepEqual(facts({ lines: block('cursor', 10_000) }).reports, { kind: 'yes', at: Date.parse(at(10_000)) })
  // The newest block counts, and another AI's block does not.
  assert.deepEqual(facts({ lines: [...block('cursor', 50), ...block('cursor', 7, 'b2c3d4e5'), ...block('codex', 1, 'c3d4e5f6')] }).reports, { kind: 'yes', at: Date.parse(at(7)) })
})

test('only a failed save of a report, later than the newest block and recent, stops an AI (#2684)', () => {
  const lines = block('cursor', 30)
  const kind = log => facts({ lines, log }).reports.kind
  for (const rest of ['cursor REPORTER_FAILED LOCK_BUSY', 'cursor REPORTER_FAILED', 'cursor turn REPORTER_TIMEOUT', 'cursor prompt INPUT_TIMEOUT', 'cursor REPORTER_QUEUE_FULL', 'cursor REPORTER_UPGRADE_REQUIRED']) assert.equal(kind(failed(10, rest)), 'stopped', rest)
  // Wait, hold and hand-over lines, and lines that lose nothing.
  for (const rest of ['cursor StopWait REPORTER_TIMEOUT', 'cursor StopHold REPORTER_FAILED LOCK_BUSY', 'cursor Deliver REPORTER_FAILED',
    'cursor REPORTER_QUEUED', 'cursor CLEANUP_FAILED', 'cursor Stop PENDING_DROPPED_OVERDUE', 'cursor HOOK_WRITE_FAILED', 'codex REPORTER_FAILED LOCK_BUSY']) assert.equal(kind(failed(10, rest)), 'yes', rest)
  assert.equal(kind(failed(40)), 'yes', 'earlier than the newest block')
  assert.equal(facts({ lines: [...lines, ...block('cursor', 1, 'b2c3d4e5')], log: failed(10) }).reports.kind, 'yes', 'the next saved report')
  assert.deepEqual(facts({ log: `${failed(20)}\n${failed(10)}\n${failed(15)}` }).reports, { kind: 'stopped', at: Date.parse(at(10)) }, 'no block at all: the newest failure is the one named')
  assert.equal(facts({ log: failed(25 * 60) }).reports.kind, 'notYet', 'older than doctor calls recent')
})

test('a hook that cannot run its worker is told from a report that failed once: only the next report of the second is saved (#2685)', () => {
  const lines = block('cursor', 30), broken = { kind: 'stopped', at: Date.parse(at(10)), isHookBroken: true }
  for (const code of ['HOOK_WORKER_UNAVAILABLE', 'REPORTER_UPGRADE_REQUIRED']) assert.deepEqual(facts({ lines, log: failed(10, `cursor ${code}`) }).reports, broken, code)
  // The newest failure tells: a later one of the other kind, in the log or the queue, had a hook that ran.
  const log = `${failed(10, 'cursor HOOK_WORKER_UNAVAILABLE')}\n${failed(8)}`
  assert.deepEqual(facts({ lines, log }).reports, { kind: 'stopped', at: Date.parse(at(8)) })
  assert.deepEqual(facts({ lines, log: failed(10, 'cursor HOOK_WORKER_UNAVAILABLE'), queued: [{ agent: 'cursor', at: now - 5 * 60_000 }] }).reports, { kind: 'stopped', at: now - 5 * 60_000 })
  assert.deepEqual([facts({ lines, log }).reports, broken, { kind: 'yes', at: now }, undefined].map(isMendedByMessage), [true, false, false, false])
})

test('an event still in the queue a minute later, after its last saved report, stops an AI; one that is out of it does not (#2684)', () => {
  const kind = (minutes, more = {}) => facts({ lines: block('cursor', 30), queued: [{ agent: 'cursor', at: now - minutes * 60_000 }], ...more }).reports.kind
  assert.deepEqual(facts({ lines: block('cursor', 30), queued: [{ agent: 'cursor', at: now - 10 * 60_000 }] }).reports, { kind: 'stopped', at: now - 10 * 60_000 })
  // The job its hook started is still trying, a later report is on the board, or the event is another AI's.
  assert.equal(kind(0.5), 'yes')
  assert.equal(kind(40), 'yes')
  assert.equal(kind(10, { agent: 'codex', trust: true, lines: block('codex', 30) }), 'yes')
  // A failed run whose event was kept is no loss by itself, and neither is what the recovery job logged: the queue says whether it is still there.
  const log = `${failed(10)}\n${failed(10, 'cursor REPORTER_QUEUED')}\n${failed(9, 'cursor HOOK_RECOVERY_NEEDED')}`
  assert.equal(facts({ lines: block('cursor', 30), log }).reports.kind, 'yes')
  assert.equal(kind(10, { log }), 'stopped')
})

// A saved event's card holds its time, cut to the second, or the later time the card had before. So its second is never after the card's.
test('an event counts as lost only when its second is after the last saved report\'s, whichever of the two keeps milliseconds (#2684)', () => {
  const second = Date.parse(at(30))
  for (const [updated, ms, expected] of [['.000Z', 450, 'yes'], ['Z', 999, 'yes'], ['Z', 1000, 'stopped'], ['.400Z', 800, 'yes'], ['.800Z', 450, 'yes'], ['.800Z', 1000, 'stopped'], ['.800Z', 1200, 'stopped']]) {
    const lines = block('cursor', 30).map(line => line.replace('.000Z', updated)), said = `${updated}, ${ms} ms`
    assert.equal(facts({ lines, queued: [{ agent: 'cursor', at: second + ms }] }).reports.kind, expected, `queued: ${said}`)
    assert.equal(facts({ lines, log: `${new Date(second + ms).toISOString()} cursor REPORTER_FAILED LOCK_BUSY` }).reports.kind, expected, `failed: ${said}`)
  }
})

test('a card with no readable time is no report (#2684)', () => {
  const lines = block('cursor', 5).map(line => line.replace(/ updated=\S+/, ''))
  assert.equal(facts({ lines }).reports.kind, 'notYet')
  assert.equal(facts({ lines: block('cursor', 5).map(line => line.replace(/updated=\S+/, 'updated=soon')) }).reports.kind, 'notYet')
  assert.deepEqual(facts({ lines: [...lines, ...block('cursor', 7, 'b2c3d4e5')] }).reports, { kind: 'yes', at: Date.parse(at(7)) })
})

test('a person who presses Done on a stopped task is no report of its AI: the line keeps the time of the last one, and a report that was not saved is still named (#2685)', () => {
  const text = ['# Progress', '', '## Synthetic', '', ...block('cursor', 90), ''].join('\n').replace('state=working', 'state=ended')
  const task = parseProgress(text)[0].tasks[0]
  const press = when => confirmTask(text, { project: 'Synthetic', title: task.title, line: task.line, session: task.auto.session, expected: confirmKey('Synthetic', task, 1) }, when, EN).text.split('\n')
  const lines = press(now)
  // The card's own time moves on: it says when the card last changed, and Finished and the archive count from it.
  assert.deepEqual(scanBlocks(lines).map(one => [one.state, one.updated]), [['done', now]])
  assert.deepEqual(facts({ lines }).reports, { kind: 'yes', at: Date.parse(at(90)) })
  assert.deepEqual(facts({ lines, log: failed(30) }).reports, { kind: 'stopped', at: Date.parse(at(30)) })
  // An agent that goes on by hand changes the state and the time and leaves the rest of the marker (AGENTS.md): its report counts.
  for (const state of ['working', 'done']) {
    const resumed = press(now - 30 * 60_000).map(line => line.replace('state=done', `state=${state}`).replace(/updated=\S+/, `updated=${at(5)}`))
    assert.ok(resumed.some(line => line.includes('reported=')))
    assert.deepEqual(facts({ lines: resumed, log: failed(20) }).reports, { kind: 'yes', at: Date.parse(at(5)) }, state)
  }
  // Not exactly two times, one that is no full timestamp, or one later than the press: the card's own time stands.
  const end = `/${new Date(now).toISOString()}`
  for (const wrong of ['soon', '1', at(90), `1${end}`, `soon${end}`, `${new Date(now + 60_000).toISOString()}${end}`, `${at(90)}${end}/extra`, `${at(90)}${end}${end}`]) assert.deepEqual(facts({ lines: lines.map(line => line.replace(/reported=\S+/, `reported=${wrong}`)) }).reports, { kind: 'yes', at: now }, wrong)
  // A time written by hand in another form is no press of the board, though both places hold it.
  const byHand = lines.map(line => line.replace(/updated=\S+/, 'updated=2026/12/22').replace(/reported=\S+/, `reported=${at(4 * 24 * 60)}/2026/12/22`))
  assert.deepEqual(facts({ lines: byHand }).reports, { kind: 'yes', at: Date.parse('2026/12/22') })
})

test('an open connection reads right away, soon or once its app is quit, as its card does; else at the next turn where its mailbox waits for one; else while a session is open; else only by pasting (#2684)', () => {
  const live = { id: 'codex:session-1', agent: 'codex', session: 'session-1', surface: SURFACE_IDS.codexCli, turn: 't', expires: now + 1000, scope: 'session' }
  const link = (connections, stateOfSession = () => 'idle') => ({ connections, mailboxes: [], stateOfSession })
  const of = more => facts({ agent: 'codex', trust: true, ...more }).receives
  assert.equal(of({ link: link([live]) }), 'now')
  // The Codex daemon starts a turn after a wait, and Claude Code at work takes an answer when its step ends: soon, not right away.
  const daemon = { ...live, id: 'codex:session-2', session: 'session-2', surface: SURFACE_IDS.codexDaemon }
  assert.equal(of({ link: link([daemon]) }), 'soon')
  assert.equal(of({ link: link([daemon, live]) }), 'now', 'the quickest one counts')
  // The Codex desktop app takes nothing while it runs: its card says the answer goes once the app is fully quit.
  const app = { ...live, id: 'codex:session-4', session: 'session-4', surface: SURFACE_IDS.codexApp }
  assert.equal(of({ link: link([app]) }), 'quit')
  assert.equal(of({ link: link([app, daemon]) }), 'soon')
  const claude = { ...live, id: 'claude:session-3', agent: 'claude', session: 'session-3', surface: SURFACE_IDS.claude }
  assert.deepEqual(['idle', 'working'].map(state => facts({ agent: 'claude', link: link([claude], () => state) }).receives), ['now', 'soon'])
  // The connection ends: the next look reads the mailbox route.
  assert.equal(of({ link: link([{ ...live, expires: now }]) }), 'nextTurn')
  assert.equal(of({ link: link([live], () => undefined) }), 'nextTurn')
  assert.equal(of({}), 'nextTurn')
  assert.equal(of({ routes: [] }), 'paste')
  // The network page offers no Send, so its rows promise nothing.
  assert.equal(of({ routes: null, link: link([live]) }), null)
  // Hooks not approved have no next turn that reads a mailbox.
  assert.equal(of({ trust: false }), 'paste')
  // Hooks nobody could check, or from another version, may still hand answers over: nothing is said rather than guessed.
  for (const more of [{ trust: 'unknown' }, { installed: null }, { installed: false }, { isBroken: true }]) assert.equal(of(more), null, JSON.stringify(more))
  assert.equal(of({ installed: false, link: link([live]) }), 'now')
  // Claude Code takes an answer only on a live connection, which a session of it that is open holds.
  assert.equal(facts({ agent: 'claude' }).receives, 'open')
  assert.equal(facts({ agent: 'cursor' }).receives, 'paste')
  // OpenCode's and DeepSeek's plugins hand an answer over in the AI's own process: right away, but only while a session is open.
  assert.deepEqual(['opencode', 'deepseek', 'openclaw'].map(agent => facts({ agent }).receives), ['open', 'open', 'open'])
  assert.deepEqual(['grok', 'antigravity'].map(agent => facts({ agent }).receives), ['nextTurn', 'nextTurn'])
})

test('an AI whose open conversations all run where the board cannot send reads only by pasting, as their cards do (#2684)', () => {
  const mailbox = (session, surface) => ({ id: `mailbox_${session}`, agent: 'codex', session, surface, turn: 'mailbox', expires: now + 60_000, scope: 'mailbox' })
  const of = (mailboxes, more = {}, stateOfSession = () => 'idle') => facts({ agent: 'codex', trust: true, link: { connections: [], mailboxes, stateOfSession }, ...more }).receives
  const app = mailbox('session-1', SURFACE_IDS.unknown)
  assert.equal(of([app]), 'paste')
  assert.equal(of([app, mailbox('session-2', SURFACE_IDS.cli)]), 'nextTurn', 'one that can take it')
  // One that is over, or no longer on the board, says nothing about the next one.
  assert.equal(of([app], {}, () => 'ended'), 'nextTurn')
  assert.equal(of([app], {}, () => undefined), 'nextTurn')
  assert.equal(of([{ ...app, expires: now }]), 'nextTurn')
  assert.equal(of([app], { installed: false }), null)
  // DeepSeek has a recorded route on its web page only, and only while idle: its terminal reads the same at work and idle.
  const deepseek = state => facts({ agent: 'deepseek', link: { connections: [], mailboxes: [{ ...app, agent: 'deepseek', surface: SURFACE_IDS.tui }], stateOfSession: () => state } }).receives
  assert.deepEqual(['idle', 'working'].map(deepseek), ['paste', 'paste'])
})

test('the three languages carry the same facts (#2684)', () => {
  const cases = [{ reports: { kind: 'notSetUp' }, receives: null }, { reports: { kind: 'yes', at: now - 5 * 60_000 }, receives: 'now' }, { reports: { kind: 'stopped', at: now - 3 * 3_600_000 }, receives: 'nextTurn' },
    { reports: { kind: 'yes', at: now - 5 * 60_000 }, receives: 'soon' }, { reports: { kind: 'notYet' }, receives: 'open' }, { reports: { kind: 'notYet' }, receives: 'quit' }, { reports: { kind: 'approval' }, receives: 'paste' },
    { reports: { kind: 'needsRepair' }, receives: null }, { reports: { kind: 'setupAgain' }, receives: null }, { reports: { kind: 'unchecked' }, receives: null }]
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const lines = cases.map(one => factsLine(one, words, 'hermes', now))
    assert.equal(new Set(lines).size, cases.length)
    assert.deepEqual(lines.map(line => line.split(' · ').length), cases.map(one => one.receives === null ? 1 : 2), lines.join('\n'))
    assert.ok(lines[1].includes(words.doctor.plain.ago.minutes(5)))
  }
  assert.equal(factsLine(cases[1], EN, 'cursor', now), 'Last report 5 minutes ago · Answers: right away')
  assert.equal(factsLine(cases[2], EN, 'cursor', now), 'A report was not saved, 3 hours ago · Answers: at its next turn')
  assert.equal(factsLine(cases[3], EN, 'cursor', now), 'Last report 5 minutes ago · Answers: soon')
  assert.equal(factsLine(cases[5], EN, 'codex', now), `${EN.factNotYet} · Answers: once its app is fully quit`)
  assert.equal(factsLine(cases[6], EN, 'codex', now), `${EN.settingsAgentApproval} · Answers: only by pasting`)
})
