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

// One search field in a top bar takes the place of the sidebar (#2722), in a real page. All data is made up.
const NOW = Date.parse('2026-10-30T12:00:00Z')
const at = minutes => new Date(NOW - minutes * 60_000).toISOString()
const ASKS = [['billing-api', 'claude', 'Round totals per line or invoice?'], ['weather-model', 'codex', 'Which source should the forecast use?']]
const WORKING = [
  ['payments', 'codex', 'Retry a failed load'],
  ['payments', 'claude', 'Tidy the export'],
  ['search-index', 'gemini', 'Rebuild the stemming rules'],
  ...Array.from({ length: 16 }, (_, n) => [`station-${n}`, 'codex', `Draw chart number ${n}`]),
]
const source = () => {
  let n = 0
  const block = (agent, state, minutes, title, lines) => {
    const id = `abcd${String(1000 + n++)}`
    return `<!-- auto session=${id} agent=${agent} state=${state} updated=${at(minutes)} -->\n### ${title}\n${lines.join('\n')}\n<!-- /auto session=${id} -->`
  }
  return [...new Set([...ASKS, ...WORKING].map(one => one[0]))].map(project => [`## ${project}`,
    ...ASKS.filter(one => one[0] === project).map(([, agent, question]) => block(agent, 'waiting', 4, `Decide: ${question}`, [`- [?] ${question}`])),
    ...WORKING.filter(one => one[0] === project).map(([, agent, title]) => block(agent, 'working', 2, title, ['- [x] Read the files', '- [~] Write the note'])),
    ...(project === 'payments' ? [block('claude', 'ended', 180, 'Check the old links', ['- [ ] Scan every page'])] : []),
  ].join('\n')).join('\n\n') + '\n'
}
const modelOf = s => serveModel(buildView(parseProgress(source()), [], null, NOW, 0, {}, s, [], {}), [], s, new Set(), false, undefined, false, {
  now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [],
})

const withBrowser = async run => {
  const browser = await chromium.launch()
  try { await run(browser) } finally { await browser.close() }
}
const open = async (browser, lang = 'en', viewport = { width: 1280, height: 800 }, before) => {
  const s = STRINGS[lang]
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport })
  const page = await context.newPage()
  const model = modelOf(s)
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/board') await route.fulfill({ json: { model } })
    else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
    else await route.fulfill({ status: 404, body: '' })
  })
  if (before) await context.addInitScript(before)
  await page.goto('https://agent-board.example.test/?t=synthetic')
  await page.locator('#working-now li.row').first().waitFor()
  return { page, context, s }
}
const shownRows = page => page.locator('#working-now li.row .r-title').evaluateAll(nodes => nodes.filter(node => node.getClientRects().length && !node.closest('[inert]')).map(node => node.textContent).sort())
const shownQuestions = page => page.locator('#needs article').evaluateAll(nodes => nodes.filter(node => node.getClientRects().length && !node.closest('[inert]')).length)

test('the search finds by part of an AI name, a project or a task, and clearing brings all back, in three languages', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const { page, context } = await open(browser, lang)
      const all = await shownRows(page)
      const search = page.locator('#search')
      for (const [words, rows] of [['Gemini', ['Rebuild the stemming rules']], ['code tidy', ['Tidy the export']], ['paym', ['Retry a failed load', 'Tidy the export']], ['stemm', ['Rebuild the stemming rules']]]) {
        await search.fill(words)
        assert.deepEqual(await shownRows(page), rows, `${lang}: "${words}"`)
      }
      await search.fill('')
      assert.deepEqual(await shownRows(page), all, `${lang}: an empty field shows every row`)
      assert.equal(await shownQuestions(page), 2)
      await context.close()
    }
  })
})

test('"cl" does not bring a Codex CLI row, and "cli" does', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    const { page } = await open(browser)
    await page.locator('#search').fill('cl')
    assert.ok(!(await shownRows(page)).includes('Retry a failed load'))
    assert.ok((await shownRows(page)).includes('Tidy the export'), '"cl" finds Claude by its name')
    await page.locator('#search').fill('cli')
    assert.ok((await shownRows(page)).includes('Retry a failed load'))
    await page.locator('#search').fill('CLI payments')
    assert.deepEqual(await shownRows(page), ['Retry a failed load', 'Tidy the export'], 'several words must all match')
  })
})

