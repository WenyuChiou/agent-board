import { existsSync, statSync, watch as fsWatch } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

// What the page server reads on an idle poll, kept while a folder watch says nothing changed (#254).
//
// One poll of the page read progress.md, the seen, hidden and question lists, the page state, the
// journal and three folder listings again, about 34 file operations, even when nothing had changed.
// Here a watch on each folder forgets a file when an event names it (every file of the folder on an
// event with no name), so an idle poll reads nothing. What a read gets is the file as it was when the
// last event for it arrived, the same as a read just before that write.
//
// The watch is not trusted alone. Each check() stats the folders and the stamp files (progress.md): a
// stamp that moved forgets every file, so a file added, removed, renamed over another or appended to
// shows on that poll. It also stats one kept file in turn, so a file written in place with no event is
// found within one round of the kept files. A folder replaced or removed is watched again from its new
// identity. A watch can set up fine and never report (WSL's /mnt/c, some network mounts): a stamp that
// moved with no event, and still none DEAF_AFTER_MS later, turns the cache off for a backing-off
// wait (REARM_MIN_MS up to REARM_MAX_MS), so every read goes to the file until check() arms it again
// and takes one fresh read (#2153). A watch error on a folder that is still there does the same; a
// good stretch of REARM_RESET_MS resets the wait. Only a missing file is kept as
// an answer; any other failure (a file another program holds) is read again next time, since no event
// says when it ends.

type Watcher = { on: (event: 'error' | 'close', listener: () => void) => unknown; close: () => void; unref?: () => unknown }
export type WatchFn = (directory: string, listener: (event: string, name: string | Buffer | null) => void) => Watcher

export const DEAF_AFTER_MS = 500
export const REARM_MIN_MS = 2_000
export const REARM_MAX_MS = 5 * 60_000
export const REARM_RESET_MS = 60_000
// The key of what was worked out from a folder's listing: any event in the folder can be a file added
// or removed, so every event forgets it.
const LISTING = '\0listing'

type Kept = { isOk: true; value: unknown } | { isOk: false; error: unknown }
type Folder = { files: Map<string, Map<string, Kept>>; watcher: Watcher | null; identity: string }

const codeOf = (error: unknown): string => (error as { code?: string } | null)?.code ?? 'error'

export type WatchedReads = {
  // Called before each poll's reads: compares the stamps and (re)arms the folder watches.
  check: () => void
  // The answer kept for this file and kind, or `look`'s, which is then kept. A file outside the
  // watched folders, or a cache that is off, always looks.
  get: <T>(file: string, kind: string, look: () => T) => T
  // What was worked out from a watched folder's listing, kept until any event in that folder.
  listing: <T>(directory: string, kind: string, look: () => T) => T
  // Forgets everything: this process wrote a file.
  clear: () => void
  isOn: () => boolean
  close: () => void
}

