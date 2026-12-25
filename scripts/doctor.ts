import { agentFacts, factsLine, hookLine, isDamagedRecord, isRecentHook, waitEvents } from '../hooks/agent-facts'
import type { AgentFacts, SetupRefusal } from '../hooks/agent-facts'
import { scanBlocks } from '../hooks/blocks'
import { RECEIVER_ROUTES } from '../hooks/receiver-routes'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setupAgents, retiredAgents } from './setup-discovery.mjs'
import { isSharedLockAging, isSharedLockHalfWritten, isSharedLockStuck, LOCAL_LOCK_STALE_MS, lockOwnerOf } from '../hooks/lock-state'
import { settingsPath, sharedLock } from '../hooks/history'
import { progressTail, readable } from '../hooks/parse'
import { isQuestionProof, isTornLedger, questionProofOf, questionsPath } from '../hooks/questions'
import { pause } from './local-lock'
import { questionFilesLockPath } from './question-prune'
import { answeredPath } from '../hooks/view'
import type { Strings } from '../hooks/i18n'
import { PENDING_LIMIT, PENDING_WARN, queuedNames, queuedReports } from '../hooks/pending-queue'
import type { SetupInspection } from './codex-local'

type Check = { check: string; status: 'ok' | 'finding' | 'unavailable' | 'not-checked'; code?: string; detail?: string; breaks?: string; fix?: string } & Record<string, unknown>
type Versions = { script: string; launcher?: string }
type ReadTrust = (deadline: number) => Promise<boolean | 'unknown'>
export type Context = {
  home: string; data: string; progress: string; claude: string; now: number; words: Strings
  // readLinked: like read, but a link to a regular file is followed (a dotfiles-managed Claude Code file).
  fs: { read: (file: string) => string | null; readLinked?: (file: string) => string | null; mtime: (file: string) => number | null; list: (dir: string) => string[] }
  owner: (pid: number) => 'alive' | 'dead' | 'unknown'
  connected: () => string[]
  setup: (agent: string, connector: boolean) => Promise<SetupInspection>
  trust: ReadTrust
  trustMs?: number
  // older: a page of this board that names no version, so a release from before pages named theirs started it.
  // busy: the page's program is alive but did not answer in time.
  server: () => Promise<{ state: 'absent' | 'gone' | 'running' | 'older' | 'busy' | 'unknown'; version?: string }>
  versions: Versions
  // A computer crash filled part of the board file with zeros (#2771). Asked of the file's bytes: the text read moves places.
  isBoardLost?: () => boolean
  // Claude Code's board plugin is installed and on, as Settings reads it.
  hasClaude?: () => boolean
  // The facts the running board page shows, which alone knows its live connections; null when none answers.
  boardFacts?: () => Promise<Record<string, AgentFacts> | null>
}
// A temporary write is named after the file it was writing: one of the board's own file names, then the exact tail its
// writer adds (the board script's shared write, `atomic`, the proof and window writes, settings, the archive move, the
// pane's ledger and page-state receipts, doctor's own probe), or a write the folder's files get under a fixed name whatever
// the board is called (the page-state receipt, the connector's reporter and hook, the remote merge's `.progress-` file).
// Only such a name is the board's leftover. A stem is the start of other boards' names (progress, progress.tmp.md) and a
// progress file may have any name (progress.tmp-sprint-1), so no pattern on the name alone can tell (#2648). The progress
// file itself is never a leftover, though its name may read like a folder file's write; names are compared ignoring case,
// as Windows and macOS read them. A neighbour whose progress file is named exactly like one of these writes is still taken
// for one, a stated limit.
const PID = '\\d+'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const SHARED = `\\.${PID}\\.[0-9a-z]+\\.board-tmp`
const PANE = '\\.tmp-[^.]+-\\d+'
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const ownTemporaryWrite = (progressName: string): ((name: string) => boolean) => {
  const p = literal(progressName)
  const s = literal(progressName.replace(/\.md$/i, ''))
  const month = '\\d{4}-\\d{2}(?:-\\d+)?\\.md'
  const owners: ReadonlyArray<readonly [string, string]> = [
    [p, `${SHARED}|\\.${PID}\\.${UUID}\\.tmp|\\.${UUID}\\.board-tmp`],
    [`${s}-journal-${month}`, `${SHARED}|\\.${PID}\\.${UUID}\\.tmp`],
    [`${s}-(?:archive-${month}|seen\\.json|answered\\.json|archived-sessions\\.json|run-cursor\\.txt)`, SHARED],
    [`${s}-questions\\.json`, `${SHARED}|${PANE}`],
    [`${s}-(?:questions-proof|window\\.json)`, `\\.${PID}-${UUID}\\.tmp`],
    [`${s}-settings\\.json`, `\\.${PID}\\.[0-9a-z]+\\.tmp`],
    [`${s}-archive\\.pending`, `${SHARED}|\\.${PID}\\.[0-9a-f]{16}\\.board-tmp|\\.[0-9a-f]{16}\\.tmp`],
    ['progress-page-state-done-[0-9a-f]{64}\\.json', PANE],
    ['progress-report\\.(?:ps1|sh)|progress-hook\\.mjs', `\\.${PID}\\.[0-9a-f]{16}\\.tmp`],
    ['\\.progress-[a-z0-9_]{8}', '\\.tmp'],
  ]
  const own = new RegExp(`^(?:${owners.map(([owner, tails]) => `(?:${owner})(?:${tails})`).join('|')})$`)
  const self = progressName.toLowerCase()
  return name => name.toLowerCase() !== self && own.test(name)
}

