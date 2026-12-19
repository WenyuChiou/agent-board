import { closeSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { versionCheckOf } from '../hooks/board-settings'
import { readSettings } from './settings-file'

// The daily look at npm for a newer release (#1819). Only the page server asks; the terminal board reads what it kept.
// The record sits beside the board's address file. The person's choice to turn the check off is in the board's settings file
// (`versionCheck`), in the data folder, so a new runtime folder after a logout does not undo it.
export const versionCheckFile = (file: string): string => file.replace(/\.json$/, '-version-check.json')
// One claim per minute: the minute is in the name, so a claim is made with `wx`. One two or more minutes old is litter (below).
const claimFile = (file: string, minute: number): string => file.replace(/\.json$/, `-version-check.${minute}.claim`)

const DAY_MS = 86_400_000
const CLAIM_MS = 60_000
const REQUEST_MS = 2_000
const BODY_MAX = 262_144
const RECORD_MAX = 4_096
const VERSION = /^\d+\.\d+\.\d+$/

export const isNewerVersion = (candidate: string, current: string): boolean => {
  const next = candidate.split('.').map(Number)
  const held = current.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if ((next[index] ?? 0) !== (held[index] ?? 0)) return (next[index] ?? 0) > (held[index] ?? 0)
  }
  return false
}

// Whether the person turned the check off. The file is read each time, not from a copy. A missing file means on; a link, a
// folder, a file that cannot be read or text that is not a JSON object means off: a person who turned the check off is
// never asked again by mistake.
export const versionCheckOffAt = (settingsFile: string): boolean => {
  try {
    const found = readSettings(settingsFile)
    return found.kind === 'missing' ? false : found.kind !== 'ok' || !versionCheckOf(found.text)
  } catch {
    return true
  }
}

export type VersionRecord = { at: number; latest?: string }

// What the record file is, in one place: `absent` (no file, or one that says nothing usable: it does not parse, is too big, or
// its `checkedAt` is not a date or is later than now), `blocked` (there, but not a plain file, or it cannot be read, however
// big: nothing is read from, written to or replaced there), or the record.
export const recordState = (file: string, now: number): 'absent' | 'blocked' | VersionRecord => {
  const record = versionCheckFile(file)
  try {
    const stat = lstatSync(record)
    if (!stat.isFile()) return 'blocked'
    try { closeSync(openSync(record, 'r')) } catch { return 'blocked' }
    if (stat.size > RECORD_MAX) return 'absent'
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'blocked'
  }
  let text: string
  try { text = readFileSync(record, 'utf8') } catch { return 'blocked' }
  try {
    const raw = JSON.parse(text) as { checkedAt?: unknown; latest?: unknown } | null
    const at = typeof raw?.checkedAt === 'string' ? Date.parse(raw.checkedAt) : Number.NaN
    if (!Number.isFinite(at) || at > now) return 'absent'
    return { at, ...(typeof raw?.latest === 'string' && VERSION.test(raw.latest) ? { latest: raw.latest } : {}) }
  } catch {
    return 'absent'
  }
}

// The version npm last gave, when it is newer than the one installed and the switch is on; else nothing. A `latest` lower
// than the installed version is a stop: nothing is offered.
export const pendingUpdate = (file: string, installed: string, isOff: () => boolean = () => false): string | undefined => {
  if (isOff()) return undefined
  const state = recordState(file, Date.now())
  const latest = typeof state === 'object' ? state.latest : undefined
  return latest !== undefined && isNewerVersion(latest, installed) ? latest : undefined
}

const isFresh = (state: 'absent' | 'blocked' | VersionRecord, now: number): boolean => typeof state === 'object' && now - state.at < DAY_MS

