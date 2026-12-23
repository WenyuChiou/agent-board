// Scratch measurement for #2718, never merged: the hanging-registry case on its own, many times.
import { test } from 'node:test'
import { registry, homeFor, writeRecord, recordOf, claimsOf, startBoard, waitFor, PAGE, newer, DAY_MS } from './helpers/version-check-kit.mjs'

for (let round = 0; round < Number(process.env.PROBE_ROUNDS ?? 3); round += 1) test(`round ${round}`, async () => {
  const stub = await registry('hang')
  const place = homeFor()
  const earlier = Date.now() - DAY_MS - 3_600_000
  writeRecord(place, earlier, newer)
  globalThis.probe.reset()
  const wall = Date.now()
  const board = await startBoard(place, { page: false })
  globalThis.probe.mark('started')
  await board.call('/api/board', undefined, PAGE)
  globalThis.probe.mark('answered')
  await waitFor('the new check time', () => recordOf(place).checkedAt !== new Date(earlier).toISOString(), 8_000)
  globalThis.probe.mark('recorded')
  await waitFor('the claim to go', () => claimsOf(place).length === 0, 12_000)
  globalThis.probe.write({ mode: 'alone', asked: stub.askedAt - wall })
})
