import { scanBlocks } from './blocks'
import type { Strings } from './i18n'
import { holdRoutes, sendDecision, sidecarRoutes } from './messaging'
import type { Connection, ReceiverRoutes, RowState } from './messaging'

// Two facts about each AI, for its Settings row and for doctor (#2684): does it report now, and can an answer pressed on
// the page reach it. Both are decided here, from what the caller read: no file is opened and no clock is asked.
export type Reports = { kind: 'notYet' | 'stopped' | 'needsRepair' | 'approval' | 'unchecked' } | { kind: 'yes'; at: number }
export type Receives = 'now' | 'nextTurn' | 'paste' | null
export type AgentFacts = { reports: Reports; receives: Receives }
// What the page's own cards read to offer Send: the board server holds it; a command with no server has none.
export type FactsLink = { connections: readonly Connection[]; mailboxes: readonly Connection[]; stateOfSession: (agent: string, session: string) => RowState | undefined; sidecar?: boolean; holds?: readonly string[] }
export type FactsInput = {
  agent: string; isSetUp: boolean; isBroken: boolean; installed: boolean | null; trust: boolean | 'unknown' | undefined
  lines: readonly string[]; log: string; routes: readonly ReceiverRoutes[]; link?: FactsLink; now: number
}

// A line of hook-errors.log: the time, the agent, the run's event word if it wrote one, the code and its reason.
export const hookLine = /^(\S+) ([a-z][a-z-]*) (?:([A-Za-z][\w-]*) )??((?:HOOK_|REPORTER_|GROK_|PENDING_DROPPED_|INPUT_)[A-Z_]{1,32}|INCOMPLETE_INPUT|CLEANUP_FAILED|UNSUPPORTED_AGENT|BOARD_OLDER|ACK_CLAIM_UNSAVED|MAILBOX_FAILED|MAILBOX_UNREACHABLE|HOST_METADATA_FAILED)(?: ([A-Z][A-Z0-9_]{0,63}))?$/
export const waitEvents: readonly string[] = ['StopWait', 'StopHold', 'Deliver']
export const isRecentHook = (now: number, at: string): boolean => Math.max(0, Math.floor(now - Date.parse(at))) <= 24 * 60 * 60 * 1000

// The codes that say a report did not get to the board. Not here: recovery, hand-over and cleanup codes, and a dropped
// queued event (PENDING_DROPPED_*), which is logged while a later report is being saved.
const unsaved = new Set(['REPORTER_FAILED', 'REPORTER_TIMEOUT', 'REPORTER_INTERRUPTED', 'REPORTER_QUEUE_FULL', 'REPORTER_UPGRADE_REQUIRED',
  'HOOK_WORKER_UNAVAILABLE', 'INPUT_TIMEOUT', 'INPUT_TOO_LARGE', 'INCOMPLETE_INPUT', 'HOST_METADATA_FAILED'])
// An event kept in the queue is saved later under the time its hook started, a little before its failure line.
const QUEUED_GRACE_MS = 60_000

const hasUnsavedReport = (log: string, agent: string, updated: number, now: number): boolean => {
  const own = log.split(/\r?\n/).flatMap(line => {
    const match = hookLine.exec(line)
    return match?.[2] === agent ? [match] : []
  })
  return own.some((match, index) => {
    const [, time = '', , event = '', code = ''] = match
    if (event === 'Plan' || waitEvents.includes(event) || !unsaved.has(code) || !isRecentHook(now, time)) return false
    return Date.parse(time) - updated > (own[index + 1]?.[4] === 'REPORTER_QUEUED' ? QUEUED_GRACE_MS : 0)
  })
}

export const isDamagedRecord = (text: string): boolean => {
  try {
    const files = (JSON.parse(text.replace(/^\uFEFF/, '')) as { files?: unknown }).files
    return files === null || typeof files !== 'object' || Array.isArray(files)
  } catch { return true }
}

const reportsOf = (o: FactsInput): Reports => {
  if (!o.isSetUp) return { kind: 'notYet' }
  if (o.isBroken || o.installed === false) return { kind: 'needsRepair' }
  if (o.trust === false) return { kind: 'approval' }
  if (o.trust === 'unknown' || o.installed === null) return { kind: 'unchecked' }
  const updated = Math.max(-Infinity, ...scanBlocks(o.lines).filter(one => (one.agent || 'claude') === o.agent).map(one => one.updated).filter(Number.isFinite))
  if (hasUnsavedReport(o.log, o.agent, updated, o.now)) return { kind: 'stopped' }
  return Number.isFinite(updated) ? { kind: 'yes', at: updated } : { kind: 'notYet' }
}

// An answer goes through now on a connection the page would offer Send for, and not only at a later turn.
const isReachedNow = (o: FactsInput): boolean => {
  const link = o.link
  if (link === undefined) return false
  const offered = sidecarRoutes(o.routes, link.sidecar === true)
  return [...link.connections, ...link.mailboxes].some(one => {
    if ((one.agent || 'claude') !== o.agent) return false
    const decision = sendDecision(one.id, link.connections, link.mailboxes, link.stateOfSession, holdRoutes(offered, link.holds?.includes(one.id) === true), o.now)
    return decision.canSend && decision.line !== 'nextTurn' && decision.line !== 'chatOpen'
  })
}

export const agentFacts = (o: FactsInput): AgentFacts => {
  const reports = reportsOf(o)
  if (!o.isSetUp) return { reports, receives: null }
  if (isReachedNow(o)) return { reports, receives: 'now' }
  const isReady = !o.isBroken && o.installed === true && o.trust !== false && o.trust !== 'unknown'
  const hasMailbox = o.routes.some(one => one.agent === o.agent && one.kind === 'mailbox' && !one.sidecar && !one.hold
    && Object.values(one.routes).some(route => route.record !== null && route.line !== 'none'))
  return { reports, receives: isReady && hasMailbox ? 'nextTurn' : 'paste' }
}

const agoWords = (s: Strings, ms: number): string => {
  const { ago } = s.doctor.plain
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  return minutes < 1 ? ago.now : minutes < 60 ? ago.minutes(minutes) : minutes < 1440 ? ago.hours(Math.floor(minutes / 60)) : ago.days(Math.floor(minutes / 1440))
}

export const factsLine = ({ reports, receives }: AgentFacts, s: Strings, agent: string, now: number): string => {
  const first = reports.kind === 'yes' ? s.factYes(agoWords(s, now - reports.at))
    : reports.kind === 'stopped' ? s.factStopped
      : reports.kind === 'needsRepair' ? s.factRepair
        : reports.kind === 'approval' ? agent === 'codex' ? s.settingsAgentApproval : s.factApproval((s.agentNames as Record<string, string>)[agent] ?? agent)
          : reports.kind === 'unchecked' ? agent === 'codex' ? s.settingsAgentApprovalUnknown : s.factUnchecked
            : s.factNotYet
  const second = receives === 'now' ? s.factNow : receives === 'nextTurn' ? s.factNextTurn : receives === 'paste' ? s.factPaste : undefined
  return second === undefined ? first : `${first} · ${second}`
}
