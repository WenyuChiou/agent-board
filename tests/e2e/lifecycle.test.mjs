import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { BOARD_SCRIPT } from '../../hooks/board-script.ts'
import { CONNECT_BOOTSTRAP, CONNECT_EXECUTE, workerRequest, workerStage } from '../../hooks/connect-worker.ts'
import { ZH_TW } from '../../hooks/i18n.ts'
import { setupPrograms } from '../helpers/setup-programs.mjs'
import { capsOf } from '../kit/check-caps.mjs'
import { heavyProgress } from '../kit/heavy-progress.mjs'
import { home0251, isBoardOf } from '../kit/home-0251.mjs'
import { standIn } from '../kit/open-count.mjs'
import { isReleaseScript, itemFault, itemRoute, workerText } from '../kit/lifecycle-checks.mjs'
import { boardScriptAt, BrowserStartError, coldOpenMs, readInBrowser, warmBrowser } from '../kit/page-measure.mjs'
import { COLD_DRAW_CI_MS, SERVE_FIRST_BYTES, SERVE_LIST_MS } from './lib/budget.mjs'
import { seenWithin } from './lib/expect.mjs'
import { NATIVE_RECEIVERS } from './lib/hub.mjs'
import { spawnIsolated } from './lib/spawn.mjs'
import { isZombie, run, runProcess, serve } from './lib/surfaces.mjs'
import { makeWorld } from './lib/world.mjs'
import { block } from './lib/writers.mjs'

const fromRepo = name => fileURLToPath(new URL('../../' + name, import.meta.url))
const launcher = fromRepo('bin/agent-board.mjs')
const setupQuestion = '要設定這些嗎？[Y/n]'
const lang = 'zh-TW'
const question = 'Ship the synthetic gateway now?'
const answer = 'Yes, ship the synthetic gateway.'
const instruction = 'Check the synthetic gateway routes again.'
const title = 'Rehearse the gateway'
const agentSession = '60300000-2222-4333-8444-555555555555'
const idleSession = '60300000-2222-4333-8444-555555555556'
const setupHome = () => makeWorld({ lang })
let hugePreset
const command = (world, args, input, entry = launcher) => runProcess(process.execPath, [entry, ...args], {
  cwd: world.root, env: world.env, input,
})
const output = result => result.stdout + result.stderr
const lines = text => capsOf(text).lines
const isRunning = pid => { try { process.kill(pid, 0) } catch { return false } return !isZombie(pid) }
const hash = path => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : undefined
const questions = text => text.split(/\r?\n/).filter(line => /\[(?:Y\/n|y\/N)\]/.test(line))
const ok = (result, action) => {
  if (result.status === 0) return
  const diagnostic = output(result).match(/\b(?:EACCES|EPERM|ENOENT|EADDRINUSE|LOCK_BUSY|WORKER_EXECUTION_FAILED)\b/)?.[0]
  assert.fail(action + ' exited ' + (result.status ?? result.signal) + (diagnostic ? ' (' + diagnostic + ')' : ''))
}
const shell = world => {
  // A pipe carrying one answer stands in for the terminal. Only setup and the npm launcher see it.
  const tty = world.write('lifecycle-terminal.mjs', "if (/[\\\\/]bin[\\\\/]agent-board\\.mjs$/.test(process.argv[1] || '')) {\n  process.stdin.isTTY = true\n  process.stdout.isTTY = true\n}\n")
  world.env.NODE_OPTIONS += ' --import=' + pathToFileURL(tty).href
  world.env.AGENT_BOARD_SETUP_TTY = '1'
}
const configure = (world, shape) => {
  setupPrograms(world.root, world.env, shape === 'plugin' ? ['claude'] : [])
  shell(world)
}
const installArgs = world => ['--home', world.home, '--progress-file', world.path, '--lang', lang]

// The same release-owned file writer that /progress connect runs through its host.
const pluginConnect = async (world, mode) => {
  const digest = createHash('sha256').update(BOARD_SCRIPT).digest('hex')
  const created = await run(world, [digest], { code: CONNECT_BOOTSTRAP, isCommonJs: true })
  ok(created, 'Claude worker bootstrap')
  const stage = workerStage(JSON.parse(created.stdout), digest)
  assert.ok(stage, 'Claude worker stage')
  try {
    writeFileSync(stage.file, BOARD_SCRIPT)
    const request = workerRequest({ mode, home: world.home, progress: world.path, lang, node: process.version })
    const result = await run(world, [digest, JSON.stringify(stage), request], { code: CONNECT_EXECUTE })
    ok(result, 'Claude /progress connect ' + mode)
    // The worker writes { state, result } and the text a person reads is result.text.
    const reply = JSON.parse(result.stdout)
    workerText(reply)
    return reply
  } finally { if (existsSync(stage.directory)) rmSync(stage.directory, { recursive: true, force: true }) }
}

