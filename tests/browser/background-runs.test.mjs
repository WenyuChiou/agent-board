import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { chromium } from './fixture.mjs'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { parseProgress } = await import('../../hooks/parse.ts')
const { buildView } = await import('../../hooks/view.ts')
const { serveModel, servePage } = await import('../../hooks/serve.ts')
const { STRINGS } = await import('../../hooks/strings.ts')
loader.deregister()

const NOW = Date.parse('2026-10-30T12:00:00Z')
const PERSON = 'aaaa1111-0000-4000-8000-000000000001'
const RUN = 'bbbb2222-0000-4000-8000-000000000002'
// A person's session, and a codex exec run that names no parent: its block is marked a run (#2272).
const board = [
  '## Synthetic',
  `<!-- auto session=aaaa1111 agent=codex state=working updated=2026-10-30T11:59:00Z resume=${PERSON} -->`,
  '### Synthetic person work',
  '- [~] Check the synthetic plan',
  '<!-- /auto session=aaaa1111 -->',
  '',
  `<!-- auto session=bbbb2222 agent=codex state=done updated=2026-10-30T11:50:00Z resume=${RUN} origin=run -->`,
  '### Synthetic scripted run',
  '- [x] Run the synthetic script',
  '<!-- /auto session=bbbb2222 -->',
  '',
].join('\n')
const modelOf = s => serveModel(buildView(parseProgress(board), [], null, NOW, 0, {}, s, [], {}), [], s, new Set(), false, undefined, false, {
  now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [],
})

// The shipped page in a real browser; only HTTP responses are synthetic, and no real host or profile is opened.
test('the page draws a codex exec run with no parent on its Background runs line and draws no row for it', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-CN']) {
      const s = STRINGS[lang]
      const model = modelOf(s)
      assert.ok(typeof model.background === 'string' && model.background.length > 0, lang)
      const context = await browser.newContext()
      try {
        const page = await context.newPage()
        // At a phone's width the views are tabs, so All can be opened by its name.
        await page.setViewportSize({ width: 375, height: 900 })
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        await page.goto('https://agent-board.example.test/?t=synthetic')
        const drawn = page.locator('.notices p').filter({ hasText: model.background })
        await drawn.waitFor({ state: 'visible' })
        assert.equal(await drawn.innerText(), model.background)
        assert.ok(model.background.startsWith(s.backgroundRuns(1, '')), `${lang}: ${model.background}`)
        // The run is counted, never drawn as a row or a card of its own; the person's session is a row.
        await page.getByRole('tablist').getByRole('tab', { name: s.pgViewAll ?? 'All', exact: true }).click()
        await page.getByText('Synthetic person work').first().waitFor({ state: 'visible' })
        assert.equal(await drawn.innerText(), model.background)
        assert.equal(await page.getByText('Synthetic scripted run').count(), 0)
        assert.equal(await page.getByText('Run the synthetic script').count(), 0)
      } finally { await context.close() }
    }
  } finally { await browser.close() }
})
