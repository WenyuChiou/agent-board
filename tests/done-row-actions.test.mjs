import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { openBoardView, pageDom } from './e2e/lib/surfaces.mjs'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const { confirmMatches, confirmTask, isArchivable, scanBlocks, takeArchivable, takeTask } = await import('../hooks/blocks.ts')
const { boardItems, boardKey, boardScreen, boardText, emptyBoardState, fingerprint, pinned } = await import('../hooks/board.ts')
const { collectFinished } = await import('../hooks/board-json.ts')
const { parseProgress, STALE_MS } = await import('../hooks/parse.ts')
const { deriveRowState, livenessOf } = await import('../hooks/row-state.ts')
const { blockKey, hostHashOf } = await import('../hooks/session-liveness.ts')
const { doneSettle, serveAction, serveModel, servePage, sessionState } = await import('../hooks/serve.ts')
const { enrollMailbox } = await import('../hooks/hook-messages.ts')
const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { buildView } = await import('../hooks/view.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { startServer } = await import('../scripts/board-serve.ts')

const NOW = Date.parse('2026-10-20T12:00:00Z')
const MIN = 60_000
const DAY = 24 * 60 * MIN
const HOST = hostHashOf('linux', 'synthetic-host')
const GROUP = { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] }

const block = ({
  project = 'demo',
  session = 'a4000001',
  agent = 'antigravity',
  state = 'waiting',
  ageMin = 5,
  title = 'Ship finished task',
  steps = ['- [ ] Waiting for the next instruction', '- [x] Read the file', '- [x] Count the lines'],
  resume = '',
  dir = '',
  extraAttrs = '',
} = {}) => {
  const attrs = [
    `session=${session}`,
    `agent=${agent}`,
    `state=${state}`,
    `updated=${new Date(NOW - ageMin * MIN).toISOString()}`,
    resume ? `resume=${resume}` : '',
    dir ? `dir=${dir}` : '',
    extraAttrs,
  ].filter(Boolean).join(' ')
  return `## ${project}\n\n<!-- auto ${attrs} -->\n### ${title}\n${steps.join('\n')}\n<!-- /auto session=${session} -->\n`
}

const modelOf = (source, { isLan = false, gone = new Set(), staleMs = STALE_MS } = {}) => {
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN, [], {}, undefined, undefined, undefined, undefined, undefined, staleMs, undefined, gone)
  const model = serveModel(view, [], EN, new Set(), isLan, undefined, false, GROUP)
  return { view, model }
}

