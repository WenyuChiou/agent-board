import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { chromium } from './fixture.mjs'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { parseProgress } = await import('../../hooks/parse.ts')
const { buildView } = await import('../../hooks/view.ts')
const { serveModel, servePage } = await import('../../hooks/serve.ts')
const { STRINGS } = await import('../../hooks/strings.ts')
const { emptyQuestions, observeQuestions } = await import('../../hooks/questions.ts')
loader.deregister()

const NOW = Date.parse('2026-10-30T12:00:00Z')
const block = (state, at, question) => `## Synthetic\n<!-- auto session=abcd1234 agent=codex state=${state} updated=${at} -->\n### Synthetic question\n- [?] ${question}\n<!-- /auto session=abcd1234 -->\n`
const stopped = block('ended', '2026-10-26T12:00:00Z', 'Keep the synthetic report, OK?')
const current = block('waiting', '2026-10-30T11:59:00Z', 'Publish the synthetic plan, OK?')
const noQuestions = current.replace('state=waiting', 'state=working').replace('- [?] Publish the synthetic plan, OK?', '- [~] Check the synthetic plan')
const modelOf = (source, s) => {
  // The question was captured while this session was live, before it stopped.
  const ledger = source === stopped ? observeQuestions(emptyQuestions(), parseProgress(stopped.replace('state=ended', 'state=waiting')), null, [], Date.parse('2026-10-26T12:00:00Z'), true, 'synthetic-capture').ledger : undefined
  return serveModel(buildView(parseProgress(source), [], null, NOW, 0, {}, s, [], {}, ledger), [], s, new Set(), false, undefined, false, {
    now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [],
  })
}

