// The queue of hook events that could not be applied in time (`pending/` in the data folder), as both writers keep it:
// the hook worker (`hooks/hook-safety.ts`) and the board script (`scripts/codex-local.ts`). One policy, so the two cannot
// disagree about when it is full (#2622).
//
// A board's queue takes events while the writer counts fewer than PENDING_LIMIT of that board's entries, whatever other boards share
// the data folder. A writer counts once, before it saves, and a saved event is never taken back by a writer. Writers hold no lock,
// so hooks that check at the same moment can each get in: the count can pass the limit by at most the number of hooks saving at
// once, minus one. A refusal happens only when the writer counted the limit or more; it is logged as REPORTER_QUEUE_FULL. The board and
// `doctor` show a queue from its count alone (PENDING_WARN and up is filling; PENDING_LIMIT and up is full, and an event that comes in is dropped).
export const PENDING_LIMIT = 300
export const PENDING_WARN = 240

// The function below names nothing outside itself: the hook worker is generated source that embeds
// its text (`${fn}`), so it must stay a plain function with no import, constant or helper of this file.

// The names of the events this board has queued, in name order. A folder with fewer than `limit` names holds fewer than that for any
// board, so only a fuller one is read; each entry is counted only when it is read and names this board's progress file, so one that
// vanished, cannot be read at that moment (ENOENT, EPERM, EBUSY) or names no board takes no place. `isWindows` makes the board's path
// compare without its letter case.
export const queuedNames = (fs: any, path: any, directory: string, progress: string, isWindows: boolean, limit: number): string[] => {
  let names: string[]
  try { names = fs.readdirSync(directory).filter((name: string) => name.endsWith('.json')) } catch { return [] }
  names.sort()
  if (names.length < limit) return names
  const key = (text: string): string => isWindows ? path.resolve(text).toLowerCase() : path.resolve(text)
  const board = key(progress)
  const kept: string[] = []
  for (const name of names) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
      const at = Array.isArray(entry.argv) ? entry.argv.indexOf('--progress-file') : -1
      const named = entry.kind === 'raw' && at >= 0 ? entry.argv[at + 1] : entry.progress
      if (typeof named === 'string' && key(named) === board) kept.push(name)
    } catch {}
  }
  return kept
}

// The events this board still has queued: whose each is and when its hook started. For Settings and doctor (#2684); no hook runs this.
export type QueuedReport = { agent: string; at: number }
export const queuedReports = (fs: any, path: any, directory: string, progress: string, isWindows: boolean): QueuedReport[] =>
  queuedNames(fs, path, directory, progress, isWindows, 0).flatMap(name => {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
      const agent = entry.kind === 'raw' ? entry.argv[entry.argv.indexOf('--agent') + 1] : entry.agent
      const at = Number(name.slice(0, 15))
      return typeof agent === 'string' && at > 0 ? [{ agent, at }] : []
    } catch { return [] }
  })