export type RepairCode = 'LOCK_STUCK' | 'RECOVERY_GATE_STUCK' | 'SETTINGS_LOCK_STALE' | 'TEMP_LEFTOVER' | 'QUESTION_PROOF_TORN'
export type RepairTarget = { code: RepairCode; file: string }
const agents = [...setupAgents, ...retiredAgents, 'claude']
const versionOf = (value: unknown): string | undefined => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value) ? value : undefined
const versionNumber = (version: string): number => version.split('.').reduce((sum, part) => sum * 10_000 + Number(part), 0)
const json = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ''))
// A record setup refuses stops setup, for every agent, until it is moved aside. Setup's own error names it (jsonInitial
// in codex-local.ts): bytes that are not UTF-8, a byte-order mark, text that is not a JSON object, files or groups that
// are not objects, or a folder with its name (#1607, #2540). Doctor takes that verdict as setup gives it (#2594).
const setupRecordOf = (error: unknown): { file: string; agent: string; folder?: string; isFolder: boolean } | undefined => {
  const found = error as { message?: unknown; record?: unknown; folder?: unknown } | null | undefined
  if (found?.message !== 'INVALID_INSTALL_RECORD' && found?.message !== 'INSTALL_RECORD_IS_FOLDER') return undefined
  const agent = typeof found.record === 'string' ? /^install-([a-z0-9-]{1,32})\.json$/.exec(found.record)?.[1] : undefined
  if (agent === undefined) return undefined
  return { file: `install-${agent}.json`, agent, ...(typeof found.folder === 'string' ? { folder: found.folder } : {}), isFolder: found.message === 'INSTALL_RECORD_IS_FOLDER' }
}
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const toTime = (value: string): string | undefined => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined
const reportSaveCodes = new Set(['LOCK_BUSY', 'LOCK_OWNERSHIP_LOST'])
const progressName = '<board>/progress.md'
const claudeRunFix = '0.26.0'
const trustTimeoutMs = 1_500
const pluginMarket = 'agent-board'
const pluginName = `agent-board@${pluginMarket}`

const readTrust = async (trust: ReadTrust, trustMs = trustTimeoutMs): Promise<boolean | 'unknown' | 'unavailable'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = performance.now() + trustMs
  try {
    return await Promise.race([
      new Promise<'unavailable'>(resolve => { timer = setTimeout(resolve, trustMs, 'unavailable') }),
      trust(deadline),
    ])
  } catch { return 'unavailable' } finally { clearTimeout(timer) }
}

const age = (now: number, stamp: number): number => Math.max(0, Math.floor(now - stamp))
export const lockState = (c: Pick<Context, 'fs' | 'now' | 'owner'>, file: string, isSettings = false) => {
  const stamp = c.fs.mtime(file)
  if (stamp === null) return { exists: false as const }
  const text = c.fs.read(file)
  if (text === null) return { exists: false as const }
  // The settings writer records a PID and timestamp, while the shared lock holds JSON.
  const pid = isSettings ? /^(\d+)(?:\s|$)/.exec(text)?.[1] : undefined
  const record = lockOwnerOf(pid === undefined ? text : JSON.stringify({ pid: Number(pid) }))
  const owner = record.pid === undefined ? 'unreadable' : c.owner(record.pid)
  return { exists: true as const, readable: record.isReadable || pid !== undefined && record.pid !== undefined, owner, ageMs: age(c.now, stamp) }
}

// A writer creates its lock and fills it in a few system calls later. A young lock with no owner in it is read again for up to
// 200 ms, so a lock that is only being taken is not reported as one its writer left half-written (#2673).
export const settledLockState = (...args: Parameters<typeof lockState>): ReturnType<typeof lockState> => {
  for (let tries = 0; ; tries += 1) {
    const state = lockState(...args)
    if (tries === 10 || !state.exists || !isSharedLockHalfWritten(state.owner, state.ageMs)) return state
    pause(20)
  }
}

