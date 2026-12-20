import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { EN } from '../hooks/strings-en.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { ZH_CN } from '../hooks/strings-zh-cn.ts'
import { startOwnAsync } from '../scripts/child-start.mjs'
import { identityOf, privateRuntimeFolderAsync, RUNTIME_FOLDER_ENV } from '../scripts/runtime-folder.ts'
import { openBoardView, pageDom } from './e2e/lib/surfaces.mjs'

const banner = 'Saving is blocked by a lock a crash left behind. Repair moves it aside, deleting nothing.'
const busy = 'Another Agent Board program is saving right now, so nothing was moved. Press again soon.'
const failed = 'Repair did not work. Run agent-board doctor --fix in a terminal to see why.'
const progressText = '## Synthetic\n### Check the board\n- [ ] Finish the step\n'
const dead = 2 ** 31 - 1
const owner = pid => JSON.stringify({ version: 1, pid, token: 'a'.repeat(32) })
const age = file => utimesSync(file, new Date(), new Date(Date.now() - 60_000))
const phone = '192.168.50.2'

const call = (url, path = '/', body, headers = {}) => new Promise((resolve, reject) => {
  const req = request({ hostname: '127.0.0.1', port: url.port, path: path === '/' ? url.pathname + url.search : path,
    method: body === undefined ? 'GET' : 'POST', headers: { host: url.host, 'x-board-token': url.searchParams.get('t'),
      'content-type': 'application/json', ...headers } }, res => {
    res.setEncoding('utf8')
    let content = ''
    res.on('data', chunk => { content += chunk })
    res.on('end', () => resolve({ status: res.statusCode, body: path === '/' ? content : JSON.parse(content) }))
    res.on('error', reject)
  })
  req.on('error', reject)
  req.setTimeout(8000, () => req.destroy(new Error(`Timed out on ${path}`)))
  req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
})

