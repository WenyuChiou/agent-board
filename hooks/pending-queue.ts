// The queue of hook events that could not be applied in time (`pending/` in the data folder), as both writers keep it:
// the hook worker (`hooks/hook-safety.ts`) and the board script (`scripts/codex-local.ts`). One policy, so the two cannot
// disagree about when it is full (#2622).
//
// A board has room for PENDING_LIMIT events, whatever other boards share the data folder. A writer saves its event and then
// counts: one that finds more than the limit takes its own event back out, so concurrent writers never leave more than
// the limit, where a count before the write let each of them pass. A refusal is logged as REPORTER_QUEUE_FULL and leaves a mark (fullMarkName); the board and
// `doctor` show a queue from its count (PENDING_WARN and up is filling, PENDING_LIMIT is full).
export const PENDING_LIMIT = 300
export const PENDING_WARN = 240
// The most of a reply's closing words a queued event keeps.
export const CLOSING_MAX = 1500

// The functions below name nothing outside themselves: the hook worker is generated source that embeds
// their text (`${fn}`), so each must stay a plain function with no import, constant or helper of this file.

// How many events this board has queued. A folder with fewer than the limit holds fewer than that for any board, so only a
// fuller one is read, to count the entries that name this board's progress file (an entry that cannot be read counts, as
// the safe side). `isWindows` makes the board's path compare without its letter case.
export const queuedCount = (fs: any, path: any, directory: string, progress: string, isWindows: boolean, limit: number): number => {
  let names: string[]
  try { names = fs.readdirSync(directory).filter((name: string) => name.endsWith('.json')) } catch { return 0 }
  if (names.length < limit) return names.length
  const key = (text: string): string => isWindows ? path.resolve(text).toLowerCase() : path.resolve(text)
  const board = key(progress)
  let count = 0
  for (const name of names) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
      const at = Array.isArray(entry.argv) ? entry.argv.indexOf('--progress-file') : -1
      const named = entry.kind === 'raw' && at >= 0 ? entry.argv[at + 1] : entry.progress
      if (typeof named !== 'string' || key(named) === board) count += 1
    } catch { count += 1 }
  }
  return count
}

// After a writer has saved `file`, with `count` the board's queue counted then: 'full' when that is more than the limit (the
// file is removed again), else 'ok'.
export const settleQueued = (fs: any, file: string, count: number, limit: number): 'ok' | 'full' => {
  if (count <= limit) return 'ok'
  try { fs.unlinkSync(file) } catch {}
  return 'full'
}

// The name, in the data folder, of the mark a writer leaves when this board's queue refused an event. The board shows the
// reason (events were dropped) while the mark is there and the queue is still full; replay takes it away once there is room.
export const fullMarkName = (path: any, progress: string, isWindows: boolean): string => {
  const text = isWindows ? path.resolve(progress).toLowerCase() : path.resolve(progress)
  let a = 0x811c9dc5, b = 5381
  for (let index = 0; index < text.length; index++) {
    a = Math.imul(a ^ text.charCodeAt(index), 16777619) >>> 0
    b = (Math.imul(b, 33) + text.charCodeAt(index)) >>> 0
  }
  return `queue-full-${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}.mark`
}

// The words of a reply that its closing question is read from, and no more: the last line when it holds a question mark, or,
// when the reply ends on a list of choices, that list, the question line above it and the line before that. Code blocks are
// left out as the question reader leaves them. Undefined when those words hold no question mark, so a reply that asks nothing
// keeps nothing. The replay reads the question from these words with the code a direct event is read with, and gets the same
// one; a reply that is a JSON record is kept whole when it is short enough, since its question is in one of its fields.
export const closingWords = (message: unknown, limit: number): string | undefined => {
  if (typeof message !== 'string') return undefined
  if (/^\s*[{[]/.test(message)) return message.length <= limit && /[?？]/.test(message) ? message : undefined
  const lines = message.replace(/```[\s\S]*?```/g, '\n\n').split(/\r?\n/)
  const blank = (line: number): boolean => (lines[line] ?? '').trim() === ''
  let last = lines.length - 1
  while (last >= 0 && blank(last)) last -= 1
  if (last < 0) return undefined
  let first = last
  if (!/[?？]/.test(lines[last] ?? '')) {
    while (first >= 0 && (blank(first) || /^ {0,3}(?:(?:[-*+•]|\d+[.)]|[A-Za-z][.)])\s+|\d+、\s*)/.test(lines[first] ?? ''))) first -= 1
    if (first < 0 || !/[?？]/.test(lines[first] ?? '')) return undefined
    let lead = first - 1
    while (lead >= 0 && blank(lead)) lead -= 1
    if (lead >= 0) first = lead
  }
  const words = lines.slice(first, last + 1).join('\n')
  return words.length > limit ? words.slice(-limit) : words
}
