import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handoverFile, HANDOVER_MAX, parseHandover, parseReceipt, PASS_LOCK, PASS_RECEIPT, questionPassFolder, RECEIPT_SESSIONS, receiptJson, type QuestionAck, type QuestionHandover, type QuestionReceipt } from '../hooks/question-handover'
import type { QuestionAnswerEvidence } from '../hooks/questions'
import { withLocalLock } from './local-lock'
import { patiently } from './message-store-claim'

// An answer a session saw counts for about as long as the pane itself keeps one.
const HANDOVER_FRESH_MS = 15 * 60 * 1000
const URGENT_WAIT_MS = 5000

// `answered` is what every session saw in the last minutes, those served before too: the question an answer belongs to may
// reach the board later than the answer.
export type HandedOver = { handed: QuestionHandover[]; answered: QuestionAnswerEvidence[] }
export type HandedPass = Pick<QuestionReceipt, 'covered'> & { resolves: QuestionAck['resolve'][] }

const receiptAt = (folder: string): QuestionReceipt | null => { try { return parseReceipt(readFileSync(join(folder, PASS_RECEIPT), 'utf8')) } catch { return null } }
// Only a hand-over whose pass went through is done with: any other is taken again until it is too old, since its session may be
// gone by then. One that the receipt no longer names is taken again too, and that changes nothing: a press or an answer acts
// only on a question that is still open.
const handedOver = (folder: string, receipt: QuestionReceipt | null): HandedOver => {
  const fresh = readdirSync(folder).flatMap(name => {
    try {
      if (!/^in-.+\.json$/.test(name) || statSync(join(folder, name)).size > HANDOVER_MAX) return []
      const one = parseHandover(readFileSync(join(folder, name), 'utf8'))
      return one === null || handoverFile(one.session) !== name || Date.now() - one.at > HANDOVER_FRESH_MS ? [] : [one]
    } catch { return [] }
  }).sort((a, b) => a.at - b.at)
  const isServed = ({ session, seq }: QuestionHandover): boolean => (receipt?.acks ?? []).some(ack => ack.session === session && ack.seq === seq && ack.outcome === 'ok')
  return { handed: fresh.filter(one => !isServed(one)).slice(0, RECEIPT_SESSIONS), answered: fresh.flatMap(one => one.answered) }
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
      const outcome: QuestionAck['outcome'] = typeof done === 'string' ? done : 'ok'
      const { covered, resolves } = typeof done === 'string' ? { covered: { progress: null, ledger: null, answered: null }, resolves: [] } : done
      const others = (old?.acks ?? []).filter(ack => !over.handed.some(one => one.session === ack.session))
      const acks = [...others, ...over.handed.map(({ session, seq }, index) => ({ session, seq, outcome, resolve: resolves[index] ?? null }))]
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
