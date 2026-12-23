// What the board page's server sends on the huge preset (#2143): the list carries one line of each item's notes, the whole
// notes come from /api/item when the item opens, and the answers and --json stay quick. All data is made up (tests/kit).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { parseProgress } from '../hooks/parse.ts'
import { EN } from '../hooks/strings-en.ts'
import { SERVE_FIRST_BYTES, SERVE_JSON_MS, SERVE_LIST_MS, SERVE_TIMED_REQUESTS, SERVE_WARM_UP_REQUESTS as WARM_UP_REQUESTS } from './e2e/lib/budget.mjs'
import { openBoardView, pageDom, run, serve } from './e2e/lib/surfaces.mjs'
import { makeWorld } from './e2e/lib/world.mjs'
import { heavyProgress } from './kit/heavy-progress.mjs'

const LIST_LINE = 160

// The middle of a timed run: the first request of a server or a process also compiles the board, which a person pays once.
const median = times => times.slice().sort((a, b) => a - b)[Math.floor(times.length / 2)]

// Every value under `key` anywhere in a JSON value.
const valuesOf = (value, key, found = []) => {
  if (Array.isArray(value)) for (const one of value) valuesOf(one, key, found)
  else if (value !== null && typeof value === 'object') {
    for (const [name, one] of Object.entries(value)) {
      if (name === key) found.push(one)
      valuesOf(one, key, found)
    }
  }
  return found
}

// Places a text occurs in another, without overlaps.
const occurrences = (text, part) => text.split(part).length - 1