const startBoard = async (initialProgress, now = NOW) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-done-actions-'))
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  const path = join(dir, 'progress.md')
  writeFileSync(path, initialProgress)
  const script = join(dir, 'agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\nDate.now = () => ${now}\n${BOARD_SCRIPT}`)
  const child = spawn(process.execPath, [script, '--serve-child'], {
    env: {
      ...process.env,
      CLAUDE_PROGRESS_FILE: '',
      HOME: dir,
      USERPROFILE: dir,
      TEMP: dir,
      TMP: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      NO_COLOR: '1',
      AGENT_BOARD_TEST_PID: String(process.pid),
      XDG_RUNTIME_DIR: run,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise(done => child.once('exit', code => done(code)))
  const url = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      out += chunk
      if (out.includes('\n')) resolve(new URL(out.split('\n')[0].trim()))
    })
    exited.then(code => reject(new Error(`the server exited with ${code}: ${stderr}`)))
  })
  const port = Number(url.port)
  const token = url.searchParams.get('t')
  const call = (method, target, body) =>
    new Promise((resolve, reject) => {
      const sent = {
        host: `127.0.0.1:${port}`,
        'x-board-token': token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }
      const requestPath = method === 'GET' && target === '/api/board' ? '/api/board?shelves=all' : target
      const req = request({ host: '127.0.0.1', port, method, path: requestPath, headers: sent, agent: false }, res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { data += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body: data, json: () => JSON.parse(data) }))
      })
      req.setTimeout(5000, () => req.destroy(new Error('Fixture HTTP request timed out')))
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  const close = async () => {
    try {
      if (child.exitCode === null) await call('POST', '/api/close', {}).catch(() => undefined)
      const code = await Promise.race([exited, new Promise(done => setTimeout(() => done('still running'), 4000))])
      if (code === 'still running') {
        child.kill()
        await Promise.race([exited, new Promise(done => setTimeout(() => done('still running'), 4000))])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  return { dir, path, call, close }
}

test('finished waiting antigravity block with placeholder confirms done without journal noise', async () => {
  const source = block()
  const { view, model } = modelOf(source)
  assert.equal(view.groups.flatMap(g => g.rows).length, 0)
  assert.equal(view.stopped.length, 0)
  assert.equal(view.waiting.length, 0)
  assert.equal(model.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(card.fp)

  const items = boardItems(view, [], true, false, true)
  const action = serveAction(items, { key: card.key, type: 'done', text: '', session: '', fp: card.fp }, EN)
  assert.equal(action.type, 'done')
  const confirmed = confirmTask(source, action.ref, NOW, EN)
  assert.ok(confirmed)
  assert.match(confirmed.text, /state=done\b/)
  assert.ok(!confirmed.text.includes('- [ ] Waiting for the next instruction'))
  assert.ok(confirmed.text.includes('- [x] Waiting for the next instruction'))
  assert.equal(confirmMatches(confirmed.text, confirmed.ref, EN), true)
  assert.deepEqual(confirmed.entries, [])

  const dom = await pageDom(servePage(EN, 'synthetic'), model)
  openBoardView(dom, 'all', EN.pgDone)
  const buttons = dom.buttons(dom.node('board')).map(n => n.textContent)
  assert.ok(buttons.includes(EN.serveArchive))
  assert.ok(buttons.includes(EN.confirmDone))
})

test('finished waiting block with all steps already ticked confirms state to done with empty journal entries', () => {
  const source = block({ steps: ['- [x] Read the file', '- [x] Count the lines'] })
  const { view, model } = modelOf(source)
  assert.equal(view.groups.flatMap(g => g.rows).length, 0)
  assert.equal(view.stopped.length, 0)
  assert.equal(model.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(card.fp)

  const items = boardItems(view, [], true, false, true)
  const action = serveAction(items, { key: card.key, type: 'done', text: '', session: '', fp: card.fp }, EN)
  assert.equal(action.type, 'done')
  const confirmed = confirmTask(source, action.ref, NOW, EN)
  assert.ok(confirmed)
  assert.match(confirmed.text, /state=done\b/)
  assert.equal(confirmMatches(confirmed.text, confirmed.ref, EN), true)
  assert.deepEqual(confirmed.entries, [])
  assert.equal(confirmTask(confirmed.text, confirmed.ref, NOW, EN), null)
})

test('live finished waiting block archives immediately from done without waiting twelve hours', () => {
  const source = block({ ageMin: 2 })
  const { view, model } = modelOf(source)
  assert.equal(model.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)

  const items = boardItems(view, [], true, false, true)
  const action = serveAction(items, { key: card.key, type: 'archive', text: '', session: '', fp: card.fp }, EN)
  assert.equal(action.type, 'archive')
  const archived = takeTask(source, action.ref, NOW, EN)
  assert.ok(archived)
  assert.ok(!archived.text.includes('### Ship finished task'))
  assert.equal(archived.entries.length, 1)
  assert.ok(archived.entries[0].includes('### Ship finished task'))
})

test('finished ended block derives toCheck on done with archive confirm and resume', async () => {
  const resumeId = '019a0000-0000-7000-8000-000000001839'
  const source = block({ agent: 'codex', state: 'ended', resume: resumeId, dir: '/work/demo' })
  const tasks = parseProgress(source)[0].tasks
  const derived = deriveRowState({
    auto: tasks[0].auto,
    steps: tasks[0].steps,
    mirror: null,
    events: { hasSessionEnd: true, lastEventAt: NOW - 5 * MIN, host: 'codex' },
    liveness: 'unknown',
    now: NOW,
    hasOpenAsk: false,
  })
  assert.equal(derived, 'toCheck')

  const { view, model } = modelOf(source)
  assert.equal(view.stopped.length, 0)
  assert.equal(view.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(typeof card.resume === 'string' && card.resume.includes(`codex resume ${resumeId}`))
  assert.equal(sessionState(view, 'codex', resumeId), undefined)
  assert.equal(collectFinished(source, [], [], 7, NOW).length, 1)

  const dom = await pageDom(servePage(EN, 'synthetic'), model)
  openBoardView(dom, 'all', EN.pgDone)
  const buttons = dom.buttons(dom.node('board')).map(n => n.textContent)
  assert.ok(buttons.includes(EN.serveCopyResume))
  assert.ok(buttons.includes(EN.serveArchive))
  assert.ok(buttons.includes(EN.confirmDone))
  assert.ok(!dom.node('board').readText.includes(EN.archiveLive))
})

test('stale finished waiting block derives toCheck on done with archive confirm and resume', () => {
  const resumeId = '019a0000-0000-7000-8000-000000001840'
  const ageMin = (13 * 60)
  const source = block({ agent: 'codex', state: 'waiting', ageMin, resume: resumeId, dir: '/work/demo' })
  const tasks = parseProgress(source)[0].tasks
  const derived = deriveRowState({
    auto: tasks[0].auto,
    steps: tasks[0].steps,
    mirror: null,
    events: { hasSessionEnd: false, lastEventAt: NOW - ageMin * MIN, host: 'codex' },
    liveness: 'unknown',
    now: NOW,
    hasOpenAsk: false,
  })
  assert.equal(derived, 'toCheck')

  const { view, model } = modelOf(source)
  assert.equal(view.stopped.length, 0)
  assert.equal(view.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(typeof card.resume === 'string' && card.resume.includes(`codex resume ${resumeId}`))

  const items = boardItems(view, [], true, false, true)
  assert.equal(serveAction(items, { key: card.key, type: 'archive', text: '', session: '', fp: card.fp }, EN).type, 'archive')
  assert.equal(serveAction(items, { key: card.key, type: 'done', text: '', session: '', fp: card.fp }, EN).type, 'done')
})

test('process gone finished waiting block derives toCheck on done with archive confirm and resume', () => {
  const resumeId = '019a0000-0000-7000-8000-000000001841'
  const extraAttrs = `agentPid=42424 agentStarted=${NOW - 60 * MIN} host=${HOST}`
  const source = block({ agent: 'codex', state: 'waiting', ageMin: 5, resume: resumeId, dir: '/work/demo', extraAttrs })
  const tasks = parseProgress(source)[0].tasks
  const gone = new Set([blockKey(tasks[0].auto)])
  const derived = deriveRowState({
    auto: tasks[0].auto,
    steps: tasks[0].steps,
    mirror: null,
    events: { hasSessionEnd: false, lastEventAt: NOW - 5 * MIN, host: 'codex' },
    liveness: livenessOf(tasks[0].auto, gone),
    now: NOW,
    hasOpenAsk: false,
  })
  assert.equal(derived, 'toCheck')

  const { view, model } = modelOf(source, { gone })
  assert.equal(view.stopped.length, 0)
  assert.equal(view.finished.length, 1)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(typeof card.resume === 'string' && card.resume.includes(`codex resume ${resumeId}`))
})

test('already done auto block and manual done task offer archive without confirm done', async () => {
  const autoDone = block({ session: 'a4000010', title: 'Auto done task', state: 'done', steps: ['- [x] Done step'] })
  const manualDone = '## demo\n\n### Manual done task\n- [x] Hand ticked\n'
  const { view, model } = modelOf(`${autoDone}\n${manualDone}`)
  assert.equal(view.stopped.length, 0)
  assert.equal(model.finished.length, 2)
  for (const title of ['Auto done task', 'Manual done task']) {
    const card = model.finished.find(one => one.title === title)
    assert.ok(card, `Missing Done card for ${title}`)
    assert.equal(card.canArchive, true)
    assert.ok(!card.canConfirm)
    assert.ok(card.fp)
  }

  const dom = await pageDom(servePage(EN, 'synthetic'), model)
  openBoardView(dom, 'all', EN.pgDone)
  const buttons = dom.buttons(dom.node('board')).map(n => n.textContent)
  assert.equal(buttons.filter(text => text === EN.serveArchive).length, 2)
  assert.equal(buttons.filter(text => text === EN.confirmDone).length, 0)
})

test('fourth finished task stays on done past recent cap with valid action fingerprint', async () => {
  const blocks = [
    block({ session: 'a4000021', title: 'Done one', ageMin: 1 }),
    block({ session: 'a4000022', title: 'Done two', ageMin: 2 }),
    block({ session: 'a4000023', title: 'Done three', ageMin: 3 }),
    block({ session: 'a4000024', title: 'Done four', ageMin: 4 }),
  ].join('\n')
  const board = await startBoard(`# Progress\n\n${blocks}`)
  try {
    const initial = (await board.call('GET', '/api/board')).json().model
    assert.equal(initial.stopped.length, 0)
    assert.equal(initial.recent.length, 3)
    assert.equal(initial.finished.length, 4)
    const fourth = initial.finished.find(one => one.title === 'Done four')
    assert.ok(fourth)
    assert.equal(fourth.canArchive, true)
    assert.equal(fourth.canConfirm, true)
    assert.ok(fourth.fp)

    const confirmed = await board.call('POST', '/api/act', { key: fourth.key, type: 'done', fp: fourth.fp })
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.json().note, EN.confirmedDone('Done four'))

    const refreshed = (await board.call('GET', '/api/board')).json().model
    const updatedFourth = refreshed.finished.find(one => one.title === 'Done four')
    assert.ok(updatedFourth)
    assert.equal(updatedFourth.canArchive, true)
    assert.ok(!updatedFourth.canConfirm)

    const archived = await board.call('POST', '/api/act', { key: updatedFourth.key, type: 'archive', fp: updatedFourth.fp })
    assert.equal(archived.status, 200)
    assert.equal(archived.json().note, EN.archivedOne('Done four'))
    assert.ok(!readFileSync(board.path, 'utf8').includes('### Done four'))
    const archiveFile = readdirSync(board.dir).find(name => name.startsWith('progress-archive-'))
    assert.ok(archiveFile && readFileSync(join(board.dir, archiveFile), 'utf8').includes('### Done four'))
  } finally {
    await board.close()
  }
})

test('lan view redacts resume on done card while keeping archive confirm and fingerprint', () => {
  const resumeId = '019a0000-0000-7000-8000-000000001842'
  const source = block({ agent: 'codex', state: 'ended', resume: resumeId, dir: '/work/demo' })
  const { view, model: lanModel } = modelOf(source, { isLan: true })
  assert.equal(lanModel.finished.length, 1)
  const card = lanModel.finished[0]
  assert.equal(card.resume ?? null, null)
  assert.equal('dir' in card, false)
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  assert.ok(card.fp)

  const items = boardItems(view, [], true, false, true)
  assert.equal(serveAction(items, { key: card.key, type: 'archive', text: '', session: '', fp: card.fp }, EN, true).type, 'archive')
  assert.equal(serveAction(items, { key: card.key, type: 'done', text: '', session: '', fp: card.fp }, EN, true).type, 'done')
})

test('concurrent session resume after draw refuses done actions and keeps progress untouched', () => {
  const initial = block()
  const { view, model } = modelOf(initial)
  const card = model.finished[0]
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
  const itemsBefore = boardItems(view, [], true, false, true)
  const drawnRow = itemsBefore.find(one => one.type === 'row')?.row
  assert.ok(drawnRow?.archive && drawnRow?.confirm)

  const variants = [
    block({ state: 'working', ageMin: 0 }),
    block({ state: 'waiting', ageMin: 0, steps: ['- [ ] Waiting for the next instruction', '- [x] Read the file', '- [ ] New real step'] }),
    block({ state: 'waiting', ageMin: 0, steps: ['- [ ] Waiting for the next instruction', '- [x] Read the file', '- [?] Confirm release?'] }),
  ]
  for (const nextSource of variants) {
    const nextView = buildView(parseProgress(nextSource), [], null, NOW, 0, {}, EN)
    const nextItems = boardItems(nextView, [], true, false, true)
    const archived = serveAction(nextItems, { key: card.key, type: 'archive', text: '', session: '', fp: card.fp }, EN)
    assert.equal(archived.type, 'refuse')
    assert.ok([EN.boardLineChanged, EN.archiveLive].includes(archived.note), archived.note)
    assert.deepEqual(serveAction(nextItems, { key: card.key, type: 'done', text: '', session: '', fp: card.fp }, EN), { type: 'refuse', note: EN.boardLineChanged })
    assert.equal(takeTask(nextSource, drawnRow.archive, NOW, EN), null)
    assert.equal(confirmTask(nextSource, drawnRow.confirm, NOW, EN), null)
  }
})

test('unattended tidy sweep does not auto archive live finished waiting block', () => {
  const source = block({ ageMin: 5 })
  const { view, model } = modelOf(source)
  assert.equal(model.finished[0]?.canArchive, true)

  const span = scanBlocks(source.split('\n'))[0]
  assert.equal(isArchivable(span, NOW, false), false)
  const swept = takeArchivable(source, NOW, undefined, EN, false)
  assert.equal(swept.text, source)
  assert.equal(swept.entries.length, 0)

  const doneItems = boardItems(view, [], true, false, true)
  const ref = doneItems.find(one => one.type === 'row')?.row.archive
  assert.ok(ref)
  assert.notEqual(takeTask(source, ref, NOW, EN), null)
})

test('working block with all steps ticked stays active and refuses confirm and live archive', () => {
  const working = block({ state: 'working', ageMin: 2 })
  const workingState = modelOf(working)
  assert.equal(workingState.view.finished.length, 0)
  assert.equal(workingState.view.groups.flatMap(g => g.rows).length, 1)
  const row = workingState.view.groups[0].rows[0]
  assert.equal(row.auto, 'working')
  assert.equal(row.confirm ?? null, null)
  assert.equal(row.archive, null)
  const workingItems = boardItems(workingState.view, [])
  const workingItem = workingItems.find(one => one.type === 'row')
  assert.ok(workingItem)
  assert.deepEqual(serveAction(workingItems, { key: workingItem.key, type: 'archive', text: '', session: '', fp: fingerprint(workingItem, workingItems) }, EN), { type: 'refuse', note: EN.archiveLive })

  const waiting = block({ state: 'waiting', ageMin: 2 })
  const waitingState = modelOf(waiting)
  assert.equal(waitingState.model.finished[0]?.canArchive, true)
  assert.equal(waitingState.model.finished[0]?.canConfirm, true)
})

test('terminal board retains unconfirmed done rows past 7 days and executes d a c under Done recently', async () => {
  const resumeId = '019a0000-0000-7000-8000-000000001845'
  const recentWaiting = block({ session: 'a4000031', title: 'Recent waiting done', ageMin: 5 })
  const oldEnded = block({ session: 'a4000032', agent: 'codex', state: 'ended', title: 'Eight day ended done', ageMin: 8 * 24 * 60, resume: resumeId, dir: '/work/demo' })
  const source = `${recentWaiting}\n${oldEnded}`
  const { view, model } = modelOf(source)
  assert.equal(view.stopped.length, 0)
  assert.equal(view.groups.length, 0)
  assert.equal(view.recent.map(item => item.title).includes('Recent waiting done'), true)
  assert.deepEqual((view.doneRows ?? []).map(row => row.title).sort(), ['Eight day ended done', 'Recent waiting done'])
  assert.deepEqual(view.finished.map(item => item.title).sort(), ['Eight day ended done', 'Recent waiting done'])
  const oldKey = model.finished.find(row => row.title === 'Eight day ended done').key
  assert.ok(model.view.all.done.some(ref => ref.key === oldKey))
  const dom = await pageDom(servePage(EN, 'synthetic'), model)
  openBoardView(dom, 'all', EN.pgDone)
  assert.ok(dom.node('board').readText.includes('Eight day ended done'))
  assert.equal(dom.buttons(dom.node('board')).filter(n => n.textContent === EN.confirmDone).length, 2)
  assert.equal(dom.buttons(dom.node('board')).filter(n => n.textContent === EN.serveArchive).length, 2)

  const items = boardItems(view, [], false, false, false)
  assert.deepEqual(items.map(item => item.type === 'row' ? item.row.title : ''), ['Recent waiting done', 'Eight day ended done'])
  const oldIndex = items.findIndex(item => item.type === 'row' && item.row.title === 'Eight day ended done')
  const state = pinned({ ...emptyBoardState, selected: oldIndex }, items)
  const screen = boardScreen(view, [], state, EN, { width: 120, isColor: false })
  const text = boardText(view, [], EN, { width: 120, isColor: false })
  assert.ok(screen.includes(EN.sectionRecent))
  assert.ok(screen.includes('› ✓ demo › Eight day ended done'))
  assert.ok(screen.includes(EN.boardKeyDone))
  assert.ok(screen.includes(EN.boardKeyArchive))
  assert.ok(screen.includes(EN.boardKeyCopyResume))
  assert.ok(text.includes('demo › Eight day ended done'))

  const donePress = boardKey(state, 'd', items, EN)
  assert.equal(donePress.action?.type, 'done')
  assert.ok(confirmTask(source, donePress.action.ref, NOW, EN))

  const archivePress = boardKey(state, 'a', items, EN)
  assert.equal(archivePress.action?.type, 'archive')
  assert.ok(takeTask(source, archivePress.action.ref, NOW, EN))

  const copyPress = boardKey(state, 'c', items, EN)
  assert.equal(copyPress.action?.type, 'copy')
  assert.ok(copyPress.action.text.includes(`codex resume ${resumeId}`))

  const recentState = pinned({ ...emptyBoardState, selected: 0 }, items)
  const recentScreen = boardScreen(view, [], recentState, EN, { width: 120, isColor: false })
  assert.ok(recentScreen.includes('› ✓ demo › Recent waiting done'))
  assert.equal(boardKey(recentState, 'd', items, EN).action?.type, 'done')
  assert.equal(boardKey(recentState, 'a', items, EN).action?.type, 'archive')
})

// #2431: a Done row keeps the status of the last message the board sent to its session, as every other row does, on the page,
// the terminal board and --json alike.
const DONE_TO = 'antigravity:a4000001'
const doneMessage = fields => ({
  id: 'AB-2431', target: `mailbox_${'0'.repeat(24)}`, turn: 'session', from: 'board', to: DONE_TO, text: '', origin: 'local',
  status: 'rejected', error: 'MOVED_ON', reply: '', hops: 1, claimed: 0, updated: NOW - 4 * MIN, answers: 'question-2431', ...fields,
})
const MESSAGE_STATES = [
  ['queued', { status: 'queued', error: '', text: 'Blue' }, 'queued'],
  ['moved on', {}, 'notDelivered'],
  ['handed over before the report', { status: 'accepted', error: '', updated: NOW - 6 * MIN }, 'answered'],
]
const messagedModel = (source, message, isLan = false) => {
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN)
  const messaging = { connections: [], mailboxes: [], messages: [message] }
  return { view, messaging, model: serveModel(view, [], EN, new Set(), isLan, isLan ? undefined : messaging, false, GROUP) }
}

test('a finished row carries the receipt line of the last message to its session and the LAN page carries none', async () => {
  for (const [name, fields, state] of MESSAGE_STATES) {
    const { model } = messagedModel(block(), doneMessage(fields))
    assert.equal(model.finished.length, 1, name)
    const receipt = model.finished[0].receipt
    assert.equal(receipt?.id, 'AB-2431', name)
    assert.equal(receipt.shown.state, state, name)
    // The recent copy of the same task says the same.
    assert.deepEqual(model.recent.find(one => one.key === model.finished[0].key)?.receipt, receipt, name)
    const dom = await pageDom(servePage(EN, 'synthetic'), model)
    openBoardView(dom, 'all', EN.pgDone)
    assert.ok(dom.node('board').readText.includes(receipt.shown.line), `${name}: ${dom.node('board').readText}`)
  }
  assert.equal(messagedModel(block(), doneMessage({})).model.finished[0].receipt.shown.line, EN.statusNotDelivered(EN.statusWhyMovedOn))
  // A message to another session is not this row's.
  assert.equal(messagedModel(block(), doneMessage({ to: 'antigravity:a4009999' })).model.finished[0].receipt, undefined)
  // The page on the local network shows no receipt, nor the message's words.
  const lan = messagedModel(block(), doneMessage({ status: 'queued', error: '', text: 'Blue' }), true).model
  assert.equal(lan.finished[0].receipt, undefined)
  assert.ok(!JSON.stringify(lan).includes('AB-2431'))
})

test('a block gives a turn-end report only once its turn is over and its stamp is not ahead of the clock, Done or not', () => {
  const reportOf = source => doneSettle(buildView(parseProgress(source), [], null, NOW, 0, {}, EN))
  // A block whose turn ended with its work done: the report is the block's own time.
  const ended = reportOf(block({ ageMin: 3 }))
  assert.deepEqual(ended.reports, [{ agent: 'antigravity', session: 'a4000001', at: NOW - 3 * MIN }])
  // A turn that ended with work still open reports too: its task is not Done, but the turn that could take an answer is over.
  const open = buildView(parseProgress(block({ ageMin: 3, steps: ['- [x] Read the file', '- [ ] Count the lines'] })), [], null, NOW, 0, {}, EN)
  assert.equal((open.finished ?? []).length, 0)
  assert.deepEqual(doneSettle(open).reports, [{ agent: 'antigravity', session: 'a4000001', at: NOW - 3 * MIN }])
  // Still at work, with every step ticked: Done on the board, but its turn may still take the answer.
  const working = buildView(parseProgress(block({ state: 'working', steps: ['- [x] Read the file', '- [x] Count the lines'] })), [], null, NOW, 0, {}, EN)
  assert.equal(working.finished.length, 1)
  assert.deepEqual(doneSettle(working).reports, [])
  // A block at work and quiet past the stale time may still be running its turn: only a process the board found gone ends it.
  const quiet = block({ state: 'working', ageMin: 30, steps: ['- [x] Read the file', '- [x] Count the lines'], extraAttrs: `agentPid=42424 agentStarted=${NOW - 60 * MIN} host=${HOST}` })
  assert.deepEqual(doneSettle(modelOf(quiet, { staleMs: 10 * MIN }).view).reports, [])
  const gone = new Set([blockKey(parseProgress(quiet)[0].tasks[0].auto)])
  assert.deepEqual(doneSettle(modelOf(quiet, { staleMs: 10 * MIN, gone }).view).reports, [{ agent: 'antigravity', session: 'a4000001', at: NOW - 30 * MIN }])
  // A stamp ahead of the board's clock says nothing of when the turn ended.
  const ahead = buildView(parseProgress(block({ ageMin: -60 })), [], null, NOW, 0, {}, EN)
  assert.equal(ahead.finished.length, 1)
  assert.deepEqual(doneSettle(ahead).reports, [])
  // A resumed session reports under the id its messages are sent to; hand-kept work reports nothing.
  assert.deepEqual(reportOf(block({ agent: 'codex', resume: '019a0000-0000-7000-8000-000000002431' })).reports, [{ agent: 'codex', session: '019a0000-0000-7000-8000-000000002431', at: NOW - 5 * MIN }])
  assert.deepEqual(reportOf('## demo\n\n### Hand-kept\n- [x] Read the file\n').reports, [])
  // A question with a card (Needs you, or a kept shelf, which shows its answer by question id) keeps its answer, and so does
  // one whose card was hidden, which still asks (#2445); one with no card does not.
  const view = buildView(parseProgress(block()), [], null, NOW, 0, {}, EN)
  const carded = doneSettle({ ...view, waiting: [{ questionId: 'question-waiting' }], reminder: [{ questionId: 'question-reminder' }], older: [{ questionId: 'question-older' }], hidden: [{ questionId: 'question-hidden' }] })
  for (const id of ['question-waiting', 'question-reminder', 'question-older', 'question-hidden']) assert.equal(carded.isShown(id), true, id)
  assert.equal(carded.isShown('question-not-on-the-board'), false)
})

test('a Done row offers Copy of an answer that was not delivered, also on a page opened later, and no Send again', async () => {
  const { enrollMailbox } = await import('../hooks/hook-messages.ts')
  const { pruneMessages, queueMessage, settleDone } = await import('../hooks/messaging.ts')
  const enrolled = enrollMailbox({ messages: [] }, 'antigravity', 'a4000001', 'IDE', NOW - 10 * MIN, 43_200_000)
  const mailbox = enrolled.mailboxes[0]
  const asking = block({ ageMin: 6, steps: ['- [x] Read the file', '- [?] Blue or green?'] })
  const askView = buildView(parseProgress(asking), [], null, NOW, 0, {}, EN)
  const askModel = serveModel(askView, [], EN, new Set(), false, { connections: [], mailboxes: [mailbox], messages: [] }, false, GROUP)
  assert.equal(askModel.asks[0].send, 'mailbox')
  const dom = await pageDom(servePage(EN, 'synthetic'), askModel, async () => ({ ok: true, json: async () => ({ ok: true }) }))
  // The person writes the answer on the card and queues it for the session's next turn.
  dom.cards().flatMap(card => dom.buttons(card)).find(one => one.textContent === EN.pgWriteOwn).click()
  dom.cards().flatMap(card => dom.inputs(card))[0].value = 'Blue'
  const queue = dom.cards().flatMap(card => dom.buttons(card)).find(one => one.textContent === EN.serveQueueNextTurn('Antigravity'))
  assert.ok(queue, dom.cards().flatMap(card => dom.buttons(card)).map(one => one.textContent).join(' | '))
  queue.click()
  await dom.flush()
  const sent = dom.requests.find(one => one.body?.type === 'message')
  assert.equal(sent?.body.text, 'Blue')
  // The next turn did not take it and wrote the task done; the board refused the answer as moved on, and saved it.
  const doneView = buildView(parseProgress(block({ ageMin: 2 })), [], null, NOW, 0, {}, EN)
  const queued = queueMessage(enrolled, { id: sent.body.id, target: mailbox.id, turn: 'session', text: 'Blue', answers: 'question-2431' }, 'board', mailbox, NOW - 5 * MIN).state
  const settle = doneSettle(doneView)
  const saved = pruneMessages(settleDone(queued, settle.reports, settle.isShown, NOW), NOW)
  const refused = saved.messages.find(one => one.id === sent.body.id)
  assert.deepEqual([refused.status, refused.error], ['rejected', 'MOVED_ON'])
  const doneModel = serveModel(doneView, [], EN, new Set(), false, { connections: [], mailboxes: [mailbox], messages: saved.messages }, false, GROUP)
  await dom.redraw(doneModel)
  openBoardView(dom, 'all', EN.pgDone)
  const board = dom.node('board')
  assert.ok(board.readText.includes(EN.statusNotDelivered(EN.statusWhyMovedOn)), board.readText)
  const labels = dom.buttons(board).map(one => one.textContent)
  assert.equal(labels.includes(EN.serveRetry), false)
  const copy = dom.buttons(board).find(one => one.textContent === EN.serveCopyMessage)
  assert.ok(copy, labels.join(' | '))
  copy.click()
  await dom.flush()
  assert.deepEqual(dom.copied, ['Blue'])
  // A page opened later copies the same words, which the store keeps while the row is under Done recently.
  const later = await pageDom(servePage(EN, 'synthetic'), doneModel)
  openBoardView(later, 'all', EN.pgDone)
  assert.ok(later.node('board').readText.includes(EN.statusNotDelivered(EN.statusWhyMovedOn)))
  const laterCopy = later.buttons(later.node('board')).find(one => one.textContent === EN.serveCopyMessage)
  assert.ok(laterCopy, later.buttons(later.node('board')).map(one => one.textContent).join(' | '))
  laterCopy.click()
  await later.flush()
  assert.deepEqual(later.copied, ['Blue'])
  // A message whose words are gone (another refusal, or past Done recently) shows the line alone on a page that did not send it.
  const bare = serveModel(doneView, [], EN, new Set(), false, { connections: [], mailboxes: [mailbox], messages: [{ ...refused, text: '' }].map(({ wordsUntil: _wordsUntil, ...one }) => one) }, false, GROUP)
  const other = await pageDom(servePage(EN, 'synthetic'), bare)
  openBoardView(other, 'all', EN.pgDone)
  assert.ok(other.node('board').readText.includes(EN.statusNotDelivered(EN.statusWhyMovedOn)))
  assert.equal(other.buttons(other.node('board')).some(one => one.textContent === EN.serveCopyMessage), false)
})

test('a done recently line on the terminal board shows the same message status as the page', () => {
  for (const [name, fields] of MESSAGE_STATES) {
    const { view, model, messaging } = messagedModel(block(), doneMessage(fields))
    const line = model.finished[0].receipt.shown.line
    const text = boardText(view, [], EN, { width: 160, isColor: false, messaging })
    assert.ok(text.includes(`    ${line}`), `${name}: ${text}`)
    const items = boardItems(view, [], false, false, false)
    const screen = boardScreen(view, [], pinned({ ...emptyBoardState, selected: 0 }, items), EN, { width: 160, isColor: false, messaging })
    assert.ok(screen.includes(line), `${name}: ${screen}`)
  }
  // With no message, the Done line adds nothing.
  const { view } = messagedModel(block(), doneMessage({ to: 'antigravity:a4009999' }))
  const quiet = boardText(view, [], EN, { width: 160, isColor: false, messaging: { connections: [], mailboxes: [], messages: [] } })
  assert.equal(quiet, boardText(view, [], EN, { width: 160, isColor: false }))
})

// #2504: a complete task of an idle Claude session that the board can reach stays a Done row, and it can be sent to.
const idleClaudeDone = block({ agent: 'claude', session: 'c1000001', ageMin: 2, title: 'Pick a colour', steps: ['- [x] Read', '- [x] Blue or green?'] })
const claudeConnection = { id: 'c-done', agent: 'claude', session: 'c1000001', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session', expires: NOW + 120_000 }
const doneModelWith = (source, { isLan = false, connected = true } = {}) => {
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN)
  return serveModel(view, [], EN, new Set(), isLan, { connections: connected ? [claudeConnection] : [], messages: [] }, false, GROUP)
}

test('a Done row of an idle Claude session with a live connection carries a send route (#2504)', () => {
  const [card, ...rest] = doneModelWith(idleClaudeDone).finished
  assert.equal(rest.length, 0)
  assert.equal(card.send, 'connected')
  assert.equal(card.canSend, true)
  assert.equal(card.session, 'c1000001')
  assert.ok(card.lineText && card.line)
  assert.ok(!/ended/i.test(card.status ?? ''), 'it does not say the session ended')
  assert.equal(card.canArchive, true)
  assert.equal(card.canConfirm, true)
})

test('a Done row of an idle Claude session with no connection has no send route (#2504)', () => {
  const [card] = doneModelWith(idleClaudeDone, { connected: false }).finished
  assert.equal(card.send, undefined)
  assert.equal(card.canSend, undefined)
})

test('a Done row that can be sent to names an earlier message that keeps Send off, with the button that ends it (#2678)', async () => {
  const to = 'claude:c1000001'
  const unconfirmed = doneMessage({ id: 'first', to, status: 'uncertain', error: 'DISCONNECTED', created: NOW - 60_000 })
  const waiting = doneMessage({ id: 'second', to, status: 'queued', created: NOW - 1000 })
  const modelWith = messages => serveModel(buildView(parseProgress(idleClaudeDone), [], null, NOW, 0, {}, EN), [], EN, new Set(), false, { connections: [claudeConnection], messages }, false, GROUP)
  const [card] = modelWith([unconfirmed, waiting]).finished
  assert.deepEqual([card.isSending, card.receipt.id, card.receipt.ends, card.held], [true, 'second', 'takeBack', { id: 'first', ends: 'dismiss', isMany: true }])
  assert.equal(modelWith([waiting]).finished[0].held, undefined, 'the message it shows is no other one')
  assert.equal(modelWith([{ ...unconfirmed, to: 'claude:c1000002' }, waiting]).finished[0].held, undefined, 'nor is one to another session')
  const dom = await pageDom(servePage(EN, 'synthetic'), modelWith([unconfirmed, waiting]), async () => ({ ok: true, json: async () => ({ ok: true }) }))
  openBoardView(dom, 'all', EN.pgDone)
  const board = dom.node('board')
  assert.ok(board.readText.includes(EN.serveSendHeldMany), board.readText)
  dom.buttons(board).find(one => one.textContent === EN.messageDismiss).click()
  await dom.flush()
  assert.deepEqual(dom.requests.at(-1).body, { id: 'first' })
})

test('the network page never gets a send route on a Done row (#2504)', () => {
  const [card] = doneModelWith(idleClaudeDone, { isLan: true }).finished
  assert.equal(card.send, undefined)
  assert.equal(card.canSend, undefined)
})

test('a Done row sends through the live connection even when the session also has a mailbox (#2504)', () => {
  const view = buildView(parseProgress(idleClaudeDone), [], null, NOW, 0, {}, EN)
  const state = enrollMailbox({ messages: [] }, 'claude', 'c1000001', 'cli', NOW - MIN, 43_200_000)
  const [card] = serveModel(view, [], EN, new Set(), false, { connections: [claudeConnection], mailboxes: state.mailboxes, messages: [] }, false, GROUP).finished
  assert.equal(card.send, 'connected')
  assert.equal(card.delivery.id, 'c-done')
})

test('the board takes a message typed on a Done row and hands it to the live connection (#2504)', () => {
  const view = buildView(parseProgress(idleClaudeDone), [], null, NOW, 0, {}, EN)
  const [card] = serveModel(view, [], EN, new Set(), false, { connections: [claudeConnection], messages: [] }, false, GROUP).finished
  const items = boardItems(view, [], true, false, true)
  const action = serveAction(items, { key: card.key, type: 'message', text: 'Next: use green', session: card.session, asked: '', fp: card.fp, connection: card.delivery.id, turn: card.delivery.turn }, EN, false, [claudeConnection], true)
  assert.equal(action.type, 'message')
  assert.equal(action.connection.id, 'c-done')
})

// Review of #2515 (round 1): a Done row offers a send only while its session is alive and no other row of it says otherwise.
const doneViewOf = (source, connections, { gone = new Set() } = {}) => {
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN, [], {}, undefined, undefined, undefined, undefined, undefined, STALE_MS, undefined, gone)
  return { view, model: serveModel(view, [], EN, new Set(), false, { connections, messages: [] }, false, GROUP) }
}
const typedOn = (view, card, connection, session) => serveAction(boardItems(view, [], true, false, true), { key: card.key, type: 'message', text: 'Next: use green', session, asked: '', fp: card.fp, connection: connection.id, turn: connection.turn }, EN, false, [connection], true)

test('review of #2515: a Done row of a session the process check found gone, or one stale, reads no state and takes no message (#2504)', () => {
  const extraAttrs = `agentPid=42424 agentStarted=${NOW - 60 * MIN} host=${HOST}`
  const steps = ['- [x] Read', '- [x] Blue or green?']
  const gone = block({ agent: 'claude', session: 'c1000002', ageMin: 2, title: 'Pick a colour', steps, extraAttrs })
  const stale = block({ agent: 'claude', session: 'c1000003', ageMin: STALE_MS / MIN + 5, title: 'Pick a shade', steps })
  for (const [source, session, options] of [[gone, 'c1000002', { gone: new Set([blockKey(parseProgress(gone)[0].tasks[0].auto)]) }], [stale, 'c1000003', {}]]) {
    const connection = { ...claudeConnection, id: `c-${session}`, session }
    const { view, model } = doneViewOf(source, [connection], options)
    assert.equal(sessionState(view, 'claude', session), undefined, session)
    const [card] = model.finished
    assert.equal(card.send, undefined, session)
    assert.notEqual(typedOn(view, card, connection, session).type, 'message', session)
  }
})

test('review of #2515: a Done row is not read as idle while another Done row of the same session is working (#2504)', async () => {
  const steps = ['- [x] Read', '- [x] Count the lines']
  const source = block({ agent: 'claude', session: 'c1000004', state: 'waiting', ageMin: 2, title: 'First', steps })
    + block({ project: 'other', agent: 'claude', session: 'c1000004', state: 'working', ageMin: 1, title: 'Second', steps })
  const connection = { ...claudeConnection, id: 'c-twin', session: 'c1000004' }
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(model.finished.length, 2)
  assert.equal(sessionState(view, 'claude', 'c1000004'), undefined)
  for (const card of model.finished) assert.equal(card.send, undefined, card.title)
  // The page's message goes through the board's send check, as an idle row's does: it refuses a session it cannot read.
  const { sendDecision } = await import('../hooks/messaging.ts')
  assert.equal(sendDecision(connection.id, [connection], [], (agent, session) => sessionState(view, agent, session), [], NOW).reason, 'STATE_UNKNOWN')
})

test('review of #2515: a Done row that can be sent to says how the message will arrive, as an idle row does (#2504)', async () => {
  const model = doneModelWith(idleClaudeDone)
  const [card] = model.finished
  assert.ok(card.lineText)
  const dom = await pageDom(servePage(EN, 'synthetic'), model)
  openBoardView(dom, 'all', EN.pgDone)
  assert.ok(dom.node('board').readText.includes(card.lineText), 'the route line is on the page')
})

// Review of #2515 (round 2): a Done row offers no send while another row names its session.
const doneSteps = ['- [x] Read', '- [x] Count the lines']
const liveConnection = session => ({ ...claudeConnection, id: `c-${session}`, session })

test('review of #2515 round 2: a live working row and a Done row at work agree on working (#2504)', () => {
  const session = 'c1000007'
  const source = block({ agent: 'claude', session, state: 'working', ageMin: 1, title: 'Done at work', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session, state: 'working', ageMin: 1, title: 'Live at work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const { view } = doneViewOf(source, [liveConnection(session)])
  assert.equal(sessionState(view, 'claude', session), 'working')
})

test('review of #2515 round 2: a Done row offers no send while a live row of its session is working (#2504)', async () => {
  const session = 'c1000008'
  const source = block({ agent: 'claude', session, state: 'waiting', ageMin: 3, title: 'Finished', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session, state: 'working', ageMin: 1, title: 'Live at work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const connection = liveConnection(session)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(sessionState(view, 'claude', session), 'working')
  const [card] = model.finished
  assert.equal(card.title, 'Finished')
  assert.equal(card.send, undefined)
  // A press from a page drawn earlier still goes through the board's send check: it waits for the step to end, no new turn.
  const { sendDecision } = await import('../hooks/messaging.ts')
  const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
  assert.equal(sendDecision(connection.id, [connection], [], (agent, one) => sessionState(view, agent, one), RECEIVER_ROUTES, NOW).line, 'stepEnd')
})

test('review of #2515 round 2: a Done row of an idle Codex session offers no send, since #2504 covers Claude (#2504)', () => {
  const resumeId = '019a0000-0000-7000-8000-000000002515'
  const source = block({ agent: 'codex', session: 'x2515001', state: 'waiting', ageMin: 2, resume: resumeId, dir: '/work/demo', title: 'Finished', steps: doneSteps })
  const connection = { id: 'x-done', agent: 'codex', session: resumeId, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session', expires: NOW + 120_000 }
  const { view, model } = doneViewOf(source, [connection])
  const [card] = model.finished
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, resumeId).type, 'message')
})

// Review of #2515 (round 3) and its second R6 diagnosis: a Done row offers a send only when its block is the only block that names
// its session, counted before twins fold and before a quiet block reads as ended. Live rows vote on a session's state as on main.
const doneRowOf = (view, title) => (view.doneRows ?? []).find(row => row.title === title)
const doneCardOf = (model, title) => model.finished.find(card => card.title === title)
const aloneState = (source, agent, session) => sessionState(doneViewOf(source, []).view, agent, session)

test('a Done row whose block is the only one of an idle, alive Claude session sends, and the session reads idle (review of #2515 round 3)', () => {
  const session = 'c1000010'
  const source = block({ agent: 'claude', session, ageMin: 2, title: 'Pick a colour', steps: ['- [x] Read', '- [x] Blue or green?'] })
  const connection = liveConnection(session)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(doneRowOf(view, 'Pick a colour')?.doneState, 'idle')
  assert.equal(sessionState(view, 'claude', session), 'idle')
  const card = doneCardOf(model, 'Pick a colour')
  assert.equal(card.send, 'connected')
  assert.equal(card.canSend, true)
  assert.equal(typedOn(view, card, connection, session).type, 'message')
})

test('a Done row of a stale block, or of one whose process is gone, says nothing of its session and offers no send (review of #2515 round 3)', () => {
  const extraAttrs = `agentPid=42424 agentStarted=${NOW - 60 * MIN} host=${HOST}`
  const gone = block({ agent: 'claude', session: 'c1000011', ageMin: 2, title: 'Gone', steps: doneSteps, extraAttrs })
  const stale = block({ agent: 'claude', session: 'c1000012', ageMin: STALE_MS / MIN + 5, title: 'Stale', steps: doneSteps })
  for (const [source, session, title, options] of [[gone, 'c1000011', 'Gone', { gone: new Set([blockKey(parseProgress(gone)[0].tasks[0].auto)]) }], [stale, 'c1000012', 'Stale', {}]]) {
    const connection = liveConnection(session)
    const { view, model } = doneViewOf(source, [connection], options)
    assert.ok(doneRowOf(view, title), title)
    assert.equal(doneRowOf(view, title).doneState, undefined, title)
    assert.equal(sessionState(view, 'claude', session), undefined, title)
    const card = doneCardOf(model, title)
    assert.equal(card.send, undefined, title)
    assert.notEqual(typedOn(view, card, connection, session).type, 'message', title)
  }
})

test('a Claude Done block that wins the fold over a working twin of the same full resume id offers no send (review of #2515 round 3)', () => {
  const resume = 'c1000013-0000-4000-8000-000000002515'
  const source = block({ agent: 'claude', session: 'c1000013', state: 'waiting', ageMin: 1, resume, title: 'Finished', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session: 'c1000014', state: 'working', ageMin: 3, resume, title: 'At work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const connection = liveConnection(resume)
  const { view, model } = doneViewOf(source, [connection])
  // The fold keeps the finished block and drops its twin at work, so no row of the session says it is at work.
  assert.deepEqual((view.doneRows ?? []).map(row => row.title), ['Finished'])
  assert.ok(!JSON.stringify(view).includes('At work'), 'the twin at work has no row')
  assert.equal(doneRowOf(view, 'Finished').doneState, undefined)
  assert.equal(sessionState(view, 'claude', resume), undefined)
  const card = doneCardOf(model, 'Finished')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, resume).type, 'message')
})

test('a Claude Done block offers no send while a block at work names its session by the short id of its full id alone (review of #2515 round 4)', () => {
  const resume = 'c1000020-0000-4000-8000-000000002515'
  const source = block({ agent: 'claude', session: 'deadbe20', state: 'waiting', ageMin: 1, resume, title: 'Finished', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session: 'c1000020', state: 'working', ageMin: 3, title: 'At work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const connection = liveConnection(resume)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(doneRowOf(view, 'Finished').doneState, undefined)
  const card = doneCardOf(model, 'Finished')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, resume).type, 'message')
})

test('a Claude Done block whose block id is its full id offers no send while a block at work names its session by the short id alone (round cap of #2515)', () => {
  const full = 'c1000021-0000-4000-8000-000000002515'
  const source = block({ agent: 'claude', session: full, state: 'waiting', ageMin: 1, title: 'Finished', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session: 'c1000021', state: 'working', ageMin: 3, title: 'At work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const connection = liveConnection(full)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(doneRowOf(view, 'Finished').doneState, undefined)
  const card = doneCardOf(model, 'Finished')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, full).type, 'message')
})

test('a quiet working Done block whose only checked step is a placeholder says nothing of its session, and its live waiting twin reads as it does alone (review of #2515 round 3)', () => {
  const session = 'c1000015'
  const live = block({ project: 'other', agent: 'claude', session, state: 'waiting', ageMin: 1, title: 'Waiting', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const source = block({ agent: 'claude', session, state: 'working', ageMin: 45, title: 'Quiet at work', steps: [`- [x] ${EN.codexLifecycleWorking}`] }) + live
  const { view, model } = doneViewOf(source, [liveConnection(session)])
  assert.ok(doneRowOf(view, 'Quiet at work'))
  assert.equal(doneRowOf(view, 'Quiet at work').doneState, undefined)
  assert.equal(doneCardOf(model, 'Quiet at work').send, undefined)
  assert.equal(sessionState(view, 'claude', session), aloneState(live, 'claude', session))
})

test('a Done row of an idle Claude session offers no send while a live waiting row names the same session, and the live row reads as it does alone (review of #2515 round 3)', () => {
  const session = 'c1000016'
  const live = block({ project: 'other', agent: 'claude', session, state: 'waiting', ageMin: 1, title: 'Asking', steps: ['- [x] Read', '- [?] Red or blue?'] })
  const source = block({ agent: 'claude', session, state: 'waiting', ageMin: 3, title: 'Finished', steps: doneSteps }) + live
  const connection = liveConnection(session)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(doneRowOf(view, 'Finished').doneState, undefined)
  const card = doneCardOf(model, 'Finished')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, session).type, 'message')
  assert.equal(sessionState(view, 'claude', session), aloneState(live, 'claude', session))
})

test('a sole waiting Done row of a Codex or OpenClaw session offers no send and takes no message, since #2504 covers Claude (review of #2515 round 3)', () => {
  const resumeId = '019a0000-0000-7000-8000-000000002516'
  const cases = [
    { agent: 'codex', session: resumeId, surface: SURFACE_IDS.codexCli, source: block({ agent: 'codex', session: 'x2515002', state: 'waiting', ageMin: 2, resume: resumeId, dir: '/work/demo', title: 'Codex finished', steps: doneSteps }) },
    { agent: 'openclaw', session: 'o2515001', surface: SURFACE_IDS.cli, source: block({ agent: 'openclaw', session: 'o2515001', state: 'waiting', ageMin: 2, title: 'OpenClaw finished', steps: doneSteps }) },
  ]
  for (const { agent, session, surface, source } of cases) {
    const connection = { id: `${agent}-done`, agent, session, surface, turn: 'session', scope: 'session', expires: NOW + 120_000 }
    const { view, model } = doneViewOf(source, [connection])
    const [card, ...rest] = model.finished
    assert.equal(rest.length, 0, agent)
    assert.equal(card.send, undefined, agent)
    assert.equal(typedOn(view, card, connection, session).type, 'refuse', agent)
  }
})

test('a live waiting Codex or OpenClaw row reads the same state with or without Done rows of its session beside it (review of #2515 round 3)', () => {
  for (const [agent, session] of [['codex', 'x2515003'], ['openclaw', 'o2515003']]) {
    const live = block({ agent, session, state: 'waiting', ageMin: 1, title: 'Live', steps: ['- [x] Read', '- [ ] Count the lines'] })
    const idleDone = block({ project: 'other', agent, session, state: 'waiting', ageMin: 2, title: 'Done idle', steps: doneSteps })
    const workingDone = block({ project: 'third', agent, session, state: 'working', ageMin: 1, title: 'Done at work', steps: doneSteps })
    const alone = aloneState(live, agent, session)
    assert.equal(alone, 'idle', agent)
    for (const source of [live + idleDone, live + workingDone, live + idleDone + workingDone]) {
      assert.equal(sessionState(doneViewOf(source, []).view, agent, session), alone, agent)
    }
  }
})

test('an idle OpenClaw Done row reads idle, and takes a peer message, while a working block of another OpenClaw session starts with the same eight characters (owner call on #2515)', async () => {
  const first = 'same0001-first-block', second = 'same0001-second-block'
  const finished = block({ agent: 'openclaw', session: first, state: 'waiting', ageMin: 2, title: 'OpenClaw finished', steps: doneSteps })
  const source = finished + block({ project: 'other', agent: 'openclaw', session: second, state: 'working', ageMin: 1, title: 'OpenClaw at work', steps: ['- [x] Read', '- [ ] Count the lines'] })
  const alone = aloneState(finished, 'openclaw', first)
  assert.equal(alone, 'idle')
  const { view, model } = doneViewOf(source, [])
  assert.equal(sessionState(view, 'openclaw', first), alone)
  assert.equal(doneCardOf(model, 'OpenClaw finished').send, undefined)
  const connection = { id: 'openclaw-peer', agent: 'openclaw', session: first, surface: SURFACE_IDS.cli, turn: 'session', scope: 'session', expires: NOW + 120_000 }
  const { sendDecision } = await import('../hooks/messaging.ts')
  const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
  assert.notEqual(sendDecision(connection.id, [connection], [], (agent, one) => sessionState(view, agent, one), RECEIVER_ROUTES, NOW).reason, 'STATE_UNKNOWN')
})

test('a sole idle Done row of a Claude session that no live route reaches offers no send (review of #2515 round 3)', () => {
  const session = 'c1000017'
  const source = block({ agent: 'claude', session, ageMin: 2, title: 'Unreached', steps: doneSteps })
  const { view, model } = doneViewOf(source, [])
  const card = doneCardOf(model, 'Unreached')
  assert.equal(card.send, undefined)
  assert.equal(card.canSend, undefined)
  const action = serveAction(boardItems(view, [], true, false, true), { key: card.key, type: 'message', text: 'Next: use green', session, asked: '', fp: card.fp, connection: '', turn: '' }, EN, false, [], true)
  assert.equal(action.type, 'refuse')
})

test('an idle Codex Done row reads idle, and takes a peer message, when another Codex session shares its eight-character prefix (#2668)', () => {
  const first = '00000000-0000-0000-0000-000000000001'
  const second = '00000000-0000-0000-0000-000000000002'
  const source = block({ agent: 'codex', session: '00000000', state: 'waiting', ageMin: 2, resume: first, dir: '/work/demo', title: 'Codex finished', steps: doneSteps })
    + block({ project: 'other', agent: 'codex', session: '00000000', state: 'working', ageMin: 1, resume: second, dir: '/work/other', title: 'Codex working', steps: ['- [x] Read', '- [ ] Count the lines'] })
  let activeView = doneViewOf(source, []).view
  assert.equal(sessionState(activeView, 'codex', first), 'idle')
  assert.equal(sessionState(activeView, 'codex', second), 'working')

  const dir = mkdtempSync(join(tmpdir(), 'board-2668-'))
  const messaging = createMessaging(dir, false, { stateOfSession: (agent, one) => sessionState(activeView, agent, one), routes: RECEIVER_ROUTES })
  try {
    messaging.act('register', { agent: 'codex', session: first, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session' }, NOW)
    messaging.act('register', { agent: 'codex', session: second, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session' }, NOW)

    const queued = messaging.act('peer-send', { agent: 'codex', session: first, text: 'Next check', id: 'AB-2668-OK', from: 'claude:c2668001', crossProject: true }, NOW)
    assert.equal(queued.status, 'queued')

    assert.throws(
      () => messaging.act('peer-send', { agent: 'codex', session: second, text: 'Busy check', id: 'AB-2668-BUSY', from: 'claude:c2668001', crossProject: true }, NOW),
      error => error.message === 'NO_RECORDED_ROUTE',
    )

    // A block naming the session only by the eight-character short id still makes the Done row ambiguous.
    const ambiguousSource = source + block({ project: 'short', agent: 'codex', session: '00000000', state: 'working', ageMin: 1, title: 'Short id only', steps: ['- [x] Read', '- [ ] Count'] })
    activeView = doneViewOf(ambiguousSource, []).view
    assert.equal(sessionState(activeView, 'codex', first), undefined)
    assert.throws(
      () => messaging.act('peer-send', { agent: 'codex', session: first, text: 'Ambiguous check', id: 'AB-2668-SHORT', from: 'claude:c2668001', crossProject: true }, NOW),
      error => error.message === 'NO_RECORDED_ROUTE' && error.decision?.reason === 'STATE_UNKNOWN',
    )

    // A short-id-only Done block beside a full-id block sharing that prefix also stays ambiguous.
    const shortDoneSource = block({ agent: 'codex', session: '00000000', state: 'waiting', ageMin: 2, title: 'Short id done', steps: doneSteps })
      + block({ project: 'other', agent: 'codex', session: '00000000', state: 'working', ageMin: 1, resume: second, dir: '/work/other', title: 'Full id working', steps: ['- [x] Read', '- [ ] Count the lines'] })
    activeView = doneViewOf(shortDoneSource, []).view
    assert.equal(sessionState(activeView, 'codex', '00000000'), undefined)

    // Two Done blocks sharing the exact same full resume id remain ambiguous.
    const twinSource = block({ agent: 'codex', session: '00000000', state: 'waiting', ageMin: 2, resume: first, dir: '/work/demo', title: 'Twin one', steps: doneSteps })
      + block({ project: 'twin', agent: 'codex', session: '00000000', state: 'waiting', ageMin: 1, resume: first, dir: '/work/demo', title: 'Twin two', steps: doneSteps })
    activeView = doneViewOf(twinSource, []).view
    assert.equal(sessionState(activeView, 'codex', first), undefined)
    assert.throws(
      () => messaging.act('peer-send', { agent: 'codex', session: first, text: 'Twin check', id: 'AB-2668-TWIN', from: 'claude:c2668001', crossProject: true }, NOW),
      error => error.message === 'NO_RECORDED_ROUTE' && error.decision?.reason === 'STATE_UNKNOWN',
    )
  } finally {
    messaging.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a Done row whose full id is the block id of another session keeps its state unknown (#2668)', () => {
  const alpha = { project: 'alpha', agent: 'openclaw', session: '11111111', resume: 'deadbeef', state: 'waiting', ageMin: 2, title: 'Alpha finished', steps: doneSteps }
  const beta = { project: 'beta', agent: 'openclaw', session: 'deadbeef', resume: 'another-session', state: 'ended', ageMin: 1, title: 'Beta finished', steps: doneSteps }
  for (const blocks of [[alpha, beta], [beta, alpha]]) {
    const { view } = doneViewOf(blocks.map(block).join(''), [])
    assert.equal(sessionState(view, 'openclaw', 'deadbeef'), undefined)
  }
  // Alone, Alpha is the only one with that id, also when its block id says the same.
  for (const session of ['11111111', 'deadbeef']) assert.equal(sessionState(doneViewOf(block({ ...alpha, session }), []).view, 'openclaw', 'deadbeef'), 'idle')
  // A block id longer than eight characters is a full id: one that is only its start names another session.
  const long = { ...alpha, session: 'deadbeef-1', resume: undefined }, short = { ...beta, resume: undefined }
  assert.equal(sessionState(doneViewOf(block(long) + block(short), []).view, 'openclaw', 'deadbeef-1'), 'idle')
})

test('pressing Send on an eligible Done row through the page server delivers to the live connection and refuses an ineligible Done row (#2669)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-2669-'))
  const messages = mkdtempSync(join(dir, 'messages-'))
  const nowBlock = (options) => {
    const stamp = new Date(Date.now() - 2 * MIN).toISOString()
    return block(options).replace(/updated=[^\s]+/, `updated=${stamp}`)
  }
  const source = nowBlock({ agent: 'claude', session: 'c2669001', state: 'waiting', title: 'Waiting work done', steps: doneSteps })
    + nowBlock({ project: 'unreached', agent: 'claude', session: 'c2669002', state: 'waiting', title: 'No live connection', steps: doneSteps })
    + nowBlock({ project: 'busy', agent: 'claude', session: 'c2669003', state: 'waiting', title: 'Shared with live work', steps: doneSteps })
    + nowBlock({ project: 'busy-live', agent: 'claude', session: 'c2669003', state: 'working', title: 'Still working', steps: ['- [x] Read', '- [ ] Write'] })
  let stopped
  let call
  const isStopped = new Promise(ok => { stopped = ok })
  try {
    const address = await new Promise((resolve, reject) => startServer({
      port: 0,
      messagesDirectory: messages,
      routes: RECEIVER_ROUTES,
      s: EN,
      ping: {},
      addressFile: join(messages, 'address.json'),
      view: () => buildView(parseProgress(source), [], null, Date.now(), 0, {}, EN),
      pending: () => [],
      act: () => '',
      tidy: () => '',
      clean: () => '',
      sweep: () => {},
      sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }),
      failure: () => null,
      idleMs: 0,
      open: async () => true,
      journal: () => undefined,
      onReady: url => { resolve(url); return true },
      onListenError: reject,
      onStop: () => stopped(),
    }))
    const url = new URL(address)
    call = async (path, body) => {
      const response = await fetch(new URL(path, url.origin), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'x-board-token': url.searchParams.get('t'),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }
    const reg1 = (await call('/api/messages/register', { agent: 'claude', session: 'c2669001', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    const reg3 = (await call('/api/messages/register', { agent: 'claude', session: 'c2669003', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    assert.ok(reg1.id && reg3.id)

    const board = (await call('/api/board?shelves=all')).body
    const eligible = board.model.finished.find(card => card.title === 'Waiting work done')
    const unconnected = board.model.finished.find(card => card.title === 'No live connection')
    const shared = board.model.finished.find(card => card.title === 'Shared with live work')
    assert.ok(eligible && unconnected && shared)
    assert.equal(eligible.send, 'connected')
    assert.equal(eligible.canSend, true)
    assert.equal(unconnected.send, undefined)
    assert.equal(shared.send, undefined)

    const sent = await call('/api/act', {
      key: eligible.key,
      type: 'message',
      id: 'AB-2669-SEND',
      text: 'Run the smoke check',
      session: eligible.session,
      asked: '',
      fp: eligible.fp,
      connection: eligible.delivery.id,
      turn: eligible.delivery.turn,
    })
    assert.equal(sent.status, 200)

    const polled = await call('/api/messages/poll', { connection: reg1.id, secret: reg1.secret, turn: 'session', receive: true })
    assert.equal(polled.status, 200)
    assert.equal(polled.body.messages.length, 1)
    assert.equal(polled.body.messages[0].id, 'AB-2669-SEND')
    assert.equal(polled.body.messages[0].text, 'Run the smoke check')

    const refusedUnconnected = await call('/api/act', {
      key: unconnected.key,
      type: 'message',
      id: 'AB-2669-NO-CONN',
      text: 'Should be refused',
      session: 'c2669002',
      asked: '',
      fp: unconnected.fp,
      connection: 'missing-connection',
      turn: 'session',
    })
    assert.equal(refusedUnconnected.status, 409)

    const refusedShared = await call('/api/act', {
      key: shared.key,
      type: 'message',
      id: 'AB-2669-SHARED',
      text: 'Should also be refused',
      session: 'c2669003',
      asked: '',
      fp: shared.fp,
      connection: reg3.id,
      turn: 'session',
    })
    assert.equal(refusedShared.status, 409)

    const after = (await call('/api/board')).body
    assert.deepEqual(after.messaging.messages.map(one => one.id), ['AB-2669-SEND'])
  } finally {
    if (call !== undefined) {
      const { status } = await call('/api/close', {}).catch(() => ({ status: 0 }))
      if (status === 200) await isStopped
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// #2667: a connected Claude session's finished Done row (`state=done`) gets Send only while its own
// live, uncontested connection reports `turnRunning: false`.
const withDoneServer = async (source, run, { boardTimes = { holdMs: 5000, fallbackMs: 60_000 } } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-2667-'))
  const messages = mkdtempSync(join(dir, 'messages-'))
  let stopped
  let call
  const isStopped = new Promise(ok => { stopped = ok })
  try {
    const address = await new Promise((resolve, reject) => startServer({
      port: 0,
      messagesDirectory: messages,
      routes: RECEIVER_ROUTES,
      s: EN,
      ping: {},
      addressFile: join(messages, 'address.json'),
      boardTimes,
      view: () => buildView(parseProgress(source), [], null, Date.now(), 0, {}, EN),
      pending: () => [],
      act: () => '',
      tidy: () => '',
      clean: () => '',
      sweep: () => {},
      sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }),
      failure: () => null,
      idleMs: 0,
      open: async () => true,
      journal: () => undefined,
      onReady: url => { resolve(url); return true },
      onListenError: reject,
      onStop: () => stopped(),
    }))
    const url = new URL(address)
    call = async (path, body, extraHeaders = {}) => {
      const response = await fetch(new URL(path, url.origin), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'x-board-token': url.searchParams.get('t'),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extraHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const etag = response.headers.get('etag') ?? ''
      return { status: response.status, etag, body: response.status === 304 ? null : await response.json() }
    }
    await run(call)
  } finally {
    if (call !== undefined) {
      const { status } = await call('/api/close', {}).catch(() => ({ status: 0 }))
      if (status === 200) await isStopped
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

const freshDoneBlock = (options) => {
  const stamp = new Date(Date.now() - 2 * MIN).toISOString()
  return block(options).replace(/updated=[^\s]+/, `updated=${stamp}`)
}

test('a finished Claude task gets Send once its receiver says no turn runs (#2667)', async () => {
  const source = freshDoneBlock({ agent: 'claude', session: 'c2667101', state: 'done', title: 'Finished idle', steps: doneSteps })
  await withDoneServer(source, async call => {
    const reg = (await call('/api/messages/register', { agent: 'claude', session: 'c2667101', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    assert.ok(reg.id && reg.secret)
    assert.equal(reg.takesTurnRunning, true)

    const beforePoll = (await call('/api/board?shelves=all')).body.model.finished.find(card => card.title === 'Finished idle')
    assert.ok(beforePoll)
    assert.equal(beforePoll.send, undefined)

    const idlePoll = await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    assert.equal(idlePoll.status, 200)

    const card = (await call('/api/board?shelves=all')).body.model.finished.find(one => one.title === 'Finished idle')
    assert.equal(card.send, 'connected')
    assert.equal(card.canSend, true)
    assert.equal(card.line, 'now')

    const sent = await call('/api/act', {
      key: card.key,
      type: 'message',
      id: 'AB-2667-1',
      text: 'Run the follow-up',
      session: card.session,
      asked: '',
      fp: card.fp,
      connection: card.delivery.id,
      turn: card.delivery.turn,
    })
    assert.equal(sent.status, 200)

    const claimed = await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    assert.equal(claimed.status, 200)
    assert.deepEqual(claimed.body.messages.map(one => one.id), ['AB-2667-1'])
  })
})

test('a finished Claude task shows Claude is working and no Send while a turn runs (#2667)', async () => {
  const source = freshDoneBlock({ agent: 'claude', session: 'c2667102', state: 'done', title: 'Finished busy', steps: doneSteps })
  await withDoneServer(source, async call => {
    const reg = (await call('/api/messages/register', { agent: 'claude', session: 'c2667102', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    const initial = await call('/api/board?shelves=all')
    assert.equal(initial.body.model.finished.find(one => one.title === 'Finished busy').send, 'connected')

    const started = Date.now()
    const waiting = call('/api/board?shelves=all', undefined, { 'if-none-match': initial.etag, 'x-board-wait': '1' })
    await new Promise(ok => setTimeout(ok, 50))
    const busyPoll = await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true })
    const woken = await waiting
    assert.equal(busyPoll.status, 200)
    assert.equal(woken.status, 200)
    assert.ok(Date.now() - started < 4000, 'busy poll wakes open pages')

    const card = woken.body.model.finished.find(one => one.title === 'Finished busy')
    assert.ok(card)
    assert.equal(card.send, undefined)
    assert.equal(card.canSend, undefined)
    assert.equal(card.lineText, EN.claudeWorking)

    const dom = await pageDom(servePage(EN, 'synthetic'), woken.body.model)
    openBoardView(dom, 'all', EN.pgDone)
    assert.ok(dom.node('board').readText.includes(EN.claudeWorking))

    // An earlier acknowledged (Read) receipt on the Done row must not hide the running-turn note.
    await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    const sentEarlier = await call('/api/messages/send', { id: 'AB-2667-ACKED', target: reg.id, turn: 'session', text: 'Earlier follow-up' })
    assert.equal(sentEarlier.status, 200)
    const claimedEarlier = await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    const msgEarlier = claimedEarlier.body.messages[0]
    assert.equal(msgEarlier.id, 'AB-2667-ACKED')
    await call('/api/messages/receipt', { connection: reg.id, secret: reg.secret, id: msgEarlier.id, nonce: msgEarlier.nonce, status: 'accepted' })
    await call('/api/messages/receipt', { connection: reg.id, secret: reg.secret, id: msgEarlier.id, nonce: msgEarlier.nonce, status: 'acknowledged', reply: `ACK ${msgEarlier.nonce} Earlier reply` })
    await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true })

    const afterAck = await call('/api/board?shelves=all')
    const ackCard = afterAck.body.model.finished.find(one => one.title === 'Finished busy')
    assert.equal(ackCard.send, undefined)
    assert.equal(ackCard.lineText, EN.claudeWorking)
    assert.equal(ackCard.receipt?.status, 'acknowledged')
    const domAfterAck = await pageDom(servePage(EN, 'synthetic'), afterAck.body.model)
    openBoardView(domAfterAck, 'all', EN.pgDone)
    const renderedAfterAck = domAfterAck.node('board').readText
    assert.ok(renderedAfterAck.includes(EN.claudeWorking), 'Read receipt must not hide Claude is working')
    assert.ok(renderedAfterAck.includes('Earlier reply'))
  })
})

test('Send comes back on a finished Claude task when the next poll says idle (#2667)', async () => {
  const source = freshDoneBlock({ agent: 'claude', session: 'c2667103', state: 'done', title: 'Finished quiet', steps: doneSteps })
  await withDoneServer(source, async call => {
    const reg = (await call('/api/messages/register', { agent: 'claude', session: 'c2667103', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true })
    const initial = await call('/api/board?shelves=all')
    assert.equal(initial.body.model.finished.find(one => one.title === 'Finished quiet').send, undefined)

    const started = Date.now()
    const waiting = call('/api/board?shelves=all', undefined, { 'if-none-match': initial.etag, 'x-board-wait': '1' })
    await new Promise(ok => setTimeout(ok, 50))
    const idlePoll = await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    const woken = await waiting
    assert.equal(idlePoll.status, 200)
    assert.equal(woken.status, 200)
    assert.ok(Date.now() - started < 4000, 'idle poll wakes open pages')

    const card = woken.body.model.finished.find(one => one.title === 'Finished quiet')
    assert.equal(card.send, 'connected')
    assert.equal(card.canSend, true)
  })
})

test('a press on a finished Claude task after its turn started is refused with a sentence (#2667)', async () => {
  // The session can also have a mailbox of its own, from the board's MCP server.
  for (const hasMailbox of [false, true]) {
    const session = hasMailbox ? 'c2667114' : 'c2667104'
    const source = freshDoneBlock({ agent: 'claude', session, state: 'done', title: 'Finished race', steps: doneSteps })
    await withDoneServer(source, async call => {
      if (hasMailbox) {
        const enrolled = await call('/api/messages/mcp-enroll', { agent: 'claude', session, surface: 'cli', owner: '4242:synthetic', folderDigest: '0'.repeat(64), until: Date.now() + 10 * MIN })
        assert.equal(enrolled.status, 200)
      }
      const reg = (await call('/api/messages/register', { agent: 'claude', session, surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
      await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
      const cardNow = async () => (await call('/api/board?shelves=all')).body.model.finished.find(one => one.title === 'Finished race')
      const card = await cardNow()
      assert.equal(card.send, 'connected')
      assert.equal(card.delivery.id, reg.id)

      await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true })

      assert.equal(typeof EN.serveClaudeDoneWorking, 'string')
      const refused = await call('/api/act', {
        key: card.key,
        type: 'message',
        id: 'AB-2667-RACE',
        text: 'Too late',
        session: card.session,
        asked: '',
        fp: card.fp,
        connection: card.delivery.id,
        turn: card.delivery.turn,
      })
      assert.equal(refused.status, 409)
      assert.equal(refused.body.note, EN.serveClaudeDoneWorking)
      assert.deepEqual((await call('/api/board')).body.messaging.messages, [])
      assert.equal((await cardNow()).send, undefined)
    })
  }
})

test('a poll that no longer says whether a turn runs takes Send off a finished Claude task (#2667)', async () => {
  const source = freshDoneBlock({ agent: 'claude', session: 'c2667106', state: 'done', title: 'Finished silent', steps: doneSteps })
  await withDoneServer(source, async call => {
    const reg = (await call('/api/messages/register', { agent: 'claude', session: 'c2667106', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' })).body
    await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false })
    const initial = await call('/api/board?shelves=all')
    const card = initial.body.model.finished.find(one => one.title === 'Finished silent')
    assert.equal(card.send, 'connected')

    const started = Date.now()
    const waiting = call('/api/board?shelves=all', undefined, { 'if-none-match': initial.etag, 'x-board-wait': '1' })
    await new Promise(ok => setTimeout(ok, 50))
    assert.equal((await call('/api/messages/poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true })).status, 200)
    const woken = await waiting
    assert.equal(woken.status, 200)
    assert.ok(Date.now() - started < 4000, 'the poll wakes open pages')
    const after = woken.body.model.finished.find(one => one.title === 'Finished silent')
    assert.equal(after.send, undefined)
    assert.notEqual(after.lineText, EN.claudeWorking, 'nothing says that a turn runs')

    const refused = await call('/api/act', { key: card.key, type: 'message', id: 'AB-2667-SILENT', text: 'Too late', session: card.session, asked: '', fp: card.fp, connection: card.delivery.id, turn: card.delivery.turn })
    assert.equal(refused.status, 409)
    assert.deepEqual((await call('/api/board')).body.messaging.messages, [])
  })
})

test('a message that beat a turn start reads as waiting past twenty seconds (#2667)', () => {
  const session = 'c2667105'
  const source = block({ agent: 'claude', session, state: 'done', ageMin: 2, title: 'Finished beat', steps: doneSteps })
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN)
  const dir = mkdtempSync(join(tmpdir(), 'board-2667-beat-'))
  const messaging = createMessaging(dir, false, {
    routes: RECEIVER_ROUTES,
    stateOfSession: (agent, id, connections, now) => sessionState(view, agent, id, connections, now),
  })
  try {
    const reg = messaging.act('register', { agent: 'claude', session, surface: SURFACE_IDS.claude, turn: 'session', scope: 'session' }, NOW)
    messaging.act('poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false }, NOW)
    const sent = messaging.act('send', { id: 'AB-2667-BEAT', target: reg.id, turn: 'session', text: 'Beat the turn' }, NOW)
    assert.equal(sent.status, 'queued')

    messaging.act('poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true }, NOW + 1_000)
    messaging.act('poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true }, NOW + 12_000)
    messaging.act('poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: false, turnRunning: true }, NOW + 24_000)

    const later = NOW + 25_000
    const snap = messaging.snapshot(later)
    const stored = snap.messages.find(one => one.id === 'AB-2667-BEAT')
    assert.equal(stored?.status, 'queued')
    const model = serveModel(view, [], EN, new Set(), false, snap, false, { ...GROUP, now: later })
    const card = model.finished.find(one => one.title === 'Finished beat')
    assert.equal(card.receipt?.shown?.state, 'queued')
    assert.equal(card.receipt?.shown?.line, EN.statusQueued(EN.claudeWorking))
  } finally {
    messaging.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a message taken just before a turn starts waits in the queue and is handed over once after it (#2667)', async () => {
  const { createReceiver } = await import('../hooks/receiver.ts')
  const session = 'c2667107'
  const source = block({ agent: 'claude', session, state: 'done', ageMin: 2, title: 'Finished taken', steps: doneSteps })
  const view = buildView(parseProgress(source), [], null, NOW, 0, {}, EN)
  const dir = mkdtempSync(join(tmpdir(), 'board-2667-taken-'))
  const messaging = createMessaging(dir, false, {
    routes: RECEIVER_ROUTES,
    stateOfSession: (agent, id, connections, now) => sessionState(view, agent, id, connections, now),
  })
  let at = NOW
  let isBusy = false
  let target = ''
  let kept
  const submitted = []
  const handedOut = []
  const receiver = createReceiver({
    session: async () => session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 'synthetic' }),
    call: async (_, action, body) => {
      try {
        const json = messaging.act(action, body, at)
        if (action === 'register') target = json.id
        // The turn starts while the answer that hands the message out is on its way.
        if (action === 'poll' && json.messages.length > 0 && handedOut.push(json.messages[0].nonce) === 1) isBusy = true
        return { status: 200, json }
      } catch (error) { return { status: 409, json: { error: error.message } } }
    },
    isBusy: () => isBusy,
    now: async () => at,
    submit: async text => { submitted.push(text); return {} },
    load: async () => kept,
    save: async state => { kept = state },
  })
  const cardNow = () => {
    const snap = messaging.snapshot(at)
    const model = serveModel(view, [], EN, new Set(), false, snap, false, { ...GROUP, now: at })
    return { card: model.finished.find(one => one.title === 'Finished taken'), message: snap.messages.find(one => one.id === 'AB-2667-TAKEN') }
  }
  const next = async () => { at += 14_000; await receiver.tick() }
  try {
    await receiver.tick()
    assert.equal(messaging.act('send', { id: 'AB-2667-TAKEN', target, turn: 'session', text: 'Taken early' }, at).status, 'queued')
    await next()
    assert.equal(handedOut.length, 1)
    assert.equal(cardNow().message.status, 'uncertain', 'handed out, and not yet accepted')

    // Longer than the 30 minutes that a message which was handed out may stay open.
    for (let i = 0; i < 135; i++) await next()
    assert.deepEqual(submitted, [])
    const waiting = cardNow()
    assert.equal(waiting.message.status, 'queued')
    assert.equal(waiting.card.receipt?.shown?.state, 'queued')
    assert.equal(waiting.card.receipt?.shown?.line, EN.statusQueued(EN.claudeWorking))

    isBusy = false
    for (let i = 0; i < 4; i++) await next()
    assert.equal(submitted.length, 1)
    assert.ok(submitted[0].includes('Taken early'))
    assert.equal(cardNow().message.status, 'accepted')
    assert.equal(handedOut.length, 2)
    assert.notEqual(handedOut[0], handedOut[1], 'the second hand-out has its own code')
  } finally {
    messaging.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a Claude receiver that never says its turn gives a finished task no Send (#2667)', () => {
  const session = 'c2667201'
  const source = block({ agent: 'claude', session, state: 'done', ageMin: 2, title: 'Legacy plugin', steps: doneSteps })
  const connection = liveConnection(session)
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(sessionState(view, 'claude', session, [connection], NOW), undefined)
  const card = doneCardOf(model, 'Legacy plugin')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, session).type, 'message')
})

test('a finished Claude task that shares its session gets no Send (#2667)', () => {
  const session = 'c2667202'
  const connection = { ...liveConnection(session), turnRunning: false }
  const same = block({ agent: 'claude', session, state: 'done', ageMin: 2, title: 'Done twin', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session, state: 'working', ageMin: 1, title: 'Live twin', steps: ['- [x] Read', '- [ ] Write'] })
  const sameResult = doneViewOf(same, [connection])
  assert.equal(doneRowOf(sameResult.view, 'Done twin').doneState, undefined)
  assert.equal(sessionState(sameResult.view, 'claude', session, [connection], NOW), 'working')
  assert.equal(doneCardOf(sameResult.model, 'Done twin').send, undefined)

  const full = 'c2667203-0000-4000-8000-000000000003'
  const fullConn = { ...liveConnection(full), turnRunning: false }
  const shortMatch = block({ agent: 'claude', session: full, state: 'done', ageMin: 2, title: 'Full done', steps: doneSteps })
    + block({ project: 'other', agent: 'claude', session: 'c2667203', state: 'working', ageMin: 1, title: 'Short working', steps: ['- [x] Read', '- [ ] Write'] })
  const shortResult = doneViewOf(shortMatch, [fullConn])
  assert.equal(doneRowOf(shortResult.view, 'Full done').doneState, undefined)
  assert.equal(doneCardOf(shortResult.model, 'Full done').send, undefined)
})

test('a stale finished Claude task gets no Send (#2667)', () => {
  const session = 'c2667204'
  const source = block({ agent: 'claude', session, state: 'done', ageMin: STALE_MS / MIN + 5, title: 'Stale done', steps: doneSteps })
  const connection = { ...liveConnection(session), turnRunning: false }
  const { view, model } = doneViewOf(source, [connection])
  assert.equal(sessionState(view, 'claude', session, [connection], NOW), undefined)
  const card = doneCardOf(model, 'Stale done')
  assert.equal(card.send, undefined)
  assert.notEqual(typedOn(view, card, connection, session).type, 'message')

  // A state=done block with no updated timestamp (updated === 0) never emits doneState 'done' or Send.
  const noTimeSession = 'c2667206'
  const noTimeSource = `## demo\n\n<!-- auto session=${noTimeSession} agent=claude state=done -->\n### No time done\n- [x] Read\n- [x] Write\n<!-- /auto session=${noTimeSession} -->\n`
  const noTimeConn = { ...liveConnection(noTimeSession), turnRunning: false }
  const noTimeResult = doneViewOf(noTimeSource, [noTimeConn])
  assert.equal(doneRowOf(noTimeResult.view, 'No time done')?.doneState, undefined)
  assert.equal(sessionState(noTimeResult.view, 'claude', noTimeSession, [noTimeConn], NOW), undefined)
  assert.equal(doneCardOf(noTimeResult.model, 'No time done')?.send, undefined)
})

test('only a local Claude finished task takes the turn word (#2667)', () => {
  // Non-Claude state=done block gets no Send even with turnRunning: false.
  const codexResume = '00000000-0000-0000-0000-000000002667'
  const codexSource = block({ agent: 'codex', session: '00000000', state: 'done', ageMin: 2, resume: codexResume, dir: '/work/demo', title: 'Codex done', steps: doneSteps })
  const codexConn = { id: 'x-2667', agent: 'codex', session: codexResume, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session', expires: NOW + 120_000, turnRunning: false }
  const codexResult = doneViewOf(codexSource, [codexConn])
  assert.equal(sessionState(codexResult.view, 'codex', codexResume, [codexConn], NOW), undefined)
  assert.equal(doneCardOf(codexResult.model, 'Codex done').send, undefined)

  // LAN page gets no Send for an eligible local Claude finished task.
  const session = 'c2667205'
  const claudeSource = block({ agent: 'claude', session, state: 'done', ageMin: 2, title: 'Local finished', steps: doneSteps })
  const claudeConn = { ...liveConnection(session), turnRunning: false }
  const claudeView = buildView(parseProgress(claudeSource), [], null, NOW, 0, {}, EN)
  const lanModel = serveModel(claudeView, [], EN, new Set(), true, { connections: [claudeConn], messages: [] }, false, GROUP)
  assert.equal(doneCardOf(lanModel, 'Local finished').send, undefined)

  // A non-Claude connection sending turnRunning on poll is refused.
  const dir = mkdtempSync(join(tmpdir(), 'board-2667-guard-'))
  const messaging = createMessaging(dir, false, { routes: RECEIVER_ROUTES, stateOfSession: () => undefined })
  try {
    const reg = messaging.act('register', { agent: 'codex', session: codexResume, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session' }, NOW)
    assert.throws(() => messaging.act('poll', { connection: reg.id, secret: reg.secret, turn: 'session', receive: true, turnRunning: false }, NOW))
  } finally {
    messaging.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
