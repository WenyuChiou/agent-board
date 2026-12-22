import type { QuestionLedger, QuestionRecord, QuestionSource } from '../types'
import { isFrozenQuestion, parseQuestions, partsKey3, sourceSnapshot, withCaptures } from './questions'
import type { HeldCapture, QuestionCapture } from './questions'
import { sha256 } from './sha256'

// Closed questions (#417): a record that nobody asks any more can leave the ledger, because the ledger of
// a used home held thousands of them and every read paid for it. Its full copy goes into a month file
// first. Nothing here reads a clock or a file: the caller hands in the data and `now`, and gets back
// what to write, what to delete and the new ledger.
const DAY = 24 * 60 * 60 * 1000
// A closed record moves 30 days after it was first observed, and the short form of an answered record
// with a token goes 90 days after.
export const CLOSED_MOVE_MS = 30 * DAY
export const CLOSED_SHORT_MS = 90 * DAY
export const CLOSED_FILE_BYTES = 2 * 1024 * 1024
export const CLOSED_STEP_LIMIT = 200

// What the caller found asked right now, in a block, the inbox or a waiting store entry. A record that a
// source still asks never moves: without it the question would be asked anew, or an answered one would
// come back. The caller adds each scope in both of its forms, the alias and the canonical one.
export const askedWordsKey = (scope: string, words: string): string => partsKey3('words', scope, words)
export const askedTokenKey = (scope: string, token: string): string => partsKey3('token', scope, token)

export type ClosedOptions = {
  asked: ReadonlySet<string>
  // The hashes of the retired proofs (sha256 of a record id).
  retired: ReadonlySet<string>
  frozen?: ReadonlySet<string>
  // Off until the owner says whether a question nobody asks any more may leave the "Older unanswered" list.
  isUnansweredMoved?: boolean
}

const hasToken = (record: QuestionRecord): boolean => (record.producer ?? '') !== ''
const idNumber = (id: string): number => Number(id.slice(id.lastIndexOf(':') + 1))

// What a replayed token needs from a closed record: its scope, words, producer and that it is closed.
// The copy of the source, the choices, the guess and the replayed turns serve open questions only.
export const shortQuestion = (record: QuestionRecord): QuestionRecord => {
  const short = { ...record }
  delete short.source
  delete short.options
  delete short.guessed
  delete short.producerSources
  return short
}
export const isShortQuestion = (record: QuestionRecord): boolean =>
  hasToken(record) && record.isUnresolved === false && record.source === undefined && record.options === undefined && record.guessed === undefined && record.producerSources === undefined

// `observeQuestions` shows a closed record's answer again when its source names no full session id and
// another session shares the alias. Without its source that check cannot run and the record would hide
// more than it should, so such a record keeps its source until it leaves whole.
const namesAsker = (source: QuestionSource): boolean => {
  if (source.kind === 'inbox') return true
  if (source.kind === 'block') {
    const auto = sourceSnapshot(source.data)?.auto ?? null
    return auto !== null && auto.isRun !== true && (auto.resume ?? (auto.session.length > 8 ? auto.session : null)) !== null
  }
  if (source.kind !== 'own') return false
  try {
    const data = JSON.parse(source.data) as { sessionId?: unknown; resume?: unknown } | null
    return typeof data?.sessionId === 'string' && (typeof data.resume === 'string' || data.sessionId.length > 8)
  } catch {
    return false
  }
}

// The month file's name: `progress-questions-closed-2026-10.json`, and `-2` and on once one is full.
const stemOf = (path: string): string => path.replace(/\\/g, '/').split('/').at(-1)?.replace(/\.md$/i, '') ?? ''
export const closedName = (path: string, month: string, part: number): string => `${stemOf(path)}-questions-closed-${month}${part > 1 ? `-${part}` : ''}.json`
export const closedFileOf = (path: string, name: string): { month: string; part: number } | null => {
  const prefix = `${stemOf(path)}-questions-closed-`
  const match = name.startsWith(prefix) ? /^(\d{4}-(?:0[1-9]|1[0-2]))(?:-([2-9]|[1-9]\d+))?\.json$/.exec(name.slice(prefix.length)) : null
  return match === null ? null : { month: match[1] ?? '', part: match[2] === undefined ? 1 : Number(match[2]) }
}
const monthOf = (at: number): string => new Date(Number.isFinite(at) ? at : 0).toISOString().slice(0, 7)

export type ClosedFile = { name: string; month: string; part: number; records: QuestionRecord[] }
export type ClosedRead = { file: ClosedFile } | { problem: string }
export type ClosedText = { name: string; text: string }