describe('the board page on the huge preset (#2143)', () => {
  let world, server, notes
  before(async () => {
    world = makeWorld()
    const text = heavyProgress('huge', { now: world.now })
    writeFileSync(world.path, text)
    const task = parseProgress(text).flatMap(project => project.tasks).find(one => one.title === 'Long notes')
    notes = task.notes.join(' · ')
    // The task's notes are the kit's 191 KB; a part from their middle stands for them in a JSON answer.
    assert.ok(notes.length > 150_000, `${notes.length} characters of notes`)
    server = await serve.start(world, [], { lifetimeMs: 180_000 })
  })
  after(async () => {
    await server?.stop()
    await world?.close()
  })
  const probe = () => JSON.stringify(notes.slice(80_000, 81_000)).slice(1, -1)

  test('the first /api/board on huge is 200 KB or less and warm requests take 300 ms or less', async () => {
    const times = []
    let firstBytes
    for (let n = 0; n < WARM_UP_REQUESTS + SERVE_TIMED_REQUESTS; n++) {
      const began = performance.now()
      const answer = await server.get('/api/board', { first: true })
      times.push(Math.round(performance.now() - began))
      assert.equal(answer.status, 200)
      firstBytes ??= Buffer.byteLength(answer.body, 'utf8')
    }
    const ms = Math.min(...times.slice(WARM_UP_REQUESTS))
    assert.ok(firstBytes <= SERVE_FIRST_BYTES, `api_bytes=${firstBytes} (budget ${SERVE_FIRST_BYTES})`)
    assert.ok(ms <= SERVE_LIST_MS, `api_ms=${ms} of ${times.join(', ')} (budget ${SERVE_LIST_MS})`)
  })

  test('no list line exceeds 160 characters', async () => {
    const { model } = (await server.get('/api/board', { first: true })).json()
    const stopped = await server.get('/api/item?shelf=stopped')
    assert.equal(stopped.status, 200)
    // A shelf's list keeps the same one-line notes as the first answer.
    const lists = [model, stopped.json().items]
    assert.deepEqual(valuesOf(lists, 'context'), [])
    const lines = valuesOf(lists, 'contextLine')
    assert.ok(lines.length >= 75, `${lines.length} lines of notes`)
    const long = lines.filter(line => Array.from(line).length > LIST_LINE)
    assert.deepEqual(long.map(line => Array.from(line).length), [])
  })

  test('a task\'s notes are sent once, on open', async () => {
    const list = await server.get('/api/board', { first: true })
    assert.equal(occurrences(list.body, probe()), 0, 'the list holds the whole notes')
    const { model } = list.json()
    // The task's row and its three questions each carry one line of the notes, marked as cut, with one fingerprint.
    const cut = [...model.asks, ...model.groups.flatMap(group => group.rows)].filter(one => (one.task || one.title) === 'Long notes')
    assert.equal(cut.length, 4)
    assert.ok(cut.every(one => one.isContextCut === true && notes.startsWith(one.contextLine.slice(0, -1).trimEnd())), JSON.stringify(cut.map(one => one.contextLine)))
    assert.equal(new Set(cut.map(one => one.contextFp)).size, 1)
    // Opening one asks for it by its key, and the answer holds the notes once.
    const item = await server.get(`/api/item?key=${encodeURIComponent(cut[0].key)}`)
    assert.equal(item.status, 200)
    assert.equal(occurrences(item.body, probe()), 1)
    assert.equal(item.json().item.context, notes)
    // A search asks for every note the list cut in one request, each once, by its fingerprint.
    const notesCut = await server.get('/api/item?notes=cut')
    assert.equal(notesCut.status, 200)
    assert.equal(occurrences(notesCut.body, probe()), 1)
    assert.equal(notesCut.json().notes[cut[0].contextFp], notes)
    // A key no item has is not found.
    assert.equal((await server.get('/api/item?key=row%3Anowhere')).status, 404)
    // The next answer is the same list: the fingerprint does not change while the notes do not.
    const again = (await server.get('/api/board', { first: true })).json().model
    assert.equal(again.groups.flatMap(group => group.rows).find(one => one.title === 'Long notes').contextFp, cut[0].contextFp)
  })

  test('--json on huge is 1,000 ms or less', async () => {
    const times = []
    for (let n = 0; n < 3; n++) {
      const began = performance.now()
      const result = await run(world, ['--json'])
      times.push(Math.round(performance.now() - began))
      assert.equal(result.status, 0, result.stderr)
    }
    const ms = median(times)
    assert.ok(ms <= SERVE_JSON_MS, `json_ms=${ms} of ${times.join(', ')} (budget ${SERVE_JSON_MS})`)
  })

  test('the full --json contract is unchanged', async () => {
    const result = await run(world, ['--json'])
    assert.equal(result.status, 0, result.stderr)
    const document = JSON.parse(result.stdout)
    assert.deepEqual(Object.keys(document), ['schemaVersion', 'generatedAt', 'lang', 'counts', 'needs', 'queued', 'working', 'waiting', 'stopped', 'doneRecently', 'doneToday', 'notices'])
    assert.equal(document.schemaVersion, 1)
    assert.deepEqual(document.counts, { needs: 3, questions: 3, stuck: 0, queued: 0, working: 0, waiting: 74, stopped: 296, doneRecently: 0 })
    for (const name of ['needs', 'queued', 'working', 'waiting', 'stopped', 'doneRecently']) assert.equal(document[name].length, document.counts[name], name)
    const needKeys = ['kind', 'agent', 'project', 'task', 'text', 'note', 'options', 'askedAt', 'age', 'mayBeClosed']
    for (const need of document.needs) assert.deepEqual(Object.keys(need).filter(key => key !== 'message'), needKeys)
    const rowKeys = ['agent', 'project', 'title', 'step', 'done', 'total', 'updatedAt', 'age', 'state', 'isUnsure']
    for (const row of [...document.waiting, ...document.stopped]) assert.deepEqual(Object.keys(row).filter(key => key !== 'message' && key !== 'state'), rowKeys.filter(key => key !== 'state'))
    // A question with no note of its own keeps its task's notes as --json has always cut them, not the page list's line.
    const noted = document.needs.filter(need => need.task === 'Long notes')
    assert.equal(noted.length, 3)
    assert.ok(noted.every(need => Array.from(need.note).length > LIST_LINE && notes.startsWith(need.note.slice(0, 100))), JSON.stringify(noted.map(need => need.note.length)))
  })
})

