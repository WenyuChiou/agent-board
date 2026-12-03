// The kit's own check (#2140): `node tests/kit/heavy-progress.mjs --preset huge --check`. It writes the preset into
// a synthetic home twice, which must give the same bytes, and sets up a 0.25.1 home beside it.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { makeWorld } from '../e2e/lib/world.mjs'
import { heavyProgress, PRESETS } from './heavy-progress.mjs'
import { home0251 } from './home-0251.mjs'

const written = preset => {
  const world = makeWorld()
  return { world, bytes: () => { writeFileSync(world.path, heavyProgress(preset)); return readFileSync(world.path) } }
}

export const checkKit = async preset => {
  const spec = PRESETS[preset]
  assert.ok(spec, `Unknown preset: ${preset}`)
  const homes = []
  try {
    const first = written(preset)
    homes.push(first.world)
    const bytes = first.bytes()
    assert.ok(bytes.equals(first.bytes()), `Two runs of ${preset} differ`)
    assert.ok(Math.abs(bytes.length - spec.bytes) <= spec.bytes / 100, `${preset} is ${bytes.length} bytes, not about ${spec.bytes}`)
    homes.push((await home0251()).world)
    const shown = preset === 'huge' ? `${(bytes.length / 1e6).toFixed(1)}MB` : `${Math.round(bytes.length / 1024)}KB`
    return `PASS kit ${preset}=${shown} homes=${homes.length}`
  } finally {
    for (const world of homes) await world.close()
  }
}
