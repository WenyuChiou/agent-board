import type { ProgressMirrorTask } from '../types'

// `推薦信 — 等教授回覆` is the step 推薦信 with the note 等教授回覆. One split for every
// reader of a folded step line: the pane, the question ledger and the guessed-choice
// binding all see the same subject and note, so a binding stamped from one matches the
// words another renders (#1500).
export const splitStepText = (text: string): { text: string; note: string } => {
  const at = text.indexOf(' — ')
  return at < 0 ? { text, note: '' } : { text: text.slice(0, at).trim(), note: text.slice(at + 3).trim() }
}

// Explicit producer asks advance only this task. Heartbeats, list reloads and unrelated
// metadata keep its revision; decimal strings do not wrap a numeric counter.
export const renewQuestion = (task: ProgressMirrorTask, floor = '0'): ProgressMirrorTask => ({
  ...task,
  questionRevision: ([task.questionRevision ?? '0', floor].filter(value => /^\d+$/.test(value)).reduce((latest, value) => BigInt(value) > latest ? BigInt(value) : latest, 0n) + 1n).toString(),
})

// Every line the mod writes into a block. A comment opening in a title or step (the model's
// summing up, a first request) would hide every line up to the next `-->`, the next block's
// markers with them, so it is left out; an arrow that would close one is written `->`.
export const plain = (text: string): string => text.replace(/<!--/g, ' ').replace(/--+>/g, '->').replace(/\s+/g, ' ').trim()
export const oneLine = (text: string): string => plain(text).replace(/^#+\s*/, '').trim()

// One rule for every agent (#922): a title or step longer than 120 code points is written as
// its first 119 plus `…`. Counting code points, not UTF-16 units, so CJK and emoji count once.
export const cutLine = (text: string): { text: string; isCut: boolean } => {
  const chars = [...text]
  return chars.length > 120 ? { text: `${chars.slice(0, 119).join('')}…`, isCut: true } : { text, isCut: false }
}

// A step and its note as one line of a block, not cut yet.
export const stepLine = (subject: string, note: string): string => `${oneLine(subject)}${note === '' ? '' : ` — ${oneLine(note)}`}`

// A question the person answered finishes in the words it asked in. A finished step shows no
// note, and the question ledger knows a question by the words its step showed (questions.ts),
// so dropping the note would leave its record unresolved and the question listed as waiting.
// The native reporters' `[?]` → `[x]` keeps the words the same way. The note is folded in as
// `stepWords` (blocks.ts) showed it while the step waited: a blocked note wins over `why`.
export const answeredStep = (task: ProgressMirrorTask): ProgressMirrorTask => {
  const isBlocked = task.blocked !== null && task.blocked !== ''
  const why = task.why ?? ''
  return { ...task, subject: isBlocked || why === '' ? task.subject : `${task.subject} — ${oneLine(why)}`, status: 'completed', waiting: null, why: null }
}
