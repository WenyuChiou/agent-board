import { closeSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

// The daily look at npm for a newer release (#1819). Only the page server asks; the terminal board reads what it kept.
// The files sit beside the board's address file, as the approvals off marker does (hooks/approvals.ts).
export const versionCheckFile = (file: string): string => file.replace(/\.json$/, '-version-check.json')
export const versionCheckOffFile = (file: string): string => file.replace(/\.json$/, '-version-check-off.json')
const claimFile = (file: string): string => file.replace(/\.json$/, '-version-check.claim')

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

// 'other': there, but not a plain file (a link, a folder), or not readable. Nothing is read or written through it.
const kindOf = (path: string): 'absent' | 'file' | 'other' => {
  try {
    return lstatSync(path).isFile() ? 'file' : 'other'
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'other'
  }
}
// The time of a failed write, so that server waits a day before it asks again (#1819).
const attempted = new Map<string, number>()

// An unreadable marker path counts as off: a person who turned the check off is never asked again by mistake.
export const isVersionCheckOff = (file: string): boolean => {
  try {
    lstatSync(versionCheckOffFile(file))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

export type VersionRecord = { at: number; latest?: string }

// A `checkedAt` that is not a date, or is later than now, makes it no record at all.
export const readVersionRecord = (file: string, now: number = Date.now()): VersionRecord | null => {
  try {
    const record = versionCheckFile(file)
    if (kindOf(record) !== 'file' || statSync(record).size > RECORD_MAX) return null
    const raw = JSON.parse(readFileSync(record, 'utf8')) as { checkedAt?: unknown; latest?: unknown }
    const at = typeof raw.checkedAt === 'string' ? Date.parse(raw.checkedAt) : Number.NaN
    if (!Number.isFinite(at) || at > now) return null
    return { at, ...(typeof raw.latest === 'string' && VERSION.test(raw.latest) ? { latest: raw.latest } : {}) }
  } catch {
    return null
  }
}

// The version npm last gave, when it is newer than the one installed and the switch is on; else nothing. A `latest` lower
// than the installed version is a stop: nothing is offered.
export const pendingUpdate = (file: string, installed: string): string | undefined => {
  if (isVersionCheckOff(file)) return undefined
  const latest = readVersionRecord(file)?.latest
  return latest !== undefined && isNewerVersion(latest, installed) ? latest : undefined
}

const isFresh = (record: VersionRecord | null, now: number): boolean => record !== null && now - record.at < DAY_MS

// One request, at most 2 s and 256 KB, for the version npm names as latest; null for anything else. It sends nothing of
// the person's: the package name only.
const askNpm = async (): Promise<string | null> => {
  const given = process.env.npm_config_registry ?? ''
  const registry = /^https?:\/\//i.test(given) ? given : 'https://registry.npmjs.org'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_MS)
  try {
    const response = await fetch(`${registry.replace(/\/+$/, '')}/@wenyuchiou%2fagent-board/latest`, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (response.status !== 200 || response.body === null) return null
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

// Taken before a request, so page servers started together send one. A claim younger than a minute is another server asking;
// an older one was left by a server that died, and is taken over once.
const takeClaim = (claim: string): boolean => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(claim, 'wx', 0o600))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return false
      try {
        const age = Date.now() - lstatSync(claim).mtimeMs
        if (age >= 0 && age < CLAIM_MS) return false
        unlinkSync(claim)
      } catch { return false }
    }
  }
  return false
}

// Asks npm when the record is a day old or more (or there is none) and the switch is on, then keeps the answer. A failed
// request spends the day too, and keeps the earlier `latest`. It never throws.
export const checkVersion = async (file: string, now: () => number = Date.now): Promise<void> => {
  const claim = claimFile(file)
  let isClaimed = false
  try {
    if (isVersionCheckOff(file) || kindOf(versionCheckFile(file)) === 'other' || kindOf(claim) === 'other') return
    if (isFresh(readVersionRecord(file, now()), now()) || now() - (attempted.get(file) ?? 0) < DAY_MS) return
    isClaimed = takeClaim(claim)
    if (!isClaimed) return
    // Another server may have finished between the read above and the claim.
    const before = readVersionRecord(file, now())
    if (isFresh(before, now())) return
    const answer = await askNpm()
    if (isVersionCheckOff(file)) return
    const latest = answer ?? before?.latest
    const record = versionCheckFile(file)
    const temporary = `${record}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify({ checkedAt: new Date(now()).toISOString(), ...(latest === undefined ? {} : { latest }) })}\n`, { mode: 0o600 })
      renameSync(temporary, record)
    } catch {
      attempted.set(file, now())
      try { unlinkSync(temporary) } catch {}
    }
  } catch {
    // The check is a courtesy: whatever went wrong, the page goes on.
  } finally {
    if (isClaimed) try { unlinkSync(claim) } catch {}
  }
}