// One request, at most 2 s and 256 KB, for the version npm names as latest; null for anything else. It sends nothing of
// the person's: the package name only. A redirect is not followed: the answer comes from the registry asked, or not at all.
const askNpm = async (): Promise<string | null> => {
  const given = process.env.npm_config_registry ?? ''
  const registry = /^https?:\/\//i.test(given) ? given : 'https://registry.npmjs.org'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_MS)
  try {
    const response = await fetch(`${registry.replace(/\/+$/, '')}/@wenyuchiou%2fagent-board/latest`, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/json' } })
    if (response.status !== 200 || response.body === null) { await response.body?.cancel(); return null }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > BODY_MAX) { controller.abort(); return null }
      chunks.push(value)
    }
    const version = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { version?: unknown }).version
    return typeof version === 'string' && VERSION.test(version) ? version : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const isThere = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    // A path that cannot be looked at counts as there: it may be another server's claim.
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

// Claims from a minute before the window (two minutes ago or earlier), left by servers that died, are litter.
const removeOldClaims = (file: string, minute: number): void => {
  try {
    const stem = basename(file).replace(/\.json$/, '-version-check.')
    for (const name of readdirSync(dirname(file))) {
      const found = name.startsWith(stem) ? /^(\d+)\.claim$/.exec(name.slice(stem.length)) : null
      if (found !== null && Number(found[1]) <= minute - 2) try { unlinkSync(join(dirname(file), name)) } catch {}
    }
  } catch {}
}

// Taken before a request, so page servers started together send one. The claim is named for the minute it is made in; made
// with `wx`, then the names of the minute before and after are looked at, and a server that finds one gives its own back and
// does not ask. One left by a server that died stops the others for two minutes at most. This keeps to one request a day in
// ordinary use, not in every race (#1819): two claims in neighbouring minutes can both step back, so the check waits for the
// next hourly pass; and the next server to take a claim removes any claim two or more minutes old, whoever made it, so a
// server paused that long between its claim and its request can let a second one ask. `between` is a step a test runs a
// second server in. Returns the claim's path, or null.
export const takeClaim = (file: string, now: number, between?: () => void): string | null => {
  const minute = Math.floor(now / CLAIM_MS)
  const own = claimFile(file, minute)
  if (process.platform === 'win32' && isThere(own)) return null // Windows makes the file a dangling link points to
  try {
    closeSync(openSync(own, 'wx', 0o600))
  } catch {
    return null
  }
  between?.()
  if (isThere(claimFile(file, minute - 1)) || isThere(claimFile(file, minute + 1))) {
    try { unlinkSync(own) } catch {}
    return null
  }
  removeOldClaims(file, minute)
  return own
}

// Writes the record whole: a temporary file, then a rename, so a reader sees the old record or the new one.
const writeRecord = (file: string, at: number, latest: string | undefined): boolean => {
  const record = versionCheckFile(file)
  const temporary = `${record}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ checkedAt: new Date(at).toISOString(), ...(latest === undefined ? {} : { latest }) })}\n`, { mode: 0o600 })
    renameSync(temporary, record)
    return true
  } catch {
    try { unlinkSync(temporary) } catch {}
    return false
  }
}

// Asks npm when the record is a day old or more (or there is none) and the switch is on, then keeps the answer. The day is
// spent first: the time is written, with the earlier `latest`, before the request goes out, so an answer that is lost, late or
// thrown away because the switch went off in the meantime still counts as the day's, and a write that fails means no request.
// The switch is read again right before the day is spent, so a choice saved while the claim was taken sends nothing. It never throws.
export const checkVersion = async (file: string, now: () => number = Date.now, isOff: () => boolean = () => false): Promise<void> => {
  let claim: string | null = null
  try {
    if (isOff()) return
    const first = recordState(file, now())
    if (first === 'blocked' || isFresh(first, now())) return
    claim = takeClaim(file, now())
    if (claim === null) return
    // Another server may have finished between the read above and the claim.
    const before = recordState(file, now())
    if (before === 'blocked' || isFresh(before, now())) return
    const at = now()
    const earlier = before === 'absent' ? undefined : before.latest
    if (isOff() || !writeRecord(file, at, earlier)) return
    const answer = await askNpm()
    if (answer === null || isOff()) return
    writeRecord(file, at, answer)
  } catch {
    // The check is a courtesy: whatever went wrong, the page goes on.
  } finally {
    if (claim !== null) try { unlinkSync(claim) } catch {}
  }
}