// Exercise the shipped page in a real browser; only HTTP responses are synthetic.
// Every request is intercepted, and no real host, board service or user profile is opened.
test('the default page scopes empty Waiting wording and preserves older-question navigation in every language and viewport', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const [lang, expected] of [
      ['en', 'Nothing needs you'],
      ['zh-TW', '沒有要你回的事'],
      ['zh-CN', '没有要你回的事'],
    ]) {
      const s = STRINGS[lang]
      const context = await browser.newContext()
      try {
        let model = modelOf(stopped, s)
        assert.equal(model.view.needs.n, 0)
        assert.equal(model.view.needs.older.length, 1)
        const page = await context.newPage()
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        for (const width of [1440, 375]) {
          await page.setViewportSize({ width, height: 900 })
          model = modelOf(stopped, s)
          await page.goto('https://agent-board.example.test/?t=synthetic')
          const empty = page.locator('#needs .empty').first()
          await empty.waitFor({ state: 'visible' })
          assert.ok((await empty.innerText()).includes(expected), lang)
          const agent = page.locator('[data-agent="codex"]:visible').first()
          await agent.click()
          assert.ok((await empty.innerText()).includes(s.pgNoQuestions('Codex')))
          await agent.click()
          assert.ok((await empty.innerText()).includes(expected))
          const older = page.locator('#needs .older-line')
          await older.waitFor({ state: 'visible' })
          assert.match(await older.innerText(), /1/)
          const toggle = older.getByRole('button')
          await toggle.click()
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
          await page.getByText('Keep the synthetic report, OK?', { exact: true }).first().waitFor({ state: 'visible' })
          assert.ok(model.older.every(ask => ask.send !== 'send'))
          await toggle.click()
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
          assert.ok((await empty.innerText()).includes(expected))
          // Reload keeps the older question discoverable without moving it into Needs you.
          await page.reload()
          await page.locator('#needs .older-line').waitFor({ state: 'visible' })
          assert.equal(model.view.needs.n, 0)
          model = modelOf(noQuestions, s)
          await page.reload()
          await empty.waitFor({ state: 'visible' })
          assert.ok((await empty.innerText()).includes(expected))
          assert.equal(await page.locator('#needs .older-line').count(), 0)
          model = modelOf(current, s)
          await page.reload()
          await page.getByText('Publish the synthetic plan, OK?', { exact: true }).first().waitFor({ state: 'visible' })
          const hidden = await empty.evaluate(node => { const wrapper = node.closest('.fx'); return { inert: wrapper.inert, opacity: getComputedStyle(wrapper).opacity, height: wrapper.getBoundingClientRect().height } })
          assert.equal(hidden.inert, true)
          assert.equal(hidden.opacity, '0')
          assert.ok(hidden.height <= 1)
          assert.equal(model.view.needs.n, 1)
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${lang}/${width}`)
        }
        await page.close()
      } finally { await context.close() }
    }
  } finally { await browser.close() }
})

test('folded Needs you rows show whole answer buttons at 1280 and 375 px in all three languages', { timeout: 60_000 }, async () => {
  const yesNo = {
    en: ['Yes, go ahead', 'No, hold off'],
    'zh-TW': ['好，照做', '不要，先別做'],
    'zh-CN': ['好，照做', '不要，先别做'],
  }
  const clipped = []
  const browser = await chromium.launch({ headless: true })
  try {
    for (const [lang, labels] of Object.entries(yesNo)) {
      const s = STRINGS[lang]
      const choices = [
        ['abcd1234', 'Apply the synthetic forecast change?', labels],
        ['abcd1235', 'Which naming style should the forecast use?', ['camelCase', 'snake_case']],
      ]
      const source = ['## Synthetic rainfall forecast and validation', ...choices.map(([id, question, options]) => [
        `<!-- auto session=${id} agent=codex state=waiting updated=2026-10-30T11:59:00Z -->`,
        '### Review the forecast',
        `- [?] ${question}`,
        `<!-- options=${JSON.stringify(options)} -->`,
        `<!-- /auto session=${id} -->`,
      ].join('\n')), ''].join('\n')
      const model = modelOf(source, s)
      const page = await browser.newPage({ reducedMotion: 'reduce' })
      try {
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        for (const width of [1280, 375]) {
          await page.setViewportSize({ width, height: 800 })
          await page.goto('https://agent-board.example.test/?t=synthetic')
          const buttons = page.locator('#needs article.card:not(.open) .c-line2 .answers button:visible')
          await buttons.first().waitFor()
          await page.evaluate(() => document.fonts.ready)
          const measured = await buttons.evaluateAll(nodes => nodes.map(button => {
            const box = button.getBoundingClientRect()
            const row = button.closest('article.card').getBoundingClientRect()
            const isInsideRow = box.left >= row.left - 1 && box.right <= row.right + 1 &&
              box.top >= row.top - 1 && box.bottom <= row.bottom + 1
            return { label: button.textContent.trim(), isChoice: button.classList.contains('choice'),
              scrollWidth: button.scrollWidth, clientWidth: button.clientWidth, isInsideRow }
          }))
          assert.deepEqual(measured.filter(button => button.isChoice).map(button => button.label).sort(),
            choices.flatMap(([, , options]) => options).sort(), `${lang} at ${width}px renders the expected folded choices`)
          for (const button of measured) {
            if (button.scrollWidth > button.clientWidth + 1 || !button.isInsideRow) clipped.push({ lang, width, ...button })
          }
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
  assert.deepEqual(clipped, [], 'answer text fits its button and each button fits its row')
})

test('a Needs you row with answer buttons shows its age whole, inside the card, and its Paste needed pill once opened, from 320 to 1600 px (#2452)', { timeout: 90_000 }, async () => {
  const source = ['## Synthetic rainfall forecast and validation', [
    '<!-- auto session=abcd1234 agent=codex state=waiting updated=2026-10-30T11:54:00Z -->',
    '### Review the forecast',
    '- [?] Apply the synthetic forecast change?',
    '<!-- options=["Yes, go ahead","No, hold off"] -->',
    '<!-- /auto session=abcd1234 -->',
  ].join('\n'), ''].join('\n')
  const clipped = []
  const seen = []
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const s = STRINGS[lang]
      const model = modelOf(source, s)
      const page = await browser.newPage({ reducedMotion: 'reduce' })
      try {
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        for (const width of [320, 375, 560, 800, 1280, 1600]) {
          await page.setViewportSize({ width, height: 800 })
          await page.goto('https://agent-board.example.test/?t=synthetic')
          const row = page.locator('#needs article.card:not(.open)').first()
          await row.locator('.c-line2 .answers button:visible').first().waitFor()
          await page.evaluate(() => document.fonts.ready)
          const measure = (card, selector) => card.evaluate((node, selector) => [...node.querySelectorAll(selector)]
            .filter(one => one.textContent.trim() !== '')
            .map(one => ({ text: one.textContent.trim(), scrollWidth: one.scrollWidth, clientWidth: one.clientWidth, past: Math.round(one.getBoundingClientRect().right - node.getBoundingClientRect().right) })), selector)
          const age = await measure(row, '.c-head .c-age')
          // How the answer gets there is the first line of the opened card (#2722), in the side rail on a phone and from 1440 px up.
          await page.locator('#needs article.card button.q-toggle').first().click()
          const opened = width < 640 || width >= 1440 ? page.locator('#detail-rail') : page.locator('#needs article.card').first()
          await opened.locator('.open-top .route-pill').waitFor()
          const pill = await measure(opened, '.open-top .route-pill')
          seen.push({ lang, width, age, pill })
          if (age.length !== 1) clipped.push({ lang, width, missing: 'age' })
          if (pill.length !== 1) clipped.push({ lang, width, missing: 'pill' })
          for (const one of [...age, ...pill]) if (one.clientWidth === 0 || one.scrollWidth > one.clientWidth || one.past > 0) clipped.push({ lang, width, ...one })
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
  if (process.env.AB_SHOW) console.log(JSON.stringify(seen))
  assert.deepEqual(clipped, [], 'the pill and the age text fit their boxes')
})

const historyQuestion = '24 hours or 7 days of history?'
const historyChoices = ['24 hours', '7 days']
const waitingProjects = [
  ['Synthetic analytics', historyQuestion, historyChoices],
  ['Ocean model', 'Which synthetic forecast should we use?', ['Use the short-range ocean forecast', 'Use the long-range ocean forecast']],
  ['Chart review and validation', 'Which synthetic figures should we review?', ['Review the preliminary charts', 'Review the comparison charts']],
]

const withWaitingProjects = async run => {
  const source = waitingProjects.map(([project, question, options], index) => [
    `## ${project}`,
    `<!-- auto session=abcd123${index} agent=codex state=waiting updated=2026-10-30T11:59:00Z -->`,
    '### Review the synthetic report',
    `- [?] ${question}`,
    `<!-- options=${JSON.stringify(options)} -->`,
    `<!-- /auto session=abcd123${index} -->`,
  ].join('\n')).join('\n\n')
  const model = modelOf(source, STRINGS.en)
  const historyAsk = model.asks.find(ask => ask.text === historyQuestion)
  historyAsk.send = 'send'
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    const requests = []
    await page.route('**/*', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      if (path === '/api/board') await route.fulfill({ json: { model } })
      else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(STRINGS.en, 'synthetic') })
      else if (path === '/api/act') {
        requests.push({ method: request.method(), path, body: request.postDataJSON() })
        await route.fulfill({ json: { ok: true, note: 'Synthetic send accepted.' } })
      } else await route.fulfill({ status: 404, body: '' })
    })
    await run(page, new BoardPage(page), requests)
  } finally { await browser.close() }
}