// A month file that is torn, of an unknown version or not its own is reported, never read as empty:
// an empty read would let a move write over what it holds.
export const parseClosedFile = (path: string, name: string, text: string): ClosedRead => {
  const where = closedFileOf(path, name)
  if (where === null) return { problem: `${name} is not a month file of this board` }
  let data: { version?: unknown; month?: unknown; records?: unknown }
  try {
    data = JSON.parse(text) as typeof data
  } catch {
    return { problem: `${name} is torn` }
  }
  if (data === null || typeof data !== 'object' || data.version !== 1) return { problem: `${name} is of an unknown version` }
  if (data.month !== where.month || !Array.isArray(data.records)) return { problem: `${name} does not hold its month's records` }
  const next = data.records.reduce<number>((top, row) => Math.max(top, idNumber(String((row as { id?: unknown } | null)?.id ?? '')) + 1 || 1), 1)
  const read = parseQuestions(JSON.stringify({ version: 1, next, records: data.records, legacy: {} }))
  return read === null ? { problem: `${name} holds a record that does not read` } : { file: { name, ...where, records: read.records } }
}
const readAll = (path: string, files: readonly ClosedText[]): { files: ClosedFile[] } | { problem: string } => {
  const read: ClosedFile[] = []
  for (const one of files) {
    const result = parseClosedFile(path, one.name, one.text)
    if ('problem' in result) return result
    read.push(result.file)
  }
  return { files: read }
}

const encoder = new TextEncoder()
const bytesOf = (text: string): number => encoder.encode(text).length
const fileText = (month: string, bodies: readonly string[]): string => `{"version":1,"month":"${month}","records":[${bodies.join(',')}]}\n`

// Adds whole records to the month files, each into the month of its first observation. An id any file
// holds is skipped, so a repeat of a move writes nothing, and a file takes a record only while it stays
// within 2 MiB, else the next part does. Only the files that changed come back.
export const addToClosedFiles = (path: string, files: readonly ClosedText[], records: readonly QuestionRecord[]): { write: ClosedText[]; skipped: string[]; problem?: string } => {
  const read = readAll(path, files)
  if ('problem' in read) return { write: [], skipped: [], problem: read.problem }
  const known = new Set(read.files.flatMap(file => file.records.map(record => record.id)))
  const skipped: string[] = []
  const parts = new Map<string, { month: string; part: number; bodies: string[]; bytes: number; isChanged: boolean }[]>()
  for (const file of read.files) {
    const bodies = file.records.map(record => JSON.stringify(record))
    parts.set(file.month, [...(parts.get(file.month) ?? []), { month: file.month, part: file.part, bodies, bytes: bytesOf(fileText(file.month, bodies)), isChanged: false }])
  }
  for (const record of records) {
    if (known.has(record.id)) {
      skipped.push(record.id)
      continue
    }
    known.add(record.id)
    const month = monthOf(record.firstObserved)
    const list = parts.get(month) ?? []
    parts.set(month, list)
    const body = JSON.stringify(record)
    const size = bytesOf(body)
    const room = list.sort((a, b) => a.part - b.part).find(one => one.bodies.length === 0 || one.bytes + size + 1 <= CLOSED_FILE_BYTES)
    const target = room ?? { month, part: list.reduce((top, one) => Math.max(top, one.part), 0) + 1, bodies: [], bytes: bytesOf(fileText(month, [])), isChanged: true }
    if (room === undefined) list.push(target)
    target.bytes += size + (target.bodies.length > 0 ? 1 : 0)
    target.bodies.push(body)
    target.isChanged = true
  }
  const write = [...parts.values()].flat().filter(one => one.isChanged).map(one => ({ name: closedName(path, one.month, one.part), text: fileText(one.month, one.bodies) }))
  return { write, skipped }
}

export type ClosedPlan = {
  // Set when a month file does not read: then nothing is written or removed and the ledger is as it was.
  problem: string | null
  // Step 1: month files to write. Step 2: the hashes of the copies to delete. Step 3: the new ledger.
  write: ClosedText[]
  remove: string[]
  ledger: QuestionLedger
  moved: string[]
  shortened: string[]
  dropped: string[]
}