const onboard = async (world, shape) => {
  configure(world, shape)
  const args = ['setup', ...installArgs(world)]
  // The world allocates empty directories for several hosts. Start with only the chosen host.
  for (const name of ['CODEX_HOME', 'HERMES_HOME', 'GROK_HOME', 'OPENCLAW_STATE_DIR']) rmdirSync(world.env[name])
  if (shape === 'setup') args.push('--agent', 'cursor')
  const result = await command(world, args, 'y\n')
  ok(result, 'Initial setup')
  if (shape === 'plugin') assert.ok(world.exists('plugins/installed_plugins.json'), 'Claude stand-in installed the plugin')
  return output(result)
}

const useBoard = async (world, shape) => {
  world.script = shape === 'setup' ? join(world.home, '.agent-board', 'agent-board.mjs') : join(world.claudeDir, 'agent-board.mjs')
  if (shape === 'plugin') {
    rmSync(world.script)
    await pluginConnect(world, 'connect')
  }
  const owned = readFileSync(world.script, 'utf8')
  if (process.platform === 'win32') {
    world.env.AGENT_BOARD_TEST_FRONT = world.write('front.mjs', "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.E2E_FRONT_LOG, process.argv[2])\n")
    world.env.E2E_FRONT_LOG = join(world.root, 'fronted')
  }
  return { owned, opened: standIn(world), viewArgs: shape === 'plugin' ? ['--progress-file', world.path] : ['--data-dir', dirname(world.script)] }
}

// When Windows cannot keep a detached child, the later checks can still use the
// real server held in the test's job. This never counts as a successful open.
const foregroundBoard = world => {
  let child, closed
  world.cleanups.push(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  return serve.start(world, [], {
    launch: async () => {
      child = spawnIsolated(process.execPath, [world.script, '--serve-child'], {
        cwd: world.root, env: world.env, stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stderr.resume()
      closed = new Promise(resolve => child.once('close', resolve))
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The foreground board never became ready')), 8000)
        let data = ''
        child.stdout.setEncoding('utf8').on('data', chunk => {
          data += chunk
          if (!/^http:\/\/127\.0\.0\.1:\d+\/\?t=\S+\r?$/m.test(data)) return
          clearTimeout(timer)
          resolve()
        })
        child.once('error', error => { clearTimeout(timer); reject(error) })
        child.once('close', () => { clearTimeout(timer); reject(new Error('The foreground board exited before startup')) })
      })
      return { status: 0, stdout: '', stderr: '' }
    },
  })
}

const askPage = async (server, headers, signal = AbortSignal.timeout(5000)) => {
  const url = new URL(server.url)
  return fetch(new URL('/api/board', url), {
    headers: { 'x-board-token': url.searchParams.get('t'), ...headers }, signal,
  })
}

// Each hidden page needs its own id: the server retires a page id once a newer page replaces it, and answers a
// retired id's poll with { moved: true } and no ETag.
let hiddenPages = 0
const hidePage = async server => {
  const headers = { 'x-board-page': 'p-lifecycle-hidden-' + ++hiddenPages, 'x-board-visible': '0' }
  const first = await askPage(server, headers)
  assert.equal(first.status, 200, 'Hidden page got its first board')
  await first.arrayBuffer()
  const etag = first.headers.get('etag')
  assert.ok(etag, 'Hidden page board ETag')
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(4000)])
  const held = askPage(server, { ...headers, 'if-none-match': etag, 'x-board-wait': '1' }, signal)
    .then(async response => {
      if (response.status === 200) return { ...await response.json(), receivedAt: performance.now() }
      await response.arrayBuffer()
      return null
    })
    .catch(() => null)
  // The first request already registered this exact page as hidden. The held request models its next poll.
  return { held, stop: async () => { abort.abort(); await held } }
}

