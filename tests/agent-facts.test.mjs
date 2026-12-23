import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
const { agentFacts, factsLine } = await import('../hooks/agent-facts.ts')
const { scanBlocks } = await import('../hooks/blocks.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
loader.deregister()

const now = Date.parse('2026-12-22T12:00:00Z')
const at = minutes => new Date(now - minutes * 60_000).toISOString()
const block = (agent, minutes, session = 'a1b2c3d4') => [`<!-- auto session=${session} agent=${agent} state=working updated=${at(minutes)} -->`, '### Work', '- [~] Step', `<!-- /auto session=${session} -->`]
const facts = ({ lines = [], ...more } = {}) => agentFacts({ agent: 'cursor', isSetUp: true, isBroken: false, installed: true, trust: undefined, blocks: scanBlocks(lines), log: '', routes: RECEIVER_ROUTES, now, ...more })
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
  assert.equal(facts({ installed: false, isBlocked: true, lines, log }).reports.kind, 'needsRepair')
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

test('a failed run whose event was kept in the queue stops an AI only well after the last save (#2684)', () => {
  // The queued event is saved later under the time its hook started, a few seconds before the failure line.
  const queued = minutes => `${failed(minutes)}\n${failed(minutes, 'cursor REPORTER_QUEUED')}`
  assert.equal(facts({ lines: block('cursor', 10.1), log: queued(10) }).reports.kind, 'yes')
  assert.equal(facts({ lines: block('cursor', 30), log: queued(10) }).reports.kind, 'stopped')
})

test('a report still in the queue after the hook tried again stops an AI, well after the last save only (#2684)', () => {
  // While another program holds the board's lock, a hook queues its event with no failure line of its own; the job it starts
  // writes this one line when the event is still in the queue at its end, up to about eight seconds later.
  const left = minutes => failed(minutes, 'cursor HOOK_RECOVERY_NEEDED')
  assert.equal(facts({ lines: block('cursor', 10.1), log: left(10) }).reports.kind, 'yes')
  assert.deepEqual(facts({ lines: block('cursor', 30), log: left(10) }).reports, { kind: 'stopped', at: Date.parse(at(10)) })
  assert.equal(facts({ lines: [...block('cursor', 30), ...block('cursor', 1, 'b2c3d4e5')], log: left(10) }).reports.kind, 'yes', 'the next saved report')
})

test('an open connection reads right away or soon, as its card does; else a mailbox at its next turn; else a live route while a session is open; else only by pasting (#2684)', () => {
  const live = { id: 'codex:session-1', agent: 'codex', session: 'session-1', surface: SURFACE_IDS.codexApp, turn: 't', expires: now + 1000, scope: 'session' }
  const link = (connections, stateOfSession = () => 'idle') => ({ connections, mailboxes: [], stateOfSession })
  const of = more => facts({ agent: 'codex', trust: true, ...more }).receives
  assert.equal(of({ link: link([live]) }), 'now')
  // The Codex daemon starts a turn after a wait, and Claude Code at work takes an answer when its step ends: soon, not right away.
  const daemon = { ...live, id: 'codex:session-2', session: 'session-2', surface: SURFACE_IDS.codexDaemon }
  assert.equal(of({ link: link([daemon]) }), 'soon')
  assert.equal(of({ link: link([daemon, live]) }), 'now', 'the quickest one counts')
  const claude = { ...live, id: 'claude:session-3', agent: 'claude', session: 'session-3', surface: SURFACE_IDS.claude }
  assert.deepEqual(['idle', 'working'].map(state => facts({ agent: 'claude', link: link([claude], () => state) }).receives), ['now', 'soon'])
  // The connection ends: the next look reads the mailbox route.
  assert.equal(of({ link: link([{ ...live, expires: now }]) }), 'nextTurn')
  assert.equal(of({ link: link([live], () => undefined) }), 'nextTurn')
  assert.equal(of({}), 'nextTurn')
  assert.equal(of({ routes: [] }), 'paste')
  // Hooks not approved have no next turn that reads a mailbox.
  assert.equal(of({ trust: false }), 'paste')
  // Hooks nobody could check, or from another version, may still hand answers over: nothing is said rather than guessed.
  for (const more of [{ trust: 'unknown' }, { installed: null }, { installed: false }, { isBroken: true }]) assert.equal(of(more), null, JSON.stringify(more))
  assert.equal(of({ installed: false, link: link([live]) }), 'now')
  // Claude Code takes an answer only on a live connection, which a session of it that is open holds.
  assert.equal(facts({ agent: 'claude' }).receives, 'open')
  assert.equal(facts({ agent: 'cursor' }).receives, 'paste')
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
    { reports: { kind: 'yes', at: now - 5 * 60_000 }, receives: 'soon' }, { reports: { kind: 'notYet' }, receives: 'open' }, { reports: { kind: 'approval' }, receives: 'paste' },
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
  assert.equal(factsLine(cases[5], EN, 'codex', now), `${EN.settingsAgentApproval} · Answers: only by pasting`)
})
