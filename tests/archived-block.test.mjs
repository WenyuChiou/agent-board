import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(specifier + '.ts', context)
  }
} })

const { addNotes, archivedNotesOf, dropNotes, dropOwnNotes, hasNote, mirrorNote, NOTES_MAX, parseNotes, spanNote, undoneNotesOf } = await import('../hooks/archived-block.ts')
const { linesOf, scanBlocks, upsertAutoBlock } = await import('../hooks/blocks.ts')
const { emptyMirror } = await import('../hooks/mirror.ts')
const { recordUndo } = await import('../hooks/undo.ts')

// The key of a block the board archives (#2548): the session as its marker names it, and a hash of its lines between the
// markers. The archive side reads it off the block on disk and the session side off the mirror it would write; both come from
// `noteFor`, so these tests drive the real functions on both sides.
const NOW = Date.parse('2026-12-10T12:00:00Z')
const SESSION = '5b0c1c3e-aaaa-4bbb-8ccc-0123456789ab'
const step = (subject, status = 'completed') => ({ id: subject, subject, status, activeForm: '', waiting: null, why: null, ask: null, options: [], command: null, link: null, blocked: null, blockedBy: [] })
const mirrorOf = (extra = {}) => ({ ...emptyMirror(SESSION, 'alpha', NOW, '/work/alpha'), title: 'Write the report', state: 'done', tasks: [step('First step')], ...extra })
const ONE = mirrorOf()
const fileOf = mirror => upsertAutoBlock('# Progress\n\n## alpha\n', mirror)
const noteOf = (text, which = 0) => { const lines = linesOf(text); return spanNote(lines, scanBlocks(lines)[which]) }
const empty = ''

