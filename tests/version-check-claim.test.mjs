// Page servers started together send one request to npm (#1819). A server says it is asking with a claim file named for the
// minute it made it in; a claim left by a server that died stops the others for two minutes at most, and the next server to
// take a claim removes any claim two or more minutes old, whoever made it. The tests place a second server between the steps of the first (the `between` step of
// `takeClaim`), which a pause and a count cannot do.
import { existsSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claimsOf, control, homeFor, newer, recordOf, registry, startBoard, versionCheck, waitFor } from './helpers/version-check-kit.mjs'

const MINUTE = 60_000
const claimName = (place, minute) => place.at(`-version-check.${minute}.claim`)

test('two servers that claim at the same moment never both ask, and the loser\'s claim is gone (#1819)', async () => {
  const { takeClaim } = await versionCheck()
  assert.equal(typeof takeClaim, 'function', 'the claim step is exported, with a step a second server can be placed in')
  // The same minute, the next minute, and the minute before: the second server's whole claim runs between the first one's
  // making its claim and looking for the others.
  for (const [label, gap] of [['the same minute', 0], ['the next minute', MINUTE], ['the minute before', -MINUTE]]) {
    const place = homeFor()
    const at = 1_700_000_000_000 - (1_700_000_000_000 % MINUTE) + 5_000
    let second
    const first = takeClaim(place.file, at, () => { second = takeClaim(place.file, at + gap) })
    const winners = [first, second].filter(one => typeof one === 'string')
    assert.equal(winners.length, 1, `${label}: exactly one server holds a claim`)
    assert.equal(existsSync(winners[0]), true, `${label}: the winner's claim is there`)
    assert.deepEqual(claimsOf(place).length, 1, `${label}: the loser's claim is gone`)
  }
})

// On Windows a file made through a dangling link makes the link's target, so a claim name that is one is another server's.
test('a dangling link at this minute\'s claim name is not followed (#1819)', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { takeClaim } = await versionCheck()
  const place = homeFor()
  const at = 1_700_000_000_000 - (1_700_000_000_000 % MINUTE) + 5_000
  const target = join(place.root, 'claim-target')
  try { symlinkSync(target, claimName(place, Math.floor(at / MINUTE)), 'file') } catch { t.skip('this account cannot make links'); return }
  assert.equal(takeClaim(place.file, at), null)
  assert.equal(existsSync(target), false, 'the link\'s target was not made')
})

test('a claim two minutes old is ignored and one a minute old is not (#1819)', async () => {
  const { takeClaim } = await versionCheck()
  assert.equal(typeof takeClaim, 'function')
  const at = 1_700_000_000_000 - (1_700_000_000_000 % MINUTE) + 5_000
  const minute = Math.floor(at / MINUTE)
  const old = homeFor()
  writeFileSync(claimName(old, minute - 2), '')
  const one = takeClaim(old.file, at)
  const other = takeClaim(old.file, at)
  assert.equal([one, other].filter(name => typeof name === 'string').length, 1, 'both ignore the old claim, and one wins')
  assert.equal(existsSync(claimName(old, minute - 2)), false, 'the winner removes the claim from the minute before the window')
  const young = homeFor()
  writeFileSync(claimName(young, minute - 1), '')
  assert.equal(takeClaim(young.file, at), null, 'a claim from the minute before counts as another server asking')
  assert.equal(existsSync(claimName(young, minute - 1)), true)
})

test('page servers on a claim from a server that died ask once, and on a live claim not at all (#1819)', async () => {
  const stub = await registry('ok')
  const at = Date.now()
  const minute = Math.floor(at / MINUTE)
  const dead = homeFor()
  writeFileSync(claimName(dead, minute - 2), '')
  await Promise.all([startBoard(dead, { now: () => at }), startBoard(dead, { now: () => at })])
  await waitFor('the record', () => existsSync(dead.record) && recordOf(dead).latest === newer)
  await waitFor('the claim to go', () => claimsOf(dead).length === 0)
  assert.equal(stub.hits, 1, 'one request for the two servers')
  const live = homeFor()
  writeFileSync(claimName(live, minute), '')
  await startBoard(live, { now: () => at })
  await control()
  assert.equal(stub.hits, 2, 'the live claim stopped its home; the control home asked')
  assert.equal(existsSync(claimName(live, minute)), true, 'a claim that is not ours stays')
  assert.equal(existsSync(live.record), false)
})

test('a server that asks keeps its claim for the whole request, and another server leaves it alone (#1819)', async () => {
  const stub = await registry('hold')
  const place = homeFor()
  await startBoard(place)
  await waitFor('the request', () => stub.hits === 1)
  const [held] = claimsOf(place)
  assert.match(held ?? '', /-version-check\.\d+\.claim$/, 'a claim named for its minute is held')
  const minute = Number(/\.(\d+)\.claim$/.exec(held)[1])
  // Another server's clock, a second after the claim and a minute and a second after it.
  let clock = minute * MINUTE + 30_000
  const others = [await startBoard(place, { now: () => clock, ms: 50 })]
  clock = (minute + 1) * MINUTE + 1_000
  others.push(await startBoard(place, { now: () => clock, ms: 50 }))
  assert.deepEqual(claimsOf(place), [held], 'the held claim is where it was')
  assert.equal(stub.hits, 1)
  for (const other of others) await other.close()
  stub.release()
  await waitFor('the record', () => existsSync(place.record) && recordOf(place).latest === newer)
  await waitFor('the claim to go', () => claimsOf(place).length === 0)
  assert.equal(stub.hits, 1, 'exactly one request, and the first server\'s claim is gone')
})

test('a server that takes a claim removes older claims and never a neighbour\'s (#1819)', async () => {
  const { takeClaim } = await versionCheck()
  assert.equal(typeof takeClaim, 'function')
  const at = 1_700_000_000_000 - (1_700_000_000_000 % MINUTE) + 5_000
  const minute = Math.floor(at / MINUTE)
  const place = homeFor()
  for (const old of [minute - 2, minute - 3, minute - 40]) writeFileSync(claimName(place, old), '')
  writeFileSync(place.at('-version-check.json'), '{}')
  writeFileSync(place.at('-version-check.notaminute.claim'), '')
  const own = takeClaim(place.file, at)
  assert.equal(typeof own, 'string', 'the claim is taken')
  assert.deepEqual(claimsOf(place), [`${place.file.replace(/^.*[\\/]/, '').replace(/\.json$/, '')}-version-check.${minute}.claim`], 'only this server\'s own claim is left')
  assert.equal(existsSync(place.at('-version-check.notaminute.claim')), true, 'a name that is not a claim is left alone')
  // A neighbour's claim stops this server, and nothing is removed then.
  const blocked = homeFor()
  writeFileSync(claimName(blocked, minute + 1), '')
  writeFileSync(claimName(blocked, minute - 9), '')
  assert.equal(takeClaim(blocked.file, at), null)
  assert.deepEqual(claimsOf(blocked).length, 2, 'the neighbour\'s claim and the old one stay')
})
