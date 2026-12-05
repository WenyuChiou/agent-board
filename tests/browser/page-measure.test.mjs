import test from 'node:test'
import assert from 'node:assert/strict'
import { heavyProgress } from '../kit/heavy-progress.mjs'
import { browserPath, measurePage } from '../kit/page-measure.mjs'

const noBrowser = !browserPath() && !process.env.CI ? 'no Chromium browser on this computer' : false

test('first draw on huge is 1,500 elements or less and 6,000 visible characters or less', { skip: noBrowser, timeout: 120_000 }, async () => {
  const drawn = await measurePage({ text: now => heavyProgress('huge', { now }), requests: 1 })
  assert.ok(drawn.elements <= 1500 && drawn.visibleChars <= 6000, `drew ${drawn.elements} elements and ${drawn.visibleChars} visible characters`)
  assert.equal(drawn.view, 'needs')
})
