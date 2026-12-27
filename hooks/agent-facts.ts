import type { BlockSpan } from './blocks'
import type { Strings } from './i18n'
import { holdRoutes, sendDecision, sidecarRoutes, SURFACE_IDS } from './messaging'
import type { Connection, ReceiverRoutes, RouteLine, RowState } from './messaging'
import type { QueuedReport } from './pending-queue'

// Two facts about each AI, for its Settings row and for doctor (#2684): does it report now, and can an answer pressed on
// the page reach it. Both are decided here, from what the caller read: no file is opened and no clock is asked.
export type Reports = { kind: 'notSetUp' | 'needsRepair' | 'setupAgain' | 'approval' | 'unchecked' | 'notYet' } | { kind: 'yes'; at: number }
  // isHookBroken: the hook itself could not run its worker, so the next report fails the same way until setup writes it again.
  | { kind: 'stopped'; at: number; isHookBroken?: true }
export type Receives = 'now' | 'soon' | 'quit' | 'nextTurn' | 'open' | 'paste' | null
export type AgentFacts = { reports: Reports; receives: Receives }
// What the page's own cards read to offer Send: the board server holds it; a command with no server has none.
export type FactsLink = { connections: readonly Connection[]; mailboxes: readonly Connection[]; stateOfSession: (agent: string, session: string) => RowState | undefined; sidecar?: boolean; holds?: readonly string[] }
// installed: setup's own check of the files: true, false when a setup would change one (missing, or from another version), null
// when it could not be made. blocked: that setup would refuse, by its error's name: a file it cannot read or that is not its own
// any more, or other AIs set up for another board. isManaged: Claude Code's plugin set it up and keeps it, so Settings cannot set
// it up again. queued: the events of this board's queue. routes: null for a page that offers no Send, the network page.
export type SetupRefusal = 'INSTALL_CONFLICT' | 'SHARED_BOARD_PATH_CONFLICT'
export type FactsInput = {
  agent: string; isSetUp: boolean; isManaged?: boolean; blocked?: SetupRefusal; isBroken: boolean; installed: boolean | null; trust: boolean | 'unknown' | undefined
  blocks: readonly Pick<BlockSpan, 'agent' | 'updated' | 'reported'>[]; log: string; queued: readonly QueuedReport[]; routes: readonly ReceiverRoutes[] | null; link?: FactsLink; now: number
}

// A line of hook-errors.log: the time, the agent, the run's event word if it wrote one, the code and its reason.
export const hookLine = /^(\S+) ([a-z][a-z-]*) (?:([A-Za-z][\w-]*) )??((?:HOOK_|REPORTER_|GROK_|PENDING_DROPPED_|INPUT_)[A-Z_]{1,32}|INCOMPLETE_INPUT|CLEANUP_FAILED|UNSUPPORTED_AGENT|BOARD_OLDER|ACK_CLAIM_UNSAVED|MAILBOX_FAILED|MAILBOX_UNREACHABLE|HOST_METADATA_FAILED)(?: ([A-Z][A-Z0-9_]{0,63}))?$/
export const waitEvents: readonly string[] = ['StopWait', 'StopHold', 'Deliver']
export const isRecentHook = (now: number, at: string): boolean => Math.max(0, Math.floor(now - Date.parse(at))) <= 24 * 60 * 60 * 1000

// The codes that say a report did not get to the board. Not here: hand-over and cleanup codes, a dropped queued event
// (PENDING_DROPPED_*), which is logged while a later report is being saved, and what is said of an event that was kept
// (REPORTER_QUEUED, HOOK_RECOVERY_NEEDED): the queue itself tells whether it is still there.
const unsaved = new Set(['REPORTER_FAILED', 'REPORTER_TIMEOUT', 'REPORTER_INTERRUPTED', 'REPORTER_QUEUE_FULL', 'REPORTER_UPGRADE_REQUIRED',
  'HOOK_WORKER_UNAVAILABLE', 'INPUT_TIMEOUT', 'INPUT_TOO_LARGE', 'INCOMPLETE_INPUT', 'HOST_METADATA_FAILED'])
const broken = new Set(['REPORTER_UPGRADE_REQUIRED', 'HOOK_WORKER_UNAVAILABLE'])
// How long an event may be in the queue while the job its hook started still tries to save it (about eight seconds).
const QUEUED_RETRY_MS = 60_000

// The newest report that was not saved, or is still in the queue, after the last one that is on the board. A saved event's card holds
// that event's time, cut to the second for some AIs, or the later time it had before: so times are compared by the second, and an
// event of the last saved report's own second is taken for saved.
const unsavedReport = ({ agent, log, queued, now }: FactsInput, updated: number): { at: number; code: string } | undefined => {
  const own = log.split(/\r?\n/).flatMap(line => {
    const match = hookLine.exec(line)
    return match?.[2] === agent ? [match] : []
  })
  const lost = own.flatMap(([, time = '', , event = '', code = ''], index) =>
    waitEvents.includes(event) || !unsaved.has(code) || !isRecentHook(now, time) || own[index + 1]?.[4] === 'REPORTER_QUEUED' ? [] : [{ at: Date.parse(time), code }])
  const kept = queued.flatMap(one => one.agent === agent && now - one.at > QUEUED_RETRY_MS ? [{ at: one.at, code: '' }] : [])
  const isAfter = (at: number): boolean => Math.floor(at / 1000) > Math.floor(updated / 1000)
  return [...lost, ...kept].filter(one => isAfter(one.at)).sort((a, b) => b.at - a.at)[0]
}