const snapshot = async server => (await server.get('/api/board')).json()
const waitForReceipt = (server, id, wanted) => seenWithin(
  async () => (await snapshot(server)).messaging.messages.find(message => message.id === id)?.status,
  status => status === wanted, 5000,
)
const sendFromPage = async (server, cardText, text) => {
  await server.page()
  const dom = server.dom
  const isSend = button => button.getAttribute('data-nav') === null && button.textContent.startsWith('傳給 ')
  const isWrite = button => button.textContent === ZH_TW.pgWriteOwn
  const card = dom.cards().find(one => one.textContent.includes(cardText) && dom.buttons(one).some(button => isWrite(button) || isSend(button)))
  assert.ok(card, 'The board shows the message composer')
  const own = dom.buttons(card).find(isWrite)
  if (own) {
    assert.ok(dom.reveal(own), 'The custom answer action can be opened')
    own.click()
  }
  const composer = dom.cards().find(one => one.textContent.includes(cardText) && dom.buttons(one).some(isSend)) ?? card
  const send = dom.buttons(composer).find(isSend)
  assert.ok(send && dom.reveal(send), 'The composer offers a native send')
  const field = dom.inputs(composer)[0]
  assert.ok(field, 'The composer has a text field')
  field.value = text
  send.click()
  await dom.flush()
  const request = dom.requests.at(-1)
  assert.ok(request?.body.type === 'message', 'The page sent a message action')
  return request.body.id
}

