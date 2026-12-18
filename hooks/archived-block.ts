import type { ProgressMirror } from '../types'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { renderAutoBlock } from './blocks'
import { withoutStamp } from './done-stamp'
import { readable } from './parse'

// A finished task that the board archived while its session was still open stays archived (#2548). The session goes on
// writing its block: after a turn, after a model call that names the task, after a check on the pull request. When what
// it would write is the very block an archive file already holds, only its updated time is new, so the write is not made.
// A block that differs in any line (a new step, a step no longer done, another state) is written as before.

// The lines of the block between its markers, as an archive entry keeps them. The board may put a hidden date on a finished
// step when it archives (#922); the lines are compared without it.
const plain = (line: string): string => withoutStamp(line.trimEnd())

export const blockBody = (mirror: ProgressMirror, s: Strings = ZH_TW): string[] => renderAutoBlock(mirror, s).slice(1, -1).map(plain)

// Whether `past`, one part of an archive month, holds an entry whose lines under its `## project · day` heading are `body`.
// A match is the whole entry, never the beginning of a longer one: the title line and every step line must be the same.
export const holdsArchivedBody = (past: string, body: readonly string[]): boolean => {
  const lines = past.replace(/\r\n/g, '\n').split('\n')
  const starts = readable(lines).flatMap((line, index) => line !== null && /^##\s/.test(line) ? [index] : [])
  return starts.some((start, index) => {
    // The same shape the board writes an entry in: `## <project> · <day>`.
    if (!/ · \d{4}-\d{2}-\d{2}$/.test((lines[start] ?? '').trimEnd())) return false
    const entry = lines.slice(start + 1, starts[index + 1] ?? lines.length).map(plain)
    while (entry.length > 0 && entry[entry.length - 1] === '') entry.pop()
    return entry.length === body.length && entry.every((line, at) => line === body[at])
  })
}