export const watchedReads = (options: { directories: readonly string[]; files: readonly string[]; watch?: WatchFn; now?: () => number }): WatchedReads => {
  const watch = options.watch ?? ((directory, listener) => fsWatch(directory, listener))
  const now = options.now ?? Date.now
  const folders = new Map<string, Folder>(options.directories.map(directory => [resolve(directory), { files: new Map(), watcher: null, identity: '' }]))
  let isClosed = false
  let isOff = false
  let rearmDelay = REARM_MIN_MS
  let rearmAt = 0
  let armedAt: number | null = null
  // The kept files' stamps as the turn last saw them, and where the turn is.
  const turnStamps = new Map<string, string>()
  let turn = 0
  let events = 0
  let eventsAtCheck = 0
  let lastStamp: string | null = null
  // A stamp that moved while no event came, and the events seen by then.
  let suspect: { at: number; events: number } | null = null

  const clear = (): void => {
    for (const folder of folders.values()) folder.files.clear()
    turnStamps.clear()
  }
  const disarm = (folder: Folder): void => {
    const previous = folder.watcher
    folder.watcher = null
    folder.identity = ''
    folder.files.clear()
    try { previous?.close() } catch {}
  }
  const stopAll = (): void => {
    isOff = true
    armedAt = null
    suspect = null
    lastStamp = null
    turnStamps.clear()
    for (const folder of folders.values()) disarm(folder)
  }
  // A transient failure disables kept reads until the backing-off rearmAt window elapses (#2153).
  const fail = (at: number): void => {
    if (isClosed) return
    const healthyUntil = suspect?.at ?? at
    if (armedAt !== null && healthyUntil - armedAt >= REARM_RESET_MS) rearmDelay = REARM_MIN_MS
    stopAll()
    rearmAt = at + rearmDelay
    rearmDelay = Math.min(rearmDelay * 2, REARM_MAX_MS)
  }
  const arm = (directory: string, folder: Folder, identity: string, at: number): void => {
    let current: Watcher
    try {
      current = watch(directory, (_event, name) => {
        if (folder.watcher !== current) return
        events += 1
        // Windows can keep reporting a removed folder until its own watcher is closed (#2675). A name that is
        // not one of the kept files is the only event that looks; the next check() watches the folder again.
        if ((name === null || name === undefined || !folder.files.has(String(name))) && !existsSync(directory)) {
          disarm(folder)
          return
        }
        if (name === null || name === undefined) {
          folder.files.clear()
          for (const file of [...turnStamps.keys()]) if (dirname(file) === directory) turnStamps.delete(file)
          return
        }
        folder.files.delete(String(name))
        folder.files.delete(LISTING)
        turnStamps.delete(resolve(directory, String(name)))
      })
    } catch (error) {
      // A folder removed between its stat and its watch is armed again on a later check.
      if (codeOf(error) !== 'ENOENT') fail(at)
      return
    }
    folder.watcher = current
    folder.identity = identity
    // A watch that ends while its folder is still there cannot be told from a deaf one.
    const ended = (): void => {
      if (folder.watcher !== current) return
      let isThere = true
      try { statSync(directory) } catch { isThere = false }
      if (isThere) fail(now())
      else disarm(folder)
    }
    current.on('error', ended)
    current.on('close', ended)
    current.unref?.()
  }
  const stampOf = (file: string): { identity: string; stamp: string } => {
    try {
      const entry = statSync(file, { bigint: true })
      const identity = `${entry.dev}:${entry.ino}`
      return { identity, stamp: `${identity}:${entry.mtimeNs}:${entry.ctimeNs}:${entry.size}` }
    } catch (error) {
      return { identity: '', stamp: codeOf(error) }
    }
  }
  const folderOf = (directory: string): Folder | undefined => {
    const folder = folders.get(resolve(directory))
    return isOff || folder?.watcher === null ? undefined : folder
  }
  // `file` is the kept file's full path, or null for a folder listing.
  const kept = <T>(folder: Folder | undefined, name: string, file: string | null, kind: string, look: () => T): T => {
    if (folder === undefined) return look()
    const found = folder.files.get(name)?.get(kind)
    if (found !== undefined) {
      if (found.isOk) return found.value as T
      throw found.error
    }
    // The turn's baseline is stamped before the read, so a write after it moves the stamp on the
    // file's next turn, even when no event ever comes (Codex P2).
    const before = file === null ? undefined : stampOf(file).stamp
    const keep = (one: Kept): void => {
      let kinds = folder.files.get(name)
      if (kinds === undefined) { kinds = new Map(); folder.files.set(name, kinds) }
      kinds.set(kind, one)
      if (file !== null && before !== undefined && !turnStamps.has(file)) turnStamps.set(file, before)
    }
    try {
      const value = look()
      keep({ isOk: true, value })
      return value
    } catch (error) {
      if (codeOf(error) === 'ENOENT') keep({ isOk: false, error })
      throw error
    }
  }
  return {
    check: () => {
      if (isClosed) return
      const at = now()
      if (isOff) {
        if (at < rearmAt) return
        // Re-arming starts clean so the first poll takes one fresh read before keeping anything again (#2153).
        isOff = false
        suspect = null
        lastStamp = null
        clear()
      }
      const stamps: string[] = []
      for (const [directory, folder] of folders) {
        const found = stampOf(directory)
        stamps.push(found.stamp)
        // A folder replaced or removed since it was armed: its watch sees the old one, if any.
        if (folder.watcher !== null && folder.identity !== found.identity) disarm(folder)
        if (folder.watcher === null && found.identity !== '') {
          // What was kept before the watch was set up was never covered by it.
          folder.files.clear()
          arm(directory, folder, found.identity, at)
          if (isOff) return
        }
      }
      if (armedAt === null && [...folders.values()].some(folder => folder.watcher !== null)) armedAt = at
      for (const file of options.files) stamps.push(stampOf(file).stamp)
      const stamp = stamps.join('|')
      let isMoved = lastStamp !== null && stamp !== lastStamp
      // One kept file in turn: a write in place that no event reported moves its stamp.
      const keptFiles = [...folders].flatMap(([directory, folder]) => [...folder.files.keys()].filter(name => name !== LISTING).map(name => resolve(directory, name))).sort()
      if (keptFiles.length > 0) {
        const file = keptFiles[turn % keptFiles.length]!
        turn += 1
        const found = stampOf(file).stamp
        const before = turnStamps.get(file)
        if (before !== undefined && before !== found) isMoved = true
        turnStamps.set(file, found)
      }
      if (isMoved) {
        clear()
        if (events === eventsAtCheck && suspect === null) suspect = { at, events }
      }
      if (suspect !== null) {
        if (events > suspect.events) suspect = null
        else if (at - suspect.at >= DEAF_AFTER_MS) {
          fail(at)
          return
        }
      }
      if (armedAt !== null && suspect === null && at - armedAt >= REARM_RESET_MS) rearmDelay = REARM_MIN_MS
      lastStamp = stamp
      eventsAtCheck = events
    },
    get: (file, kind, look) => kept(folderOf(dirname(file)), basename(file), resolve(file), kind, look),
    listing: (directory, kind, look) => kept(folderOf(directory), LISTING, null, kind, look),
    clear,
    isOn: () => !isOff && [...folders.values()].some(folder => folder.watcher !== null),
    close: () => {
      isClosed = true
      stopAll()
    },
  }
}