export const isDamagedRecord = (text: string): boolean => {
  try {
    const files = (JSON.parse(text.replace(/^\uFEFF/, '')) as { files?: unknown }).files
    return files === null || typeof files !== 'object' || Array.isArray(files)
  } catch { return true }
}

// A report was not saved and the next one can be: a message to the AI is all it takes.
export const isMendedByMessage = (reports: Reports | undefined): boolean => reports?.kind === 'stopped' && reports.isHookBroken !== true

const reportsOf = (o: FactsInput): Reports => {
  if (!o.isSetUp) return { kind: 'notSetUp' }
  if (o.isBroken || o.blocked !== undefined || o.installed === false && o.isManaged === true) return { kind: 'needsRepair' }
  if (o.installed === false) return { kind: 'setupAgain' }
  if (o.trust === false) return { kind: 'approval' }
  if (o.trust === 'unknown' || o.installed === null) return { kind: 'unchecked' }
  // A block with no readable time (0) says nothing about when, and a person's Done press is no report.
  const updated = Math.max(-Infinity, ...o.blocks.flatMap(one => (one.agent || 'claude') === o.agent && one.updated > 0 ? [one.reported ?? one.updated] : []))
  const lost = unsavedReport(o, updated)
  if (lost !== undefined) return { kind: 'stopped', at: lost.at, ...(broken.has(lost.code) ? { isHookBroken: true as const } : {}) }
  return Number.isFinite(updated) ? { kind: 'yes', at: updated } : { kind: 'notYet' }
}

// What the cards of its open conversations offer, the quickest first: one that takes an answer with no new turn from the
// person: right away, after a step or a short wait, or once its app is fully quit (the Codex desktop app); paste when each runs
// where the board cannot send (a Codex outside its own terminal, say). Undefined: they tell nothing more than the AI's own routes do.
const openReceives = (o: FactsInput, routes: readonly ReceiverRoutes[]): 'now' | 'soon' | 'quit' | 'paste' | undefined => {
  const link = o.link
  if (link === undefined) return undefined
  const offered = sidecarRoutes(routes, link.sidecar === true)
  const decisions = [...link.connections, ...link.mailboxes].filter(one => (one.agent || 'claude') === o.agent && link.stateOfSession(one.agent, one.session) !== 'ended')
    .map(one => sendDecision(one.id, link.connections, link.mailboxes, link.stateOfSession, holdRoutes(offered, link.holds?.includes(one.id) === true), o.now))
  const isAppHeld = (one: (typeof decisions)[number]): boolean => one.canSend && one.line === 'reopen' && one.target.surface === SURFACE_IDS.codexApp
  const hasLine = (...lines: readonly RouteLine[]): boolean => decisions.some(one => one.canSend && lines.includes(one.line) && !isAppHeld(one))
  if (hasLine('now', 'reopen')) return 'now'
  if (hasLine('stepEnd', 'afterWait')) return 'soon'
  if (decisions.some(isAppHeld)) return 'quit'
  return !decisions.some(one => one.canSend) && decisions.some(one => !one.canSend && ['SURFACE_UNKNOWN', 'NO_RECORD'].includes(one.reason)) ? 'paste' : undefined
}

export const agentFacts = (o: FactsInput): AgentFacts => {
  const reports = reportsOf(o), { routes } = o
  if (!o.isSetUp || routes === null) return { reports, receives: null }
  const open = openReceives(o, routes)
  if (open !== undefined && open !== 'paste') return { reports, receives: open }
  // Hooks that are damaged, from another version or not checked say nothing about answers, so nothing is guessed.
  if (['needsRepair', 'setupAgain', 'unchecked'].includes(reports.kind)) return { reports, receives: null }
  // With no conversation that tells: a mailbox the AI's hooks read takes an answer at its next turn. A plugin in the AI's own process
  // takes one right away, and a live receiver too, but only while a session is open.
  const idle = routes.flatMap(one => one.agent === o.agent && !one.sidecar && !one.hold && one.routes.idle.record !== null && one.routes.idle.line !== 'none' ? [{ kind: one.kind, line: one.routes.idle.line }] : [])
  const hasTurnMailbox = idle.some(one => one.kind === 'mailbox' && one.line !== 'now')
  return { reports, receives: reports.kind === 'approval' || open === 'paste' || idle.length === 0 ? 'paste' : hasTurnMailbox ? 'nextTurn' : 'open' }
}

const agoWords = (s: Strings, ms: number): string => {
  const { ago } = s.doctor.plain
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  return minutes < 1 ? ago.now : minutes < 60 ? ago.minutes(minutes) : minutes < 1440 ? ago.hours(Math.floor(minutes / 60)) : ago.days(Math.floor(minutes / 1440))
}

export const factsLine = ({ reports, receives }: AgentFacts, s: Strings, agent: string, now: number): string => {
  const first = 'at' in reports ? s[reports.kind === 'yes' ? 'factYes' : 'factStopped'](agoWords(s, now - reports.at)) : {
    notSetUp: s.settingsAgentNotSetUp,
    needsRepair: s.factRepair,
    setupAgain: s.factSetupAgain,
    approval: agent === 'codex' ? s.settingsAgentApproval : s.factApproval((s.agentNames as Record<string, string>)[agent] ?? agent),
    unchecked: agent === 'codex' ? s.settingsAgentApprovalUnknown : s.factUnchecked,
    notYet: s.factNotYet,
  }[reports.kind]
  return receives === null ? first : `${first} · ${{ now: s.factNow, soon: s.factSoon, quit: s.factQuit, nextTurn: s.factNextTurn, open: s.factOpen, paste: s.factPaste }[receives]}`
}