test('Needs you rows keep project names readable at 1280 and 1600 px', { timeout: 60_000 }, async () => {
  await withWaitingProjects(async (page, board) => {
    const obscured = []
    for (const width of [1280, 1600]) {
      await page.setViewportSize({ width, height: 800 })
      await board.open('https://agent-board.example.test/?t=synthetic')
      await page.evaluate(() => document.fonts.ready)
      for (const [project, question] of waitingProjects) {
        const row = board.question(question)
        const name = row.locator('.c-meta > span').filter({ hasText: project.slice(0, 8) })
        const measured = await name.evaluate((node, fullName) => {
          const range = document.createRange()
          range.setStart(node.firstChild, 0)
          range.setEnd(node.firstChild, Math.min(8, fullName.length))
          const prefix = range.getBoundingClientRect()
          const clipRight = Math.min(node.getBoundingClientRect().right, node.parentElement.getBoundingClientRect().right)
          range.selectNodeContents(node)
          const whole = node.textContent === fullName && range.getBoundingClientRect().right <= clipRight + 1
          const canvas = document.createElement('canvas').getContext('2d')
          canvas.font = getComputedStyle(node).font
          const ellipsis = getComputedStyle(node).textOverflow === 'ellipsis' ? canvas.measureText('…').width : 0
          return { whole, prefixFits: prefix.right + ellipsis <= clipRight + 1, title: node.title }
        }, project)
        if (!measured.whole && (!measured.prefixFits || measured.title !== project)) obscured.push({ width, project, ...measured })
      }
      const detail = await board.openQuestion(historyQuestion)
      const meta = detail.locator(width === 1280 ? '.c-meta' : '.d-meta')
      assert.ok((await meta.innerText()).includes(waitingProjects[0][0]), `full project in the opened card at ${width}px`)
    }
    assert.deepEqual(obscured, [], 'each row shows the whole project or at least eight characters with a full tooltip')
  })
})

