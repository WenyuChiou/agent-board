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

// The design of a row and of a question (#2722), read from the boxes a real page draws. All data is made up.
const NOW = Date.parse('2026-10-30T12:00:00Z')
const LONG_PROJECT = 'long-named-synthetic-project-for-the-nightly-importer'
const WORKING = [
  ['data-pipeline', 'codex', 'Retry a failed load', 'Run the tests'],
  ['data-pipeline', 'claude', 'Tidy the billing export', 'Compare the November figures'],
  ['demo-site', 'cursor', 'Convert the images to WebP', 'Convert the gallery'],
  ['demo-site', 'grok', 'Fix the phone menu', 'Resize the buttons'],
  ['reservoir-paper', 'claude', 'Rewrite the second method paragraph', 'Check the wording'],
  ['reservoir-paper', 'deepseek', 'Tidy the references', 'Add the missing identifiers'],
  [LONG_PROJECT, 'claude', 'Draw the rainfall error chart', 'Change to one colour scale for every station in the whole synthetic network, one by one'],
  ['weather-model', 'opencode', 'Update the station list', 'Compare the coordinates'],
]
const STOPPED = [['weather-model', 'hermes', 'Download the radar data', 'Sign in to the data site'], ['demo-site', 'codex', 'Check the dead links', 'Scan every page']]
const ASKS = [
  ['data-pipeline', 'claude', 'How should the failed batch be run again?', ['One large machine', 'Two batches']],
  ['weather-model', 'codex', 'Which source should the nightly forecast use?', ['ECMWF', 'Local model']],
]
const at = minutes => new Date(NOW - minutes * 60_000).toISOString()
const source = () => {
  let n = 0
  const projects = [...new Set([...ASKS, ...WORKING, ...STOPPED].map(one => one[0]))]
  const block = (agent, state, minutes, title, lines) => {
    const id = `abcd${String(1000 + n++)}`
    return `<!-- auto session=${id} agent=${agent} state=${state} updated=${at(minutes)} -->\n### ${title}\n${lines.join('\n')}\n<!-- /auto session=${id} -->`
  }
  return projects.map(project => [`## ${project}`,
    ...ASKS.filter(one => one[0] === project).map(([, agent, question, options]) => block(agent, 'waiting', 4, `Decide: ${question}`, [`- [?] ${question}`, `<!-- options=${JSON.stringify(options)} -->`])),
    ...WORKING.filter(one => one[0] === project).map(([, agent, title, step]) => block(agent, 'working', 2, title, ['- [x] Read the files', `- [~] ${step}`, '- [ ] Write the note'])),
    ...STOPPED.filter(one => one[0] === project).map(([, agent, title, step]) => block(agent, 'ended', 180, title, ['- [x] Read the files', `- [ ] ${step}`])),
  ].join('\n')).join('\n\n') + '\n'
}
const modelOf = s => serveModel(buildView(parseProgress(source()), [], null, NOW, 0, {}, s, [], {}), [], s, new Set(), false, undefined, false, {
  now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [],
})

// Five folders of one repository, one of another and two of a third, all at work. One folder is named by an id.
const FOLDERS = [
  ['claude', '/work/demo-shop', '', 'Update the price list', 'Check the November prices'],
  ['claude', '/work/demo-shop-phone-menu', '', 'Fix the phone menu', 'Resize the buttons'],
  ['cursor', '/work/demo-shop-images', ' pr=128 ci=pending', 'Convert the images', 'Convert the gallery'],
  ['grok', '/work/a-long-named-synthetic-worktree-for-the-nightly-import', '', 'Import the orders', 'Read the second sample file of the synthetic batch'],
  ['codex', '/work/demo-shop-1a2b3c4', '', 'Try the new layout', 'Compare the two drafts'],
  ['claude', '/work/demo-site', '', 'Rewrite the front page', 'Check the wording'],
  ['opencode', '/work/synthetic-warehouse-stock-service-labels', '', 'Print the labels', 'Read the label sizes'],
  ['hermes', '/work/synthetic-warehouse-stock-service-nightly', '', 'Count the stock', 'Read the shelf list'],
  ['muse', '/work/demo-shop-checkout', '', 'checkout', 'Read the order form'],
  ['antigravity', '/work/demo-shop-internationalizationmigrationvalidationcampaign', '', 'Translate the pages', 'Compare the word lists'],
]
const LONG_REPO = 'synthetic-warehouse-stock-service'
const repoOfFolder = dir => dir === '/work/demo-site' ? 'demo-site' : dir.includes(LONG_REPO) ? LONG_REPO : 'demo-shop'
const foldersModel = s => {
  const text = FOLDERS.map(([agent, dir, pr, title, step], n) => `## ${repoOfFolder(dir)}\n<!-- auto session=abcd200${n} agent=${agent} state=working dir=${encodeURIComponent(dir)}${pr} updated=${at(2)} -->\n### ${title}\n- [x] Read the files\n- [~] ${step}\n<!-- /auto session=abcd200${n} -->\n`).join('\n')
  return serveModel(buildView(parseProgress(text), [], null, NOW, 0, {}, s, [], {}), [], s, new Set(), false, undefined, false, {
    now: NOW, repoOf: repoOfFolder, versions: { board: 'synthetic', package: null }, unreadable: [],
  })
}

const open = async (browser, lang, options, change = () => undefined, build = modelOf) => {
  const s = STRINGS[lang]
  const context = await browser.newContext({ reducedMotion: 'reduce', ...options })
  const page = await context.newPage()
  const model = build(s)
  for (const ask of model.asks) ask.send = 'send'
  change(model, s)
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/board') await route.fulfill({ json: { model } })
    else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
    else await route.fulfill({ status: 404, body: '' })
  })
  await page.goto('https://agent-board.example.test/?t=synthetic')
  await page.locator('#working-now li.row').first().waitFor()
  await page.evaluate(() => document.fonts.ready)
  return { page, context, s }
}

