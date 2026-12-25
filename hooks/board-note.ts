import type { ProgressStep, ProgressTask } from '../types'
import type { Strings } from './i18n'
import { STRINGS } from './strings'

// A block's step with the note the board itself wrote after it (answered, handed over) in the language
// of the reader: the file holds it in the language of the session that wrote the block (#1580).
export const ownNoteWords = (task: ProgressTask, { text, status }: ProgressStep, s: Strings): string => {
  if (task.auto === null) return text
  // Only on the marks the writer puts them on: an answered step is open again, a handed-over one is cancelled.
  const isOpen = status === 'todo' || status === 'doing' || status === 'blocked'
  for (const wrote of Object.values(STRINGS)) {
    const answered = ` — ${wrote.answeredNote}`
    if (isOpen && text.endsWith(answered)) return `${text.slice(0, -answered.length)} — ${s.answeredNote}`
    const handed = ` — ${wrote.transferredTo('')}`
    const at = status === 'cancelled' ? text.lastIndexOf(handed) : -1
    if (at > 0) return `${text.slice(0, at)} — ${s.transferredTo(text.slice(at + handed.length))}`
  }

  return text
}