export const diagnose = async (c: Context, targets?: RepairTarget[]): Promise<Check[]> => {
  const { fs, progress, now, words: { doctor: d } } = c
  const checks: Check[] = []
  const group = async (check: keyof typeof d.checks, run: (add: (data: Record<string, unknown>, problem?: readonly [string, string], code?: string, detail?: string) => void) => void | Promise<void>, isOptional = false) => {
    const add = (data: Record<string, unknown>, problem?: readonly [string, string], code?: string, detail?: string) => checks.push({
      ...data, check, status: code === 'NOT_CHECKED' ? 'not-checked' : problem === undefined ? 'ok' : code === 'CHECK_UNAVAILABLE' || code === 'SERVER_BUSY' ? 'unavailable' : 'finding',
      ...(code === undefined ? {} : { code }), ...(detail === undefined ? {} : { detail }),
      ...(problem === undefined ? {} : { breaks: problem[0], fix: problem[1] }),
    })
    const start = checks.length
    try { await run(add) } catch { add({}, d.unavailable, 'CHECK_UNAVAILABLE') }
    // A check that may have nothing to look at (Claude Code is not on this machine) adds no line then.
    if (start === checks.length && !isOptional) add({})
  }
  const lock = sharedLock(progress)
  const gate = `${lock}.recover`
  await group('lock', add => {
    const state = settledLockState(c, lock)
    if (!state.exists) { add(state); return }
    const detail = `${d.owners[state.owner]}, ${state.ageMs} ms`
    if (state.owner === 'unknown') add(state, d.unavailable, 'CHECK_UNAVAILABLE', detail)
    else if (isSharedLockStuck(state.owner, state.ageMs)) {
      add(state, d.lock, 'LOCK_STUCK', detail)
      targets?.push({ code: 'LOCK_STUCK', file: lock })
    }
    // Writes are refused until this lock ages out, so it is not OK; --fix leaves it, as the writers do (#2309).
    else if (isSharedLockAging(state.owner, state.ageMs)) add(state, d.lockAging, 'LOCK_OWNER_GONE', detail)
    // A half-written lock refuses writes the same way, and nothing here proves no writer is filling it in (#2543).
    else if (isSharedLockHalfWritten(state.owner, state.ageMs)) add(state, d.lockUnreadable, 'LOCK_UNREADABLE', detail)
    else add(state, undefined, undefined, detail)
  })

  const errors = new Map<string, { agent: string; code: string; count: number; lastAt: string; saveCode?: string; event?: string }>()
  const isRecent = (at: string): boolean => isRecentHook(c.now, at)
  let hookLog = ''
  const queueFs = { readdirSync: (dir: string) => fs.list(dir), readFileSync: (file: string) => fs.read(file) ?? (() => { throw new Error('UNREADABLE') })() }
  const checked = new Map<string, { isManaged?: boolean; blocked?: SetupRefusal; isBroken: boolean; installed: boolean | null; trust: boolean | 'unknown' | undefined }>()
  let isLogRead = false
  await group('hooks', add => {
    const log = fs.read(join(c.home, '.agent-board', 'hook-errors.log')) ?? ''
    isLogRead = true
    hookLog = log
    for (const line of log.split(/\r?\n/)) {
      const match = hookLine.exec(line)
      if (!match?.[1] || !match[2] || !match[4] || !agents.includes(match[2]) && match[2] !== 'unknown') continue
      const at = toTime(match[1])
      if (at === undefined) continue
      const saveCode = match[4] === 'REPORTER_FAILED' && reportSaveCodes.has(match[5] ?? '') ? match[5] : undefined
      const code = match[4] + (match[5] ? ` ${match[5]}` : '')
      // A wait, hold or hand-over run's line is counted apart from a report's of the same code (#2392).
      const event = waitEvents.includes(match[3] ?? '') ? match[3] : undefined
      const key = `${match[2]} ${event ?? ''} ${code}`
      const previous = errors.get(key)
      errors.set(key, { agent: match[2], code, count: (previous?.count ?? 0) + 1, lastAt: previous && previous.lastAt > at ? previous.lastAt : at, saveCode, event })
    }
    for (const { agent, code, count, lastAt, event } of errors.values()) {
      const recent = isRecent(lastAt)
      add({ agent, count, lastAt, ...(event ? { event } : {}) }, recent ? d.hooks : undefined, code, `${recent ? '' : `${code} `}${agent}${event ? ` ${event}` : ''} ×${count} (${lastAt})`)
    }
    // This board's events waiting to be applied (hooks/pending-queue.ts, #2622): from the filling mark up, the queue is named.
    const waiting = queuedNames(queueFs, { join, resolve }, join(c.data, 'pending'), c.progress, process.platform === 'win32', PENDING_WARN).length
    if (waiting >= PENDING_WARN) add({ count: waiting }, d.hooks, 'QUEUE_FILLING', `${waiting} / ${PENDING_LIMIT}`)
  })
  await group('saves', add => {
    if (!isLogRead) { add({}, d.unavailable, 'CHECK_UNAVAILABLE'); return }
    for (const { agent, count, lastAt, saveCode } of errors.values()) if (saveCode !== undefined) {
      const recent = isRecent(lastAt)
      add({ agent, count, lastAt, file: progressName }, recent ? d.saves : undefined, saveCode, `${recent ? '' : `${saveCode} `}${progressName} (${agent} ×${count}, ${lastAt})`)
    }
  })

  let progressText: string | null | undefined
  const readProgress = () => progressText === undefined ? (progressText = fs.read(progress)) : progressText
  let plugin: string | undefined
  await group('setup', async add => {
    const lastHookRun = d.lastHookRun
    try {
      const registry = fs.read(join(c.claude, 'plugins', 'installed_plugins.json'))
      const entries = registry === null ? undefined : object(object(json(registry))?.plugins)?.['agent-board@agent-board']
      const installs = Array.isArray(entries) ? entries : entries === undefined ? [] : [entries]
      plugin = installs.map(entry => versionOf(object(entry)?.version)).filter((value): value is string => value !== undefined)
        .sort((a, b) => versionNumber(b) - versionNumber(a))[0]
      if (installs.length > 0) add({ agent: 'claude', lastHookRun }, undefined, 'NOT_CHECKED', `claude (${lastHookRun})`)
    } catch { add({ agent: 'claude' }, d.unavailable, 'CHECK_UNAVAILABLE') }
    let connected: string[] = []
    try { connected = c.connected() } catch { add({}, d.unavailable, 'CHECK_UNAVAILABLE') }
    const namedRecords = new Set<string>()
    for (const agent of [...setupAgents, ...retiredAgents]) {
      try {
        let text: string | null
        try { text = fs.read(join(c.data, `install-${agent}.json`)) } catch (error) {
          // Doctor's reader refuses a folder or a link at the record's path; setup says which it cannot read, if any.
          checked.set(agent, { isBroken: true, installed: null, trust: undefined })
          await c.setup(agent, false)
          throw error
        }
        if (text === null && !connected.includes(agent)) continue
        checked.set(agent, { isBroken: text !== null && isDamagedRecord(text), installed: null, trust: agent === 'codex' ? 'unknown' : undefined })
        // Setup reads every agent's record, so it names a record it refuses before the files list below is looked at.
        const { installed, blocked, hermesTrust, codexTrust } = await c.setup(agent, text === null)
        if (text !== null && object(object(json(text))?.files) === undefined) throw new Error()
        const trust = agent === 'codex' && installed ? codexTrust === true || await readTrust(c.trust, c.trustMs) : hermesTrust
        const state = trust === true ? 'trusted' : trust === false ? 'untrusted' : trust === 'unavailable' ? 'unknown' : trust
        checked.set(agent, { isManaged: text === null, blocked, isBroken: false, installed, trust: trust === 'unavailable' ? 'unknown' : trust })
        const detail = `${agent} (${lastHookRun})${state === undefined ? '' : `, ${state === 'unknown' ? d.notChecked : d.owners[state]}`}`
        const data = { agent, lastHookRun, installed, ...(state === undefined ? {} : { trust: state }) }
        if (installed === false) add(data, d.setup, 'SETUP_INCOMPLETE', detail)
        else if (trust === 'unavailable') add(data, d.unavailable, 'CHECK_UNAVAILABLE', detail)
        else if (state === 'unknown' || installed === null) add(data, undefined, 'NOT_CHECKED', installed === null ? `${detail}, ${d.notChecked}` : detail)
        else if (state === 'untrusted') add(data, agent === 'hermes' ? d.hermesTrust : d.trust, 'HOOKS_UNTRUSTED', detail)
        else add(data, undefined, undefined, detail)
      } catch (error) {
        // A record setup refuses is named once, with setup's own step, in place of a check to run again: the agent whose
        // check it stopped needs nothing else until it is moved aside (#2594).
        const record = setupRecordOf(error)
        if (record !== undefined) {
          if (!namedRecords.has(record.file)) {
            namedRecords.add(record.file)
            add({ agent: record.agent, lastHookRun, file: record.file, ...(record.folder === undefined ? {} : { folder: record.folder }), ...(record.isFolder ? { isFolder: true } : {}) },
              d.setupRecord, 'SETUP_RECORD_UNREADABLE', `${record.agent} (${record.file})`)
          }
          continue
        }
        add({ agent, lastHookRun, ...(agent === 'codex' ? { trust: 'unknown' } : {}) }, d.unavailable, 'CHECK_UNAVAILABLE', `${agent} (${d.notChecked})`)
      }
    }
  })
  await group('claude', add => {
    if (plugin === undefined) { add({}, undefined, 'NOT_CHECKED', d.notChecked); return }
    if (versionNumber(plugin) >= versionNumber(claudeRunFix)) return
    const text = readProgress()
    if (!text?.includes('origin=run')) return
    const count = readable(text.split('\n')).filter(line => line !== null && /^\s*<!-- auto\s/.test(line) && /\bagent=claude\b/.test(line) && /\borigin=run\b/.test(line) && !/\bparent=/.test(line) && !/\bstate=(ended|done)\b/.test(line)).length
    // Before the fix, the run marker can also come from a desktop record.
    if (count > 0) add({ count, fixVersion: claudeRunFix }, d.claude, 'CLAUDE_RUN', `Claude ×${count} (#1879)`)
  })

  // Claude Code's own plugin records say whether the board's plugin loads; the claude program is never run (#2560).
  await group('plugin', add => {
    const names = [join('plugins', 'installed_plugins.json'), join('plugins', 'known_marketplaces.json'), 'settings.json']
    const readClaude = fs.readLinked ?? fs.read
    const texts = names.map(name => readClaude(join(c.claude, name)))
    if (texts.every(text => text === null)) return
    const [registry, known, settings] = texts.map(text => text === null ? undefined : json(text))
    // An install under another marketplace name (a dev install) counts, with that marketplace's own folder and switch.
    const records = object(object(registry)?.plugins)
    const installedKeys = Object.keys(records ?? {}).filter(key => key.startsWith('agent-board@')).filter(key => { const one = records?.[key]; return Array.isArray(one) ? one.length > 0 : object(one) !== undefined })
    const key = installedKeys.includes(pluginName) ? pluginName : installedKeys[0]
    const marketName = key === undefined ? pluginMarket : key.slice('agent-board@'.length)
    const market = object(object(known)?.[marketName])
    const source = object(market?.source)
    const place = typeof market?.installLocation === 'string' ? market.installLocation : source?.source === 'directory' && typeof source.path === 'string' ? source.path : undefined
    // A marketplace folder is there while its marketplace.json is; one with none cannot list the plugin.
    const manifest = place === undefined || !isAbsolute(place) ? undefined : /\.json$/i.test(place) ? place : join(place, '.claude-plugin', 'marketplace.json')
    const isMarketGone = manifest !== undefined && fs.mtime(manifest) === null
    const fixFor = (words: readonly [string, string], name: string, market = pluginMarket): readonly [string, string] => [words[0], words[1].replaceAll(pluginName, name).replaceAll('<market>', market)]
    // The chosen install's own folder must be there too: Claude Code loads the plugin from it.
    const one = key === undefined ? undefined : records?.[key]
    const install = object(Array.isArray(one) ? one[0] : one)
    const where = typeof install?.installPath === 'string' && isAbsolute(install.installPath) ? install.installPath : undefined
    const isInstallGone = where !== undefined && fs.mtime(join(where, '.claude-plugin', 'plugin.json')) === null
    // The default marketplace has a known address to add again; another one (a dev install) does not, so name it and its key.
    if (isMarketGone) add({}, marketName === pluginMarket ? d.pluginGone : fixFor(d.pluginGoneOther, key ?? pluginName, marketName), 'PLUGIN_NOT_LOADED', marketName)
    else if (key !== undefined && isInstallGone) add({}, fixFor(d.pluginReinstall, key), 'PLUGIN_NOT_LOADED', key)
    else if (key === undefined) {
      // A settings file alone does not show the person wants Claude Code on the board: say nothing without a sign they did.
      let isWanted = market !== undefined
      if (!isWanted) try { isWanted = c.connected().includes('claude') } catch { /* no sign */ }
      // A readable marketplace that does not list the plugin cannot install it: refresh the marketplace first.
      let isListed = true
      if (manifest !== undefined) try {
        const text = readClaude(manifest)
        const listed = text === null ? undefined : object(json(text))?.plugins
        if (Array.isArray(listed)) isListed = listed.some(entry => object(entry)?.name === 'agent-board')
      } catch { /* unreadable: treat as listed */ }
      if (isWanted) add({}, market === undefined ? d.pluginMissing : isListed ? d.pluginMissingKnown : d.pluginStale, 'PLUGIN_NOT_INSTALLED', pluginName)
    }
    else if (object(object(settings)?.enabledPlugins)?.[key] === false) add({}, fixFor(d.pluginOff, key), 'PLUGIN_DISABLED', key)
    else {
      const version = [...(Array.isArray(one) ? one : [one])].map(entry => versionOf(object(entry)?.version)).find(value => value !== undefined) ?? plugin
      add({ version: version ?? null }, undefined, undefined, version)
    }
  }, true)

  await group('crash', add => {
    const sources = [[progress, progressName], [questionsPath(progress), '<board>/progress-questions.json'], [answeredPath(progress), '<board>/progress-answered.json']] as const
    for (const [path, file] of sources) {
      const text = path === progress ? readProgress() : fs.read(path)
      if (text === null) continue
      // The board puts back one that a computer crash filled with zeros (#2771); a stray zero stays for the person.
      if (path === progress && text.includes('\0') && c.isBoardLost?.() === true) add({ file }, d.boardLost, 'BOARD_LOST', file)
      else if (text.includes('\0')) add({ file }, d.torn, 'NUL_BYTES', file)
      else if (path === progress ? progressTail(text) !== null : isTornLedger(text)) add({ file }, d.torn, 'TORN_FILE', file)
    }
    const dir = dirname(progress)
    const isOwnTemp = ownTemporaryWrite(basename(progress))
    const temps = [
      ...fs.list(dir).filter(isOwnTemp).map(name => join(dir, name)),
      ...fs.list(join(c.home, '.agent-board')).filter(name => /^hook-errors\.log\.\d+\.tmp$/.test(name)).map(name => join(c.home, '.agent-board', name)),
      ...fs.list(join(dir, 'progress-inbox')).filter(name => name.endsWith('.tmp')).map(name => join(dir, 'progress-inbox', name)),
    ]
    // A proof a crash cut short fails its check on every later write, so the question it retires waits for good (#2625).
    for (const name of fs.list(dir).filter(one => questionProofOf(progress, one) !== null)) {
      const proof = questionProofOf(progress, name)
      const text = fs.read(join(dir, name))
      if (proof === null || text === null || isQuestionProof(text, proof.kind, proof.hash)) continue
      add({ file: name.replace(/[0-9a-f]{8,}/gi, '•••') }, d.proof, 'QUESTION_PROOF_TORN')
      targets?.push({ code: 'QUESTION_PROOF_TORN', file: join(dir, name) })
    }
    const old = [...new Set(temps)].filter(file => {
      if (basename(file).endsWith('.aside')) return false
      const stamp = fs.mtime(file)
      return stamp !== null && age(now, stamp) >= LOCAL_LOCK_STALE_MS
    })
    if (old.length > 0) {
      add({ count: old.length }, d.temps, 'TEMP_LEFTOVER', `×${old.length}`)
      for (const file of old) targets?.push({ code: 'TEMP_LEFTOVER', file })
    }
  })
  // The question files have a lock and recovery gate of their own, beside the ledger (#2625).
  const questionGate = `${questionFilesLockPath(progress)}.recover`
  await group('gate', add => {
    for (const [file, scope] of [[gate, 'shared'], [questionGate, 'questions']] as const) {
      const state = { ...lockState(c, file), scope }
      if (scope === 'questions' && !state.exists) continue
      if (state.exists && (state.owner === 'dead' || state.owner === 'unreadable' && state.ageMs >= LOCAL_LOCK_STALE_MS)) {
        add(state, scope === 'questions' ? d.questionGate : d.gate, 'RECOVERY_GATE_STUCK')
        targets?.push({ code: 'RECOVERY_GATE_STUCK', file })
      } else if (state.exists && state.owner === 'unknown') add(state, d.unavailable, 'CHECK_UNAVAILABLE')
      else add(state, undefined, undefined, state.exists ? d.owners[state.owner] : undefined)
    }
  })
  await group('settings', add => {
    const file = `${settingsPath(progress)}.agent-board.lock`
    const state = lockState(c, file, true)
    if (state.exists && state.owner === 'unknown') add(state, d.unavailable, 'CHECK_UNAVAILABLE')
    else if (state.exists && state.owner !== 'alive' && state.ageMs >= LOCAL_LOCK_STALE_MS) {
      add(state, d.settings, 'SETTINGS_LOCK_STALE')
      targets?.push({ code: 'SETTINGS_LOCK_STALE', file })
    } else if (state.exists) add(state, undefined, undefined, d.owners[state.owner])
  })
  await group('versions', async add => {
    // The page is asked last, once doctor's own checks are done: asked beside them, its answer waited behind their
    // synchronous work and timed out though the page had answered at once (#2453).
    const { state, version } = await Promise.resolve().then(c.server).catch(() => ({ state: 'unknown' as const, version: undefined }))
    const installed = versionOf(c.versions.script)
    const server = versionOf(version)
    const versions = { plugin: plugin ?? null, script: installed ?? null, launcher: versionOf(c.versions.launcher) ?? null, server: server ?? null }
    const detail = (Object.keys(versions) as (keyof typeof versions)[]).map(name => `${d.versions[name]} ${versions[name] ?? '—'}`).join(', ')
    if (state === 'gone') add(versions, d.address, 'STALE_ADDRESS', detail)
    else if (state === 'busy') add(versions, d.serverBusy, 'SERVER_BUSY', detail)
    else if (state === 'older') add(versions, d.server, 'SERVER_OLDER', detail)
    else if (state === 'unknown' || state === 'running' && server === undefined) add(versions, d.unavailable, 'CHECK_UNAVAILABLE', detail)
    else if (server !== undefined && installed !== undefined && versionNumber(server) < versionNumber(installed)) add(versions, d.server, 'SERVER_OLDER', detail)
    else add(versions, undefined, undefined, detail)
  })
  // Each AI's two facts, the ones its Settings row shows (#2684). They are told, not judged: no exit code changes.
  try {
    const blocks = scanBlocks((readProgress() ?? '').split('\n'))
    const hasClaude = c.hasClaude?.() === true
    const page = await c.boardFacts?.().catch(() => null)
    const queued = queuedReports(queueFs, { join, resolve }, join(c.data, 'pending'), c.progress, process.platform === 'win32')
    for (const agent of [...setupAgents, ...retiredAgents.filter(one => checked.has(one)), ...(hasClaude ? ['claude'] : [])]) {
      const isSetUp = agent === 'claude' || checked.has(agent)
      // Claude Code's plugin and a retired agent's old hooks have no setup check.
      const found = retiredAgents.some(one => one === agent) || agent === 'claude' ? { isBroken: checked.get(agent)?.isBroken === true, installed: true, trust: undefined } : checked.get(agent) ?? { isBroken: false, installed: null, trust: undefined }
      const facts = agentFacts({ agent, isSetUp, ...found, blocks, log: hookLog, queued, routes: RECEIVER_ROUTES, now: c.now })
      // Only the running page knows the open conversations.
      const open = page?.[agent]?.receives
      if (isSetUp && (open === 'now' || open === 'soon' || open === 'quit' || open === 'paste' && facts.receives !== null)) facts.receives = open
      checks.push({ check: 'ai', status: 'ok', agent, facts, isShown: isSetUp })
    }
  } catch { checks.push({ check: 'ai', status: 'unavailable', code: 'CHECK_UNAVAILABLE', breaks: d.unavailable[0], fix: d.unavailable[1] }) }
  return checks
}