const READ = () => {
  const box = node => { const { top, bottom, left, right, width, height } = node.getBoundingClientRect(); return { top, bottom, left, right, width, height } }
  const isShown = node => node.getClientRects().length > 0 && node.getBoundingClientRect().height > 1 && !node.closest('[inert]')
  const whole = node => !!node && node.scrollWidth <= node.clientWidth + 1
  const rows = [...document.querySelectorAll('li.row')].filter(isShown).map(row => {
    const meta = row.querySelector('.r-meta')
    return {
      title: row.querySelector('.r-title').textContent, box: box(row), press: box(row.querySelector('.row-btn')),
      parts: [...meta.children].map(node => node.className.split(' ')[0]), words: [...meta.children].map(node => node.textContent),
      metaHeight: box(meta).height, titleHeight: box(row.querySelector('.r-title')).height,
      isProjectWhole: whole(meta.querySelector('.r-proj')), isNameWhole: whole(meta.querySelector('.r-ai')),
      project: meta.querySelector('.r-proj') ? box(meta.querySelector('.r-proj')) : null,
      step: meta.querySelector('.r-step') ? { ...box(meta.querySelector('.r-step')), isCut: !whole(meta.querySelector('.r-step')) } : null,
      extras: meta.querySelectorAll('.prog,.surf-pill').length,
    }
  })
  const cards = [...document.querySelectorAll('#needs article.card')].filter(isShown).map(card => {
    const buttons = [...card.querySelectorAll('.answers button')].filter(isShown)
    const question = box(card.querySelector('.q'))
    const age = card.querySelector('.c-head .c-age')
    return {
      box: box(card), question, age: age ? box(age) : null,
      meta: box(card.querySelector('.c-line2 .c-meta')), metaWords: card.querySelector('.c-line2 .c-meta').textContent,
      buttons: buttons.map(button => ({ ...box(button), words: button.textContent.trim(), name: button.getAttribute('aria-label') || button.textContent.trim(), title: button.title, isWhole: button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1 })),
      extras: [...card.querySelectorAll('.route-pill,.surf-pill')].filter(isShown).length,
    }
  })
  const count = document.querySelector('#needs .sec-head .count')
  const root = document.documentElement
  return { rows, cards, gold: getComputedStyle(count).backgroundColor, sideways: root.scrollWidth - root.clientWidth, scrolled: window.scrollY, height: innerHeight, width: innerWidth }
}

test('twelve pieces of work, two of them questions, are all on a 1920 x 1080 screen with the questions first (#2722)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW']) {
      const { page, context, s } = await open(browser, lang, { viewport: { width: 1920, height: 1080 } })
      const seen = await page.evaluate(READ)
      if (process.env.AB_SHOW) console.log(lang, JSON.stringify({ rows: seen.rows.map(row => row.box.height), cards: seen.cards.map(card => card.box.height), bottom: Math.max(...seen.rows.map(row => row.box.bottom)) }))
      assert.equal(seen.cards.length, 2, lang)
      assert.equal(seen.rows.length, 10, lang)
      assert.equal(seen.scrolled, 0)
      for (const one of [...seen.cards, ...seen.rows]) assert.ok(one.box.top >= 0 && one.box.bottom <= seen.height && one.box.right <= seen.width, `${lang}: inside the screen, ${JSON.stringify(one.box)}`)
      assert.ok(Math.max(...seen.cards.map(card => card.box.bottom)) <= Math.min(...seen.rows.map(row => row.box.top)), `${lang}: the questions come first`)
      for (const row of seen.rows) {
        assert.equal(row.extras, 0, `${lang} ${row.title}: no bar, count or CLI / App mark on the closed row`)
        assert.ok(row.press.height >= 38 && row.box.height <= 42, `${lang} ${row.title}: about 40 px, ${row.box.height}`)
        assert.ok(row.titleHeight <= 21 && row.metaHeight <= 19, `${lang} ${row.title}: two lines of one line each`)
        assert.ok(row.parts.includes('r-ai') && row.parts.includes('r-step'), `${lang} ${row.title}: ${row.parts}`)
        assert.ok(!row.words.join(' ').includes('Stopped at') && !row.words.join(' ').includes('停止於'), row.words.join(' '))
      }
      assert.deepEqual(seen.rows.find(row => row.title === 'Retry a failed load').parts, ['r-proj', 'r-ai', 'r-step'], `${lang}: project, AI name, step`)
      assert.deepEqual(seen.rows.find(row => row.title === 'Retry a failed load').words, ['data-pipeline', 'Codex', 'Run the tests'], lang)
      for (const card of seen.cards) {
        assert.equal(card.extras, 0, `${lang}: how the answer gets there and the CLI / App mark are not on the closed card`)
        assert.ok(card.age && Math.abs(card.age.top - card.question.top) <= 4 && card.age.left >= card.question.right - 1, `${lang}: the age is at the right of the first line, ${JSON.stringify([card.age, card.question])}`)
        assert.ok(card.meta.top >= card.question.bottom - 1, `${lang}: project and AI under the question`)
        assert.match(card.metaWords, /(data-pipeline|weather-model)(Claude Code|Codex)/, lang)
        assert.equal(card.buttons.length, 3, `${lang}: two choices and the send button`)
        for (const button of card.buttons) assert.ok(Math.abs(button.height - 36) <= 0.5 && button.top >= card.meta.bottom - 1, `${lang} ${button.words}: 36 px high under the project, ${button.height}`)
        assert.ok(Math.max(...card.buttons.map(b => b.top)) - Math.min(...card.buttons.map(b => b.top)) <= 0.5, `${lang}: one line`)
        assert.ok(Math.abs(card.buttons[0].left - card.question.left) <= 1, `${lang}: the choices start where the question does`)
        assert.ok(card.buttons[2].left - card.buttons[1].right <= 12, `${lang}: the send button follows the choices`)
        assert.equal(card.buttons[2].name, s.pgSendChoice)
        assert.equal(card.buttons[2].title, s.pgSendChoice)
      }
      assert.equal(seen.gold, 'rgb(244, 180, 26)', `${lang}: the count beside Needs you is filled gold`)
      await context.close()
    }
  } finally { await browser.close() }
})