const requireCap = (problems, label, value, limit) => {
  if (value > limit) problems.push(label + ' ' + Math.round(value) + ' > ' + limit)
}
const check = (id, title, runStep) => ({ id, title, runStep })
const steps = [
  check(1, 'setup on an empty home prints 8 lines or less and asks once', async state => {
    const onboarding = state.start === 'fresh' ? state.world : setupHome()
    let result
    try { result = await onboard(onboarding, state.shape) } finally {
      if (onboarding !== state.world) await onboarding.close()
    }
    assert.ok(questions(result).length === 1 && result.includes(setupQuestion), 'Initial setup question count: ' + questions(result).length)
    assert.ok(lines(result) <= 8, 'Initial setup printed ' + lines(result) + ' lines')
  }),
  check(2, 'first open launches once, is usable within 4,000 ms (8,000 ms on a CI runner), and opens on 需要你', async (state, t) => {
    const { world } = state
    const board = state.board = await useBoard(world, state.shape)
    block(world, { agent: 'codex', resume: agentSession, dir: world.root, title, state: 'waiting', steps: ['- [?] ' + question] })
    state.launch = async args => {
      const result = await command(world, [...board.viewArgs, '--serve', ...args])
      if (output(result).includes(ZH_TW.serveJobLocked)) state.isColdBlocked = true
      else ok(result, 'Board open')
      return result
    }
    const began = process.hrtime.bigint()
    try {
      state.server = await serve.start(world, [], { launch: () => state.launch([]) })
    } catch (error) {
      if (!state.isColdBlocked) throw error
      state.server = await foregroundBoard(world)
      return 'Windows sandbox refused detached board startup'
    }
    const { launches, windows, lines: records } = board.opened.read()
    assert.deepEqual([launches, windows], [1, 1], 'Cold launch and window counts')
    const launchMs = Number(BigInt(records.find(one => one.kind === 'launch').at) - began) / 1e6
    // The limit covers a cold browser start too (slow on Linux runners). The browser reports the time from `began`,
    // before the board's launch, to its own start, so the total below runs from before the launch through the first drawn frame.
    const page = await readInBrowser(state.server.url, { limitMs: 30_000, pollMs: 40, since: began })
    const failures = []
    const coldMs = coldOpenMs(page)
    // The parts are printed too, so a stall shows whether it was in the launch, the browser start or the first draw.
    t.diagnostic(`cold draw ms: ${Math.round(coldMs)} (launch ${Math.round(launchMs)}, browser start ${Math.round(page.startMs)}, first draw ${Math.round(page.firstDrawnMs)})`)
    // G3 (#2190) is 4,000 ms on the owner's computer. A shared CI runner gets COLD_DRAW_CI_MS (budget.ts): this total holds
    // the launch and a real browser's start and first draw, more than the page-open time the start-up journey takes.
    requireCap(failures, 'cold draw ms', coldMs, process.env.CI ? COLD_DRAW_CI_MS : 4000)
    if (!page.defaultView.some(view => view.startsWith(ZH_TW.pgNeeds))) failures.push('the active first view is not 需要你')
    assert.ok(!failures.length, failures.join(', '))
  }),
  check(3, 'a second run with the page minimized launches nothing', async ({ board, server, launch, world, isColdBlocked }, t) => {
    if (isColdBlocked) return 'No cold-launched window to minimize in this sandbox'
    const page = await hidePage(server)
    try {
      const before = board.opened.read().launches
      const began = performance.now()
      ok(await launch([]), 'Warm open')
      const elapsed = performance.now() - began
      t.diagnostic('warm return ms: ' + Math.round(elapsed))
      const failures = []
      requireCap(failures, 'extra launches', board.opened.read().launches - before, 0)
      requireCap(failures, 'warm return ms', elapsed, 1500)
      if (process.platform === 'win32') {
        const marker = world.env.E2E_FRONT_LOG
        if (!existsSync(marker)) failures.push('the hidden window was not brought forward')
        else {
          const focused = await page.held
          assert.ok(focused?.front === readFileSync(marker, 'utf8'), 'The existing window heard the front mark')
          const frontMs = focused.receivedAt - began
          t.diagnostic('window front ms: ' + Math.round(frontMs))
          requireCap(failures, 'window front ms', frontMs, 1500)
        }
      }
      assert.ok(!failures.length, failures.join(', '))
    } finally { await page.stop() }
  }),
  check(4, 'the huge preset stays within the first reply and first draw caps', async ({ world, server, isColdBlocked }, t) => {
    const original = world.read('progress.md')
    try {
      const huge = hugePreset ??= heavyProgress('huge', { now: world.now })
      world.write('progress.md', huge)
      // The page's own first request: the compact answer, without the rows of the folded shelves (#2291).
      const response = await server.get('/api/board', { first: true }).catch(error => {
        if (error.name === 'TimeoutError') assert.fail('first API request exceeded its request deadline')
        throw error
      })
      assert.equal(response.status, 200, 'First huge board request')
      const failures = []
      // G5 (#2190) as budget.ts and tests/serve-model.test.mjs define it: the first answer's size, and the middle time of
      // three requests after it. The first request also reads the new 1.5 MB file, which a shared runner took 306 ms for once.
      requireCap(failures, 'first API bytes', Buffer.byteLength(response.body), SERVE_FIRST_BYTES)
      const warm = []
      for (let n = 0; n < 3; n++) {
        const began = performance.now()
        const again = await server.get('/api/board', { first: true })
        warm.push(Math.round(performance.now() - began))
        if (again.status !== 200) failures.push('warm board request answered ' + again.status)
      }
      t.diagnostic(`first API: ${Buffer.byteLength(response.body)} bytes; warm ms ${warm.join('/')}`)
      requireCap(failures, 'warm API ms', [...warm].sort((a, b) => a - b)[1], SERVE_LIST_MS)
      const { model } = response.json()
      // The folded shelves' rows come from /api/item?shelf=, as the page loads them when a shelf opens.
      const shelved = []
      for (const name of ['stopped', 'done', 'waitingOthers', 'older']) {
        const shelf = await server.get('/api/item?shelf=' + name)
        if (shelf.status === 200) shelved.push(...(shelf.json().items ?? []))
        else failures.push('shelf ' + name + ' answered ' + shelf.status)
      }
      const items = [...(model.asks ?? []), ...(model.groups ?? []).flatMap(group => group.rows), ...shelved]
      const longest = Math.max(0, ...items.map(item => capsOf(item.contextLine ?? item.context ?? '').chars))
      requireCap(failures, 'list line characters', longest, 160)
      const longNotes = items.find(item => (item.task ?? item.title) === 'Long notes')
      assert.ok(longNotes, 'The huge preset has its long-notes task')
      const noteLine = huge.split('\n### Long notes\n')[1].split('\n')[400].slice(2)
      const probe = JSON.stringify(noteLine).slice(1, -1)
      if (response.body.includes(probe)) failures.push('the first list sent full notes')
      const item = await server.get('/api/item?key=' + encodeURIComponent(longNotes.key)).catch(error => {
        if (error.name !== 'TimeoutError') throw error
        return null
      })
      // Only the route's expected absence is the known TODO (#2143). An HTTP 500 or another answer is a fault with its own label.
      const route = itemRoute(item)
      if (route === 'error') failures.push(itemFault(item))
      else if (route === 'absent' || item.body.split(probe).length !== 2) failures.push('the item open did not return the notes once')
      const jsonStart = performance.now()
      ok(await run(world, ['--json']), 'Huge JSON')
      requireCap(failures, 'JSON ms', performance.now() - jsonStart, 1000)
      let browserSkipped
      try {
        const page = await readInBrowser(server.url, { limitMs: isColdBlocked ? 4000 : 30_000, pollMs: 40 })
        requireCap(failures, 'DOM elements', page.elements, 1500)
        requireCap(failures, 'visible characters', page.visibleChars, 6000)
        if (!page.defaultView.some(view => view.startsWith(ZH_TW.pgNeeds))) failures.push('the active first view is not 需要你')
      } catch (error) {
        // Only a Windows run that refused cold opening and whose browser never started or connected skips the draw checks,
        // for this run alone. A page that connected and never drew, or any other error, fails.
        if (!isColdBlocked || !(error instanceof BrowserStartError)) throw error
        browserSkipped = 'Chromium debugging connection unavailable in this sandbox'
      }
      if (browserSkipped) t.diagnostic(browserSkipped)
      assert.ok(!failures.length, failures.join(', '))
      return browserSkipped
    } finally { world.write('progress.md', original) }
  }),
  check(5, 'answering an agent clears the question from 需要你 and shows 已送達', async state => {
    const { world, server } = state
    let release
    const reply = new Promise(resolve => { release = resolve })
    const actor = { agent: 'codex', session: agentSession, received: [], errors: [], beforeReply: () => reply }
    const connector = await NATIVE_RECEIVERS.codex.attach({ world, server }, actor)
    try {
      await server.page()
      assert.ok(server.dom.section('needs').includes(question), 'The question started in 需要你')
      const id = await sendFromPage(server, question, answer)
      await waitForReceipt(server, id, 'accepted')
      assert.ok((await server.page()).includes('已送達'), 'The page shows 已送達')
      assert.equal(actor.received.filter(message => message.text === answer).length, 1, 'Answer deliveries')
      // The stand-in agent's next report resolves the question it just took.
      block(world, { agent: 'codex', resume: agentSession, dir: world.root, title, steps: ['- [~] Ship the synthetic gateway'] })
      await seenWithin(async () => { await server.page(); return server.dom.section('needs').includes(question) }, value => !value, 5000)
    } finally { release(); await connector.close() }
  }),
  check(6, 'an instruction to an idle stand-in starts one turn without a duplicate', async ({ world, server }) => {
    const actor = { agent: 'codex', session: idleSession, received: [], errors: [] }
    const idleTitle = 'Idle synthetic gateway'
    block(world, { agent: 'codex', session: 'a1000002', resume: actor.session, dir: world.root, title: idleTitle, state: 'working', steps: ['- [~] Ready for the next synthetic instruction'] })
    const connector = await NATIVE_RECEIVERS.codex.attach({ world, server }, actor)
    try {
      await server.openView('working')
      const id = await sendFromPage(server, idleTitle, instruction)
      await waitForReceipt(server, id, 'acknowledged')
      assert.equal(actor.received.length, 1, 'Turn starts after the instruction')
      assert.ok(actor.received[0]?.text === instruction, 'The new turn got the instruction')
    } finally { await connector.close() }
  }),
  check(7, 'a 92-NUL lock shows the banner and doctor --fix clears it', async ({ world, board, server, shape, start }) => {
    const lock = world.path + '.agent-board-lock'
    const gate = lock + '.recover'
    const task = 'Verify board repair'
    const step = 'Write after doctor'
    const progress = world.read('progress.md') + '\n## Repair\n### ' + task + '\n- [ ] ' + step + '\n'
    world.write('progress.md', progress)
    await server.openView('all', ZH_TW.pgOthers)
    // A gate left by a crash prevents automatic recovery from clearing the NUL lock before doctor can see it.
    writeFileSync(lock, Buffer.alloc(92))
    writeFileSync(gate, Buffer.alloc(92))
    const stale = new Date(world.now - 60 * 60 * 1000)
    utimesSync(lock, stale, stale)
    utimesSync(gate, stale, stale)
    try {
      await server.press(task, ZH_TW.serveTickNext(step))
      assert.equal(world.read('progress.md'), progress, 'The stuck lock blocked the board write')
      const hasBanner = (await server.page()).includes(ZH_TW.sharedLockBanner)
      // The stand-in browser rewrote the installed board script (tests/kit/open-count.mjs), so doctor would read
      // the setup records as changed (#2303). Where setup wrote this release's script, doctor reads those bytes;
      // a 0.25.1 setup home keeps the stand-in, since its own script is 0.25.1's. The stand-in comes back after.
      const standing = readFileSync(world.script)
      const isCurrent = start === 'fresh' || shape === 'plugin'
      if (isCurrent) writeFileSync(world.script, board.owned)
      let fixed
      try { fixed = await command(world, ['doctor', '--fix', '--json', ...board.viewArgs]) } finally { writeFileSync(world.script, standing) }
      const repair = JSON.parse(fixed.stdout)
      const failures = []
      if (!hasBanner) failures.push('no stuck-lock banner')
      if (existsSync(lock) || existsSync(gate) || !repair.repairs?.results.some(one => one.code === 'LOCK_STUCK' && one.status === 'moved') || repair.probe?.status !== 'passed') {
        failures.push('doctor --fix did not clear the lock (exit ' + fixed.status + ')')
      } else {
        await server.press(task, ZH_TW.serveTickNext(step))
        if (!world.read('progress.md').includes('- [x] ' + step)) failures.push('board write did not persist after repair')
      }
      // A 0.25.1 home holds 0.25.1's Cursor files until step 8 updates them, and no scratch home approves Codex or
      // Hermes hooks, so those findings are true there; a fresh home has none.
      const expected = start === 'fresh' ? [] : shape === 'setup' ? ['SETUP_INCOMPLETE:cursor'] : ['HOOKS_UNTRUSTED:codex', 'HOOKS_UNTRUSTED:hermes', 'SETUP_INCOMPLETE:cursor']
      const found = (repair.checks ?? []).filter(one => one.status === 'finding' || one.status === 'unavailable').map(one => one.code + (one.agent ? ':' + one.agent : '')).sort()
      if (found.join(' ') !== expected.join(' ') || fixed.status !== (expected.length ? 1 : 0)) failures.push('doctor --fix exit ' + fixed.status + ' (' + found.join(' ') + '), expected (' + expected.join(' ') + ')')
      assert.ok(!failures.length, failures.join(', '))
    } finally {
      for (const file of [lock, gate]) rmSync(file, { force: true })
    }
  }),
  check(8, 'an update from 0.25.1 asks one question of 400 characters or less and keeps settings', async state => {
    const { world, board, shape } = state
    const previous = state.previous ?? await boardScriptAt('agent-board--v0.25.1')
    const header = board.owned.split('\n', 1)[0] + '\n'
    const pinned = header + (previous.startsWith('globalThis.AGENT_BOARD') ? previous.slice(previous.indexOf('\n') + 1) : previous)
    assert.ok(isBoardOf(pinned), 'Upgrade source matches the 0.25.1 release')
    writeFileSync(world.script, pinned)
    const settings = world.write('progress-settings.json', JSON.stringify({ lang, theme: 'light' }) + '\n')
    const place = world.write('progress-window.json', JSON.stringify({ x: 25, y: 50, width: 500, height: 650 }) + '\n')
    const files = [world.path, settings, place]
    const store = state.server && (await state.server.get('/api/ping')).json().messagesDirectory
    if (store && existsSync(join(store, 'messages.json'))) files.push(join(store, 'messages.json'))
    const before = files.map(hash)
    assert.ok(before.every(Boolean), 'The data and settings exist before the update')
    let result
    try {
      if (shape === 'plugin') {
        result = { status: 0, stdout: workerText(await pluginConnect(world, 'connect')), stderr: '' }
      } else {
        // The checkout still calls itself 0.25.1. Rehearse the next package with this tree's code.
        const next = join(world.root, 'next-package')
        for (const part of ['bin', 'scripts', 'hooks']) cpSync(fromRepo(part), join(next, part), { recursive: true })
        const pkg = JSON.parse(readFileSync(fromRepo('package.json'), 'utf8'))
        if (pkg.version === '0.25.1') pkg.version = '0.25.2'
        writeFileSync(join(next, 'package.json'), JSON.stringify(pkg))
        result = await command(world, [...board.viewArgs, '--print'], 'y\n', join(next, 'bin', 'agent-board.mjs'))
      }
      const asked = questions(output(result))
      // The plugin's reply is the whole text the person reads, so all of it counts against the caps.
      const prompt = shape === 'plugin' ? output(result) : asked.length ? output(result).slice(0, output(result).indexOf(asked[0]) + asked[0].length) : ''
      const failures = []
      const installed = readFileSync(world.script, 'utf8')
      if (result.status !== 0 || isBoardOf(installed)) failures.push('the installed 0.25.1 board was not updated')
      else if (!isReleaseScript(installed, BOARD_SCRIPT)) failures.push('the installed board is not the release bytes')
      // Each cap fails by its own name, so a known symptom of one cap never hides another.
      if (asked.length > 1) failures.push('upgrade asked ' + asked.length + ' times' + shown(prompt))
      if (lines(prompt) > 6) failures.push('upgrade lines ' + lines(prompt) + ' > 6' + shown(prompt))
      if (capsOf(prompt).chars > 400) failures.push('upgrade characters ' + capsOf(prompt).chars + ' > 400' + shown(prompt))
      if (!before.every((value, index) => hash(files[index]) === value)) failures.push('saved settings or progress changed')
      assert.ok(!failures.length, failures.join(', '))
    } finally {
      // Removal runs with real, release-owned bytes even when the update check fails.
      if (isBoardOf(readFileSync(world.script, 'utf8'))) writeFileSync(world.script, board.owned)
    }
  }),
  check(9, 'remove keeps progress.md and closes owned windows', async ({ world, server, shape }) => {
    assert.ok(server.isOwned(), 'The test owns a live page before removal')
    const ownedPid = server.pid
    assert.ok(Number.isInteger(ownedPid) && ownedPid > 0, 'The owned server has a process id')
    const before = hash(world.path)
    const page = await hidePage(server)
    try {
      const result = shape === 'plugin'
        ? { status: 0, stdout: workerText(await pluginConnect(world, 'remove')), stderr: '' }
        : await command(world, ['remove', ...installArgs(world)], 'y\n')
      const failures = []
      if (result.status !== 0) failures.push('remove exit ' + result.status)
      const [, afterPrompt] = output(result).split('[y/N]')
      if (shape === 'setup' && (questions(output(result)).length !== 1 || afterPrompt === undefined)) failures.push('remove did not ask once')
      // The rest of the question's own line holds the person's answer in a terminal, so it is not a line after the question.
      const removed = shape === 'plugin' ? output(result) : (afterPrompt ?? '').replace(/^[^\n]*\n?/, '')
      if (lines(removed) > 2) failures.push('remove lines ' + lines(removed) + ' > 2' + shown(removed))
      if (before !== hash(world.path)) failures.push('progress.md changed')
      // The address file alone can go while the server runs on, so the original process itself must be gone.
      // The plugin's remove replies first and a child of it stops the page (#2146), so the original process gets 15 s to end.
      const ended = await seenWithin(() => !server.isOwned() && !isRunning(ownedPid), value => value, 15000).then(() => true, () => false)
      if (!ended) failures.push('the owned page server is still running')
      if (existsSync(world.script)) failures.push('the installed board script remains')
      assert.ok(!failures.length, failures.join(', '))
    } finally { await page.stop() }
  }),
]

