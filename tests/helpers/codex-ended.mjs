// A synthetic board file, Codex home and stand-in daemon for the tests of ended Codex terminal rows (#2037). Importing it lets
// the host's extensionless imports resolve, as each test of the board's source does.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

const { EN } = await import('../../hooks/strings-en.ts')
const { SURFACE_IDS } = await import('../../hooks/messaging.ts')
const { parseProgress } = await import('../../hooks/parse.ts')
const { sessionState } = await import('../../hooks/serve.ts')
const { buildView } = await import('../../hooks/view.ts')
// Loaded apart, so on the code before this change each test fails by itself.
const sessionsModule = await import('../../scripts/codex-sessions.ts').catch(() => ({}))
const createCodexSessions = options => {
  assert.equal(typeof sessionsModule.createCodexSessions, 'function', 'scripts/codex-sessions.ts lists the sessions')
  return sessionsModule.createCodexSessions(options)
}

export const THREAD = '11111111-2222-4333-8444-555555555555'
export const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa'
export const CLI = 'Codex CLI resume'
export const DAEMON = SURFACE_IDS.codexDaemon
// The routes a board with the live record would ship: the ended line is `reopen` on the resume surface only.
const RECORD = 'docs/validation/synthetic-codex-cli-ended.md'
export const ROUTES = [{
  agent: 'codex', kind: 'live', routes: {
    idle: { line: 'now', record: RECORD, surfaces: [DAEMON, CLI], surfaceLines: { [DAEMON]: 'afterWait', [CLI]: 'reopen' } },
    working: { line: 'stepEnd', record: null, surfaces: [] },
    ended: { line: 'none', record: RECORD, surfaces: [CLI], surfaceLines: { [CLI]: 'reopen' } },
  },
}]
// The same board with the ended record off: #2054's idle rows only.
export const ENDED_OFF = [{ ...ROUTES[0], routes: { ...ROUTES[0].routes, ended: { line: 'none', record: null, surfaces: [] } } }]

export const pause = ms => new Promise(done => setTimeout(done, ms))
export const waitFor = async (fn, ms = 15_000, label = 'condition') => {
  const limit = Date.now() + ms
  while (Date.now() < limit) {
    const value = await fn()
    if (value) return value
    await pause(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

// A synthetic board file and Codex home. `row` writes one session's block, `history` its history file, `archive` moves that file
// as Codex's /archive does, and `lists` is the board's own listing of them, with a clock a test can move.
export const makeWorld = () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-ended-'))
  const home = join(dir, 'codex'), progress = join(dir, 'progress.md'), day = join(home, 'sessions', '2026', '11', '30')
  mkdirSync(day, { recursive: true })
  mkdirSync(join(home, 'archived_sessions'))
  const rows = new Map()
  let clock = Date.now()
  const save = () => writeFileSync(progress, `## Synthetic\n${[...rows.values()].join('\n')}\n`)
  const name = id => `rollout-2026-11-30T00-00-00-${id}.jsonl`
  const world = {
    dir, home, progress,
    file: id => join(day, name(id)),
    // mark: what the reporter writes for an end the daemon's unload ran.
    row: (id, state, { mark = state === 'ended', updated = Date.now() - 60_000, title = `Task ${id.slice(0, 4)}`, steps = '- [ ] Next step' } = {}) => {
      const short = createHash('sha256').update(id).digest('hex').slice(0, 8)
      rows.set(id, `<!-- auto session=${short} agent=codex source=codex-local state=${state} updated=${new Date(updated).toISOString()} resume=${id}${mark ? ' endedby=daemon' : ''} -->\n### ${title}\n${steps}\n<!-- /auto session=${short} -->`)
      save()
    },
    unrow: id => { rows.delete(id); save() },
    history: (id, originator = 'codex-tui') => writeFileSync(join(day, name(id)), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir, ...(originator === null ? {} : { originator }) } })}\n`),
    archive: id => renameSync(join(day, name(id)), join(home, 'archived_sessions', name(id))),
    unarchive: id => renameSync(join(home, 'archived_sessions', name(id)), join(day, name(id))),
    remove: id => unlinkSync(join(day, name(id))),
    read: () => readFileSync(progress, 'utf8'),
    write: text => writeFileSync(progress, text),
    advance: ms => { clock += ms },
    lists: () => createCodexSessions({ home, read: () => readFileSync(progress, 'utf8'), now: () => clock }),
    view: (s = EN) => buildView(parseProgress(readFileSync(progress, 'utf8')), [], null, Date.now(), 0, {}, s),
    stateOf: id => sessionState(world.view(), 'codex', id),
    close: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) } catch {} },
  }
  save()
  return world
}
export const withWorld = async fn => {
  const world = makeWorld()
  try { return await fn(world) } finally { world.close() }
}
// A candidate: an ended row the daemon's unload ended, with its history file.
export const candidate = (world, id = THREAD, { originator, ...over } = {}) => { world.row(id, 'ended', over); world.history(id, originator) }
// The stand-in daemon.
const codexMock = fileURLToPath(new URL('./codex-daemon-mock.mjs', import.meta.url))
export const readCalls = log => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.trim() !== '').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) : []
export const mockDaemon = (dir, name, config = {}) => {
  const sub = join(dir, name)
  mkdirSync(sub, { recursive: true })
  const file = join(sub, 'mock.json'), log = join(sub, 'rpc.log'), person = join(sub, 'person')
  writeFileSync(file, JSON.stringify({ log, status: 'idle', start: 'ack', turn: 'turn-busy', unloadDelay: 150, loaded: [THREAD], person, ...config }))
  return {
    executable: codexMock, file, env: { ...process.env, CODEX_MOCK_CONFIG: file, AGENT_BOARD_TEST_PID: String(process.pid) },
    // A person's window is open on the thread, or not: with it the daemon lists the thread.
    open: () => writeFileSync(person, ''),
    shut: () => { if (existsSync(person)) unlinkSync(person) },
    starts: () => readCalls(log).filter(one => one.method === 'turn/start').length,
  }
}