const LONG_CHOICE = { en: 'Run it again on one large machine tonight', 'zh-TW': '今天晚上用一台記憶體比較大的機器把失敗的批次從頭到尾重新執行一次，做完之後再告訴我結果', 'zh-CN': '今天晚上用一台内存比较大的机器把失败的批次从头到尾重新运行一次，做完之后再告诉我结果' }
const FIVE = { en: ['One large machine', 'Two batches', 'Wait for Monday', 'Skip the bad files', 'Ask the data team'], 'zh-TW': ['一台大機器', '分成兩批', '等到星期一', '略過壞檔案', '問資料組'], 'zh-CN': ['一台大机器', '分成两批', '等到星期一', '跳过坏文件', '问数据组'] }
test('two, three and five choices and one of 40 letters are all under the question, whole, on the closed card (#2686)', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const width of [375, 1280]) for (const choices of [FIVE[lang].slice(0, 2), FIVE[lang].slice(0, 3), FIVE[lang], [LONG_CHOICE[lang], FIVE[lang][1]]]) {
      const where = `${lang} ${width} ${choices.length} ${choices[0].length}`
      const { page, context, s } = await open(browser, lang, { viewport: { width, height: 900 } }, model => { model.asks[0].answers = choices })
      const seen = await page.evaluate(READ)
      const card = seen.cards[0]
      assert.deepEqual(card.buttons.map(button => button.name), [...choices, s.pgSendChoice], `${where}: every choice, then the send button`)
      for (const button of card.buttons) {
        assert.ok(button.top >= card.meta.bottom - 1 && button.left >= card.box.left && button.right <= card.box.right + 0.5 && button.bottom <= card.box.bottom + 0.5, `${where} ${button.words}: under the question and inside the card, ${JSON.stringify([button, card.box])}`)
        assert.ok(button.isWhole, `${where} ${button.words}: whole`)
      }
      const send = card.buttons.at(-1), last = card.buttons.at(-2)
      const isBeside = Math.abs(send.top - last.top) <= 12 && send.left - last.right <= 12
      assert.ok(isBeside || last.right + 8 + send.width > card.box.right - 13, `${where}: the send button follows the last choice where there is room, ${JSON.stringify([last, send])}`)
      assert.doesNotMatch(card.metaWords, /\+\d/, `${where}: no count of hidden choices`)
      assert.ok(seen.sideways <= 0, `${where}: no sideways scroll`)
      const order = await page.locator('#needs article.card').first().evaluate(node => {
        const parts = ['.q', '.c-ai', '.choice', '.answer-send'].map(part => node.querySelector(part))
        return parts.slice(1).every((part, index) => !!(parts[index].compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING))
      })
      assert.ok(order, `${where}: read out as question, AI, choices, send`)
      if (process.env.AB_SHOW) await page.screenshot({ path: `${process.env.AB_SHOW}/choices-${lang}-${width}-${choices.length}-${choices[0].length}.png` })
      await context.close()
    }
  } finally { await browser.close() }
})

test('a choice that is off looks different from one that can be pressed, and the one that was picked keeps its look (#2678)', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const colorScheme of ['light', 'dark']) {
      const { page, context } = await open(browser, 'en', { viewport: { width: 1280, height: 900 }, colorScheme }, model => {
        model.asks[1].isSending = true
        model.asks[1].held = { isGoing: true }
      })
      const looks = index => page.locator('#needs article.card').nth(index).locator('.choice').evaluateAll(nodes => nodes.map(node => {
        const { color, borderTopColor, cursor, backgroundColor } = getComputedStyle(node)
        return { isOff: node.disabled, words: color, line: borderTopColor, cursor, fill: backgroundColor }
      }))
      const [on] = await looks(0), off = await looks(1)
      assert.equal(on.isOff, false)
      assert.equal(on.cursor, 'pointer')
      for (const one of off) {
        assert.equal(one.isOff, true)
        assert.equal(one.cursor, 'not-allowed', colorScheme)
        assert.notEqual(one.words, on.words, `${colorScheme}: fainter words`)
        assert.notEqual(one.line, on.line, `${colorScheme}: a fainter line`)
      }
      // The choice whose own answer is on its way still shows which one it is.
      const first = page.locator('#needs article.card').first().locator('.choice').first()
      await first.click()
      await page.mouse.move(0, 0)
      const picked = (await looks(0))[0]
      await first.evaluate(node => { node.disabled = true })
      const [own, other] = await looks(0)
      assert.deepEqual([own.words, own.line, own.fill], [picked.words, picked.line, picked.fill], `${colorScheme}: the picked one`)
      assert.notDeepEqual([other.line, other.fill], [own.line, own.fill])
      await context.close()
    }
  } finally { await browser.close() }
})

test('what opens under a question names its task and then says when the answer arrives, both after the choices, on the card, in the panel and in the phone sheet (#2686)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const [width, place] of [[1280, '#needs article.card'], [1440, '#detail-rail'], [375, '#detail-rail']]) {
      const { page, context } = await open(browser, lang, { viewport: { width, height: 900 } }, model => {
        Object.assign(model.asks[0], { task: 'Synthetic batch task', lineText: 'Synthetic arrival line', answers: FIVE[lang] })
      })
      await page.locator('#needs article.card').first().locator('button.q-toggle').click()
      const opened = page.locator(place).first()
      await opened.getByText('Synthetic arrival line').waitFor()
      const read = await opened.evaluate(node => [...node.querySelectorAll('.q, .c-ai, .choice, .answer-send, .c-task, .note')]
        .filter(one => one.checkVisibility() && !one.closest('[inert]')).map(one => one.matches('.answer-send') ? 'send' : one.matches('.c-task, .note, .choice') ? one.textContent.trim() : one.classList[0]))
      assert.deepEqual(read.slice(read.indexOf(FIVE[lang][0])), [...FIVE[lang], 'send', 'Synthetic batch task', 'Synthetic arrival line'], `${lang} ${width}`)
      if (width === 1280) assert.deepEqual(read.slice(0, 2), ['q', 'c-ai'], lang)
      await context.close()
    }
  } finally { await browser.close() }
})