const completed = new Map(steps.map(step => [step.id, 0]))
const waiting = new Set()
// Remove each entry when its missing behavior lands. Every TODO runs the same checks.
// An entry holds for the shape and start it names (all when it names none); a part of a failure is known when an entry that holds matches it.
const pending = {}
// The text a person read, JSON-escaped and cut to 800 characters, appended to a failure so the run shows it. The driver
// takes it off again before it matches the symptom.
const shown = text => ' (text ' + JSON.stringify(text.slice(0, 800)) + ')'
const shownText = / \(text "(?:[^"\\]|\\.)*"\)/g

test('the setup guide and README show the same setup, open and update on their first screens', () => {
  const read = file => readFileSync(fromRepo(file), 'utf8')
  const readme = read('README.md').split('\n## Quick start')[1]?.split('\n## ')[0] ?? ''
  const guide = read('docs/SETUP.md').split('\n## Set up from a checkout')[0]
  const commands = ['npx @wenyuchiou/agent-board@next setup', 'npx @wenyuchiou/agent-board@next']
  const newSession = 'Then open a new session of your agent and run:'
  const guidance = 'Answer `Set these up? [Y/n]` to install. To update a setup install, run the second command again; it asks only when it needs a choice.'
  // A Claude Code plugin board keeps its old version when the command runs again (bin/agent-board.mjs prints the plugin update notice).
  const pluginGuidance = 'If you installed the Claude Code plugin, update the plugin in Claude Code and reload it, then run `/progress connect`.'
  for (const [name, screen] of [['README.md', readme], ['docs/SETUP.md', guide]]) {
    assert.deepEqual(screen.split(/\r?\n/).filter(line => line.startsWith('npx ')), commands, name + ' first commands')
    assert.ok(screen.split(/\r?\n/).includes(newSession), name + ' new-session instruction')
    assert.ok(screen.split(/\r?\n/).includes(guidance), name + ' setup question and update guidance')
    assert.ok(screen.split(/\r?\n/).includes(pluginGuidance), name + ' plugin update guidance')
  }
})