const fixture = (run, fault = '') => async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-lock-banner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const progress = join(dir, 'progress.md'), lock = `${progress}.agent-board-lock`, gate = `${lock}.recover`
  const script = join(dir, 'board.mjs'), preload = join(dir, 'fault.cjs'), runtime = join(dir, 'runtime')
  mkdirSync(runtime, { mode: 0o700 })
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, ...codexHomes(dir), CLAUDE_CONFIG_DIR: dir,
    CLAUDE_PROGRESS_FILE: progress, XDG_RUNTIME_DIR: runtime, AGENT_BOARD_TEST_PID: String(process.pid) }
  if (process.platform === 'win32') {
    const folder = await privateRuntimeFolderAsync(join(runtime, 'agent-board'))
    const identity = identityOf(folder)
    if (identity === undefined) throw new Error('Fixture runtime folder disappeared')
    // The module's latest handoff is shared, so each fixture passes its own verified folder.
    env[RUNTIME_FOLDER_ENV] = JSON.stringify({ path: folder, identity })
  }
  writeFileSync(progress, progressText)
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
  writeFileSync(preload, `const fs = require('node:fs')\nconst lock = ${JSON.stringify(lock)}, progress = ${JSON.stringify(progress)}, dead = ${dead}\n${fault}\nrequire('node:module').syncBuiltinESMExports()\n`)
  const child = startOwnAsync(script, ['--serve-child', '--messages-dir', join(dir, 'messages')], {
    cwd: dir, nodeArgs: ['-r', preload], env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const closed = once(child, 'close')
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  try {
    const lines = createInterface({ input: child.stdout })
    let timer
    const started = Promise.race([
      once(lines, 'line').then(([line]) => new URL(line)),
      closed.then(([code]) => { throw new Error(`Board startup exited ${code}: ${stderr}`) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Board startup timed out: ${stderr}`)), 12_000) }),
    ])
    const url = await started.finally(() => clearTimeout(timer))
    const post = (path, body = {}) => call(url, path, body, { origin: url.origin })
    const read = async (from = url) => {
      const response = await call(from, '/api/board')
      assert.equal(response.status, 200)
      return response.body.model
    }
    const draw = async (from = url, beforeActReply) => {
      const page = await call(from)
      assert.equal(page.status, 200)
      const responses = []
      const dom = await pageDom(page.body, await read(from), async ({ path, body }) => {
        const response = await call(from, path, body, { origin: from.origin })
        responses.push({ path, ...response, body: { ...response.body } })
        if (path === '/api/act' && beforeActReply) await beforeActReply()
        return { ok: response.status < 400, status: response.status, json: async () => response.body }
      })
      return Object.assign(dom, { responses })
    }
    const tickBody = async () => {
      const row = (await read()).groups.flatMap(group => group.rows).find(row => row.title === 'Check the board')
      const step = row.steps.find(step => step.text === 'Finish the step')
      return { type: 'tick', key: step.tickKey || row.key, text: step.text, fp: step.tickFp || row.tickFp, line: step.fileLine }
    }
    const asides = () => readdirSync(dir).filter(name => name.endsWith('.aside'))
    await run({ dir, url, progress, lock, gate, post, read, draw, tickBody, asides })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
}

const stuck = (lock, gate) => {
  writeFileSync(lock, owner(dead))
  age(lock)
  if (gate !== undefined) writeFileSync(gate, owner(dead))
}
const repairButton = page => page.buttons(page.node('board')).find(button => button.textContent === 'Repair')

describe('lock banner', { concurrency: 4 }, () => {
  test('a healthy board shows no lock banner', fixture(async f => {
    assert.equal((await f.read()).isSharedLockBlocked, undefined)
    const page = await f.draw()
    assert.equal(page.text().includes(banner), false)
    assert.equal(repairButton(page), undefined)
  }))

  test("a busy lock shows the banner, not 'another program has it open'", fixture(async f => {
    const page = await f.draw()
    // The page opens on Needs you (#2254); the step's tick is under All.
    openBoardView(page, 'all', EN.pgOthers)
    const tick = page.buttons(page.node('board')).find(button => button.textContent === EN.serveTickNext('Finish the step'))
    assert.ok(tick)
    assert.equal(page.reveal(tick), true)
    stuck(f.lock, f.gate)
    tick.click()
    await page.flush()
    const press = page.responses.find(response => response.path === '/api/act')
    assert.equal(press.status, 409)
    assert.equal(press.body.note, busy)
    const blocked = await f.read()
    assert.equal(blocked.isSharedLockBlocked, true)
    await page.redraw(blocked)
    assert.equal(page.text().split(banner).length, 2)
    assert.equal(page.text().split(busy).length, 2)
    assert.ok(repairButton(page))
  }))

  test('a refused press shows its note after the lock clears before the next read', fixture(async f => {
    let repair
    const page = await f.draw(f.url, async () => { repair = await f.post('/api/repair-lock') })
    assert.equal(page.visible().includes(banner), false)
    openBoardView(page, 'all', EN.pgOthers)
    const tick = page.buttons(page.node('board')).find(button => button.textContent === EN.serveTickNext('Finish the step'))
    assert.ok(tick)
    assert.equal(page.reveal(tick), true)
    stuck(f.lock, f.gate)
    tick.click()
    await page.flush()
    const press = page.responses.find(response => response.path === '/api/act')
    assert.equal(press.status, 409)
    assert.equal(press.body.isSharedLockBlocked, true)
    assert.equal(press.body.note, busy)
    assert.equal(repair.status, 200)
    // Before any redraw: the next read may come back unchanged and draw nothing.
    assert.ok(page.visible().includes(busy), 'the refused press shows its note before the board is drawn again')
    const recovered = await f.read()
    assert.equal(recovered.isSharedLockBlocked, undefined)
    await page.redraw(recovered)
    assert.equal(page.visible().includes(banner), false)
    assert.match(readFileSync(f.progress, 'utf8'), /\[ \] Finish the step/)
    assert.ok(page.visible().includes(busy), 'the refused press should still show its note')
  }))

  test('a fresh lock a live program holds shows no crash banner on the page', fixture(async f => {
    const page = await f.draw()
    openBoardView(page, 'all', EN.pgOthers)
    const tick = page.buttons(page.node('board')).find(button => button.textContent === EN.serveTickNext('Finish the step'))
    assert.ok(tick)
    assert.equal(page.reveal(tick), true)
    const writer = spawn(process.execPath, ['-e', `
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ version: 1, pid: process.pid, token: 'a'.repeat(32) }), { flag: 'wx' })
      process.send('locked')
      setInterval(() => {}, 1000)
    `, f.lock], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
    const closed = once(writer, 'close')
    try {
      const [ready] = await Promise.race([once(writer, 'message', { signal: AbortSignal.timeout(8000) }), closed])
      assert.equal(ready, 'locked')
      tick.click()
      await page.flush()
      const press = page.responses.find(response => response.path === '/api/act')
      assert.equal(press.status, 409)
      assert.equal(readFileSync(f.lock, 'utf8'), owner(writer.pid))
      assert.equal(page.text().includes(banner), false)
      assert.equal(press.body.isSharedLockBlocked, undefined)
      const model = await f.read()
      assert.equal(model.isSharedLockBlocked, undefined)
      await page.redraw(model)
      assert.equal(page.text().includes(banner), false)
      assert.equal(repairButton(page), undefined)
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill()
      await closed
    }
  }))

  test("the repair button never moves a live owner's lock", fixture(async f => {
    stuck(f.lock, f.gate)
    assert.equal((await f.post('/api/act', await f.tickBody())).status, 409)
    const page = await f.draw()
    writeFileSync(f.lock, owner(process.pid))
    const original = readFileSync(f.lock)
    repairButton(page).click()
    await page.flush()
    assert.deepEqual(page.responses.find(response => response.path === '/api/repair-lock'),
      { path: '/api/repair-lock', status: 409, body: { note: busy } })
    assert.ok(page.text().includes(busy))
    assert.equal(repairButton(page).disabled, false)
    assert.deepEqual(readFileSync(f.lock), original)
    assert.deepEqual(f.asides(), [])
  }))

  test('the repair button moves a stuck lock and its gate aside', fixture(async f => {
    stuck(f.lock, f.gate)
    const result = await f.post('/api/repair-lock')
    assert.equal(result.status, 200)
    assert.equal(result.body.note, EN.sharedLockRepaired)
    assert.equal(existsSync(f.lock), false)
    assert.equal(existsSync(f.gate), false)
    const names = f.asides()
    assert.equal(names.length, 2)
    for (const name of names) {
      assert.match(name, /^progress\.md\.agent-board-lock(?:\.recover)?\.doctor-\d{8}T\d{9}Z\.aside$/)
      assert.equal(readFileSync(join(f.dir, name), 'utf8'), owner(dead))
    }
  }))

  test('after repair the banner goes and the failed press can be retried', fixture(async f => {
    const action = await f.tickBody()
    stuck(f.lock, f.gate)
    assert.equal((await f.post('/api/act', action)).status, 409)
    const page = await f.draw()
    assert.ok(repairButton(page))
    repairButton(page).click()
    await page.flush()
    assert.ok(page.requests.some(({ path }) => path === '/api/repair-lock'))
    await page.redraw(await f.read())
    assert.equal(page.text().includes(banner), false)
    assert.equal(repairButton(page), undefined)
    assert.equal((await f.post('/api/act', action)).status, 200)
    assert.match(readFileSync(f.progress, 'utf8'), /\[x\] Finish the step/)
  }))

  test('a failed repair says so and leaves the lock', fixture(async f => {
    stuck(f.lock)
    const result = await f.post('/api/repair-lock')
    assert.equal(result.status, 500)
    assert.equal(result.body.note, failed)
    assert.equal(readFileSync(f.lock, 'utf8'), owner(dead))
    assert.deepEqual(f.asides(), [])
  }, `const rename = fs.renameSync
fs.renameSync = (from, to) => {
  if (from === lock) throw Object.assign(new Error('injected rename refusal'), { code: 'EPERM' })
  return rename(from, to)
}`))

  test('a lock younger than the stale time is not moved', fixture(async f => {
    const original = Buffer.alloc(92)
    writeFileSync(f.lock, original)
    assert.deepEqual(await f.post('/api/repair-lock'), { status: 409, body: { note: busy } })
    assert.deepEqual(readFileSync(f.lock), original)
    assert.deepEqual(f.asides(), [])
  }))

  test('a lock whose owner cannot be checked is not moved', fixture(async f => {
    stuck(f.lock)
    assert.deepEqual(await f.post('/api/repair-lock'), { status: 500, body: { note: failed } })
    assert.equal(readFileSync(f.lock, 'utf8'), owner(dead))
    assert.deepEqual(f.asides(), [])
  }, `const kill = process.kill
process.kill = (pid, signal) => {
  if (pid === dead && signal === 0) throw Object.assign(new Error('injected owner lookup refusal'), { code: 'EPERM' })
  return kill(pid, signal)
}`))

  test("the repair route takes only the computer's own page", fixture(async f => {
    const route = '/api/repair-lock', origin = f.url.origin
    assert.equal((await call(f.url, route, {})).status, 403)
    assert.equal((await call(f.url, route, {}, { origin: 'https://elsewhere.test' })).status, 403)
    assert.equal((await call(f.url, route, {}, { origin, 'x-board-token': 'wrong' })).status, 403)
    assert.equal((await call(f.url, route, 'x=1', { origin, 'content-type': 'application/x-www-form-urlencoded' })).status, 415)
    assert.equal((await call(f.url, route, {}, { origin, host: `elsewhere.test:${f.url.port}` })).status, 421)
    const lan = await call(f.url, '/api/lan', { address: phone })
    assert.equal(lan.status, 200)
    const url = new URL(lan.body.url)
    stuck(f.lock, f.gate)
    assert.equal((await f.post('/api/act', await f.tickBody())).status, 409)
    const page = await f.draw(url)
    assert.ok(page.text().includes(banner))
    assert.equal(repairButton(page), undefined)
    assert.equal((await call(url, route, {}, { origin: url.origin })).status, 403)
  }, `const os = require('node:os'), http = require('node:http')
os.networkInterfaces = () => ({ fixture: [{ address: '${phone}', family: 'IPv4', internal: false }] })
const listen = http.Server.prototype.listen
http.Server.prototype.listen = function (port, host, ...rest) {
  return listen.call(this, port, host === '${phone}' ? '127.0.0.1' : host, ...rest)
}`))

  test('a busy file that is not the lock keeps its own words', fixture(async f => {
    const action = await f.tickBody()
    await f.read()
    writeFileSync(join(f.dir, 'refuse-read'), '')
    const result = await f.post('/api/act', action)
    assert.equal(result.status, 409)
    assert.equal(result.body.note, EN.boardLocked(EN.fileProgress))
    rmSync(join(f.dir, 'refuse-read'))
    assert.equal((await f.read()).isSharedLockBlocked, undefined)
    assert.equal(repairButton(await f.draw()), undefined)
  }, `const read = fs.readFileSync
fs.readFileSync = (file, ...args) => {
  if (file === progress && fs.existsSync(require('node:path').join(process.cwd(), 'refuse-read'))) {
    throw Object.assign(new Error('injected busy file'), { code: 'EBUSY' })
  }
  return read(file, ...args)
}`))

  test('a busy question-files lock keeps the busy wording', fixture(async f => {
    const session = 'a1b2c3d4'
    const question = 'Blue or green?'
    const legacy = `${session} 0 ${question}`
    writeFileSync(f.progress, `${progressText}\n<!-- auto session=${session} agent=codex state=waiting updated=${new Date().toISOString()} -->\n### Choose a color\n- [?] ${question}\n<!-- /auto session=${session} -->\n`)
    const action = await f.tickBody()
    // The press's fresh view can migrate the acknowledgement once progress has settled.
    await delay(1100)
    const lockName = 'progress-questions.json.agent-board-lock'
    const lock = join(f.dir, lockName)
    writeFileSync(lock, owner(process.pid))
    writeFileSync(join(f.dir, 'progress-answered.json'), JSON.stringify({ answered: [legacy] }))
    const result = await f.post('/api/act', action)
    const ledger = JSON.parse(readFileSync(join(f.dir, 'progress-questions.json'), 'utf8'))
    assert.match(ledger.legacy[legacy], /^question:/)
    assert.deepEqual(result, { status: 409, body: { note: EN.boardStorageFailed(EN.fileNamed(lockName), EN.storageBusy) } })
    assert.equal(readFileSync(lock, 'utf8'), owner(process.pid))
    rmSync(lock)
    assert.equal((await f.read()).isSharedLockBlocked, undefined)
    const page = await f.draw()
    assert.equal(page.text().includes(banner), false)
    assert.equal(repairButton(page), undefined)
  }))

  test('the repair button touches only the shared lock and its gate', fixture(async f => {
    stuck(f.lock, f.gate)
    const leftovers = [join(f.dir, 'progress-settings.json.agent-board.lock'), `${f.progress}.${dead}.aaa.board-tmp`]
    for (const path of leftovers) stuck(path)
    assert.equal((await f.post('/api/repair-lock')).status, 200)
    for (const path of leftovers) assert.equal(readFileSync(path, 'utf8'), owner(dead))
    assert.equal(f.asides().length, 2)
  }))

  test('each lock banner is 90 characters or less in every language', () => {
    for (const words of [EN, ZH_TW, ZH_CN]) {
      for (const text of [words.sharedLockBanner, words.sharedLockTerminal, words.sharedLockBusy,
        words.sharedLockRepairFailed, words.sharedLockRepaired, words.sharedLockRepair]) {
        assert.equal(typeof text, 'string')
        assert.ok(text.length > 0 && [...text].length <= 90, text)
        assert.doesNotMatch(text, /\b[A-Z][A-Z0-9_]{2,}\b/)
      }
    }
  })
})