test('a question whose choices are off for another message says why wherever its choices stand: on the card, in the side panel and in the phone sheet (#2678)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const [width, places] of [[1280, ['#needs article.card']], [1440, ['#needs article.card', '#detail-rail']], [375, ['#detail-rail']]]) {
      for (const held of [{ isGoing: true }, { id: 'synthetic-other', ends: 'takeBack' }]) {
        const { page, context, s } = await open(browser, 'zh-TW', { viewport: { width, height: 900 } }, model => {
          Object.assign(model.asks[0], { isSending: true, held, lineText: 'Synthetic arrival line' })
        })
        await page.locator('#needs article.card').first().locator('button.q-toggle').click()
        const line = held.isGoing ? s.serveSendBusy : s.serveSendHeldOther(s.messageTakeBack)
        for (const place of places) {
          const name = `${width} ${place} ${line}`
          const part = page.locator(place).first()
          await part.getByText(line, { exact: true }).waitFor()
          assert.equal(await part.locator('.choice').first().isDisabled(), true, name)
          assert.equal(await part.getByText(line, { exact: true }).count(), 1, name)
          assert.equal(await part.getByText('Synthetic arrival line').count(), 0, `${name}: nothing beside it says when an answer arrives`)
          assert.equal(await part.getByRole('button', { name: s.messageTakeBack, exact: true }).count(), held.isGoing ? 0 : 1, name)
        }
        if (!held.isGoing) {
          const [ending] = await Promise.all([
            page.waitForRequest('**/api/messages/dismiss'),
            page.locator(places.at(-1)).first().getByRole('button', { name: s.messageTakeBack, exact: true }).click(),
          ])
          assert.deepEqual(ending.postDataJSON(), { id: 'synthetic-other' }, `${width}: the button there ends it`)
        }
        await context.close()
      }
    }
  } finally { await browser.close() }
})

test('at 375 px a row is 44 px or more, its step is cut first and project and AI name stay readable (#2722)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const { page, context } = await open(browser, lang, { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })
      const seen = await page.evaluate(READ)
      if (process.env.AB_SHOW) console.log(lang, JSON.stringify({ rows: seen.rows.map(row => row.box.height), cards: seen.cards.map(card => card.box.height) }))
      assert.ok(seen.sideways <= 0, `${lang}: no sideways scroll, ${seen.sideways}`)
      for (const row of seen.rows) {
        assert.ok(row.press.height >= 44 && row.box.height <= 48, `${lang} ${row.title}: ${row.box.height}`)
        assert.ok(row.isNameWhole, `${lang} ${row.title}: the AI name is whole`)
        if (row.project) {
          if (row.words[0] === LONG_PROJECT) assert.ok(row.project.width >= 60, `${lang}: a very long project is cut and still readable, ${row.project.width}`)
          else assert.ok(row.isProjectWhole, `${lang} ${row.title}: the project is whole`)
        }
        assert.ok(row.step && row.step.width >= 24, `${lang} ${row.title}: the step is still there, ${row.step?.width}`)
      }
      for (const card of seen.cards) for (const button of card.buttons) assert.ok(button.height >= 44 && button.left >= card.box.left && button.right <= card.box.right + 0.5, `${lang} ${button.words}`)
      await context.close()
    }
  } finally { await browser.close() }
})

test('open rows of one project say which folder or pull request each is, and a project with one row says nothing more (#1893)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const width of [375, 800, 1440]) for (const colorScheme of ['light', 'dark']) {
      const where = `${lang} ${width} ${colorScheme}`
      const { page, context } = await open(browser, lang, { viewport: { width, height: 900 }, colorScheme }, undefined, foldersModel)
      const seen = await page.evaluate(READ)
      assert.ok(seen.sideways <= 0, `${where}: no sideways scroll`)
      const partsOf = title => seen.rows.find(row => row.title === title)
      assert.deepEqual(partsOf('Fix the phone menu').words.slice(0, 2), ['demo-shop', 'phone-menu'], where)
      assert.deepEqual(partsOf('Convert the images').words.slice(0, 2), ['demo-shop', '#128'], where)
      assert.deepEqual(partsOf('Import the orders').words.slice(0, 2), ['demo-shop', 'a-long-named-synthetic-worktree-for-the-nightly-import'], where)
      // A task with the folder's own name still says its folder: another row can have the same title.
      assert.deepEqual(partsOf('checkout').words.slice(0, 2), ['demo-shop', 'checkout'], where)
      for (const title of ['Fix the phone menu', 'Convert the images', 'Import the orders', 'checkout']) assert.deepEqual(partsOf(title).parts, ['r-proj', 'r-place', 'r-ai', 'r-step'], `${where} ${title}`)
      // The folder with the project's own name, one named by an id, and the only row of its project.
      for (const title of ['Update the price list', 'Try the new layout', 'Rewrite the front page']) assert.deepEqual(partsOf(title).parts, ['r-proj', 'r-ai', 'r-step'], `${where} ${title}`)
      for (const row of seen.rows) {
        assert.ok(row.metaHeight <= 19 && row.box.height <= 48, `${where} ${row.title}: still two lines, ${row.box.height}`)
        assert.ok(row.isNameWhole, `${where} ${row.title}: the AI name is whole`)
        // On a phone a folder takes the step's place; a number leaves room for both.
        const isStepLeftOut = width === 375 && ['Fix the phone menu', 'Import the orders', 'Print the labels', 'Count the stock', 'checkout', 'Translate the pages'].includes(row.title)
        assert.ok(row.step && (isStepLeftOut ? row.step.width === 0 : row.step.width >= 24), `${where} ${row.title}: the step, ${row.step?.width}`)
      }
      const places = await page.locator('#board .r-place').evaluateAll(nodes => nodes.map(node => {
        // The browser draws the three dots for a hundredth of a pixel, which scrollWidth does not show.
        const cut = one => { const range = document.createRange(); range.selectNodeContents(one); return range.getBoundingClientRect().right - one.getBoundingClientRect().right > 0.01 }
        const project = node.previousElementSibling
        return { title: node.title, text: node.textContent, width: node.getBoundingClientRect().width, isCut: cut(node), isMuted: getComputedStyle(node).color === getComputedStyle(node.parentNode).color, project: project.textContent, projectWidth: project.getBoundingClientRect().width, isProjectCut: cut(project) }
      }))
      if (process.env.AB_SHOW) { console.log(where, JSON.stringify(places)); await page.screenshot({ path: `${process.env.AB_SHOW}/place-${lang}-${width}-${colorScheme}.png` }) }
      assert.equal(places.length, 7, where)
      for (const one of places) {
        // The tooltip has the folder's whole name.
        assert.equal(one.title, FOLDERS.map(([, dir]) => dir.split('/').pop()).find(name => name === one.text || name === `${one.project}-${one.text}`) ?? one.text, where)
        // Only a long folder is cut, and then enough of it stays.
        assert.ok(one.isMuted && (!one.isCut || one.text.length > 24 && one.width >= 80), `${where} ${one.text}: can be read, ${one.width}`)
        assert.ok(one.project === LONG_REPO ? one.projectWidth >= 80 : !one.isProjectCut, `${where} ${one.text}: so can its project, ${one.projectWidth}`)
      }
      // The opened row has both.
      const opened = page.locator('#board .row').filter({ hasText: 'Fix the phone menu' })
      await opened.locator('.row-btn').click()
      await opened.locator('.r-step').first().waitFor({ state: 'visible' })
      assert.ok(await opened.locator('.r-place').isVisible(), where)
      // On a wide page its details open beside the list and name the same folder.
      if (width === 1440) assert.match(await page.locator('#detail-rail .d-meta').textContent(), /^demo-shop · phone-menu · [^·\[]+$/, where)
      // An opened row has room for long names: they do not run down a narrow column.
      if (width !== 1440) for (const title of ['Translate the pages', 'Print the labels']) {
        const long = page.locator('#board .row').filter({ hasText: title })
        await long.locator('.row-btn').click()
        assert.equal(await long.locator('.row-btn').getAttribute('aria-expanded'), 'true', `${where} ${title}: open`)
        const names = await long.locator('.r-meta').evaluate(meta => ['.r-proj', '.r-place'].map(selector => {
          const name = meta.querySelector(selector), box = name.getBoundingClientRect(), range = document.createRange(); range.selectNodeContents(name)
          return { isWhole: name.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && box.width > 0 && range.getBoundingClientRect().right <= box.right + 0.01, lines: new Set([...range.getClientRects()].map(one => Math.round(one.top))).size }
        }))
        assert.ok(names.every(one => one.isWhole), `${where} ${title}: both names are there and whole, ${JSON.stringify(names)}`)
        assert.ok(names[0].lines === 1 && names[1].lines <= 2, `${where} ${title}: ${JSON.stringify(names)}`)
      }
      // What the row says, the search finds.
      for (const [words, title] of [['#128', 'Convert the images'], ['nightly-import', 'Import the orders']]) {
        await page.fill('#search', words)
        await page.waitForFunction(() => [...document.querySelectorAll('#board .r-title')].filter(one => one.offsetParent !== null).length === 1)
        assert.deepEqual(await page.locator('#board .r-title:visible').allTextContents(), [title], `${where} ${words}`)
      }
      await context.close()
    }
  } finally { await browser.close() }
})

