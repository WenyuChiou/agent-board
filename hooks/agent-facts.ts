import type { BlockSpan } from './blocks'
import type { Strings } from './i18n'
import { holdRoutes, sendDecision, sidecarRoutes } from './messaging'
import type { Connection, ReceiverRoutes, RouteLine, RowState } from './messaging'

// Two facts about each AI, for its Settings row and for doctor (#2684): does it report now, and can an answer pressed on
// the page reach it. Both are decided here, from what the caller read: no file is opened and no clock is asked.
export type Reports = { kind: 'notSetUp' | 'needsRepair' | 'setupAgain' | 'approval' | 'unchecked' | 'notYet' } | { kind: 'yes' | 'stopped'; at: number }
export type Receives = 'now' | 'soon' | 'nextTurn' | 'open' | 'paste' | null
export type AgentFacts = { reports: Reports; receives: Receives }
// What the page's own cards read to offer Send: the board server holds it; a command with no server has none.
export type FactsLink = { connections: readonly Connection[]; mailboxes: readonly Connection[]; stateOfSession: (agent: string, session: string) => RowState | undefined; sidecar?: boolean; holds?: readonly string[] }
// installed: setup's own check of the files: true, false when a setup would change one (missing, or from another version), null
// when it could not be made. isBlocked: that setup would refuse, over a file it cannot read or that is not its own any more.
// isManaged: Claude Code's plugin set it up and keeps it, so Settings cannot set it up again.
export type FactsInput = {
  agent: string; isSetUp: boolean; isManaged?: boolean; isBlocked?: boolean; isBroken: boolean; installed: boolean | null; trust: boolean | 'unknown' | undefined
  blocks: readonly Pick<BlockSpan, 'agent' | 'updated'>[]; log: string; routes: readonly ReceiverRoutes[]; link?: FactsLink; now: number
}

// A line of hook-errors.log: the time, the agent, the run's event word if it wrote one, the code and its reason.
export const hookLine = /^(\S+) ([a-z][a-z-]*) (?:([A-Za-z][\w-]*) )??((?:HOOK_|REPORTER_|GROK_|PENDING_DROPPED_|INPUT_)[A-Z_]{1,32}|INCOMPLETE_INPUT|CLEANUP_FAILED|UNSUPPORTED_AGENT|BOARD_OLDER|ACK_CLAIM_UNSAVED|MAILBOX_FAILED|MAILBOX_UNREACHABLE|HOST_METADATA_FAILED)(?: ([A-Z][A-Z0-9_]{0,63}))?$/
export const waitEvents: readonly string[] = ['StopWait', 'StopHold', 'Deliver']
export const isRecentHook = (now: number, at: string): boolean => Math.max(0, Math.floor(now - Date.parse(at))) <= 24 * 60 * 60 * 1000

// The codes that say a report did not get to the board. Not here: hand-over and cleanup codes, and a dropped queued event
// (PENDING_DROPPED_*), which is logged while a later report is being saved. HOOK_RECOVERY_NEEDED is the only line of an event
// that is still in the queue after the job its hook started: the board's lock was held, or its file could not be written.
const unsaved = new Set(['REPORTER_FAILED', 'REPORTER_TIMEOUT', 'REPORTER_INTERRUPTED', 'REPORTER_QUEUE_FULL', 'REPORTER_UPGRADE_REQUIRED',
  'HOOK_WORKER_UNAVAILABLE', 'INPUT_TIMEOUT', 'INPUT_TOO_LARGE', 'INCOMPLETE_INPUT', 'HOST_METADATA_FAILED', 'HOOK_RECOVERY_NEEDED'])
// An event kept in the queue is saved later under the time its hook started, a little before its failure line.
const QUEUED_GRACE_MS = 60_000