// On Linux the measuring browser starts once before any timed open: a fresh Ubuntu runner's first start of it took
// 2.1 to 21.5 s in three runs without this and 0.3-0.4 s in two with it, while each world's launch, browser start and
// first draw are still timed in full.
// Windows (#2443): the first world of a run was the slow one in every journeys job log read (ten runs, ids in the pull
// request): browser start 0.9-2.4 s and first draw 2.4-15.4 s, against 0.3-0.7 s and 1.8-2.9 s in the three worlds after
// it, whose whole cold draw was 3.2-4.8 s. The warm-up above (a headless start on about:blank) never drew a page and
// was judged slower on Windows. This one starts the measuring browser as a timed read does and draws a one-element board
// page from a local server, so the browser's first start and first drawn frame are paid here, untimed and reported. The
// board's own launch and page stay cold in every timed world, and the 4,000 ms limit off CI is unchanged.
const warmPageDraw = async () => {
  const page = createServer((_, answer) => {
    answer.setHeader('content-type', 'text/html')
    answer.end('<!doctype html><title>warm-up</title><div id="shell"><div id="board"><p>warm-up</p></div></div>')
  })
  const began = performance.now()
  try {
    await new Promise((done, failed) => { page.once('error', failed); page.listen(0, '127.0.0.1', done) })
    await readInBrowser('http://127.0.0.1:' + page.address().port + '/', { limitMs: 60_000, pollMs: 40 })
    return Math.round(performance.now() - began) + ' ms'
  } catch (error) {
    // Best effort: a browser that cannot start here fails the timed read below with its own message.
    return 'failed after ' + Math.round(performance.now() - began) + ' ms (' + error.name + ')'
  } finally {
    page.closeAllConnections()
    await new Promise(done => page.close(done))
  }
}
before(async t => {
  if (process.platform !== 'win32') return void await warmBrowser()
  t.diagnostic('browser warm-up draw: ' + await warmPageDraw())
})

