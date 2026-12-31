import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { BOARD_RESTARTED, HOLDER_LOST, MOVED_ON, UNCONFIRMED, agentOf, isEndedUncertain, isMailboxTarget } from './messaging'
import type { Message } from './messaging'
import { FUTURE_SKEW_MS } from './parse'
import { relativeTime } from './view'

// One status line for a message the board sent (plan-0.26.0.md B4, #1843), read from its stored receipt alone, so the
// terminal board, --print and --json say the same words. Sending is the page's own state while a send has no answer yet.
export const MESSAGE_STATES = ['sending', 'queued', 'delivered', 'read', 'answered', 'unsure', 'notDelivered'] as const
export type StatusState = typeof MESSAGE_STATES[number]
export type StatusTone = 'wait' | 'done' | 'alert'
export type MessageStatus = { state: StatusState; line: string; tone: StatusTone; updatedAt: number }
export type StatusMessage = Pick<Message, 'id' | 'status' | 'error' | 'reply' | 'updated' | 'claimed' | 'target'>
  & Partial<Pick<Message, 'hasAccepted' | 'line' | 'answers' | 'to' | 'lapsedAt' | 'holdUntil'>> & { isSurfaceLost?: boolean; isAfterAppQuit?: boolean; isCliResume?: boolean; isTurnRunning?: boolean; wake?: 'sent' | 'failed' | 'started' | 'off' | 'held' }

// A claim, and a message on a route that goes in now, read Unsure this long after their last event. A route that waits
// for a step's end or a turn has no clock and shows its age (owner, #1843 answers 2 and 3).
export const NOW_ROUTE_MS = 20_000

// A run in a Codex chat that its own app, or a window, still has open is refused a few seconds in, with nothing sent, and asked again later
// (scripts/codex-app-receiver.ts). So it is not said to be delivered before this long after its claim (#2501).
const OPEN_CHAT_CHECK_MS = 10_000
type Claimed = Pick<StatusMessage, 'claimed' | 'target' | 'isAfterAppQuit' | 'isCliResume'>
// One that a hook of that chat's own turn takes (#1840) has a mailbox as its target, and goes in now.
const isRunInCodexChat = (one: Claimed): boolean => (one.isAfterAppQuit === true || one.isCliResume === true) && !isMailboxTarget(one.target)
export const isOpenChatChecked = (one: Claimed, now: number): boolean => !isRunInCodexChat(one) || now - one.claimed >= OPEN_CHAT_CHECK_MS

const isNowRoute = (one: StatusMessage): boolean => one.line === 'now' || one.line === undefined && !isMailboxTarget(one.target)
const whenOf = (one: StatusMessage, s: Strings): string =>
  one.line === 'stepEnd' ? s.statusWhenStepEnd
    : one.line === 'afterWait' ? s.statusWhenAfterWait
      : one.line === 'chatOpen' ? s.statusWhenChatOpen
        // An OpenClaw session (#2039) and a closed Codex terminal session (#2037) have no app to quit: the turn runs in the background.
        : one.line === 'reopen' ? one.isCliResume === true || one.to !== undefined && agentOf(one.to) === 'openclaw' ? s.statusWhenBackground : s.statusWhenReopen
          : s.statusWhenNextTurn
// The store takes the nonce ACK off a reply; a receipt kept from a version 1 store was acknowledged with the message id.
// A reply of several lines reads as one.
const replyOf = (one: StatusMessage): string => {
  const ack = `ACK ${one.id}`
  return (one.reply.startsWith(ack) && (one.reply.length === ack.length || /\s/.test(one.reply.charAt(ack.length))) ? one.reply.slice(ack.length) : one.reply).replace(/\s+/g, ' ').trim()
}
const unsureWhy = (one: StatusMessage, s: Strings): string =>
  one.error === HOLDER_LOST ? s.statusWhyHolderLost
    : one.error === BOARD_RESTARTED ? s.statusWhyRestarted
      : one.error === UNCONFIRMED ? s.statusWhyUnconfirmed
        : one.error === 'EXPIRED' ? s.statusWhyExpired
          : isEndedUncertain(one) ? s.statusWhyTurnStopped
            : /TIMEOUT/.test(one.error) ? s.statusWhyTimedOut
              : one.error === 'DISCONNECTED' || one.error === 'CONNECTION_LOST' ? s.statusWhyConnectionLost
                : s.statusWhyNoAnswer