// The newest save that failed after the last one that is on the board.
const unsavedReportAt = (log: string, agent: string, updated: number, now: number): number | undefined => {
  const own = log.split(/\r?\n/).flatMap(line => {
    const match = hookLine.exec(line)
    return match?.[2] === agent ? [match] : []
  })
  return own.flatMap((match, index) => {
    const [, time = '', , event = '', code = ''] = match
    if (waitEvents.includes(event) || !unsaved.has(code) || !isRecentHook(now, time)) return []
    const at = Date.parse(time)
    return at - updated > (code === 'HOOK_RECOVERY_NEEDED' || own[index + 1]?.[4] === 'REPORTER_QUEUED' ? QUEUED_GRACE_MS : 0) ? [at] : []
  }).sort((a, b) => b - a)[0]
}

export const isDamagedRecord = (text: string): boolean => {
  try {
    const files = (JSON.parse(text.replace(/^\uFEFF/, '')) as { files?: unknown }).files
    return files === null || typeof files !== 'object' || Array.isArray(files)
  } catch { return true }
}

const reportsOf = (o: FactsInput): Reports => {
  if (!o.isSetUp) return { kind: 'notSetUp' }
  if (o.isBroken || o.isBlocked === true || o.installed === false && o.isManaged === true) return { kind: 'needsRepair' }
  if (o.installed === false) return { kind: 'setupAgain' }
  if (o.trust === false) return { kind: 'approval' }
  if (o.trust === 'unknown' || o.installed === null) return { kind: 'unchecked' }
  const updated = Math.max(-Infinity, ...o.blocks.flatMap(one => (one.agent || 'claude') === o.agent && Number.isFinite(one.updated) ? [one.updated] : []))
  const unsavedAt = unsavedReportAt(o.log, o.agent, updated, o.now)
  if (unsavedAt !== undefined) return { kind: 'stopped', at: unsavedAt }
  return Number.isFinite(updated) ? { kind: 'yes', at: updated } : { kind: 'notYet' }
}

// What the cards of its open conversations offer, the quickest first: one that takes an answer with no new turn from the
// person, right away or after a step or a short wait; paste when each runs where the board cannot send (a Codex outside its
// own terminal, say). Undefined: they tell nothing more than the AI's own routes do.
const openReceives = (o: FactsInput): 'now' | 'soon' | 'paste' | undefined => {
  const link = o.link
  if (link === undefined) return undefined
  const offered = sidecarRoutes(o.routes, link.sidecar === true)
  const decisions = [...link.connections, ...link.mailboxes].filter(one => (one.agent || 'claude') === o.agent && link.stateOfSession(one.agent, one.session) !== 'ended')
    .map(one => sendDecision(one.id, link.connections, link.mailboxes, link.stateOfSession, holdRoutes(offered, link.holds?.includes(one.id) === true), o.now))
  const hasLine = (...lines: readonly RouteLine[]): boolean => decisions.some(one => one.canSend && lines.includes(one.line))
  if (hasLine('now', 'reopen')) return 'now'
  if (hasLine('stepEnd', 'afterWait')) return 'soon'
  return !decisions.some(one => one.canSend) && decisions.some(one => !one.canSend && ['SURFACE_UNKNOWN', 'NO_RECORD'].includes(one.reason)) ? 'paste' : undefined
}

export const agentFacts = (o: FactsInput): AgentFacts => {
  const reports = reportsOf(o)
  if (!o.isSetUp) return { reports, receives: null }
  const open = openReceives(o)
  if (open === 'now' || open === 'soon') return { reports, receives: open }
  // Hooks that are damaged, from another version or not checked say nothing about answers, so nothing is guessed.
  if (['needsRepair', 'setupAgain', 'unchecked'].includes(reports.kind)) return { reports, receives: null }
  const hasRoute = (kind: ReceiverRoutes['kind']): boolean => o.routes.some(one => one.agent === o.agent && one.kind === kind && !one.sidecar && !one.hold
    && Object.values(one.routes).some(route => route.record !== null && route.line !== 'none'))
  return { reports, receives: reports.kind === 'approval' || open === 'paste' ? 'paste' : hasRoute('mailbox') ? 'nextTurn' : hasRoute('live') ? 'open' : 'paste' }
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
  return receives === null ? first : `${first} · ${{ now: s.factNow, soon: s.factSoon, nextTurn: s.factNextTurn, open: s.factOpen, paste: s.factPaste }[receives]}`
}