test('the page loads the full model’s folded shelf rows on open and on search', async () => {
  const world = makeWorld()
  try {
    const now = world.now
    const stamp = new Date(now - 5 * 60_000).toISOString()
    const md = `## Synthetic project
<!-- auto session=aa001111 agent=codex state=ended updated=${stamp} -->
### Synthetic stopped title
- [ ] Stop-marker
- [?] Older-marker?
<!-- /auto session=aa001111 -->
### Synthetic done title
- [x] Done-marker
### Synthetic wait title
- [ ] Prepare draft
- [?] Waiting for Wait-marker sign-off
`
    writeFileSync(world.path, md)
    const server = await serve.start(world)
    // Let the server record the synthetic questions before comparing the two representations.
    assert.equal((await server.get('/api/board?shelves=all')).status, 200)
    const list = await server.get('/api/board', { first: true })
    assert.equal(list.status, 200)
    const full = (await server.get('/api/board?shelves=all')).json().model
    const shelves = [
      ['stopped', full.view.all.stopped, 'Synthetic stopped title'],
      ['done', full.view.all.done, 'Synthetic done title'],
      ['waitingOthers', full.view.needs.waitingOthers, 'Wait-marker'],
      ['older', full.view.needs.older, 'Older-marker'],
    ]
    for (const [name, refs] of shelves) assert.ok(refs.length, `The full model has ${name} rows`)
    const url = new URL(server.url)
    const html = (await server.get(url.pathname + url.search)).body
    const model = list.json().model
    const openPage = () => pageDom(html, model, async request => {
      assert.equal(request.body, undefined)
      const result = await server.get(request.path)
      return { ok: result.status === 200, json: async () => result.json() }
    })
    const page = await openPage()
    openBoardView(page, 'all')
    const toggle = (dom, name) => dom.buttons(dom.node('board')).find(button => button.getAttribute('data-shelf') === name)
    const rowKeys = dom => dom.node('board').querySelectorAll('li[data-k]').map(node => node.getAttribute('data-k'))
    for (const [name, refs, words] of shelves) {
      // The questions stay in asks (the terminal board's answer routes read them); only the shelf rows wait.
      const rows = { ...model, asks: [] }
      assert.ok(!valuesOf(rows, 'title').includes(words) && !valuesOf(rows, 'text').some(text => typeof text === 'string' && text.includes(words)), `${name} rows are omitted from the first answer`)
      const button = toggle(page, name)
      assert.equal(button?.getAttribute('aria-expanded'), 'false', name)
      const before = page.requests.length
      button.click()
      await page.flush()
      assert.equal(page.requests.length, before + 1, name)
      assert.ok(page.visible().includes(words), name)
      const expected = refs.map(ref => ref.key)
      assert.deepEqual(rowKeys(page).filter(key => expected.includes(key)).sort(), expected.sort(), name)
    }
    const route = new URL(page.requests[0].path, url)
    assert.equal((await fetch(route)).status, 403)

    const searching = await openPage()
    openBoardView(searching, 'all')
    const input = searching.node('side-search')
    input.value = 'Older-marker'
    input.events.input()
    await searching.flush()
    assert.ok(searching.requests.length > 0, 'search loads folded rows')
    toggle(searching, 'older').click()
    await searching.flush()
    assert.ok(searching.visible().includes('Older-marker'))
    assert.ok(!searching.visible().includes('Wait-marker'))
  } finally { await world.close() }
})

// The terminal board learns which questions the page can answer from the asks of a plain GET /api/board (board-cli.ts
// updateRoutes); a question on a folded shelf keeps its answer route there, and the page keeps its choice drafts.
test("a question on a folded shelf stays in the first answer's asks, so the terminal board can still answer it (#2291)", async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, `## Synthetic project
<!-- auto session=aa001111 agent=codex state=ended updated=${stamp} -->
### Synthetic stopped title
- [ ] Stop-marker
- [?] Older-marker?
<!-- /auto session=aa001111 -->
### Synthetic wait title
- [ ] Prepare draft
- [?] Waiting for Wait-marker sign-off
`)
    const server = await serve.start(world)
    const full = (await server.get('/api/board?shelves=all')).json().model
    assert.ok(full.view.needs.older.length && full.view.needs.waitingOthers.length, 'the full model has older and waiting questions')
    const first = (await server.get('/api/board', { first: true })).json().model
    const keys = asks => asks.map(ask => ask.key).sort()
    assert.deepEqual(keys(first.asks), keys(full.asks))
  } finally { await world.close() }
})

// The page of a test that reads its folded rows from the real server, and can hold the next shelf request open.
const shelfPage = async (server, model) => {
  const url = new URL(server.url)
  const html = (await server.get(url.pathname + url.search)).body
  const answer = async request => {
    const result = await server.get(request.path)
    return { ok: result.status === 200, json: async () => result.json() }
  }
  // `release` answers the last held request; `held` keeps every held request's release, for a test that holds two shelves.
  const state = { hold: false, release: null, fail: null, held: [] }
  const page = await pageDom(html, model, request => {
    if (!state.hold || !request.path.includes('shelf=')) return answer(request)
    const held = new Promise((done, refuse) => {
      state.release = async () => done(await answer(request))
      state.held.push(state.release)
      state.fail = () => refuse(new Error('synthetic lost response'))
    })
    held.isHeld = true
    return held
  })
  return { page, state, toggle: name => page.buttons(page.node('board')).find(button => button.getAttribute('data-shelf') === name) }
}