// Plain output: each check is one line a person can read, with no code names, issue numbers, raw milliseconds or timestamps (#2133).
const plainAge = (s: Strings, ms: number): string => {
  const { ago } = s.doctor.plain
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  return minutes < 1 ? ago.now : minutes < 60 ? ago.minutes(minutes) : minutes < 1440 ? ago.hours(Math.floor(minutes / 60)) : ago.days(Math.floor(minutes / 1440))
}
// Setup refuses a retired agent by name; only remove still takes away what an earlier setup wrote for it.
// Every command a person is told to run starts with npx: README's Quick start installs no `agent-board` command (#2133). A setup
// step names this board's own version: npm's default may be an older release than a board installed with @next, and setup from
// it would put the older board and hooks back.
const setupCommand = (version: string | undefined): string => `npx @wenyuchiou/agent-board${version === undefined ? '' : `@${version}`} setup`
const setupStep = (agent: string, version: string | undefined): string => {
  const command = setupCommand(version)
  return agent === 'unknown' ? command : `${retiredAgents.includes(agent) ? command.replace(/setup$/, 'remove') : command} --agent ${agent}`
}
const fixStep = 'npx @wenyuchiou/agent-board doctor --fix'
type HookKind = 'report' | 'setup' | 'delivery' | 'older' | 'quiet' | 'noBoard' | 'mailbox' | 'full'
// What each code a hook writes to hook-errors.log means for the person. A test holds every code a hook can log to this
// table, so a new code gets its own place; a code that is still missing reads as a failed report.
export const hookCodeKinds: Readonly<Record<string, HookKind>> = {
  // The report did not reach the board; the causes are many, and --json names each one.
  REPORTER_FAILED: 'report', REPORTER_TIMEOUT: 'report', REPORTER_INTERRUPTED: 'report', INPUT_TIMEOUT: 'report',
  INPUT_TOO_LARGE: 'report', INCOMPLETE_INPUT: 'report', HOOK_RECOVERY_NEEDED: 'report',
  // OpenCode could not look its session up, so the turn was not reported.
  HOST_METADATA_FAILED: 'report',
  // The hook files are older than the board, miss a part, or name an agent it does not know: setup writes them again.
  REPORTER_UPGRADE_REQUIRED: 'setup', HOOK_WORKER_UNAVAILABLE: 'setup', UNSUPPORTED_AGENT: 'setup',
  // Handing a message to the agent failed, so it may not have arrived; setup does not mend it.
  HOOK_CLAIM_INVALID: 'delivery', HOOK_WRITE_FAILED: 'delivery', HOOK_ACCEPT_FAILED: 'delivery', GROK_MAILBOX_FAILED: 'delivery',
  GROK_ACCEPT_FAILED: 'delivery', GROK_GONE_NOT_GIVEN_BACK: 'delivery', ACK_CLAIM_UNSAVED: 'delivery',
  // A DeepSeek or OpenCode receiver's call to its mailbox failed, so an answer may not have arrived.
  MAILBOX_FAILED: 'delivery',
  // An OpenCode receiver could not open, read or end its session's mailbox: the board script is missing, too old or did
  // not answer in time. No message is known to be part of it, and sending again meets the same failure (#2473).
  MAILBOX_UNREACHABLE: 'mailbox',
  BOARD_OLDER: 'older',
  // The hook stopped without losing anything: a report kept to send later, an answer given back to the queue, a hold
  // that was another session's, or a temporary file it could not remove.
  REPORTER_QUEUED: 'quiet', CLEANUP_FAILED: 'quiet', GROK_NOT_OWNER: 'quiet', GROK_OWNER_UNKNOWN: 'quiet', GROK_GONE_GIVEN_BACK: 'quiet',
  GROK_HOLD_NO_BOARD: 'noBoard',
  // The board's queue of waiting events was full, so an event was refused (#2622).
  REPORTER_QUEUE_FULL: 'full',
}
// Codes a hook puts together at run time, by their fixed start. A dropped queued entry (PENDING_DROPPED_*) is a report
// the board refused or found too old, so it is a failed report.
export const hookCodePrefixes: Readonly<Record<string, HookKind>> = { PENDING_DROPPED_: 'report' }
// The events of a hook run that waits for, holds or hands over an answer: what goes wrong there may be an answer that did
// not reach the agent, so a code that otherwise means a failed report reads as delivery (#2392).
const hookKind = (code: string, event?: unknown): HookKind => {
  const name = code.split(' ')[0] ?? ''
  const kind = hookCodeKinds[name] ?? Object.entries(hookCodePrefixes).find(([prefix]) => name.startsWith(prefix))?.[1] ?? 'report'
  return kind === 'report' && typeof event === 'string' && waitEvents.includes(event) ? 'delivery' : kind
}
// Whether the hook log reader takes a code at all.
export const readsHookCode = (code: string): boolean => hookLine.test(`2026-01-01T00:00:00.000Z codex ${code}`)
const agentName = (s: Strings, agent: string): string => (s.agentNames as Record<string, string>)[agent] ?? agent
// An agent setup could not fully check stays on the line, saying what is unknown.
const setupUnknown = (s: Strings, check: Check): string[] => typeof check.agent !== 'string' || check.status !== 'not-checked' || check.agent === 'claude' ? []
  : [check.installed === null ? s.doctor.plain.notCheckedAgent(agentName(s, check.agent)) : check.trust === 'unknown' ? s.doctor.plain.approvalUnknown(agentName(s, check.agent)) : agentName(s, check.agent)]

