import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handoverFile, HANDOVER_MAX, parseHandover, parseReceipt, PASS_LOCK, PASS_RECEIPT, questionPassFolder, receiptJson, type QuestionAck, type QuestionHandover, type QuestionReceipt } from '../hooks/question-handover'
import type { QuestionAnswerEvidence } from '../hooks/questions'
import { withLocalLock } from './local-lock'
import { patiently } from './message-store-claim'

// An answer a session saw counts for about as long as the pane itself keeps one.
const HANDOVER_FRESH_MS = 15 * 60 * 1000
const HANDOVER_KEPT_MS = 24 * 60 * 60 * 1000
const URGENT_WAIT_MS = 5000

// `answered` is what every session saw in the last minutes, those served before too: the question an answer belongs to may be
// handed over later than the answer.
export type HandedOver = { handed: QuestionHandover[]; answered: QuestionAnswerEvidence[] }
export type HandedPass = Pick<QuestionReceipt, 'covered'> & { acks: Pick<QuestionAck, 'resolve' | 'recorded'>[] }

const receiptAt = (folder: string): QuestionReceipt | null => { try { return parseReceipt(readFileSync(join(folder, PASS_RECEIPT), 'utf8')) } catch { return null } }
const isDayOld = (file: string): boolean => Date.now() - statSync(file).mtimeMs > HANDOVER_KEPT_MS
// One file for each session would pile up. Its session may write a new one at any moment, so it is moved first and removed
// only when what was moved is the old one.
const isRemoved = (folder: string, name: string): boolean => {
  const file = join(folder, name)
  if (!isDayOld(file)) return false
  const aside = join(folder, 'old')
  renameSync(file, aside)
  if (!isDayOld(aside) && !existsSync(file)) { renameSync(aside, file); return false }
  unlinkSync(aside)
  return !existsSync(file)
}
// Only a pass that went through is done with: one that met another writer or could not save is made again until the hand-over
// is too old, since its session may be gone by then.
const handedOver = (folder: string, receipt: QuestionReceipt | null): HandedOver => {
  const fresh = readdirSync(folder).flatMap(name => {
    try {
      const session = /^in-(.+)\.json$/.exec(name)?.[1]
      if (session === undefined || isRemoved(folder, name) || statSync(join(folder, name)).size > HANDOVER_MAX) return []
      const one = parseHandover(readFileSync(join(folder, name), 'utf8'))
      return one === null || handoverFile(one.session) !== name || Date.now() - one.at > HANDOVER_FRESH_MS ? [] : [one]
    } catch { return [] }
  }).sort((a, b) => a.at - b.at)
  const isServed = ({ session, seq }: QuestionHandover): boolean => receipt?.acks[session]?.seq === seq && receipt.acks[session]?.outcome === 'ok'
  return { handed: fresh.filter(one => !isServed(one)), answered: fresh.flatMap(one => one.answered) }
}

// One run for the whole computer (#417): one `pass` for all that was handed over, then the receipt.
export const runQuestionPass = (path: string, isUrgent: boolean, pass: (over: HandedOver) => HandedPass | 'race' | 'fault'): 'ok' | 'busy' | 'fault' => {
  const folder = questionPassFolder(path)
  try {
    if (!existsSync(path)) return 'fault'
    return withLocalLock(join(folder, PASS_LOCK), () => {
      const old = receiptAt(folder)
      const over = handedOver(folder, old)
      let done = pass(over)
      // Another writer's change landed while this pass ran: a second later it is made again on top of that change.
      for (let again = 0; again < 2 && done === 'race'; again += 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
        done = pass(over)
      }
      const outcome = typeof done === 'string' ? done : 'ok'
      const { covered, acks: made } = typeof done === 'string' ? { covered: { progress: null, ledger: null, answered: null }, acks: [] } : done
      const acks = { ...old?.acks }
      for (const [index, { session, seq }] of over.handed.entries()) {
        delete acks[session]
        acks[session] = { seq, outcome, ...(made[index] ?? { resolve: null, recorded: [] }) }
      }
      // One name for the temporary copy: the lock holder alone writes it, and a run killed here leaves one file, not many.
      const temporary = join(folder, `${PASS_RECEIPT}.tmp`)
      writeFileSync(temporary, receiptJson({ v: 1, at: Date.now(), covered, acks }), { mode: 0o600 })
      patiently(() => renameSync(temporary, join(folder, PASS_RECEIPT)))
      return outcome === 'ok' ? 'ok' : 'fault'
    }, { waitMs: isUrgent ? URGENT_WAIT_MS : 0, reclaimGone: true })
  } catch (error) {
    return error instanceof Error && error.message === 'LOCK_BUSY' ? 'busy' : 'fault'
  }
}
