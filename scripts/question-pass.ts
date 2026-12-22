import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handoverFile, HANDOVER_MAX, parseHandover, parseReceipt, PASS_LOCK, PASS_RECEIPT, questionPassFolder, receiptJson, type QuestionAck, type QuestionHandover, type QuestionReceipt } from '../hooks/question-handover'
import { withLocalLock } from './local-lock'
import { patiently } from './message-store-claim'

// An answer a session saw counts for about as long as the pane itself keeps one.
const HANDOVER_FRESH_MS = 15 * 60 * 1000
const HANDOVER_KEPT_MS = 24 * 60 * 60 * 1000
const URGENT_WAIT_MS = 5000

export type HandedPass = Pick<QuestionAck, 'resolve' | 'recorded'> & Pick<QuestionReceipt, 'covered'>

const receiptAt = (folder: string): QuestionReceipt | null => {
  try { return parseReceipt(readFileSync(join(folder, PASS_RECEIPT), 'utf8')) } catch { return null }
}
// What sessions left since the receipt, oldest first. Only a pass that went through is done with: one that met another
// writer or could not save is made again until the hand-over is too old, since its session may be gone by then.
const handedOver = (folder: string, receipt: QuestionReceipt | null): QuestionHandover[] => readdirSync(folder).filter(name => name.startsWith('in-')).flatMap(name => {
  try {
    const file = join(folder, name)
    const { size, mtimeMs } = statSync(file)
    // One file for each session would pile up. A session that writes again just now sees no answer to it, and hands over anew.
    if (Date.now() - mtimeMs > HANDOVER_KEPT_MS) { unlinkSync(file); return [] }
    const handed = size > HANDOVER_MAX ? null : parseHandover(readFileSync(file, 'utf8'))
    if (handed === null || handoverFile(handed.session) !== name || Date.now() - handed.at > HANDOVER_FRESH_MS) return []
    const ack = receipt?.acks[handed.session]
    return ack?.seq === handed.seq && ack.outcome === 'ok' ? [] : [handed]
  } catch { return [] }
}).sort((a, b) => a.at - b.at)

// One run for the whole computer (#417): `pass` once for each session that handed something over, or once with no session's
// data, then the receipt. A hand-over of the last day is never removed: its session may be writing the next one at that moment.
export const runQuestionPass = (path: string, isUrgent: boolean, pass: (handed: QuestionHandover | null) => HandedPass | 'race' | 'fault'): 'ok' | 'busy' | 'fault' => {
  const folder = questionPassFolder(path)
  try {
    if (!existsSync(path)) return 'fault'
    return withLocalLock(join(folder, PASS_LOCK), () => {
      const old = receiptAt(folder)
      const receipt: QuestionReceipt = { v: 1, at: 0, covered: { progress: null, ledger: null, answered: null }, acks: { ...old?.acks } }
      const handed = handedOver(folder, old)
      let isWhole = true
      for (const one of handed.length === 0 ? [null] : handed) {
        let done = pass(one)
        // Another writer's change landed while this pass ran: a second later it is made again on top of that change.
        for (let again = 0; again < 2 && done === 'race'; again += 1) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
          done = pass(one)
        }
        const { covered, ...ack } = typeof done === 'string' ? { covered: { progress: null, ledger: null, answered: null }, resolve: null, recorded: [] } : done
        const outcome = typeof done === 'string' ? done : 'ok'
        isWhole &&= outcome === 'ok'
        receipt.covered = covered
        if (one === null) continue
        delete receipt.acks[one.session]
        receipt.acks[one.session] = { seq: one.seq, outcome, ...ack }
      }
      // One name for the temporary copy: the lock holder alone writes it, and a run killed here leaves one file, not many.
      const temporary = join(folder, `${PASS_RECEIPT}.tmp`)
      writeFileSync(temporary, receiptJson({ ...receipt, at: Date.now() }), { mode: 0o600 })
      patiently(() => renameSync(temporary, join(folder, PASS_RECEIPT)))
      return isWhole ? 'ok' : 'fault'
    }, { waitMs: isUrgent ? URGENT_WAIT_MS : 0, reclaimGone: true })
  } catch (error) {
    return error instanceof Error && error.message === 'LOCK_BUSY' ? 'busy' : 'fault'
  }
}