// An answer handed over before a trusted report reads Answered (owner, #1843 answer 5).
// A far-ahead stamp can reach here when the board has no first-seen time for the report.
// Null for a message dismissed after it was handed out, which shows no line (answer 4).
export const messageStatus = (one: StatusMessage, now: number, s: Strings = ZH_TW, reportedAt?: number): MessageStatus | null => {
  const shown = (state: StatusState, line: string, tone: StatusTone): MessageStatus => ({ state, line, tone, updatedAt: one.updated })
  const unsure = (why: string): MessageStatus => shown('unsure', s.statusUnsure(why), 'alert')
  const notDelivered = (why: string): MessageStatus => shown('notDelivered', s.statusNotDelivered(why), 'alert')
  if (one.error === 'DISMISSED') return one.status === 'rejected' ? notDelivered(s.statusWhyTakenBack) : null
  const isHanded = one.status === 'acknowledged' || one.status === 'accepted' || one.hasAccepted === true
  const hasLaterReport = reportedAt !== undefined && reportedAt > one.updated && reportedAt - now <= FUTURE_SKEW_MS
  if (one.answers !== undefined && isHanded && hasLaterReport) return shown('answered', s.statusAnswered, 'done')
  if (one.status === 'acknowledged') return shown('read', s.statusRead(replyOf(one)), 'done')
  // Once something took it, it is never said to be undelivered: a refusal after an acceptance reads Unsure (answer 4).
  if (one.status === 'rejected') return one.hasAccepted === true ? unsure(s.statusWhyDelivered)
    : notDelivered(one.error === 'STOPPED' ? s.statusWhyStopped : one.error === 'APP_STILL_OPEN' ? s.statusWhyAppOpen : one.error === MOVED_ON ? s.statusWhyMovedOn : s.statusWhyRefused)
  // A delivered message whose holder went away is never said to be delivered, nor queued again (answer 4).
  if (one.status === 'accepted' && one.error !== '') return unsure(s.statusWhyDelivered)
  if (one.status === 'accepted') {
    const line = s.statusDelivered(relativeTime(one.updated, now, s))
    // While the board's own resume of a closed Codex terminal session runs, Codex opens that conversation read-only (#2411).
    const isResumeRunning = one.isCliResume === true && one.holdUntil !== undefined && one.holdUntil > now
    return shown('delivered', isResumeRunning ? `${line} · ${s.statusResumeRunning}` : line, 'done')
  }
  // Once something took it, it is never said to be undelivered, even when its mailbox now reads another surface.
  if (one.hasAccepted === true) return unsure(s.statusWhyDelivered)
  if (one.isSurfaceLost === true) return notDelivered(s.statusWhySurfaceLost)
  // Given up at the open limit before anything took it: it never left the board.
  if (one.status === 'uncertain' && one.error === 'EXPIRED' && one.claimed === 0) return notDelivered(s.statusWhyHeldTooLong)
  if (one.status === 'uncertain' && one.error !== '') return unsure(unsureWhy(one, s))
  // A message whose hook mailbox lapsed waits, with no clock and no limit, for the same session to come back (#1432).
  if (one.status === 'queued' && one.lapsedAt !== undefined) return shown('queued', s.statusQueued(`${s.statusWhenBack} · ${relativeTime(one.updated, now, s)}`), 'wait')
  // A message the Antigravity sidecar wakes is queued until the new turn takes it, so it says how the wake went (#1396). A
  // wake that was sent or started is on a route that goes in now, so it keeps the 20 s clock (#1843); one that failed, has
  // no sidecar or is held by an earlier wake (#1609) waits for the next turn, which has none.
  if (one.status === 'queued' && one.wake !== undefined && (one.wake === 'failed' || one.wake === 'off' || one.wake === 'held' || now - one.updated < NOW_ROUTE_MS)) return shown('queued', one.wake === 'sent' ? s.agyWoken : one.wake === 'failed' ? s.agyWakeFailed : one.wake === 'started' ? s.agyWaking : one.wake === 'held' ? s.agyWakeHeld : s.agySidecarOff, 'wait')
  // A queued message whose connected Claude receiver says its own turn runs waits without turning Unsure at 20 s (#2667).
  if (one.status === 'queued' && one.isTurnRunning === true) return shown('queued', s.statusQueued(s.claudeWorking), 'wait')
  const hasClock = one.status === 'uncertain' || isNowRoute(one) || one.wake === 'sent' || one.wake === 'started'
  if (hasClock && now - one.updated >= NOW_ROUTE_MS) return unsure(s.statusWhyNoAnswer)
  return shown('queued', s.statusQueued(hasClock && !isRunInCodexChat(one) ? s.statusWhenNow : `${whenOf(one, s)} · ${relativeTime(one.updated, now, s)}`), 'wait')
}

// When the next message turns Unsure on the 20 s clock with no event of its own: the board wakes the pages waiting on it
// then, so they show the line as it turns (#1843, B4), and a run in a Codex chat that was not refused as it turns Delivered.
// Null when no message is on a clock.
export const nextStatusDeadline = (messages: readonly StatusMessage[], now: number): number | null => {
  const due = messages
    .filter(one => messageStatus(one, now)?.state === 'queued' && messageStatus(one, one.updated + NOW_ROUTE_MS)?.state === 'unsure')
    .map(one => isOpenChatChecked(one, now) ? one.updated + NOW_ROUTE_MS : one.claimed + OPEN_CHAT_CHECK_MS)
  return due.length === 0 ? null : Math.min(...due)
}