test('the words that warn are never cut on a closed row: the project and the step give way, or the words take a line of their own (#2722)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const width of [375, 800, 900, 1440]) {
      const { page, context, s } = await open(browser, lang, { viewport: { width, height: 900 } }, (model, words) => {
        const row = title => model.groups.flatMap(group => group.rows).find(one => (one.title || one.task) === title)
        Object.assign(row('Retry a failed load'), { rowState: 'unsure', when: words.hoursAgo(2) })
        Object.assign(row('Tidy the billing export'), { status: words.answeredWaiting })
        Object.assign(row('Draw the rainfall error chart'), { stuck: true })
      })
      for (const [title, words] of [['Retry a failed load', s.rowUnsure(s.hoursAgo(2))], ['Tidy the billing export', s.answeredWaiting], ['Draw the rainfall error chart', s.pgStuck]]) {
        const where = `${lang} ${width} ${title}`
        const seen = await page.locator('#board li.row').filter({ hasText: title }).evaluate(row => {
          const status = row.querySelector('.st'), name = row.querySelector('.r-ai'), project = row.querySelector('.r-proj')
          const box = node => node.getBoundingClientRect()
          return {
            words: status.textContent, title: status.title, isWhole: status.scrollWidth <= status.clientWidth + 1 && status.scrollHeight <= status.clientHeight + 1,
            isInside: box(status).right <= box(row).right && box(status).top >= box(row.querySelector('.r-title')).bottom - 1,
            isFirst: box(status).top < box(name).top - 1 || box(status).right <= box(project).left + 1,
            isNameWhole: name.scrollWidth <= name.clientWidth + 1 && box(name).right <= box(row).right, projectWidth: box(project).width,
          }
        })
        assert.equal(seen.words, words, where)
        assert.equal(seen.title, words, where)
        assert.ok(seen.isWhole && seen.isInside, `${where}: the words are whole, ${JSON.stringify(seen)}`)
        assert.ok(seen.isFirst, `${where}: and come first, ${JSON.stringify(seen)}`)
        assert.ok(seen.isNameWhole && seen.projectWidth >= 24, `${where}: the AI name is whole and the project is there, ${JSON.stringify(seen)}`)
      }
      if (process.env.AB_SHOW) await page.screenshot({ path: `${process.env.AB_SHOW}/warn-${lang}-${width}.png` })
      await context.close()
    }
  } finally { await browser.close() }
})

