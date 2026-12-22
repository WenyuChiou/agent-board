import type { QuestionAnswerEvidence } from './questions'

// What a session and the board script's question pass tell each other when the question ledger is too big for the plugin to
// read (#417): one file for each session in a folder beside progress.md, and one receipt for all of them. Neither holds what
// lasts. No question is handed over: the pass reads progress.md and the inbox itself, so no old copy speaks against them, and
// the ledger alone says what is saved (#2711).
export const questionPassFolder = (path: string): string => `${path.replace(/\.md$/i, '')}-questions-pass`
export const PASS_LOCK = 'lock'
export const PASS_RECEIPT = 'receipt.json'
export const handoverFile = (session: string): string => `in-${session}.json`
export const HANDOVER_MAX = 1024 * 1024
// A pass takes the hand-overs of so many sessions at a time, and its receipt has room to name each of them.
export const RECEIPT_SESSIONS = 128
const RECEIPT_MAX = 64 * 1024

// `seq` is another number for each hand-over of a session; the receipt names the one it took. `answered` is what the session
// saw of answers in the last minutes, `resolve` a press on Resolve: the question's id, and the text its record holds
// (`source.text`).
export type QuestionPress = { id: string; text: string }
export type QuestionHandover = { v: 1; session: string; seq: number; at: number; answered: QuestionAnswerEvidence[]; resolve: QuestionPress | null }
export type FileMark = { size: number; mtimeMs: number }
// `resolve.kind` says how the question stands now: `resolved` when it is closed and reads as it did, whoever closed it.
export type QuestionAck = { session: string; seq: number; outcome: 'ok' | 'race' | 'fault'; resolve: { id: string; kind: 'resolved' | 'changed' } | null }
// `covered` is each file as the last pass read or left it, or null when the next pass still has something to do there. The
// session answered last is the last of `acks`.
export type QuestionReceipt = {
  v: 1; at: number
  covered: { progress: FileMark | null; ledger: FileMark | null; answered: FileMark | null }
  acks: QuestionAck[]
}

type Check = (value: unknown) => boolean
const isOver = (text: string, limit: number): boolean => text.length > limit || new TextEncoder().encode(text).length > limit
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isTime: Check = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isCount: Check = value => Number.isSafeInteger(value) && Number(value) >= 0
// The number at the end is the ledger's own count, so it has no more digits than a whole number can.
const isQuestionId: Check = value => isText(value) && /^question:[a-f0-9]{64}:\d{1,16}$/.test(value)
const isListOf = (value: unknown, is: Check): boolean => Array.isArray(value) && value.every(is)
const isLeftOutOr = (value: unknown, is: Check): boolean => value === undefined || is(value)
// A session id becomes part of a file name, so it holds nothing a path could be made of.
const isSession: Check = value => isText(value) && /^[A-Za-z0-9][\w.-]{0,127}$/.test(value)

// Only what a pass reads is looked at: a wrong type there would end up in a ledger no board could read again.
const isAnswer: Check = value => isObject(value) && [value.agent, value.id].every(isText) && isLeftOutOr(value.session, isText)
  && (value.event === 'prompt' || value.event === 'turn') && isTime(value.at) && isLeftOutOr(value.answer, isText)
const isMark: Check = value => value === null || (isObject(value) && isTime(value.size) && isTime(value.mtimeMs))
const isAck: Check = value => isObject(value) && isSession(value.session) && isCount(value.seq) && (value.outcome === 'ok' || value.outcome === 'race' || value.outcome === 'fault')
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
  const isKnown = value !== null && isSession(value.session) && isCount(value.seq) && isListOf(value.answered, isAnswer)
    && (value.resolve === null || (isObject(value.resolve) && isQuestionId(value.resolve.id) && isText(value.resolve.text)))
  return isKnown ? value as QuestionHandover : null
}
export const parseReceipt = (text: string): QuestionReceipt | null => {
  const value = fileOf(text, RECEIPT_MAX)
  const isKnown = value !== null && isObject(value.covered) && [value.covered.progress, value.covered.ledger, value.covered.answered].every(isMark)
    && isListOf(value.acks, isAck)
  return isKnown ? value as QuestionReceipt : null
}

// Null when it is too big for a pass to read: nothing is left out without a word.
export const handoverJson = (handover: QuestionHandover): string | null => {
  const text = JSON.stringify(handover)
  return isOver(text, HANDOVER_MAX) ? null : text
}
export const receiptJson = (receipt: QuestionReceipt): string => JSON.stringify({ ...receipt, acks: receipt.acks.slice(-RECEIPT_SESSIONS) })