test('a question the search leaves out is counted in words, in three languages', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const { page, context, s } = await open(browser, lang)
      const left = page.locator('#needs .left-out')
      for (const words of ['weather', 'payments']) {
        await page.locator('#search').fill(words)
        await left.waitFor({ state: 'visible' })
        assert.equal(await left.textContent(), s.pgSearchElsewhere(words, words === 'weather' ? 1 : 2), `${lang}: "${words}"`)
      }
      await page.locator('#search').fill('')
      await left.waitFor({ state: 'hidden' })
      await context.close()
    }
  })
})

test('the search field and Settings stay in sight at every width, with no sideways scroll', { timeout: 180_000 }, async () => {
  await withBrowser(async browser => {
    for (const width of [375, 560, 800, 1280, 1440, 1920]) {
      const { page, context } = await open(browser, 'en', { width, height: 600 })
      const read = () => page.evaluate(() => {
        const box = selector => { const node = document.querySelector(selector); const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width } }
        return { overflow: document.documentElement.scrollWidth - innerWidth, width: innerWidth, height: innerHeight, search: box('#search'), settings: box('#head [data-settings-toggle]'), head: box('#head') }
      })
      for (const where of ['top', 'after scrolling']) {
        const seen = await read()
        assert.ok(seen.overflow <= 0, `${width}px ${where}: sideways scroll`)
        for (const name of ['search', 'settings']) {
          assert.ok(seen[name].width > 0 && seen[name].top >= 0 && seen[name].bottom <= seen.height && seen[name].right <= seen.width, `${width}px ${where}: ${name} is in sight`)
        }
        assert.ok(seen.head.bottom <= 64, `${width}px ${where}: the bar is low (${seen.head.bottom})`)
        await page.mouse.wheel(0, 5000)
        await page.waitForFunction(() => scrollY > 0)
      }
      await context.close()
    }
  })
})

test('on a touch window the field and Settings are 44 px high and the field text is 16 px', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    const context = await browser.newContext({ viewport: { width: 375, height: 700 }, hasTouch: true, isMobile: true })
    const page = await context.newPage()
    const s = STRINGS.en
    await page.route('**/*', route => new URL(route.request().url()).pathname === '/api/board' ? route.fulfill({ json: { model: modelOf(s) } }) : route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') }))
    await page.goto('https://agent-board.example.test/?t=synthetic')
    await page.locator('#working-now li.row').first().waitFor()
    const seen = await page.evaluate(() => ({
      field: document.getElementById('search-wrap').getBoundingClientRect().height,
      font: getComputedStyle(document.getElementById('search')).fontSize,
      settings: document.querySelector('#head [data-settings-toggle]').getBoundingClientRect().height,
    }))
    assert.deepEqual(seen, { field: 44, font: '16px', settings: 44 })
  })
})

test('a part a count at the top brings into sight is not under the top bar', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    for (const width of [375, 1280]) {
      const { page, context } = await open(browser, 'en', { width, height: 420 })
      for (const [button, part] of [['#jump-run', '#working-now [data-part], #working-now h2'], ['#jump-stop', '[data-shelf="stopped"]']]) {
        await page.evaluate(() => scrollTo(0, 0))
        await page.locator(button).click()
        const { bar, top } = await page.evaluate(selector => ({ bar: document.getElementById('head').getBoundingClientRect().bottom, top: document.querySelector(selector).getBoundingClientRect().top }), part)
        assert.ok(top >= bar - 0.5, `${width}px ${button}: the part starts at ${top}, under a bar that ends at ${bar}`)
        assert.ok(top < 420, `${width}px ${button}: the part starts at ${top}, below the window`)
      }
      await context.close()
    }
  })
})

test('a saved sidebar choice changes nothing and is left as it was', { timeout: 120_000 }, async () => {
  await withBrowser(async browser => {
    for (const saved of ['rail', 'full']) {
      const { page, context } = await open(browser, 'en', { width: 1280, height: 800 }, `localStorage.setItem('agent-board.side', '${saved}')`)
      assert.equal(await page.locator('#side, #drawer-btn, #side-toggle, #filter-bar, #agents').count(), 0)
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-board.side')), saved)
      await context.close()
    }
  })
})