test('with letters twice the size nothing on a row is cut through, and a long project name in an opened row stays clear of the AI name (#2722)', { timeout: 60_000 }, async () => {
  const UNBROKEN = 'SyntheticNightlyImporterForRegionalForecasts'
  const browser = await chromium.launch({ headless: true })
  try {
    const { page, context } = await open(browser, 'en', { viewport: { width: 1280, height: 900 } }, model => {
      for (const one of model.view.working) if (one.repo === LONG_PROJECT) Object.assign(one, { project: UNBROKEN, repo: UNBROKEN })
    })
    const row = page.locator('#working-now li.row').filter({ hasText: 'Draw the rainfall error chart' })
    await row.locator('.row-btn').click()
    await row.locator('.row-open').waitFor()
    const seen = await row.evaluate(node => {
      const words = part => { const range = document.createRange(); range.selectNodeContents(node.querySelector(part)); const { left, right, top, bottom } = range.getBoundingClientRect(); return { left, right, top, bottom } }
      return { text: node.querySelector('.r-proj').textContent, project: words('.r-proj'), name: words('.r-ai'), edge: node.getBoundingClientRect().right }
    })
    assert.equal(seen.text, UNBROKEN)
    assert.ok(seen.project.right <= seen.name.left + 1 || seen.project.bottom <= seen.name.top + 1, `the names do not lie on each other, ${JSON.stringify(seen)}`)
    assert.ok(seen.project.right <= seen.edge, `the project ends inside the row, ${JSON.stringify(seen)}`)
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px' })
    const lines = await page.evaluate(() => [...document.querySelectorAll('#board .r-title, #board .r-meta, #needs .c-age')].map(node => {
      const { fontSize, lineHeight } = getComputedStyle(node)
      return { part: node.className, font: parseFloat(fontSize), line: parseFloat(lineHeight) }
    }))
    assert.ok(lines.length > 10 && lines.some(one => one.part === 'c-age'))
    for (const one of lines) assert.ok(one.font >= 26 && one.line >= one.font * 1.3, `the line is higher than its letters, ${JSON.stringify(one)}`)
    await context.close()
  } finally { await browser.close() }
})

test('the bar, the count, the CLI / App mark and the mark of an answer that waits or is pasted are the first line of what opens (#2722)', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const width of [1280, 1600]) {
      const { page, context, s } = await open(browser, 'en', { viewport: { width, height: 900 } })
      const row = page.locator('#working-now li.row').filter({ hasText: 'Retry a failed load' })
      await row.locator('.row-btn').click()
      const body = width === 1280 ? row.locator('.row-open') : page.locator('#detail-rail .row-open')
      const first = body.locator(':scope > :first-child')
      await first.waitFor()
      assert.equal(await first.getAttribute('class'), 'open-top')
      assert.equal(await first.locator('.pcount').textContent(), '1/3')
      assert.equal(await first.locator('.pbar').count(), 1)
      assert.equal(await first.locator('.surf-lbl').textContent(), s.pgInterfaceCli)
      assert.ok((await first.locator('.surf-lbl').boundingBox()).width > 10, `${width}: the CLI mark has its word`)
      if (width === 1600) assert.equal(await page.locator('#detail-rail .surf-pill').count(), 1, 'the rail says it once')
      const card = page.locator('#needs article.card').filter({ hasText: ASKS[0][2] })
      await card.locator('button.q-toggle').click()
      const detail = width === 1280 ? card.locator('.card-fold > .fold-in') : page.locator('#detail-rail .row-open')
      const top = detail.locator(':scope > :first-child')
      await top.locator('.surf-lbl').waitFor()
      assert.equal(await top.getAttribute('class'), 'open-top')
      await context.close()
    }
  } finally { await browser.close() }
})

test('a question whose AI is not connected yet offers the setup where its tag stands, on the card, in the side panel and in the phone sheet, and the keyboard comes back to it (#1893)', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const [width, place] of [[1280, '#needs article.card'], [1440, '#detail-rail'], [375, '#detail-rail']]) {
      const name = `${lang} ${width}`
      const { page, context, s } = await open(browser, lang, { viewport: { width, height: 900 }, hasTouch: width === 375 }, model => { for (const ask of model.asks) ask.send = 'none' })
      let button = 'setup'
      const set = []
      await page.route('**/api/agents**', async route => {
        const url = new URL(route.request().url())
        if (route.request().method() === 'POST') { set.push(route.request().postDataJSON()); button = 'remove'; await route.fulfill({ json: { ok: true, note: 'Synthetic result' } }) }
        else if (url.search) await route.fulfill({ json: { ok: true, note: 'Synthetic question' } })
        else await route.fulfill({ json: { ok: true, rows: [{ agent: 'codex', name: 'Codex', state: 'Synthetic state', button }] } })
      })
      const toggle = page.locator('#needs article.card').filter({ hasText: ASKS[1][2] }).locator('button.q-toggle')
      const opened = width === 1280 ? page.locator(place).filter({ hasText: ASKS[1][2] }) : page.locator(place)
      const step = opened.locator('.setup-step'), tag = opened.locator('.route-paste')
      const isOn = locator => locator.evaluate(node => document.activeElement === node)
      await toggle.click()
      await step.waitFor()
      assert.equal(await step.textContent(), s.settingsAgentSetup, name)
      assert.equal(await tag.isVisible(), false, `${name}: one of the two`)
      const [box, around] = [await step.boundingBox(), await opened.boundingBox()]
      assert.ok(box.x >= around.x && box.x + box.width <= around.x + around.width, `${name}: inside its place`)
      assert.equal(await step.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight), true, `${name}: whole`)
      if (process.env.AB_SHOW) await page.screenshot({ path: `${process.env.AB_SHOW}/setup-${lang}-${width}.png` })

      // The question of Settings has the keyboard, and Close gives it back to the button.
      await step.click()
      await page.getByText('Synthetic question', { exact: true }).waitFor()
      assert.equal(await isOn(page.locator('#settings-agent-ask')), true, `${name}: the keyboard is on the question`)
      if (process.env.AB_SHOW) await page.screenshot({ path: `${process.env.AB_SHOW}/setup-asked-${lang}-${width}.png` })
      await page.locator('#settings-close').click()
      assert.equal(await isOn(step), true, `${name}: back on the button`)
      assert.deepEqual(set, [], `${name}: nothing was set up`)

      // Once the AI is connected the tag is back, and the keyboard stays at the card or in the panel.
      await step.click()
      await page.getByText('Synthetic question', { exact: true }).waitFor()
      await page.waitForTimeout(600)
      await page.locator('#settings-agent-yes').click()
      await page.getByText('Synthetic result', { exact: true }).waitFor()
      await page.locator('[data-settings-agent="codex"]').filter({ hasText: s.settingsAgentRemove }).waitFor()
      await page.locator('#settings-close').click()
      await tag.waitFor()
      assert.equal(await step.isVisible(), false, `${name}: no step is left`)
      assert.deepEqual(set, [{ agent: 'codex' }], name)
      assert.equal(await isOn(width === 1280 ? toggle : page.locator('#detail-close')), true, `${name}: the keyboard is still where the person was`)
      await context.close()
    }
  } finally { await browser.close() }
})

