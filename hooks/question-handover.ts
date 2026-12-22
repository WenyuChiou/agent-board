import type { PendingTurn } from './board'
import type { QuestionAnswerEvidence } from './questions'
import { sha256 } from './sha256'

// What a session and the board script's question pass tell each other when the question ledger is too big for the plugin to
// read (#417): one file for each session in a folder beside progress.md, and one receipt for all of them. Neither holds what
// lasts, and progress.md and the inbox are not handed over: the pass reads both itself, so no old copy speaks against them.
export const questionPassFolder = (path: string): string => `${path.replace(/\.md$/i, '')}-questions-pass`
export const PASS_LOCK = 'lock'
export const PASS_RECEIPT = 'receipt.json'
export const handoverFile = (session: string): string => `in-${session}.json`
export const HANDOVER_MAX = 1024 * 1024
// The receipt has room to name every turn of so many sessions.
const CAPTURED_MAX = 200
const [RECEIPT_MAX, RECEIPT_SESSIONS] = [512_000, 32]

// `seq` is another number for each hand-over of a session; the receipt names the one it took. `captured` are the question
// turns the session took out of the inbox, `answered` what it saw of answers in the last minutes, `resolve` a press on
// Resolve: the question's id, and the text its record holds (`source.text`).
export type QuestionPress = { id: string; text: string }
export type QuestionHandover = {
  v: 1; session: string; seq: number; at: number
  captured: PendingTurn[]; answered: QuestionAnswerEvidence[]; resolve: QuestionPress | null
}
export type FileMark = { size: number; mtimeMs: number }
// `resolve.kind` says how the question stands now: `resolved` when it is closed and reads as it did, whoever closed it.
// `recorded` names the captured turns their session need not keep, by `handedTurnKey`: the ledger holds them, or their own
// block has moved past them.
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
const bytesOf = (text: string): number => new TextEncoder().encode(text).length
const isOver = (text: string, limit: number): boolean => text.length > limit || bytesOf(text) > limit
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isTime: Check = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isCount: Check = value => Number.isSafeInteger(value) && Number(value) >= 0
const isHash: Check = value => isText(value) && /^[a-f0-9]{64}$/.test(value)
const isQuestionId: Check = value => isText(value) && /^question:[a-f0-9]{64}:\d+$/.test(value)
const isListOf = (value: unknown, is: Check): boolean => Array.isArray(value) && value.every(is)
const isLeftOutOr = (value: unknown, is: Check): boolean => value === undefined || is(value)
// A session id becomes part of a file name, so it holds nothing a path could be made of.
const isSession: Check = value => isText(value) && /^[A-Za-z0-9][\w.-]{0,127}$/.test(value)

// Only what a pass reads is looked at: a wrong type there would end up in a ledger no board could read again.
const isAskingTurn: Check = value => isObject(value) && [value.id, value.agent, value.project, value.text].every(isText) && value.isQuestion === true && isTime(value.at)
  && isLeftOutOr(value.sourceAt, isTime) && isLeftOutOr(value.session, isText) && isLeftOutOr(value.sourceRevisions, one => isListOf(one, isHash))
const isAnswer: Check = value => isObject(value) && [value.agent, value.id].every(isText) && isLeftOutOr(value.session, isText)
  && (value.event === 'prompt' || value.event === 'turn') && isTime(value.at) && isLeftOutOr(value.answer, isText)
const isMark: Check = value => value === null || (isObject(value) && isTime(value.size) && isTime(value.mtimeMs))
const isAck: Check = value => isObject(value) && isCount(value.seq) && (value.outcome === 'ok' || value.outcome === 'race' || value.outcome === 'fault') && isListOf(value.recorded, isHash)
  && (value.resolve === null || (isObject(value.resolve) && isQuestionId(value.resolve.id) && (value.resolve.kind === 'resolved' || value.resolve.kind === 'changed')))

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
  const isKnown = value !== null && isSession(value.session) && isCount(value.seq) && isListOf(value.captured, isAskingTurn) && (value.captured as unknown[]).length <= CAPTURED_MAX && isListOf(value.answered, isAnswer)
    && (value.resolve === null || (isObject(value.resolve) && isQuestionId(value.resolve.id) && isText(value.resolve.text)))
  return isKnown ? value as QuestionHandover : null
}
export const parseReceipt = (text: string): QuestionReceipt | null => {
  const value = fileOf(text, RECEIPT_MAX)
  const isKnown = value !== null && isObject(value.covered) && [value.covered.progress, value.covered.ledger, value.covered.answered].every(isMark)
    && isObject(value.acks) && Object.entries(value.acks).every(([session, ack]) => isSession(session) && isAck(ack))
  return isKnown ? value as QuestionReceipt : null
}

// The oldest turns go first, and one there is no room for waits: a session keeps each turn until a receipt names it. An answer
// or a press is never left out; null when they alone are too big.
export const handoverJson = (handover: QuestionHandover): string | null => {
  const captured: PendingTurn[] = []
  let room = HANDOVER_MAX - bytesOf(JSON.stringify({ ...handover, captured }))
  if (room < 0) return null
  for (const turn of [...handover.captured].sort((a, b) => a.at - b.at)) {
    const size = bytesOf(JSON.stringify(turn)) + (captured.length === 0 ? 0 : 1)
    if (captured.length === CAPTURED_MAX || size > room) continue
    captured.push(turn)
    room -= size
  }
  return JSON.stringify({ ...handover, captured })
}
// The sessions answered last stay: a later answer goes to the end of `acks`.
export const receiptJson = (receipt: QuestionReceipt): string => {
  for (let kept = Object.entries(receipt.acks).slice(-RECEIPT_SESSIONS); ; kept = kept.slice(1)) {
    const text = JSON.stringify({ ...receipt, acks: Object.fromEntries(kept) })
    if (kept.length === 0 || !isOver(text, RECEIPT_MAX)) return text
  }
}