test('opened Needs you cards show every choice and send the same answer as the row', { timeout: 60_000 }, async () => {
  await withWaitingProjects(async (page, board, requests) => {
    const open = () => board.open('https://agent-board.example.test/?t=synthetic')
    const sendChoice = async container => {
      const choice = container.getByRole('button', { name: '7 days', exact: true })
      await choice.click()
      assert.equal(await choice.getAttribute('aria-pressed'), 'true')
      const send = container.getByRole('button', { name: 'Send', exact: true })
      assert.equal(await send.isEnabled(), true)
      const response = page.waitForResponse(result => new URL(result.url()).pathname === '/api/act')
      await send.click()
      assert.equal((await response).ok(), true)
      assert.equal(requests.length, 1)
      // Every press has an id of its own (#2146); the answer it sends is the rest.
      const { body: { press, ...body }, ...request } = requests.pop()
      assert.match(press, /^p[0-9a-f-]{36}$/)
      assert.equal(presses.has(press), false, 'no two presses share an id')
      presses.add(press)
      return { ...request, body }
    }
    const presses = new Set()
    await page.setViewportSize({ width: 1280, height: 800 })
    await open()
    const rowRequest = await sendChoice(board.question(historyQuestion).locator('.c-line2'))
    assert.equal(rowRequest.method, 'POST')
    assert.equal(rowRequest.body.type, 'send')
    assert.equal(rowRequest.body.text, '7 days')

    const missing = []
    for (const width of [1280, 1600]) {
      await page.setViewportSize({ width, height: 800 })
      await open()
      const detail = await board.openQuestion(historyQuestion)
      const contents = width === 1280 ? detail.locator('.card-fold') : detail
      const labels = await contents.locator('button.choice:visible').allTextContents()
      if (labels.join('|') === historyChoices.join('|')) assert.deepEqual(await sendChoice(contents), rowRequest)
      else missing.push({ width, labels })
    }
    assert.deepEqual(missing, [], 'the opened card has one button per choice')
  })
})