test('the setup button of a question keeps the keyboard through a new draw, goes when the AI was connected elsewhere, and leaves with the answer (#1893)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const [width, place, isFolded] of [[1280, '#needs article.card'], [1280, '#needs article.card', true], [1440, '#detail-rail']]) {
      let button = 'setup', isRefused = true, shown
      const { page, context, s } = await open(browser, 'en', { viewport: { width, height: 900 } }, model => { shown = model; for (const ask of model.asks) ask.send = 'none' })
      let asked = 0
      await page.route('**/api/agents', async route => {
        asked += 1
        if (isRefused) await route.fulfill({ status: 500, json: { ok: false, note: 'Synthetic refusal' } })
        else await route.fulfill({ json: { ok: true, rows: [{ agent: 'codex', name: 'Codex', state: 'Synthetic state', button }] } })
      })
      const toggle = page.locator('#needs article.card').filter({ hasText: ASKS[1][2] }).locator('button.q-toggle')
      const opened = width === 1280 ? page.locator(place).filter({ hasText: ASKS[1][2] }) : page.locator(place)
      const step = opened.locator('.setup-step'), tag = opened.locator('.route-paste')
      const isOn = locator => locator.evaluate(node => document.activeElement === node)

      // A list that could not be read changes nothing: the tag stands, and no error comes up on the board.
      const refused = page.waitForResponse('**/api/agents')
      await toggle.click()
      await refused
      await tag.waitFor()
      assert.equal(await step.isVisible(), false, `${width}: no step without an answer`)
      assert.equal(await page.getByText('Synthetic refusal').isVisible(), false, `${width}: nothing to say about it`)

      // The same page loaded again, with words in a box, of another card where two can be open: the card comes back open, and this
      // time the list is read. So does a card that was folded over its own words.
      isRefused = false
      const other = page.locator('#needs article.card').filter({ hasText: ASKS[0][2] })
      const written = width === 1280 && !isFolded ? other : opened
      if (written === other) await other.locator('button.q-toggle').click()
      await written.getByRole('button', { name: s.pgWriteOwn, exact: true }).last().click()
      await written.locator('textarea').fill('Synthetic words of my own')
      if (isFolded) await toggle.click()
      await page.reload()
      await step.waitFor()
      await step.focus()
      const before = asked
      shown.view.versions.board = 'synthetic-next'
      await page.locator('#versions').filter({ hasText: 'synthetic-next' }).waitFor()
      assert.equal(await isOn(step), true, `${width}: the keyboard is on the new button`)
      assert.equal(asked, before, `${width}: a new draw asks nothing`)

      // The person comes back from a terminal where the AI was connected.
      button = 'remove'
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await tag.waitFor()
      assert.equal(await step.isVisible(), false, `${width}: the AI is connected now`)
      assert.equal(await isOn(width === 1280 ? toggle : page.locator('#detail-close')), true, `${width}: the keyboard is where the person was`)

      // Opened again later, the card asks again: the AI was removed meanwhile.
      button = 'setup'
      await toggle.click()
      await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 11_000 })
      await toggle.click()
      await step.waitFor()

      // An answer that was copied takes the button along, as it takes the tag.
      await page.evaluate(() => { navigator.clipboard.writeText = async () => undefined })
      if (!await opened.locator('textarea').isVisible()) await opened.getByRole('button', { name: s.pgWriteOwn, exact: true }).last().click()
      await opened.locator('textarea').fill('Synthetic words of my own')
      await opened.getByRole('button', { name: s.pgCopyAnswer, exact: true }).click()
      await step.waitFor({ state: 'hidden' })
      assert.equal(await tag.isVisible(), false, `${width}: neither once the answer has left`)
      await context.close()
    }
  } finally { await browser.close() }
})

