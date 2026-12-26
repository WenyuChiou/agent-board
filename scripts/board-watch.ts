// The page server's file watch (#359): it wakes the page's open board request when progress.md or the
// inbox folder changes, so a hook event reaches the page without a timed poll.
//
// The folder that holds progress.md is watched, not the file: a writer that replaces the file (a temporary
// file renamed over it) would leave a watch on the old file deaf. Only names that start with progress.md's
// stem count there (progress.md, its companion files, the inbox folder appearing). The inbox folder gets a
// watch of its own once it exists. On Windows fs.watch can report no file name: that counts as a change.
//
// A watch that cannot be set up, or that stops with an error (its folder removed, the system out of
// watches), is closed and isWatching() turns false while the server checks on a timer instead;
// it is armed again after a backing-off wait (WATCH_REARM_MIN_MS up to WATCH_REARM_MAX_MS) and
// calls onRearm so the server takes a fresh read (#2153).
// A watch can also set up fine and never report (WSL's /mnt/c, some network mounts): probe() stats the two paths,
// and a change it sees with no event for it, still none WATCH_DEAF_MS later, counts as the watch stopping.
import { statSync, watch as fsWatch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { basename, dirname, extname } from 'node:path'

export type WatchFn = (path: string, listener: (event: string, name: string | Buffer | null) => void) => FSWatcher

export type BoardWatch = { isWatching: () => boolean; probe: () => void; close: () => void }

export const WATCH_DEAF_MS = 500
export const WATCH_REARM_MIN_MS = 2_000
export const WATCH_REARM_MAX_MS = 5 * 60_000
export const WATCH_REARM_RESET_MS = 60_000

// Which folder is at a path, or null when none is. Windows goes on reporting a removed folder until its watcher is closed
// (#2675), also when a new folder has taken its place, so an open watch compares this with the folder it was opened on (#2694).
export const folderAt = (path: string): string | null => {
  try {
    const entry = statSync(path, { bigint: true })
    return `${entry.dev}:${entry.ino}`
  } catch { return null }
}

export const watchBoard = ({
  progress,
  inbox,
  onChange,
  onFail,
  onRearm,
  isOwn,
  watch = fsWatch,
  now: clockNow = Date.now,
  deafMs = WATCH_DEAF_MS,
  rearmMinMs = WATCH_REARM_MIN_MS,
  rearmMaxMs = WATCH_REARM_MAX_MS,
  rearmResetMs = WATCH_REARM_RESET_MS,
}: {
  progress: string
  inbox: string
  onChange: () => void
  // Called once, when the watch stops working; the caller falls back to its timer.
  onFail: () => void
  // Called when a failed watch is armed again so the caller takes a fresh read (#2153).
  onRearm?: () => void
  isOwn?: (name: string) => boolean
  watch?: WatchFn
  now?: () => number
  deafMs?: number
  rearmMinMs?: number
  rearmMaxMs?: number
  rearmResetMs?: number
}): BoardWatch => {
  const folder = dirname(progress)
  const stem = basename(progress, extname(progress))
  const progressName = basename(progress)
  const inboxName = basename(inbox)
  const watchers: FSWatcher[] = []
  let inboxWatcher: FSWatcher | null = null
  let isFailed = false
  let isClosed = false
  let deafTimer: ReturnType<typeof setTimeout> | null = null
  let rearmTimer: ReturnType<typeof setTimeout> | null = null
  let armedAt: number | null = null
  let suspectAt: number | null = null
  let rearmDelay = rearmMinMs
  // Events seen, and the stamp of the two paths with the event count when it was taken.
  let events = 0
  const stampOf = (path: string): string => {
    try {
      const entry = statSync(path)
      return `${entry.mtimeMs}:${entry.size}:${entry.ino}`
    } catch (error) { return (error as NodeJS.ErrnoException).code ?? 'error' }
  }
  const stamp = (): string => `${stampOf(progress)}|${stampOf(inbox)}`
  let lastStamp = stamp()
  let eventsAtStamp = 0
  const clearDeaf = (): void => {
    if (deafTimer !== null) clearTimeout(deafTimer)
    deafTimer = null
    suspectAt = null
  }
  const clearTimers = (): void => {
    clearDeaf()
    if (rearmTimer !== null) clearTimeout(rearmTimer)
    rearmTimer = null
  }
  const closeAll = (): void => {
    for (const one of watchers.splice(0)) { try { one.close() } catch {} }
    inboxWatcher = null
  }
  // `onGone` runs when an event comes and the watched folder is no longer the one at its path.
  const open = (path: string, listener: (name: string | null) => void, onGone: () => void): FSWatcher => {
    // Read before the watch opens: a folder replaced in between is then seen at the next event.
    const watched = folderAt(path)
    const one = watch(path, (_event, name) => {
      const now = folderAt(path)
      if (now === null || now !== watched) {
        onGone()
        return
      }
      events += 1
      clearDeaf()
      listener(name === null || name === undefined ? null : String(name))
    })
    one.on('error', () => fail())
    watchers.push(one)
    return one
  }
  // The inbox folder may not exist yet: its first file makes it, and the folder watch then arms it.
  const armInbox = (): boolean => {
    if (inboxWatcher !== null || isFailed || isClosed) return true
    try {
      const opened: FSWatcher = open(inbox, () => onChange(), () => {
        try { opened.close() } catch {}
        const index = watchers.indexOf(opened)
        if (index >= 0) watchers.splice(index, 1)
        if (inboxWatcher === opened) inboxWatcher = null
        // An inbox that is gone is watched again by the next event of the home folder, once it is back. One that is back
        // already is watched now: the home folder may have told of it before.
        if (folderAt(inbox) === null) return
        onInboxError()
        onChange()
      })
      inboxWatcher = opened
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }
  const onInboxError = (): void => {
    if (!armInbox()) fail()
  }
  const armAll = (): boolean => {
    try {
      open(folder, name => {
        // The inbox folder keeps its own name whatever progress.md is called (a custom --progress-file).
        if (name !== null && !name.startsWith(stem) && name !== inboxName) return
        if (name !== null && name !== progressName && name !== inboxName) {
          // A temporary or lock file changes nothing a page shows: the rename that puts a copy in place names the
          // real file. A companion file the server just wrote for its own read is not news either (#2067); the
          // same name changed by another writer still is, so it is told apart by its stamp, not by its name.
          if (/\.board-tmp$|\.tmp$|\.tmp-.+-\d+$|\.last-good$|\.agent-board-lock/.test(name) || isOwn?.(name)) return
        }
        if (name === null || name === inboxName) onInboxError()
        onChange()
      }, fail)
      if (!armInbox()) {
        closeAll()
        return false
      }
      return true
    } catch {
      closeAll()
      return false
    }
  }
  const scheduleRearm = (): void => {
    if (isClosed) return
    if (rearmTimer !== null) clearTimeout(rearmTimer)
    const waitMs = rearmDelay
    rearmDelay = Math.min(rearmDelay * 2, rearmMaxMs)
    rearmTimer = setTimeout(() => {
      rearmTimer = null
      rearm()
    }, waitMs)
    rearmTimer.unref?.()
  }
  const fail = (): void => {
    if (isFailed || isClosed) return
    const at = clockNow()
    const healthyUntil = suspectAt ?? at
    if (armedAt !== null && healthyUntil - armedAt >= rearmResetMs) rearmDelay = rearmMinMs
    clearDeaf()
    isFailed = true
    armedAt = null
    closeAll()
    onFail()
    scheduleRearm()
  }
  const rearm = (): void => {
    if (isClosed) return
    eventsAtStamp = events
    lastStamp = stamp()
    isFailed = false
    if (!armAll()) {
      isFailed = true
      scheduleRearm()
      return
    }
    armedAt = clockNow()
    suspectAt = null
    onRearm?.()
  }
  if (armAll()) armedAt = clockNow()
  else fail()
  return {
    isWatching: () => !isFailed && !isClosed,
    probe: () => {
      if (isFailed || isClosed) return
      const at = clockNow()
      if (armedAt !== null && suspectAt === null && at - armedAt >= rearmResetMs) rearmDelay = rearmMinMs
      const now = stamp()
      const before = eventsAtStamp
      eventsAtStamp = events
      if (now === lastStamp) return
      lastStamp = now
      if (events !== before || deafTimer !== null) return
      // An event can trail the write a little: only one still missing deafMs on means the watch is deaf.
      suspectAt = at
      deafTimer = setTimeout(() => {
        deafTimer = null
        if (!isClosed && !isFailed && events === before) fail()
        else suspectAt = null
      }, deafMs)
      deafTimer.unref?.()
    },
    close: () => {
      isClosed = true
      clearTimers()
      closeAll()
    },
  }
}