test('each agent row in the sidebar carries the agent name as a tooltip and accessible name at 1280 px in all three languages (#2454)', { timeout: 60_000 }, async () => {
  const agents = [['codex', 'Codex'], ['antigravity', 'Antigravity'], ['opencode', 'OpenCode'], ['claude', 'Claude Code'], ['cursor', 'Cursor']]
  const source = ['## Synthetic rainfall forecast and validation', ...agents.map(([agent], index) => [
    `<!-- auto session=abcd123${index} agent=${agent} state=working updated=2026-10-30T11:59:00Z -->`,
    `### Synthetic task ${index}`,
    '- [~] Run the synthetic check',
    `<!-- /auto session=abcd123${index} -->`,
  ].join('\n')), ''].join('\n')
  const missing = []
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const s = STRINGS[lang]
      const model = modelOf(source, s)
      const page = await browser.newPage({ reducedMotion: 'reduce' })
      try {
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        await page.setViewportSize({ width: 1280, height: 800 })
        await page.goto('https://agent-board.example.test/?t=synthetic')
        await page.locator('#side-agents .s-agent').first().waitFor()
        const rows = await page.locator('#side-agents .s-agent').evaluateAll(nodes => nodes.map(node => ({
          id: node.getAttribute('data-agent'), title: node.getAttribute('title') ?? '', label: node.getAttribute('aria-label') ?? '', text: node.textContent ?? '',
        })))
        for (const [id, name] of agents) {
          const row = rows.find(one => one.id === id)
          if (!row || !row.title.startsWith(name) || !row.label.startsWith(name) || !row.text.includes(name)) missing.push({ lang, id, name, row })
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
  assert.deepEqual(missing, [], 'every agent row names its agent in its tooltip and its accessible name')
})

test('a pick on a copy-only Needs you card shows a labeled Copy choice step, and the question wraps to two lines before it cuts (#2564)', { timeout: 90_000 }, async () => {
  const shortQuestion = 'Should I keep the old login page for 24 hours or 7 days?'
  const longQuestion = 'Should I keep the old login page, the old signup page and the old password reset page for 24 hours or for 7 days while we check that nobody still uses them, or remove them now?'
  const source = ['## Synthetic login cleanup', ...[['abcd1111', shortQuestion], ['abcd1112', longQuestion]].map(([id, question]) => [
    `<!-- auto session=${id} agent=codex state=waiting updated=2026-10-30T11:59:00Z -->`,
    '### Review the login pages',
    `- [?] ${question}`,
    '<!-- options=["24 hours","7 days"] -->',
    `<!-- /auto session=${id} -->`,
  ].join('\n')), ''].join('\n')
  const problems = []
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const s = STRINGS[lang]
      const model = modelOf(source, s)
      const page = await browser.newPage({ reducedMotion: 'reduce' })
      try {
        // Only the clipboard is recorded, so the test sees exactly what a person would paste.
        await page.addInitScript(() => {
          window.__copied = []
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.__copied.push(text) } }, configurable: true })
        })
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        for (const width of [1280, 375]) {
          await page.setViewportSize({ width, height: 800 })
          await page.goto('https://agent-board.example.test/?t=synthetic')
          const card = page.locator('#needs article.card').filter({ hasText: shortQuestion })
          await card.waitFor()
          await page.evaluate(() => document.fonts.ready)
          const at = `${lang} at ${width}px`

          // The title shows whole in up to two lines; a longer one is cut at the second line, not the first.
          const titles = await page.locator('#needs article.card .q-toggle .q').evaluateAll(nodes => nodes.map(node => {
            const lineHeight = parseFloat(getComputedStyle(node).lineHeight)
            return { text: node.textContent, height: node.clientHeight, lineHeight, isCut: node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1 }
          }))
          for (const title of titles) {
            if (title.height > title.lineHeight * 2 + 1) problems.push(`${at}: a title takes more than two lines: ${title.text.slice(0, 30)}`)
            if (title.text === shortQuestion && title.isCut) problems.push(`${at}: the short title is cut`)
            if (title.text === longQuestion && !title.isCut) problems.push(`${at}: the long title is not cut at two lines`)
          }

          // A pick alone copies nothing; the step after it is a button that says what it does.
          const choice = card.getByRole('button', { name: '24 hours', exact: true })
          await choice.focus()
          await page.keyboard.press('Enter')
          assert.equal(await choice.getAttribute('aria-pressed'), 'true', at)
          assert.deepEqual(await page.evaluate(() => window.__copied), [], `${at}: picking copies nothing`)
          const step = card.getByRole('button', { name: s.pgCopyChoice, exact: true })
          // Tab walks past the other choice, then lands on the step.
          let isFocused = false
          for (let presses = 0; presses < 2 && !isFocused; presses++) {
            await page.keyboard.press('Tab')
            isFocused = await step.evaluate(node => node === document.activeElement)
          }
          if (!isFocused) { problems.push(`${at}: Tab after the pick does not reach the labeled step`); await step.focus() }
          const label = step.locator('.sr-lbl')
          const box = await label.boundingBox()
          const shown = await label.evaluate(node => { const style = getComputedStyle(node); return style.position !== 'absolute' && style.clipPath === 'none' })
          if (!shown || !box || box.width < 20 || box.height < 8 || (await label.textContent()) !== s.pgCopyChoice) problems.push(`${at}: the next step shows no visible label ${s.pgCopyChoice}`)
          if (lang === 'en' && s.pgCopyChoice !== 'Copy choice') problems.push(`${at}: the label reads ${s.pgCopyChoice}`)
          const stepBox = await step.boundingBox()
          const cardBox = await card.boundingBox()
          if (stepBox.x < cardBox.x - 1 || stepBox.x + stepBox.width > cardBox.x + cardBox.width + 1) problems.push(`${at}: the step sticks out of the card`)

          // Pressing it copies the picked answer and says to paste it.
          await page.keyboard.press('Enter')
          await page.waitForFunction(() => window.__copied.length > 0)
          assert.deepEqual(await page.evaluate(() => window.__copied), ['24 hours'], at)
          await card.getByText(s.pgPasteIn('24 hours', 'Codex')).first().waitFor({ state: 'attached' })
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
  assert.deepEqual(problems, [], 'the pick, the labeled step and the question title')
})