test('#2548: the archive side and the session side make one key for a block under an existing ## Alpha, under a legacy a-->b heading and moved by hand', () => {
  const sideBySide = (text, mirror) => assert.deepEqual(noteOf(text), mirrorNote(mirror))
  // alpha is written under the heading `## Alpha` that is there already (the heading is matched by name, not by case)
  const upper = upsertAutoBlock('# Progress\n\n## Alpha\n', ONE)
  assert.ok(scanBlocks(linesOf(upper)).some(span => span.project === 'Alpha'), 'the block sits under ## Alpha')
  sideBySide(upper, ONE)
  // a project an earlier version wrote as `## a-->b`
  const legacy = upsertAutoBlock('# Progress\n\n## a-->b\n', mirrorOf({ project: 'a-->b' }))
  sideBySide(legacy, mirrorOf({ project: 'a-->b' }))
  // moved by hand under another heading, another block before it
  const moved = upper.replace('## Alpha\n', '## Elsewhere\n\n### Own task\n- [ ] x\n\n## Alpha\n')
  assert.ok(scanBlocks(linesOf(moved)).some(span => span.project === 'Alpha'))
  sideBySide(moved.replace(/## Alpha\n/, '## Elsewhere\n'), ONE)
  // the full resume id the marker carries is part of the key, on both sides
  const resumed = mirrorOf({ resume: 'resume-0123456789' })
  sideBySide(fileOf(resumed), resumed)
  // a hidden date on a finished step (#922) is not part of it
  assert.deepEqual(noteOf(fileOf(ONE).replace('- [x] First step', '- [x] First step <!-- done 2026-12-10 -->')), mirrorNote(ONE))
})

test('a task that a person typed into a block is no part of the note, so the archived block stays archived (#2865)', () => {
  const typed = fileOf(ONE).replace('<!-- /auto', () => '\n### Mine\n- [ ] Personal\n<!-- /auto')
  assert.deepEqual(noteOf(typed), mirrorNote(ONE))
  assert.ok(hasNote(addNotes(empty, archivedNotesOf(typed, '# Progress\n\n## alpha\n'), NOW), ONE))
})

test('#2548: a note ends when its session writes a changed block, so a return to the first body is written', () => {
  const first = mirrorNote(ONE)
  const changed = mirrorOf({ tasks: [step('First step'), step('Second step', 'pending')], state: 'working' })
  let text = addNotes(empty, [first], NOW)
  assert.ok(hasNote(text, ONE))
  // a same-hash write (the block present, only updated newer) leaves the note
  assert.equal(dropOwnNotes(text, mirrorOf({ updated: NOW + 60_000 })), null)
  // the changed block is written: the first note goes
  text = dropOwnNotes(text, changed)
  assert.equal(hasNote(text, ONE), false)
  // it finishes and is archived (a note for the second body), then the session returns to the first body: written
  text = addNotes(text, [mirrorNote(mirrorOf({ ...changed, state: 'done', tasks: changed.tasks.map(one => ({ ...one, status: 'completed' })) }))], NOW + 1000)
  assert.equal(hasNote(text, ONE), false)
  assert.equal(parseNotes(text).length, 1)
})

test('#2548: a note file that is torn, of another version or not a notes file is never written over by an add or a drop', () => {
  for (const bad of ['{ not json', '{"version":2,"notes":[]}', '{"version":1}', '{"version":1,"notes":[{"session":"x"}]}', '[]', 'null']) {
    assert.equal(addNotes(bad, [mirrorNote(ONE)], NOW), null, bad)
    assert.equal(dropNotes(bad, [mirrorNote(ONE)]), null, bad)
    assert.equal(dropOwnNotes(bad, ONE), null, bad)
    assert.equal(hasNote(bad, ONE), false, bad)
  }
  // a missing or empty file is the empty list, written whole on the first add
  assert.deepEqual(parseNotes(''), [])
  assert.equal(parseNotes(addNotes('', [mirrorNote(ONE)], NOW)).length, 1)
})

test('#2548: an add made over the text another writer saved keeps that writer’s note, an add made twice is one note, and a newer note replaces its session’s older one', () => {
  const mine = mirrorNote(ONE)
  const sibling = mirrorNote({ ...ONE, sessionId: 'ffff0000-aaaa-4bbb-8ccc-0123456789ab' })
  const both = addNotes(addNotes(empty, [sibling], NOW), [mine], NOW + 1)
  assert.deepEqual(parseNotes(both).map(note => note.session).sort(), [mine.session, sibling.session].sort())
  assert.equal(parseNotes(addNotes(both, [mine], NOW + 2)).length, 2)
  const newer = parseNotes(addNotes(both, [{ ...mine, hash: 'later' }], NOW + 3))
  assert.equal(newer.length, 2)
  assert.deepEqual(newer.filter(note => note.session === mine.session).map(note => note.hash), ['later'])
})

test('#2548: a block of a session that shares only the short id with the archived one is written', () => {
  const twin = { ...ONE, sessionId: `${SESSION.slice(0, 8)}-2222-4bbb-8ccc-0123456789ab` }
  const text = addNotes(empty, [mirrorNote(ONE)], NOW)
  assert.equal(twin.sessionId.slice(0, 8), ONE.sessionId.slice(0, 8))
  assert.equal(hasNote(text, ONE), true)
  assert.equal(hasNote(text, twin), false)
})

test('#2548: only a Claude Code session’s own finished blocks get a note, so more than 2000 notes of other agents cannot push one out', () => {
  const block = (session, agent, extra = '') => `<!-- auto session=${session} agent=${agent} state=done updated=2026-12-10T11:00:00Z${extra} -->\n### T ${session}\n- [x] a\n<!-- /auto session=${session} -->\n`
  const many = Array.from({ length: 2100 }, (_, at) => block(`cx${String(at).padStart(6, '0')}`, 'codex')).join('\n')
  const before = `# Progress\n\n## alpha\n${block('cl000001', 'claude')}\n${block('cl000002', 'claude', ' origin=run')}\n${many}\n## beta\n<!-- auto session=cl000003 agent=claude state=done updated=2026-12-10T11:00:00Z -->\n### Open\n- [x] a\n`
  const after = '# Progress\n\n## alpha\n\n## beta\n'
  const notes = archivedNotesOf(before, after)
  assert.deepEqual(notes.map(note => note.session), ['cl000001'])
  // the cap is a size guard on the notes file alone: the newest 2000 stay
  const full = parseNotes(addNotes(addNotes(empty, Array.from({ length: NOTES_MAX }, (_, at) => ({ agent: 'claude', session: `s${at}`, resume: null, hash: 'h' })), NOW), notes, NOW + 1))
  assert.equal(full.length, NOTES_MAX)
  assert.equal(full.at(-1).session, 'cl000001')
  assert.equal(full[0].session, 's1')
})

test('#2548: a note has no time limit: one made a year ago still holds the block off', () => {
  const text = addNotes(empty, [mirrorNote(ONE)], NOW - 400 * 86_400_000)
  assert.equal(hasNote(text, ONE), true)
})

test('#2548: a new turn, another branch or another pull request line is another block, and a newer updated time is not', () => {
  const key = mirror => mirrorNote(mirror).hash
  assert.notEqual(key(mirrorOf({ state: 'working' })), key(ONE))
  assert.notEqual(key(mirrorOf({ branch: 'fix/other' })), key(ONE))
  assert.notEqual(key(mirrorOf({ pr: { number: 12, ci: 'passing', state: 'open' } })), key(ONE))
  assert.equal(key(mirrorOf({ updated: NOW + 60_000 })), key(ONE))
})

test('#2548: a stale waiting block swept while its session lives is another block than the one the session writes when it ends', () => {
  const waiting = mirrorOf({ state: 'waiting', tasks: [step('First step', 'in_progress')] })
  const text = addNotes(empty, [mirrorNote(waiting)], NOW)
  assert.equal(hasNote(text, waiting), true)
  assert.equal(hasNote(text, { ...waiting, state: 'ended' }), false)
})

test('#2548: a note stays while an archive entry is gone, and it ends with the block’s change', () => {
  // the note does not read the archive: with the entry deleted by hand the block stays off the board until it changes
  const text = addNotes(empty, [mirrorNote(ONE)], NOW)
  assert.equal(hasNote(text, ONE), true)
  assert.equal(hasNote(dropOwnNotes(text, mirrorOf({ tasks: [step('First step'), step('More', 'pending')] })), ONE), false)
})

test('#2548: Undo’s record names the notes of the blocks it puts back by the key the archive made', () => {
  const before = fileOf(ONE)
  const after = '# Progress\n\n## alpha\n'
  const span = scanBlocks(linesOf(before))[0]
  const record = recordUndo(before, after, { kind: 'archive', title: 'Write the report', project: 'alpha', session: span.session, start: span.start, end: span.end })
  assert.deepEqual(archivedNotesOf(before, after), [mirrorNote(ONE)])
  assert.deepEqual(undoneNotesOf(record), [mirrorNote(ONE)])
  const text = addNotes(empty, archivedNotesOf(before, after), NOW)
  assert.deepEqual(parseNotes(dropNotes(text, undoneNotesOf(record))), [])
})
