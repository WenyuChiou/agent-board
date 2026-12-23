// Not for main: what a new browser takes for its first page and for the page after it, neither with a board (#2531).
import { test } from 'node:test'
import { readInBrowser, warmBrowser, withBarePage } from '../kit/page-measure.mjs'

test('how long a new browser takes for its first and its second page (#2531)', { timeout: 400_000, skip: process.platform !== 'win32' }, async t => {
  await warmBrowser()
  const reads = [], until = Date.now() + Number(process.env.ZZ_MS ?? 200_000)
  const asked = page => Number(/page asked at (\d+)/.exec(page.times)?.[1])
  while (Date.now() < until) {
    const read = await withBarePage(first => withBarePage(url => readInBrowser(url, { limitMs: 60_000, pollMs: 40, first })))
    reads.push({ first: read.firstPage.firstDrawnMs, firstAsked: asked(read.firstPage), second: read.firstDrawnMs, secondAsked: asked(read) })
    if (read.firstPage.firstDrawnMs > 4000 || read.firstDrawnMs > 1000) t.diagnostic(`slow, read ${reads.length}: ${JSON.stringify(reads.at(-1))}`)
  }
  for (const key of ['first', 'firstAsked', 'second', 'secondAsked']) {
    const sorted = reads.map(one => one[key]).sort((a, b) => a - b)
    t.diagnostic(`now ${key}: ${sorted.length} reads; least ${sorted[0]}, median ${sorted[Math.floor(sorted.length / 2)]}, most ${sorted.at(-1)}`)
  }
})
