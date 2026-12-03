import { statSync } from 'node:fs'
import { parseProgress } from '../hooks/parse'
import { foldRuns } from '../hooks/runs'
import { CODEX_APP_ORIGINATOR } from './codex-app-receiver'
import type { CodexAppSession } from './codex-app-receiver'
import { findSessionFile, readSessionFolder, readSessionMeta } from './codex-history'

// The Codex sessions the background-resume receivers may reach, read from the board's file and the sessions' own history:
// - app (#557): the desktop app's conversations the board has not read as ended, by the `originator` of their history file.
// - cli (#2037): the terminal sessions (`codex-tui`, never any other origin), and with `withEnded` the ended ones too, when the
//   daemon's unload ended them (`endedby=daemon`): of those that can be resumed, the ENDED_LIMIT most recently updated. Whether
//   the history file is still under `sessions` is looked at every time: Codex's archive moves it and its delete removes it, so
//   what was read of the file before never decides that. An ended row marked done on the board is not resumed.
// A conversation's origin and folder (the row's own, else the record's `cwd`; nothing else of the file) are kept once known. One
// whose file is not found or not readable is looked up again a minute later.
export const CODEX_TUI_ORIGINATOR = 'codex-tui'
export const ENDED_LIMIT = 20
const LOOKUP_AGAIN_MS = 60_000
type Found = { file: string | null; originator: string | undefined; isRead: boolean; dir: string | null; at: number }

const isFile = (path: string): boolean => { try { return statSync(path).isFile() } catch { return false } }

export const createCodexSessions = ({ home, read, now = () => Date.now() }: { home: string; read: () => string; now?: () => number }) => {
  const threads = new Map<string, Found>()
  const lookUp = (id: string, at: number): Found => {
    const file = findSessionFile(home, id)
    const meta = file === null ? null : readSessionMeta(file, id)
    // A file read whole settles the answer for good (at -1); a missing or unreadable one is asked again later.
    const found = { file, originator: meta?.originator, isRead: meta !== null, dir: file !== null && meta !== null ? readSessionFolder(file, id) : null, at: meta === null ? at : -1 }
    threads.set(id, found)
    return found
  }
  const threadOf = (id: string, at: number): Found => {
    const known = threads.get(id)
    return known !== undefined && (known.at < 0 || at - known.at < LOOKUP_AGAIN_MS) ? known : lookUp(id, at)
  }
  // The same, with the file's place looked at now.
  const presentThread = (id: string, at: number): Found => {
    const known = threadOf(id, at)
    return known.file !== null && !isFile(known.file) ? lookUp(id, at) : known
  }
  const sessionOf = (id: string, rowDir: string | null, found: Found, originator: string): CodexAppSession[] => {
    const dir = rowDir ?? found.dir
    return found.isRead && found.originator === originator && dir ? [{ id, dir }] : []
  }
  const rowsOf = (projects: ReturnType<typeof parseProgress>) => projects.flatMap(project => project.tasks.flatMap(({ auto }) => auto?.agent === 'codex' ? [{ auto, id: auto.resume ?? auto.session }] : []))
  const rows = () => rowsOf(parseProgress(read()))
  // Of two blocks of one session only the one the card shows counts (hooks/runs.ts foldRuns, as the view folds them), so a
  // newer ordinary end is never passed over for an older daemon's end.
  const shownRows = (at: number) => rowsOf(foldRuns(parseProgress(read()), { now: at }).projects)
  return {
    app: (): CodexAppSession[] => {
      const at = now()
      return rows().flatMap(({ auto, id }) => auto.state === 'ended' ? [] : sessionOf(id, auto.dir, threadOf(id, at), CODEX_APP_ORIGINATOR))
    },
    cli: (withEnded: boolean): CodexAppSession[] => {
      const at = now(), all = shownRows(at)
      const cliOf = ({ auto, id }: ReturnType<typeof rows>[number]): CodexAppSession[] => sessionOf(id, auto.dir, presentThread(id, at), CODEX_TUI_ORIGINATOR)
      const open = all.filter(({ auto }) => auto.state !== 'ended' && !(auto.state === 'done' && auto.isDaemonEnd === true)).flatMap(cliOf)
      const ended: CodexAppSession[] = []
      for (const one of withEnded ? all.filter(({ auto }) => auto.state === 'ended' && auto.isDaemonEnd === true).sort((a, b) => b.auto.updated - a.auto.updated) : []) {
        if (ended.length >= ENDED_LIMIT) break
        ended.push(...cliOf(one))
      }
      return [...open, ...ended]
    },
  }
}