type Found = { problems: string[]; steps: string[]; breaks: string[] }
const plainProblems = (problems: Check[], s: Strings, now: number, version: string | undefined): Found => {
  const p = s.doctor.plain
  const out: Found = { problems: [], steps: [], breaks: [] }
  let breaks: string | undefined
  const add = (problem: string, step: string, broken = breaks) => {
    if (!out.problems.includes(problem)) out.problems.push(problem)
    if (!out.steps.includes(step)) out.steps.push(step)
    if (broken !== undefined && !out.breaks.includes(broken)) out.breaks.push(broken)
  }
  // One line part per agent and kind for hook errors and failed saves, whatever their codes.
  const byAgent = new Map<string, { kind: 'saves' | 'report' | 'delivery' | 'quiet' | 'noBoard' | 'mailbox' | 'full'; agent: string; count: number; lastAt: number; breaks?: string }>()
  // A person reads the agent's own name; commands keep its id.
  const named = (agent: string): string => agentName(s, agent)
  for (const check of problems) {
    const agent = typeof check.agent === 'string' ? check.agent : ''
    const code = check.code ?? ''
    breaks = check.breaks
    // A page that is starting or busy answers again soon, so the line names the wait instead of a bare retry.
    if (code === 'SERVER_BUSY') add(p.serverBusy, p.steps.wait)
    else if (check.status === 'unavailable' || code === 'CHECK_UNAVAILABLE') add(p.unavailable, p.steps.recheck)
    else if (code === 'LOCK_STUCK') add(p.lockStuck(plainAge(s, Number(check.ageMs))), fixStep)
    else if (code === 'LOCK_OWNER_GONE') add(p.lockAging, p.steps.wait)
    else if (code === 'LOCK_UNREADABLE') add(p.lockUnreadable, p.steps.waitFix)
    else if (code === 'SETUP_RECORD_UNREADABLE') add((check.isFolder === true ? p.setupRecordFolder : p.setupRecord)(String(check.file)), p.steps.moveRecord(String(check.file), setupCommand(version), typeof check.folder === 'string' ? check.folder : undefined))
    else if (code === 'SETUP_INCOMPLETE') add(retiredAgents.includes(agent) ? p.retired(named(agent)) : p.setup(named(agent)), setupStep(agent, version))
    else if (code === 'HOOKS_UNTRUSTED') add(p.untrusted(named(agent)), agent === 'codex' ? p.steps.approveCodex : agent === 'hermes' ? p.steps.approveHermes : setupStep(agent, version))
    // The fix is the problem's own, so plain output, --json and the exit code name the same step.
    else if (code === 'PLUGIN_NOT_LOADED') add(p.pluginNotLoaded, String(check.fix))
    else if (code === 'PLUGIN_NOT_INSTALLED') add(p.pluginNotInstalled, String(check.fix))
    else if (code === 'PLUGIN_DISABLED') add(p.pluginDisabled, String(check.fix))
    else if (code === 'CLAUDE_RUN') add(p.claudeRun(Number(check.count)), p.steps.updatePlugin)
    else if (code === 'BOARD_LOST') add(p.boardLost(String(check.file)), p.steps.changeBoard)
    else if (code === 'NUL_BYTES' || code === 'TORN_FILE') add(p.torn(String(check.file)), p.steps.restoreFile(String(check.file)))
    else if (code === 'TEMP_LEFTOVER') add(p.temps(Number(check.count)), fixStep)
    else if (code === 'RECOVERY_GATE_STUCK') add(p.gate(check.scope === 'questions' ? 'questions' : 'shared'), fixStep)
    else if (code === 'QUESTION_PROOF_TORN') add(p.proof, fixStep)
    else if (code === 'SETTINGS_LOCK_STALE') add(p.settingsLock, fixStep)
    else if (code === 'STALE_ADDRESS') add(p.address, p.steps.reopen)
    // A launcher reuses a running board, so an older one has to be stopped first.
    else if (code === 'QUEUE_FILLING') {
      // A full queue (the writers' own rule: 300 or more) drops an event that comes in, so no refusal has to have been seen. The
      // count alone cannot show that a report was lost: only a logged refusal (the 'full' kind below) says so.
      add(p.queueFilling(Number(check.count), PENDING_LIMIT), p.steps.wait)
      if (Number(check.count) >= PENDING_LIMIT) add(p.queueRefused, p.steps.wait)
    }
    else if (code === 'SERVER_OLDER') add(p.serverOlder, p.steps.restart)
    else if (check.check === 'hooks' && hookKind(code) === 'older') add(p.boardOlder(named(agent)), p.steps.restart, p.deliveryBreaks)
    else if (check.check === 'hooks' && hookKind(code) === 'setup') add(agent === 'unknown' ? p.unknownHook : p.setup(named(agent)), setupStep(agent, version))
    else if (check.check === 'hooks' || check.check === 'saves') {
      const found = hookKind(code, check.event)
      const kind = check.check === 'saves' ? 'saves' : found === 'older' || found === 'setup' ? 'report' : found
      const key = `${kind} ${agent}`
      const last = Date.parse(String(check.lastAt))
      const previous = byAgent.get(key)
      byAgent.set(key, { kind, agent, count: (previous?.count ?? 0) + Number(check.count), lastAt: Math.max(previous?.lastAt ?? 0, last), breaks: check.breaks })
    }
  }
  for (const { kind, agent, count, lastAt, breaks: broken } of byAgent.values()) {
    const when = plainAge(s, now - lastAt)
    // A logged failed save is history: the lock it met may be gone, so there is nothing for doctor --fix to move.
    if (kind === 'saves') add(p.saves(named(agent), p.times(count), when), p.steps.nextSave, broken)
    else if (kind === 'delivery') add(p.delivery(named(agent), p.times(count), when), p.steps.resend, p.deliveryBreaks)
    else if (kind === 'quiet') add(p.quiet(named(agent), p.times(count), when), p.steps.none, p.nothingLost)
    else if (kind === 'noBoard') add(p.noBoard(named(agent), p.times(count), when), p.steps.reopen, p.deliveryBreaks)
    // Setup writes the board script the receiver calls, so it mends a missing or older one; a slow answer passes by itself.
    else if (kind === 'mailbox') add(p.mailbox(named(agent), p.times(count), when), setupStep(agent, version), p.deliveryBreaks)
    // The queue drains once the board answers again; the events it refused are not coming back.
    else if (kind === 'full') add(p.queueFull(named(agent), p.times(count), when), p.steps.wait, p.reportsMissing)
    // Report failures have many causes and no one repair; --json names each one.
    else add(p.hooks(named(agent), p.times(count), when), p.steps.details, broken)
  }
  // "Nothing was lost" holds only for a line with no other consequence.
  if (out.breaks.length > 1) out.breaks = out.breaks.filter(broken => broken !== p.nothingLost)
  return out
}