// A shelf whose rows changed on a tick used to empty until its new rows came: the side panel lost the row it showed,
// and the keyboard focus fell to the page (#2291). It keeps the rows it has until then.
test('an open folded shelf keeps its rows while their new version loads, then shows the new rows (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    const second = `<!-- auto session=bb002222 agent=codex state=ended updated=${stamp} -->
### Synthetic second title
- [ ] Second-marker
<!-- /auto session=bb002222 -->
`
    const md = (step, more = '') => `## Synthetic project
<!-- auto session=aa001111 agent=codex state=ended updated=${stamp} -->
### Synthetic stopped title
- [ ] ${step}
<!-- /auto session=aa001111 -->
${more}`
    writeFileSync(world.path, md('Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Stop-marker'), 'the open shelf shows its row')
    writeFileSync(world.path, md('Stop-marker-two', second))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.stopped, first.shelves.stopped, 'the stopped rows changed')
    state.hold = true
    const asked = page.requests.length
    await page.redraw(next)
    assert.ok(page.requests.slice(asked).some(request => request.path.includes('shelf=stopped')), 'the page asks for the new rows')
    assert.ok(page.visible().includes('Stop-marker'), 'the rows it has stay while the new ones load')
    assert.ok(!page.visible().includes(EN.pgShelfLoading), 'no loading line takes their place')
    assert.ok(!page.visible().includes('Second-marker'), 'a row the shelf has not loaded yet waits for its new rows')
    await state.release()
    await page.flush()
    assert.ok(page.visible().includes('Stop-marker-two') && page.visible().includes('Second-marker'), 'the new rows replace them')
  } finally { await world.close() }
})

// Archive now posts no rows (it archives what the file holds), so it does not wait for the Done rows to load (#2291).
test('the Done shelf has its Archive now press before its rows load (#2291)', async () => {
  const world = makeWorld()
  try {
    writeFileSync(world.path, `## Synthetic project
### Synthetic done title
- [x] Done-marker
`)
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    assert.equal(toggle('done')?.getAttribute('aria-expanded'), 'false', 'the Done shelf is closed')
    assert.ok(!page.requests.some(request => request.path.includes('shelf=done')), 'its rows have not loaded')
    assert.ok(page.buttons(page.node('board')).some(button => button.getAttribute('aria-label') === EN.archiveNow), 'Archive now is there')
  } finally { await world.close() }
})

// A closed shelf draws no rows, so it hides none: a row that came while it was closed still counts, and the shelf stays
// on the board to be opened (#2291).
test('a closed shelf whose only row changed while it was closed keeps counting it, and opening it loads the new row (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    const md = title => `## Synthetic project
<!-- auto session=aa001111 agent=codex state=ended updated=${stamp} -->
### ${title}
- [ ] Stop-marker
<!-- /auto session=aa001111 -->
`
    writeFileSync(world.path, md('Synthetic stopped title'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic stopped title'), 'the open shelf shows its row')
    toggle('stopped').click()
    await page.flush()
    assert.equal(toggle('stopped')?.getAttribute('aria-expanded'), 'false', 'the shelf is closed again')
    writeFileSync(world.path, md('Synthetic renamed title'))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.stopped, first.shelves.stopped, 'the stopped rows changed')
    const asked = page.requests.length
    await page.redraw(next)
    const count = toggle('stopped')?.childNodes.find(child => child.className === 'count')
    assert.equal(count?.textContent, '1', 'the closed shelf still counts its row')
    assert.ok(!page.requests.slice(asked).some(request => request.path.includes('shelf=stopped')), 'a closed shelf does not load')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'opening it loads and shows the new row')
  } finally { await world.close() }
})

// A shelf that was opened and closed keeps its last rows only to draw itself while it loads; they say nothing about who is
// open. A Codex session that ended while its row sat on the closed Stopped shelf reads closed, as on a page that never
// loaded that shelf (#2466).
test('an agent whose session ended while its row sat on a closed shelf reads closed, not open from the shelf\'s old rows (#2466)', async () => {
  const world = makeWorld()
  try {
    // 13 hours old, so the session's row is on the Stopped shelf.
    const stamp = new Date(world.now - 13 * 60 * 60_000).toISOString()
    const md = state => `## Synthetic project
<!-- auto session=aa002466 agent=codex state=${state} updated=${stamp} -->
### Synthetic long task
- [~] Still going
<!-- /auto session=aa002466 -->
`
    writeFileSync(world.path, md('working'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    // The session's own window is open (send: 'open'), which this made-up board cannot show: the answer and the shelf's
    // rows say so here, as the server says for a session whose window it finds.
    const opened = { ...first, shelfPresence: { ...first.shelfPresence, codex: { isOpen: true } } }
    const url = new URL(server.url)
    const html = (await server.get(url.pathname + url.search)).body
    const page = await pageDom(html, opened, async request => {
      const result = await server.get(request.path)
      const data = result.json()
      if (request.path.includes('shelf=stopped') && Array.isArray(data.items)) data.items = data.items.map(item => ({ ...item, send: 'open' }))
      return { ok: result.status === 200, json: async () => data }
    })
    const toggle = name => page.buttons(page.node('board')).find(button => button.getAttribute('data-shelf') === name)
    const presence = () => page.buttons(page.node('side-agents')).find(button => button.getAttribute('data-agent') === 'codex')?.getAttribute('data-presence')
    openBoardView(page, 'all')
    assert.equal(presence(), 'open', 'the session with its window open reads open')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic long task'), 'the open shelf shows its row')
    toggle('stopped').click()
    await page.flush()
    assert.equal(toggle('stopped')?.getAttribute('aria-expanded'), 'false', 'the shelf is closed again')
    writeFileSync(world.path, md('ended'))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.ok(next.shelfPresence?.codex?.closed !== undefined && next.shelfPresence.codex.isOpen === undefined, 'the answer says the Codex session closed')
    await page.redraw(next)
    assert.equal(presence(), 'offline', 'the closed shelf\'s old row does not keep the agent open')
  } finally { await world.close() }
})

// A row that moved from one open shelf to another is not drawn on the new shelf from the old shelf's copy of it, with
// its old steps and presses; it waits for the new shelf's rows (#2291).
test('a row that moved to another open shelf waits for that shelf\'s new rows instead of showing its old copy (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    // Titles and steps carry plain words: the page draws a hex-looking word such as a session id as …, so a title holding
    // one is never on screen.
    const block = (session, label, state, mark) => `<!-- auto session=${session} agent=codex state=${state} updated=${stamp} -->
### Synthetic ${label} title
- [${mark}] Step of ${label}
<!-- /auto session=${session} -->
`
    const md = isDone => `## Synthetic project
${block('aa001111', 'moving', isDone ? 'done' : 'ended', isDone ? 'x' : ' ')}${block('bb002222', 'staying', 'ended', ' ')}### Synthetic done title
- [x] Done-marker
`
    writeFileSync(world.path, md(false))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    toggle('done').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic moving title') && page.visible().includes('Synthetic done title'), 'both open shelves show their rows')
    writeFileSync(world.path, md(true))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.done, first.shelves.done, 'the done rows changed')
    state.hold = true
    await page.redraw(next)
    assert.ok(page.visible().includes('Synthetic staying title'), 'the stopped shelf keeps the row that stayed')
    assert.ok(!page.visible().includes('Synthetic moving title'), 'the moved row is not drawn from its old copy')
    assert.ok(state.held.length > 0, 'the shelves asked for their new rows')
    for (const release of state.held.splice(0)) await release()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic moving title'), 'it shows once the done shelf has its new rows')
  } finally { await world.close() }
})

// An open shelf whose only row changed has no row to draw until its new rows come. It stays on the board, open, so the
// person does not lose the place they were looking at and its failed press can show there, but only while the board's
// filters keep that row: under another agent's filter it hides, as an empty shelf does (#2291).
test('an open shelf whose only row changed stays on the board while its new row loads, unless a filter leaves that row out (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    const md = title => `## Synthetic project
<!-- auto session=aa001111 agent=codex state=ended updated=${stamp} -->
### ${title}
- [ ] Stop-marker
<!-- /auto session=aa001111 -->
<!-- auto session=cc003333 agent=claude state=working updated=${stamp} -->
### Synthetic working title
- [ ] Work-marker
<!-- /auto session=cc003333 -->
`
    writeFileSync(world.path, md('Synthetic stopped title'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    const onBoard = node => {
      for (let one = node; one; one = one.parentNode) if (String(one.className).split(' ').includes('gone') || one.inert === true) return false
      return true
    }
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic stopped title'), 'the open shelf shows its row')
    writeFileSync(world.path, md('Synthetic renamed title'))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.stopped, first.shelves.stopped, 'the stopped rows changed')
    state.hold = true
    await page.redraw(next)
    assert.ok(toggle('stopped') && onBoard(toggle('stopped')), 'the shelf stays on the board while its new row loads')
    assert.equal(toggle('stopped').getAttribute('aria-expanded'), 'true', 'and stays open')
    assert.ok(!page.visible().includes('Synthetic stopped title'), 'its old row is not drawn')
    const chip = page.buttons(page.node('chips')).find(node => node.getAttribute('data-agent') === 'claude')
    assert.ok(chip, 'the other agent has a filter press')
    chip.click()
    assert.ok(!onBoard(toggle('stopped')), 'under a filter its waiting row does not match, the shelf hides')
    chip.click()
    assert.ok(onBoard(toggle('stopped')), 'and comes back when the filter is cleared')
    await state.release()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'the new row shows once it loads')
  } finally { await world.close() }
})

// A row that waits for its shelf's load has no data of its own yet. Its shelf stays where the person already saw it and
// comes back nowhere else: not under a filter that hid it, not under a search that only an old copy matched (#2291).
const shelfBoard = node => {
  for (let one = node; one; one = one.parentNode) if (String(one.className).split(' ').includes('gone') || one.inert === true) return false
  return true
}
const twoAgents = (stamp, codexState, codexTitle, codexStep) => `## Synthetic project
<!-- auto session=aa001111 agent=codex state=${codexState} updated=${stamp} -->
### ${codexTitle}
- [ ] ${codexStep}
<!-- /auto session=aa001111 -->
<!-- auto session=cc003333 agent=claude state=working updated=${stamp} -->
### Synthetic working title
- [ ] Work-marker
<!-- /auto session=cc003333 -->
`
const isHidden = node => !node || !shelfBoard(node)
const agentChip = (page, id) => page.buttons(page.node('chips')).find(node => node.getAttribute('data-agent') === id)

test('a loading row does not bring back a folded shelf that a filter hid (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'done', 'Synthetic done title', 'Done-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('done')?.click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic done title'), 'the open Done shelf shows its row')
    agentChip(page, 'claude').click()
    assert.ok(isHidden(toggle('done')), 'under the Claude filter Done hides')
    // A Claude row comes to Done: the filter keeps its agent, but the page has none of its words until Done's rows load.
    writeFileSync(world.path, `${twoAgents(stamp, 'done', 'Synthetic done title', 'Done-marker')}<!-- auto session=dd004444 agent=claude state=done updated=${stamp} -->
### Synthetic claude done title
- [ ] Claude-done-marker
<!-- /auto session=dd004444 -->
`)
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.done, first.shelves.done, 'the done rows changed')
    state.hold = true
    await page.redraw(next)
    assert.ok(isHidden(toggle('done')), 'its loading row does not bring it back')
    assert.ok(state.release, 'Done asked for its new rows')
    await state.release()
    await page.flush()
    assert.ok(shelfBoard(toggle('done')), 'once loaded, the Claude row the filter keeps brings Done back')
    assert.ok(page.visible().includes('Synthetic claude done title'), 'with that row')
    assert.ok(!page.visible().includes('Synthetic done title'), 'and not the Codex row the filter leaves out')
  } finally { await world.close() }
})

test('a moved row does not reveal a folded shelf under a search its old text matched (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    // Both shelves are open and loaded, and Stopped keeps a row after the move, so the moved row's old copy (its old
    // words) stays in Stopped's last rows while Done's new rows load.
    const others = `<!-- auto session=ee005555 agent=codex state=ended updated=${stamp} -->
### Synthetic staying title
- [ ] Stay-marker
<!-- /auto session=ee005555 -->
<!-- auto session=ff006666 agent=claude state=done updated=${stamp} -->
### Synthetic earlier done title
- [ ] Done-marker
<!-- /auto session=ff006666 -->
`
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic moving title', 'Stop-marker') + others)
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    toggle('done').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic earlier done title'), 'Done is open with its row')
    const input = page.node('side-search')
    input.value = 'Stop-marker'
    input.events.input()
    await page.flush()
    assert.ok(shelfBoard(toggle('stopped')), 'the search finds the stopped row')
    assert.ok(isHidden(toggle('done')), 'Done has nothing that matches')
    writeFileSync(world.path, twoAgents(stamp, 'done', 'Synthetic moving title', 'Other-marker') + others)
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.done, first.shelves.done, 'the row moved to Done')
    assert.ok(next.shelves.stopped, 'Stopped still has a row')
    state.hold = true
    await page.redraw(next)
    assert.ok(isHidden(toggle('done')), 'the moved row, still loading, does not reveal Done')
    assert.ok(state.held.length > 0, 'the shelves asked for their new rows')
    for (const release of state.held.splice(0)) await release()
    await page.flush()
    assert.ok(isHidden(toggle('done')), 'and its new text does not match the search')
  } finally { await world.close() }
})

test('a folded shelf shown under a filter stays while its only row reloads, and says nothing is missing (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    agentChip(page, 'codex').click()
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic stopped title'), 'the open shelf shows the Codex row')
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    assert.ok(shelfBoard(toggle('stopped')), 'the shelf stays under the filter it was seen under')
    assert.equal(toggle('stopped').getAttribute('aria-expanded'), 'true', 'and stays open')
    assert.ok(!page.visible().includes('Synthetic stopped title'), 'its old row is not drawn')
    assert.ok(!page.visible().includes('has no other work'), 'nothing says the agent has no work while its row loads')
    await state.release()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'the new row shows once it loads')
  } finally { await world.close() }
})

test('an open shelf whose only row is loading shows its retry press when the load fails (#2291)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    state.fail()
    await page.flush()
    const retry = page.buttons(page.node('board')).find(node => String(node.textContent).includes(EN.pressFailed))
    assert.ok(retry && shelfBoard(retry), 'the failed load leaves a retry press on the board')
  } finally { await world.close() }
})

// While a folded shelf waits for its new rows, the board says nothing that is not true (#2467): an open shelf keeps
// counting its rows with no filter, a search does not read "Nothing matches" before every shelf it covers has answered,
// and a load that gets no answer ends as failed, with the retry press.
const shelfCount = node => String(node?.childNodes[node.childNodes.length - 1]?.textContent ?? '')
const searchFor = async (page, text) => {
  const input = page.node('side-search')
  input.value = text
  input.events.input()
  await page.flush()
}

test('an open shelf whose only row changed keeps its count while the new row loads (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    assert.equal(shelfCount(toggle('stopped')), '1', 'the open shelf counts its row')
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.stopped, first.shelves.stopped, 'the stopped rows changed')
    state.hold = true
    await page.redraw(next)
    assert.equal(shelfCount(toggle('stopped')), '1', 'with no filter its count stays while its row loads')
    await state.release()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'the new row shows once it loads')
    assert.equal(shelfCount(toggle('stopped')), '1', 'and the count is the same')
  } finally { await world.close() }
})

test('a search does not say nothing matches while a shelf it covers loads (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic alpha title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    // Opened once and closed again: the shelf keeps its old rows, so it counts as loaded.
    toggle('stopped').click()
    await page.flush()
    toggle('stopped').click()
    await page.flush()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic Bravo title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    assert.notEqual(next.shelves.stopped, first.shelves.stopped, 'the stopped rows changed')
    await page.redraw(next)
    state.hold = true
    await searchFor(page, 'Bravo')
    assert.ok(state.release, 'the search asks for the new rows')
    assert.ok(!page.visible().includes(EN.pgSearchEmpty('Bravo')), 'nothing says no row matches while the shelf loads')
    await state.release()
    await page.flush()
    assert.ok(shelfBoard(toggle('stopped')), 'once loaded, the row that matches brings its shelf')
    assert.equal(shelfCount(toggle('stopped')), '1', 'with its count')
  } finally { await world.close() }
})

test('a search does not show a shelf that never loaded as matching before its rows come (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    assert.ok(shelfBoard(toggle('stopped')), 'the closed shelf is on the board')
    state.hold = true
    await searchFor(page, 'Zulu')
    assert.ok(state.release, 'the search asks for the shelf rows')
    assert.ok(isHidden(toggle('stopped')), 'a row with no words yet is not a match')
    assert.ok(!page.visible().includes(EN.pgSearchEmpty('Zulu')), 'and nothing says no row matches before they come')
    await state.release()
    await page.flush()
    assert.ok(isHidden(toggle('stopped')), 'its loaded row does not match')
    assert.ok(page.visible().includes(EN.pgSearchEmpty('Zulu')), 'so the search says nothing matches')
  } finally { await world.close() }
})

test('a shelf load that gets no answer ends as failed, with its retry press (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    assert.ok(state.release, 'the open shelf asks for its new rows, and no answer comes')
    const waited = await page.runTimers('shelfTimedOut')
    assert.equal(waited.length, 1, 'the load has a time limit')
    const retry = page.buttons(page.node('board')).find(node => String(node.textContent).includes(EN.pressFailed))
    assert.ok(retry && shelfBoard(retry), 'when it passes, the retry press shows')
    state.hold = false
    retry.click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'and a press loads the new row')
  } finally { await world.close() }
})

test('a question on a folded shelf that has not loaded still matches a search while the shelf loads (#2467)', async () => {
  const world = makeWorld()
  try {
    writeFileSync(world.path, `## Synthetic project
### Synthetic wait title
- [ ] Prepare draft
- [?] Waiting for Wait-marker sign-off
`)
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    assert.ok(first.asks.some(ask => ask.key.includes('Synthetic wait title')), 'the first answer keeps the question in its asks')
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    state.hold = true
    await searchFor(page, 'Wait-marker')
    assert.ok(state.release, 'the search asks for the shelf rows')
    assert.ok(shelfBoard(toggle('waitingOthers')), 'the question the answer brought matches before its shelf loads')
    await state.release()
    await page.flush()
    assert.ok(shelfBoard(toggle('waitingOthers')), 'and after')
  } finally { await world.close() }
})

test('a search over a shelf whose load timed out shows the shelf again, with the retry press under the search (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    state.hold = true
    await searchFor(page, 'Zulu')
    assert.ok(isHidden(toggle('stopped')), 'while the shelf loads, its rows are not matches')
    assert.equal((await page.runTimers('shelfTimedOut')).length, 1, 'the load passes its time limit')
    assert.ok(shelfBoard(toggle('stopped')), 'the shelf comes back, since the search cannot read its rows')
    const retry = page.node('side-search-retry')
    assert.ok(retry && !retry.hidden && String(retry.textContent).includes(EN.pressFailed), 'and the retry press shows under the search')
  } finally { await world.close() }
})

test('an open shelf seen under a filter comes back when that filter is pressed again while its row loads (#2467)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    agentChip(page, 'codex').click()
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic stopped title'), 'Stopped shows under the Codex filter')
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    assert.ok(shelfBoard(toggle('stopped')), 'it stays while its row loads')
    // Another filter, then back, before the load answers.
    agentChip(page, 'codex').click()
    agentChip(page, 'claude').click()
    assert.ok(isHidden(toggle('stopped')), 'under the Claude filter, never seen there, Stopped hides')
    agentChip(page, 'claude').click()
    agentChip(page, 'codex').click()
    assert.ok(shelfBoard(toggle('stopped')), 'back under the Codex filter, where it was seen, Stopped comes back')
    await state.release()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic renamed title'), 'with its new row once it loads')
  } finally { await world.close() }
})

// A shelf counts as seen under a filter only where the view puts it on the board (#2412).
test('a shelf the Working view hides under a filter is not taken as seen there when its row reloads (#2412)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    assert.ok(page.visible().includes('Synthetic stopped title'), 'Stopped is open and loaded')
    // Under the Codex filter only in the Working view, which leaves Stopped off the board.
    openBoardView(page, 'working')
    agentChip(page, 'codex').click()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    openBoardView(page, 'all')
    assert.ok(isHidden(toggle('stopped')), 'in All, under a filter it was never seen under, Stopped waits for its rows')
    await state.release()
    await page.flush()
    assert.ok(shelfBoard(toggle('stopped')) && page.visible().includes('Synthetic renamed title'), 'then shows with its new row')
  } finally { await world.close() }
})

test('a search says nothing matches once the load of a shelf it covers has failed (#2412)', async () => {
  const world = makeWorld()
  try {
    const stamp = new Date(world.now - 5 * 60_000).toISOString()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic stopped title', 'Stop-marker'))
    const server = await serve.start(world)
    const first = (await server.get('/api/board', { first: true })).json().model
    const { page, state, toggle } = await shelfPage(server, first)
    openBoardView(page, 'all')
    toggle('stopped').click()
    await page.flush()
    writeFileSync(world.path, twoAgents(stamp, 'ended', 'Synthetic renamed title', 'Stop-marker'))
    const next = (await server.get('/api/board', { first: true })).json().model
    state.hold = true
    await page.redraw(next)
    await searchFor(page, 'Zulu')
    assert.ok(!page.visible().includes(EN.pgSearchEmpty('Zulu')), 'while the shelf loads, nothing says no row matches')
    state.fail()
    await page.flush()
    assert.ok(page.visible().includes(EN.pgSearchEmpty('Zulu')), 'once its load has failed, the search says nothing matches')
  } finally { await world.close() }
})

// The board script hashes with Node's own SHA-256 (#2656): a confirm key hashes a task's whole notes on every read, and the
// module's loop took a fifth of a warm answer on the huge preset. Question ids and confirm keys are kept in files and checked
// against the plugin's hashes, so Node's must equal the loop's for every string, lone surrogates and long notes included.
test('the hash the board script hands in gives every string the hash of the module\'s own loop, and short ones still come from the cache (#2656)', async () => {
  const { sha256, useSha256 } = await import('../hooks/sha256.ts')
  assert.equal(typeof useSha256, 'function', 'the module takes a hash from the board script')
  let seed = 2656
  const unit = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % 0x10000
  const random = Array.from({ length: 200 }, (_, n) => String.fromCharCode(...Array.from({ length: (n * 37) % 5000 }, unit)))
  const texts = ['', 'abc', '長的筆記 · notes', '😀', '\ud800', 'x\udc00y', '😀\ud800', 'n'.repeat(4097), 'Long notes 長的筆記 '.repeat(12000), ...random]
  const loop = texts.map(sha256)
  let calls = 0
  useSha256(text => { calls += 1; return createHash('sha256').update(text, 'utf8').digest('hex') })
  assert.deepEqual(texts.map(sha256), loop)
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  calls = 0
  const long = texts[8]
  sha256(long)
  sha256(long)
  sha256('a short key')
  sha256('a short key')
  assert.equal(calls, 3, 'a long text is hashed each time, a short one once')
})
