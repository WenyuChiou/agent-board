import type { ProgressMirror } from '../types'
import type { PendingTurn } from './board'
import type { QuestionAnswerEvidence } from './questions'
import { sha256 } from './sha256'

// What a session and the board script's question pass tell each other when the question ledger is too big for the plugin to
// read (#417). A session leaves one file of its own in a folder beside progress.md, and the pass answers all of them in one
// receipt. Neither holds anything that lasts: that is in the ledger, its copies and its proofs.
export const questionPassFolder = (path: string): string => `${path.replace(/\.md$/i, '')}-questions-pass`
export const PASS_LOCK = 'lock'
export const PASS_RECEIPT = 'receipt.json'
export const handoverFile = (session: string): string => `in-${session}.json`
export const HANDOVER_MAX = 1024 * 1024
const RECEIPT_MAX = 64_000
const RECEIPT_SESSIONS = 32

// `seq` is another number for each hand-over of a session; the receipt names the one it took. `resolve` is a press on
// Resolve: the question's id, and the text its record holds (`source.text`).
export type QuestionHandover = {
  v: 1; session: string; seq: number; at: number; isSettled: boolean
  mine: ProgressMirror | null; pending: PendingTurn[]; captured: PendingTurn[]
  answered: QuestionAnswerEvidence[]; resolve: { id: string; text: string } | null
}
export type FileMark = { size: number; mtimeMs: number }
// `recorded` names the captured turns the ledger now holds, by `handedTurnKey`.
export type QuestionAck = { seq: number; outcome: 'ok' | 'race' | 'fault'; resolve: { id: string; kind: 'resolved' | 'changed' } | null; recorded: string[] }
// `covered` is each file as the last pass read or left it, or null when the next pass still has something to do there.
export type QuestionReceipt = {
  v: 1; at: number
  covered: { progress: FileMark | null; ledger: FileMark | null; answered: FileMark | null }
  acks: Record<string, QuestionAck>
}

// The key the plugin's store gives a saved turn, without the store's own prefix.
export const handedTurnKey = (turn: PendingTurn): string => sha256(JSON.stringify([turn.id, turn.sourceRevisions]))

type Check = (value: unknown) => boolean
const isOver = (text: string, limit: number): boolean => text.length > limit || new TextEncoder().encode(text).length > limit
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isTime: Check = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isCount: Check = value => Number.isSafeInteger(value) && Number(value) >= 0
const isHash: Check = value => isText(value) && /^[a-f0-9]{64}$/.test(value)
const isQuestionId: Check = value => isText(value) && /^question:[a-f0-9]{64}:\d+$/.test(value)
const isListOf = (value: unknown, is: Check): boolean => Array.isArray(value) && value.every(is)
const isLeftOutOr = (value: unknown, is: Check): boolean => value === undefined || is(value)
const hasTexts = (value: Record<string, unknown>, keys: readonly string[]): boolean => keys.every(key => isText(value[key]))
// A session id becomes part of a file name, so it holds nothing a path could be made of.
const isSession: Check = value => isText(value) && /^[A-Za-z0-9][\w.-]{0,127}$/.test(value)

// Only what a pass reads is looked at: a wrong type there would end up in a ledger no board could read again.
const isStep: Check = value => isObject(value) && hasTexts(value, ['id', 'subject', 'status'])
  && [value.waiting, value.why, value.ask, value.blocked].every(one => isText(one ?? '')) && isLeftOutOr(value.options, one => isListOf(one, isText))
const isList: Check = value => isObject(value) && hasTexts(value, ['sessionId', 'agent', 'project', 'title', 'context'])
  && isLeftOutOr(value.resume, isText) && isLeftOutOr(value.answered, isObject) && isListOf(value.tasks, isStep)
const isTurn: Check = value => isObject(value) && hasTexts(value, ['agent', 'project', 'text']) && typeof value.isQuestion === 'boolean' && isTime(value.at)
  && isLeftOutOr(value.sourceAt, isTime) && isLeftOutOr(value.id, isText) && isLeftOutOr(value.session, isText) && isLeftOutOr(value.sourceRevisions, one => isListOf(one, isHash))
const isAnswer: Check = value => isObject(value) && hasTexts(value, ['agent', 'id']) && isLeftOutOr(value.session, isText)
  && (value.event === 'prompt' || value.event === 'turn') && isTime(value.at)
const isMark: Check = value => value === null || (isObject(value) && isTime(value.size) && isTime(value.mtimeMs))
const isAck: Check = value => isObject(value) && isCount(value.seq) && ['ok', 'race', 'fault'].includes(String(value.outcome)) && isListOf(value.recorded, isHash)
  && (value.resolve === null || (isObject(value.resolve) && isQuestionId(value.resolve.id) && ['resolved', 'changed'].includes(String(value.resolve.kind))))

const fileOf = (text: string, limit: number): Record<string, unknown> | null => {
  if (isOver(text, limit)) return null
  try {
    const value: unknown = JSON.parse(text)
    return isObject(value) && value.v === 1 && isTime(value.at) ? value : null
  } catch { return null }
}
// Null for a file cut short or in any shape this version does not know.
export const parseHandover = (text: string): QuestionHandover | null => {
  const value = fileOf(text, HANDOVER_MAX)
  const isKnown = value !== null && isSession(value.session) && isCount(value.seq) && typeof value.isSettled === 'boolean'
    && (value.mine === null || isList(value.mine)) && isListOf(value.pending, isTurn) && isListOf(value.captured, isTurn) && isListOf(value.answered, isAnswer)
    && (value.resolve === null || (isObject(value.resolve) && isQuestionId(value.resolve.id) && isText(value.resolve.text)))
  return isKnown ? value as QuestionHandover : null
}
export const parseReceipt = (text: string): QuestionReceipt | null => {
  const value = fileOf(text, RECEIPT_MAX)
  const isKnown = value !== null && isObject(value.covered) && [value.covered.progress, value.covered.ledger, value.covered.answered].every(isMark)
    && isObject(value.acks) && Object.entries(value.acks).every(([session, ack]) => isSession(session) && isAck(ack))
  return isKnown ? value as QuestionReceipt : null
}

// Over the limit it leaves out the newest turns, those still in the inbox first: a session keeps each turn until a receipt
// names it. An answer or a press is never left out; null when the rest alone is too big.
export const handoverJson = (handover: QuestionHandover): string | null => {
  const withoutNewest = (turns: PendingTurn[]): PendingTurn[] => turns.filter(turn => turns.some(other => other.at > turn.at))
  for (let { pending, captured } = handover; ;) {
    const text = JSON.stringify({ ...handover, pending, captured })
    if (!isOver(text, HANDOVER_MAX)) return text
    if (pending.length > 0) pending = withoutNewest(pending)
    else if (captured.length > 0) captured = withoutNewest(captured)
    else return null
  }
}
// The sessions answered last stay: a later answer goes to the end of `acks`.
export const receiptJson = (receipt: QuestionReceipt): string => {
  for (let kept = Object.entries(receipt.acks).slice(-RECEIPT_SESSIONS); ; kept = kept.slice(1)) {
    const text = JSON.stringify({ ...receipt, acks: Object.fromEntries(kept) })
    if (kept.length === 0 || !isOver(text, RECEIPT_MAX)) return text
  }
}
