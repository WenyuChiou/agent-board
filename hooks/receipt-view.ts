import type { Strings } from './i18n'
import { messageStatus } from './message-status'
import type { MessageStatus, StatusMessage } from './message-status'
import { address, agentOf, isAcceptedOnce, isEndedUncertain, isMailboxTarget } from './messaging'
import type { Message } from './messaging'

// How a message the board sent reads, by the same rules on every surface that shows it (#2150): the page, the terminal
// board, the Claude pane and --json. Each surface used to keep its own copy of these rules, and they drifted apart.

// a. Whether a message failed, so the card waits for the person again and offers a retry: it was refused, its surface is
// gone, its turn ended uncertain, or it timed out before anything took it. The page reads this from the server, since the
// page script cannot import a module.
type Failable = Pick<Message, 'status' | 'error' | 'hasAccepted'> & { isSurfaceLost?: boolean }
// `handledOnly` collapses exact turn-ended codes to 'ENDED_UNCERTAIN' so LAN stays in sync with local state without exposing adapter codes.
export const isUncertainEnded = (one: Pick<Message, 'status' | 'error'>): boolean =>
  isEndedUncertain(one) || one.status === 'uncertain' && one.error === 'ENDED_UNCERTAIN'
export const isFailedReceipt = (receipt: Failable | undefined): boolean =>
  receipt !== undefined && (receipt.isSurfaceLost === true || receipt.status === 'rejected' || isUncertainEnded(receipt) || receipt.status === 'uncertain' && receipt.hasAccepted !== true && /TIMEOUT/.test(receipt.error))
// Whether the agent has the words for certain, so the page that sent them need not keep them (#2146): it answered, or its hook,
// which names its claim, printed them into its turn. A live receiver or OpenCode accepts with the turn still to come, and
// nobody knows who read a board_inbox pull, which names none.
export const isTaken = (one: Pick<Message, 'status' | 'hasAccepted' | 'target' | 'to' | 'awaitsAck' | 'ref'>): boolean =>
  one.status === 'acknowledged' || isMailboxTarget(one.target) && one.ref !== undefined && one.awaitsAck !== true && !one.to.startsWith('opencode:') && isAcceptedOnce(one)

// b. A Codex desktop app turn (#557), a closed Codex terminal session's resume (#2037), or an OpenClaw session turn (#2039):
// the receiver said `starting`, the turn runs in the background for as long as the model takes, and while it does the
// message reads accepted, not unconfirmed. The hub records the receiver's hold expiry (`holdUntil`) in the store when the
// turn begins, renews it on uncontested polls, and clears it on contest or disconnect, so every surface reads the stored
// fact identically without a live connection (#2221).
type Turned = Pick<Message, 'status' | 'error' | 'reply' | 'claimed' | 'target'> & Partial<Pick<Message, 'hasAccepted' | 'turn' | 'awaitsStart' | 'line' | 'to' | 'holdUntil'>> & { isAfterAppQuit?: boolean; isCliResume?: boolean }
const isBackgroundTurn = (one: Turned): boolean => one.isAfterAppQuit === true || one.isCliResume === true || one.line === 'reopen' && one.to !== undefined && agentOf(one.to) === 'openclaw'
export const isAppTurnRunning = (one: Turned, now: number): boolean =>
  isBackgroundTurn(one) && one.status === 'uncertain' && one.error === '' && one.hasAccepted !== true && one.reply === ''
  && one.claimed > 0 && one.awaitsStart !== true && one.holdUntil !== undefined && one.holdUntil > now
export const viewedStatus = (one: Turned, now: number): Message['status'] =>
  isAppTurnRunning(one, now) ? 'accepted' : one.status

// c. Which message is a card's receipt. A row's is the last message to its session. A question's is the one the board sent
// to answer it; a message tied to no question answers it only when its session has exactly one question open, since with
// two or more it cannot tell which (#1296). A kept question (no session) is found by the message tied to it alone.
type Asked = { agent: string; nativeSession?: string }
export const openInSession = (waiting: readonly Asked[], to: string): number =>
  waiting.filter(ask => ask.nativeSession !== undefined && address(ask.agent || 'claude', ask.nativeSession) === to).length
export const answersQuestion = (one: { answers?: string }, questionId: string | undefined, open: number): boolean =>
  one.answers === undefined ? open === 1 : one.answers === questionId
export const receiptMessage = <T extends Pick<Message, 'to'> & { answers?: string }>(messages: readonly T[], agent: string, session: string | undefined, answers?: string, waiting: readonly Asked[] = []): T | undefined => {
  if (session === undefined) return answers === undefined ? undefined : messages.filter(one => one.answers === answers).at(-1)
  const to = address(agent || 'claude', session)
  const open = answers === undefined ? 0 : openInSession(waiting, to)
  return messages.filter(one => one.to === to && (answers === undefined || answersQuestion(one, answers, open))).at(-1)
}

// The one status line a surface shows for a message, with the rules above applied.
export const receiptStatus = (one: StatusMessage & Turned, now: number, s: Strings, reportedAt?: number): MessageStatus | null =>
  messageStatus({ ...one, status: viewedStatus(one, now) }, now, s, reportedAt)