// What a closed record may do at this age, or nothing. A record leaves the ledger whole (`move`), stays as
// a short record (`shorten`), or its short record goes (`drop`).
type Step = 'move' | 'shorten' | 'drop'
const stepOf = (record: QuestionRecord, now: number, options: ClosedOptions, targets: ReadonlySet<string>, isHeld: boolean): Step | null => {
  const age = now - record.firstObserved
  // An unknown clock or a young record stays; so does a legacy target (the ledger would not read without it).
  if (!(record.firstObserved > 0) || age < CLOSED_MOVE_MS || targets.has(record.id)) return null
  if ((record.isPresent && record.isWaiting) || isFrozenQuestion(record, options.frozen ?? new Set()) || options.asked.has(askedWordsKey(record.scope, record.words)) || (hasToken(record) && options.asked.has(askedTokenKey(record.scope, record.producer ?? '')))) return null
  // Whole in a month file or whole in the ledger: either way a whole copy exists before it leaves.
  if (record.source === undefined && !isHeld) return null
  if (record.isUnresolved !== false) return options.isUnansweredMoved === true && !record.isPresent ? 'move' : null
  if (!hasToken(record)) return options.retired.has(sha256(record.id)) ? 'move' : null
  if (age >= CLOSED_SHORT_MS) return isShortQuestion(record) ? 'drop' : 'move'
  return isShortQuestion(record) || (record.source !== undefined && !namesAsker(record.source)) ? null : 'shorten'
}

// One step of the move: at most `limit` records, the oldest first. The order of the effects keeps a whole
// copy somewhere at every stop: month files first, then the copies, then the ledger. Run again after a
// stop, it finds the ids already in the month files, skips them and finishes the rest.
export const planClosedStep = (input: { path: string; ledger: QuestionLedger; captures: readonly HeldCapture[]; files: readonly ClosedText[]; options: ClosedOptions; now: number; limit?: number }): ClosedPlan => {
  const { ledger, options, now } = input
  const stopped = (problem: string): ClosedPlan => ({ problem, write: [], remove: [], ledger, moved: [], shortened: [], dropped: [] })
  const read = readAll(input.path, input.files)
  if ('problem' in read) return stopped(read.problem)
  const held = new Set(read.files.flatMap(file => file.records.map(record => record.id)))
  const targets = new Set(Object.values(ledger.legacy).filter(id => id !== ''))
  const copies = new Map<string, HeldCapture[]>()
  for (const one of input.captures) copies.set(one.capture.record.id, [...(copies.get(one.capture.record.id) ?? []), one])
  // A copy that holds something its record does not (a source, a replayed turn, a mark) is evidence the
  // ledger lacks: the record stays until a pass has put it there.
  const isCovered = (record: QuestionRecord): boolean => record.source === undefined || (copies.get(record.id) ?? []).every(one =>
    JSON.stringify(withCaptures({ ...ledger, records: [record] }, [one.capture]).records) === JSON.stringify([record]))
  const chosen = ledger.records.map((record, at) => ({ record, at }))
    .sort((a, b) => a.record.firstObserved - b.record.firstObserved || a.at - b.at)
    .flatMap(({ record }) => {
      const step = stepOf(record, now, options, targets, held.has(record.id))
      return step === null || !isCovered(record) ? [] : [{ record, step }]
    })
    .slice(0, input.limit ?? CLOSED_STEP_LIMIT)
  const added = addToClosedFiles(input.path, input.files, chosen.filter(one => one.record.source !== undefined).map(one => one.record))
  if (added.problem !== undefined) return stopped(added.problem)
  const ids = (step: Step): string[] => chosen.filter(one => one.step === step).map(one => one.record.id)
  const changed = new Map(chosen.map(one => [one.record.id, one.step]))
  return {
    problem: null,
    write: added.write,
    remove: chosen.flatMap(one => (copies.get(one.record.id) ?? []).map(copy => copy.hash)),
    ledger: { ...ledger, records: ledger.records.flatMap(record => {
      const step = changed.get(record.id)
      return step === undefined ? [record] : step === 'shorten' ? [shortQuestion(record)] : []
    }) },
    moved: ids('move'),
    shortened: ids('shorten'),
    dropped: ids('drop'),
  }
}

// A ledger lost is rebuilt as before from the copies, and now also from the month files: the short
// record of every answered question with a token younger than 90 days comes back, so a replayed token
// is still held. `next` passes every id any file holds, so no id of a moved record is given out again.
export const rebuildQuestions = (path: string, captures: readonly QuestionCapture[], files: readonly ClosedText[], now: number): { ledger: QuestionLedger; problem?: undefined } | { problem: string } => {
  const read = readAll(path, files)
  if ('problem' in read) return read
  const records = read.files.flatMap(file => file.records)
  const short = records.filter(record => hasToken(record) && record.isUnresolved === false && record.firstObserved > 0 && now - record.firstObserved < CLOSED_SHORT_MS).map(shortQuestion)
  const next = records.reduce((top, record) => Math.max(top, idNumber(record.id) + 1), 1)
  return { ledger: withCaptures({ version: 1, next, records: short, legacy: {} }, captures) }
}