const plainDetails = (key: string, group: Check[], s: Strings): string => {
  // Claude's only open part is its last hook run, which doctor cannot check yet; it is named as set up.
  if (key === 'setup') return group.flatMap(check => typeof check.agent !== 'string' ? [] : check.status === 'ok' || check.agent === 'claude' && check.status === 'not-checked' ? [agentName(s, check.agent)] : setupUnknown(s, check)).join(', ')
  const ok = group.filter(check => check.status === 'ok')
  if (ok.length === 0) return group.every(check => check.status === 'not-checked') ? s.doctor.notChecked : ''
  if (key === 'lock') return typeof ok[0]?.owner === 'string' ? s.doctor.owners[ok[0].owner as keyof typeof s.doctor.owners] ?? '' : ''
  if (key === 'gate' || key === 'settings' || key === 'versions' || key === 'plugin') return ok.map(check => check.detail).filter(Boolean).join(', ')
  return ''
}

export const doctorOutput = (checks: Check[], s: Strings, isJson: boolean, now = Date.now()): { text: string; status: number } => {
  const status = checks.some(check => check.status === 'unavailable') ? 2 : checks.some(check => check.status === 'finding') ? 1 : 0
  const version = versionOf(checks.find(check => check.check === 'versions')?.script)
  const text = isJson ? JSON.stringify({ checks }) : Object.entries(s.doctor.checks).map(([key, label]) => {
    const group = checks.filter(check => check.check === key)
    // Claude Code is not on this machine: no plugin line.
    if (key === 'plugin' && group.length === 0) return ''
    const problems = group.filter(check => check.status === 'finding' || check.status === 'unavailable')
    if (problems.length === 0) {
      const details = plainDetails(key, group, s)
      // An agent doctor could not tell about is not OK (#2396); Claude's open part beside one that is OK keeps the word.
      const isUnsure = group.length > 0 && group.every(check => check.status === 'not-checked') || key === 'setup' && group.some(check => setupUnknown(s, check).length > 0)
      return `${isUnsure ? '' : 'OK '}${label}${details ? ` (${details})` : ''}`
    }
    const found = plainProblems(problems, s, now, version)
    const unknown = key === 'setup' ? group.flatMap(check => setupUnknown(s, check)) : []
    return s.doctor.plain.line(label, [...found.problems, ...unknown].join(s.doctor.plain.and), found.breaks.join(s.doctor.plain.and), s.doctor.plain.next(found.steps.join(s.doctor.plain.and)))
  }).concat(checks.flatMap(check => check.check === 'ai' && check.isShown === true ? [`${agentName(s, String(check.agent))} — ${factsLine(check.facts as AgentFacts, s, String(check.agent), now)}`] : []))
    .filter(line => line !== '').join('\n')
  return { text: `${text}\n`, status }
}