test('the setup button of a question is found again under a new key, gives the keyboard on when the answer can be sent, and goes with a list that cannot be read and with a closed board; the page asks for the list only when a question is opened (#1893)', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const [width, place] of [[1280, '#needs article.card'], [1440, '#detail-rail'], [375, '#detail-rail']]) {
      let shown, isRefused = false, draws = 0
      // Its task asks a second question. Neither key holds the words of its question, as in a block that is cut off.
      const second = 'Which station should be left out?', plain = 'ask:weather-model::~synthetic::'
      const { page, context, s } = await open(browser, 'en', { viewport: { width, height: 900 } }, model => {
        shown = model
        for (const list of [model.asks, model.view.needs.cards]) {
          const one = list[1]
          one.key = `${plain}0`
          list.push({ ...one, key: `${plain}1`, ...(one.text === undefined ? {} : { task: 'Plan the forecast', text: second, answers: [], fp: 'synthetic' }) })
        }
        for (const ask of model.asks) ask.send = 'none'
      })
      await page.route('**/api/close', route => route.fulfill({ json: { ok: true } }))
      await page.route('**/api/agents**', async route => {
        if (isRefused) await route.fulfill({ status: 500, json: { ok: false, note: 'Synthetic refusal' } })
        else if (new URL(route.request().url()).search) await route.fulfill({ json: { ok: true, note: 'Synthetic question' } })
        else await route.fulfill({ json: { ok: true, rows: [{ agent: 'codex', name: 'Codex', state: 'Synthetic state', button: 'setup' }] } })
      })
      await page.evaluate(() => { const real = window.fetch; window.looks = 0; window.fetch = (...all) => { if (String(all[0]).includes('/api/agents')) window.looks += 1; return real(...all) } })
      const looks = () => page.evaluate(() => window.looks)
      const comeBack = () => page.evaluate(() => { const before = window.looks; window.dispatchEvent(new Event('focus')); return window.looks - before })
      const later = () => page.evaluate(() => { const now = Date.now; Date.now = () => now() + 11_000 })
      const redraw = async () => {
        shown.view.versions.board = `synthetic-${++draws}`
        // A page that comes to the front asks the board at once; else it does every two seconds.
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await page.locator('#versions').filter({ hasText: `synthetic-${draws}` }).waitFor({ state: 'attached' })
      }
      const toggle = page.locator('#needs article.card').filter({ hasText: ASKS[1][2] }).locator('button.q-toggle')
      const opened = width === 1280 ? page.locator(place).filter({ hasText: ASKS[1][2] }) : page.locator(place)
      const step = opened.locator('.setup-step'), tag = opened.locator('.route-paste')
      const isOn = locator => locator.evaluate(node => document.activeElement === node)
      const fold = () => width === 1280 ? toggle.click() : page.locator('#detail-close').click()
      const other = page.locator('#needs article.card').filter({ hasText: second })
      if (width === 1280) {
        // A question without choices has the button for words of one's own on its folded card, which opens it too.
        await other.getByRole('button', { name: s.pgWriteOwn, exact: true }).click()
        await other.locator('.setup-step').waitFor()
        await other.getByRole('button', { name: s.pgCancel, exact: true }).click()
      }
      await toggle.click()
      await step.waitFor()

      // Both questions move on by one step of their task while Settings is open over the first: it gets the key the second had.
      await step.click()
      await page.getByText('Synthetic question', { exact: true }).waitFor()
      Object.assign(shown, JSON.parse(JSON.stringify(shown).replaceAll(`${plain}1"`, `${plain}2"`).replaceAll(`${plain}0"`, `${plain}1"`)))
      await redraw()
      await page.locator('#settings-close').click()
      assert.equal(await isOn(step), true, `${width}: the keyboard is back on the button of the same question`)
      if (width === 1280) {
        // From the second question it comes back to the second. With that one gone, the question that now has its key is another
        // one: the keyboard goes to the button of Settings.
        const last = other.locator('.setup-step')
        await last.click()
        await page.getByText('Synthetic question', { exact: true }).waitFor()
        await page.locator('#settings-close').click()
        assert.equal(await isOn(last), true, `${width}: the keyboard is back on the button of the second question`)
        const both = JSON.stringify(shown)
        await last.click()
        await page.getByText('Synthetic question', { exact: true }).waitFor()
        for (const list of [shown.asks, shown.view.needs.cards]) {
          list.splice(list.findIndex(one => one.key === `${plain}2`), 1)
          list.find(one => one.key === `${plain}1`).key = `${plain}2`
        }
        await redraw()
        await page.locator('#settings-close').click()
        assert.equal(await isOn(page.locator('[data-settings-toggle]:visible')), true, `${width}: the question the person came from is gone`)
        Object.assign(shown, JSON.parse(both))
        await redraw()
        await step.waitFor()
      }

      // The AI connects, so the answer can be sent from here; or another window of the board has sent one.
      const ask = shown.asks.find(one => one.text === ASKS[1][2])
      for (const [way, value] of [['send', 'send'], ['receipt', { id: 'synthetic', status: 'queued', shown: { line: 'Synthetic receipt', tone: '' } }]]) {
        const kept = ask[way]
        await step.focus()
        ask[way] = value
        await redraw()
        assert.equal(await step.isVisible(), false, `${width}, ${way}: nothing to set up`)
        assert.equal(await isOn(width === 1280 ? toggle : page.locator('#detail-close')), true, `${width}, ${way}: the keyboard is still at the question`)
        ask[way] = kept
        await redraw()
        await step.waitFor()
      }

      // Words in the box keep the card open through every draw, which is no opening.
      await opened.getByRole('button', { name: s.pgWriteOwn, exact: true }).last().click()
      await opened.locator('textarea').fill('Synthetic words of my own')
      await later()
      const before = await looks()
      await redraw()
      assert.equal(await looks(), before, `${width}: a new draw asks nothing`)
      await opened.locator('textarea').fill('')

      // Folding it asks nothing. Opened again it asks, and not a second time within ten seconds.
      await fold()
      assert.equal(await looks(), before, `${width}: folding asks nothing`)
      await toggle.click()
      assert.equal(await looks(), before + 1, `${width}: opening asks`)
      await fold()
      await toggle.click()
      assert.equal(await looks(), before + 1, `${width}: asked a moment ago`)
      await step.waitFor()

      // Back from a terminal: the page looks again for a button that can be seen, and not for one in a folded question.
      assert.equal(await comeBack(), 1, `${width}: the button shows`)
      if (width === 1280) {
        await page.locator('#search').fill('No such question')
        await toggle.waitFor({ state: 'detached' })
        assert.equal(await comeBack(), 0, `${width}: a search has taken the question off the page`)
        await page.locator('#search').fill('')
        await step.waitFor()
      }
      await fold()
      assert.equal(await comeBack(), 0, `${width}: the question is folded`)
      await later()
      const folded = await looks()
      await redraw()
      assert.equal(await looks(), folded, `${width}: a new draw asks nothing for a folded question`)
      // The box for words of one's own opens its question again at a draw.
      if (await opened.locator('textarea').isVisible()) await fold()

      // A list that cannot be read says nothing any more, so the tag stands again until one can.
      isRefused = true
      await later()
      await toggle.click()
      await tag.waitFor()
      assert.equal(await step.isVisible(), false, `${width}: no button without an answer`)
      const refused = await looks()
      await redraw()
      assert.equal(await looks(), refused, `${width}: a new draw does not ask again`)
      // One that failed is no answer to keep: the next question that is opened asks at once. With a panel the button for words of
      // one's own opens that and then its box, and still asks once.
      await fold()
      isRefused = false
      await (width === 1280 ? toggle : other.getByRole('button', { name: s.pgWriteOwn, exact: true })).click()
      assert.equal(await looks(), refused + 1, `${width}: one press asks once`)
      await step.waitFor()

      // The side panel stays when the board is closed, for what was typed there.
      if (width === 375) { await context.close(); continue }
      await page.locator('#close').click()
      await page.getByText(s.serveClosed, { exact: true }).waitFor()
      assert.equal(await step.isVisible(), false, `${width}: nothing can be set up from a closed board`)
      if (width === 1440) assert.equal(await tag.isVisible(), true, `${width}: the tag stands in the panel that is left`)
      assert.equal(await comeBack(), 0, `${width}: a closed board is asked nothing`)
      await context.close()
    }
  } finally { await browser.close() }
})