for (const shape of ['setup', 'plugin']) {
  for (const start of ['fresh', '0.25.1']) {
    test(shape + ' / ' + start, async t => {
      const prior = start === '0.25.1' ? await home0251({ agent: 'cursor', lang }) : null
      const world = prior?.world ?? setupHome()
      try {
        if (prior) configure(world, shape)
        const state = { world, shape, start, previous: prior && readFileSync(prior.board, 'utf8') }
        const unexpected = []
        for (const step of steps) {
          const known = (pending[step.id] ?? []).filter(one => (!one.shape || one.shape === shape) && (!one.start || one.start === start))
          const todo = known.map(one => one.todo).join('; ') || undefined
          await t.test(step.title, todo ? { todo } : {}, async tStep => {
            try {
              const blocked = await step.runStep(state, tStep)
              if (blocked) { return tStep.skip(blocked) }
              completed.set(step.id, completed.get(step.id) + 1)
            } catch (error) {
              // An exception from a helper can include subprocess output or an authenticated URL.
              const message = String(error.message).split('\n', 1)[0]
                .replace(/https?:\/\/\S+/g, '<board URL>')
                .replace(/(?:[A-Za-z]:[\\/]|\/)(?:Users|home|tmp|private|var)[\\/][^\s]*/gi, '<isolated path>')
                .replaceAll(agentSession, '<stand-in session>')
                .replaceAll(idleSession, '<stand-in session>')
                .replaceAll(world.root, '<world>')
              // A step joins its failures with ', ': each one must be a known symptom, so a known one cannot hide a new one.
              const parts = message.replace(shownText, '').split(', ')
              if (known.length && parts.every(part => known.some(one => one.symptom.test(part)))) {
                for (const one of known) if (parts.some(part => one.symptom.test(part))) for (const issue of one.todo.match(/#\d+/g) ?? []) waiting.add(issue)
              } else if (known.length) unexpected.push(step.id)
              throw Object.assign(new Error(message || 'Unexpected assertion in the life-cycle driver'), { stack: undefined })
            }
          })
        }
        if (unexpected.length) throw Object.assign(new Error('Unexpected failures in pending steps ' + unexpected.join(', ')), { stack: undefined })
      } finally { await world.close() }
    })
  }
}

after(() => {
  const passed = [...completed.values()].filter(count => count === 4).length
  console.log(passed === steps.length
    ? 'PASS life shapes=2 starts=2 steps=9'
    : 'PARTIAL life shapes=2 starts=2 steps=' + passed + '/9 waiting:' + (waiting.size ? ' ' + [...waiting].sort().join(' ') : ''))
})
