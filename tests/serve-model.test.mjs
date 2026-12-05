// What the board page's server sends on the huge preset (#2143): the list carries one line of each item's notes, the whole
// notes come from /api/item when the item opens, and the answers and --json stay quick. All data is made up (tests/kit).
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { parseProgress } from '../hooks/parse.ts'
import { SERVE_JSON_MS, SERVE_LIST_BYTES, SERVE_LIST_MS } from './e2e/lib/budget.mjs'
import { run, serve } from './e2e/lib/surfaces.mjs'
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

  test('/api/board on huge is 650 KB or less and 300 ms or less', async () => {
    const times = []
    let bytes = 0
    for (let n = 0; n < 4; n++) {
      const began = performance.now()
      const answer = await server.get('/api/board')
      times.push(Math.round(performance.now() - began))
      assert.equal(answer.status, 200)
      bytes = Buffer.byteLength(answer.body, 'utf8')
    }
    const ms = median(times.slice(1))
    assert.ok(bytes <= SERVE_LIST_BYTES, `api_bytes=${bytes} (budget ${SERVE_LIST_BYTES})`)
    assert.ok(ms <= SERVE_LIST_MS, `api_ms=${ms} of ${times.join(', ')} (budget ${SERVE_LIST_MS})`)
  })

  test('no list line exceeds 160 characters', async () => {
    const { model } = (await server.get('/api/board')).json()
    // The whole notes are never in the list: only their line is.
    assert.deepEqual(valuesOf(model, 'context'), [])
    const lines = valuesOf(model, 'contextLine')
    assert.ok(lines.length >= 75, `${lines.length} lines of notes`)
    const long = lines.filter(line => Array.from(line).length > LIST_LINE)
    assert.deepEqual(long.map(line => Array.from(line).length), [])
  })

  test('a task\'s notes are sent once, on open', async () => {
    const list = await server.get('/api/board')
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
    const again = (await server.get('/api/board')).json().model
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
