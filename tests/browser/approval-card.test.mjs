import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { browserFixture, writeProgress } from './fixture.mjs'

const askBoard = async (url, command = 'npm run synthetic-approval-layout') => {
  const address = new URL(url)
  const answer = await fetch(new URL('/api/approvals/ask', address.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board-token': address.searchParams.get('t') },
    body: JSON.stringify({ agent: 'claude', session: 'synthetic-session', turn: 'synthetic-turn', tool: 'Bash', input: { command }, isSubagent: false, mode: 'default', isCut: false }),
  })
  assert.equal(answer.status, 200)
  await answer.body?.cancel()
}

// The room inside the card's padding, beside the AI's mark, and how much of it the card's text has.
const widths = () => {
  const card = document.querySelector('.approval-card')
  const style = getComputedStyle(card)
  return {
    room: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.gridTemplateColumns) - parseFloat(style.columnGap),
    body: card.querySelector('.c-body').getBoundingClientRect().width,
    command: card.querySelector('.approval-command').getBoundingClientRect().width,
  }
}

test('an approval card gives its command and buttons the full width of the card (#1700)', { timeout: 180_000 }, async () => {
  await browserFixture('approval-card', async ({ page, progress, startServer }) => {
    writeProgress(progress, '# Progress\n')
    const url = await startServer()
    const board = new BoardPage(page)
    await board.open(url)
    await askBoard(url)
    // The unpaired page leaves the approval in the host window, so its card is in All.
    await board.openView('all')
    const inWindow = page.locator('[data-sec="others"] .approval-card')
    await inWindow.locator('.q-toggle').click()
    await inWindow.locator('.approval-command').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#needs .approval-card').count(), 0)

    for (const width of [1440, 1024, 800, 375, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const found = await page.evaluate(widths)
      assert.ok(found.room > 200, `${width}px: ${JSON.stringify(found)}`)
      assert.ok(Math.abs(found.body - found.room) <= 1, `${width}px: the card's text is narrower than the card: ${JSON.stringify(found)}`)
      assert.ok(Math.abs(found.command - found.room) <= 1, `${width}px: the command is narrower than the card: ${JSON.stringify(found)}`)
    }
  })
})

// What the person sees of the first item: its lines from top to bottom, and whether anything leaves the item.
const layout = () => {
  const card = document.querySelector('#needs .card')
  const box = node => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom } }
  const one = name => box(card.querySelector(name))
  const buttons = [...card.querySelectorAll('.answers button')].filter(node => node.getClientRects().length).map(node => ({ ...box(node), text: node.textContent }))
  const line = card.querySelector('.approval-line'), left = card.querySelector('.approval-left'), style = getComputedStyle(line)
  return { card: box(card), line: box(line), lineHeight: parseFloat(style.lineHeight), isCut: line.scrollWidth > line.clientWidth && style.overflowX === 'hidden' && style.textOverflow === 'ellipsis', left: one('.approval-left'), leftText: left.textContent, isLeftCut: left.scrollWidth > left.clientWidth, buttons, page: document.documentElement.scrollWidth - innerWidth }
}

test('a waiting approval keeps its command on one line, and its seconds and two buttons whole, at every width (#1893)', { timeout: 180_000 }, async () => {
  for (const language of ['en', 'zh-TW']) await browserFixture('approval-item', async ({ page, progress, startServer }) => {
    writeProgress(progress, '# Progress\n')
    // A page that may press belongs to the person's own browser window, so the board's answer is made up here.
    let until = Date.now() + 24_000
    const madeUp = async route => {
      const headers = { ...route.request().headers() }
      delete headers['if-none-match']
      const response = await route.fetch({ headers })
      const card = { id: 'synthetic-item', turn: 't1', state: 'shown', agent: 'claude', session: 'synthetic-session', project: 'synthetic-garden-application', title: 'Prepare the next release of the synthetic garden', tool: 'Bash', command: `npm run synthetic-approval-layout -- ${'--long-option '.repeat(20)}`, isSubagent: false, canMessage: true, until, canPress: true, note: '' }
      await route.fulfill({ response, json: { ...await response.json(), approvals: { cards: [card], refusal: null, note: '', isOff: false } } })
    }
    // The page asks again and again; the last answer can still be on its way when the browser closes.
    await page.route('**/api/board*', route => madeUp(route).catch(() => undefined))
    await new BoardPage(page).open(await startServer({ language }))
    await page.locator('#needs .approval-line').waitFor({ state: 'visible' })
    for (const width of [1440, 1024, 800, 640, 430, 375, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const seen = await page.evaluate(layout)
      const told = `${language} ${width}px: ${JSON.stringify(seen)}`
      assert.ok(seen.line.bottom - seen.line.top < seen.lineHeight * 1.5, `the command is on one line: ${told}`)
      assert.ok(seen.isCut, `what does not fit is cut with an ellipsis: ${told}`)
      assert.ok(!seen.isLeftCut, `the seconds are whole: ${told}`)
      assert.ok(seen.left.top >= seen.line.bottom, `the seconds are on the second line: ${told}`)
      assert.match(seen.leftText, language === 'en' ? /^\d+ s left$/ : /^剩 \d+ 秒$/)
      assert.deepEqual(seen.buttons.map(one => one.text), language === 'en' ? ['Allow once', 'Deny'] : ['允許這一次', '拒絕'], told)
      for (const one of [seen.line, seen.left, ...seen.buttons]) assert.ok(one.left >= seen.card.left && one.right <= seen.card.right && one.bottom <= seen.card.bottom, `nothing leaves the item: ${told}`)
      assert.ok(seen.page <= 0, `the page does not scroll sideways: ${told}`)
      // Beside the seconds where there is room, below them on a phone; never over them.
      if (width >= 800) assert.ok(seen.buttons.every(one => one.left >= seen.left.right && one.top < seen.left.bottom), told)
      else assert.ok(seen.buttons.every(one => one.top >= seen.left.bottom), told)
    }
    // A later time in the board's answer draws the item anew. A keyboard user on one of its buttons keeps it.
    for (const place of ['.q-toggle', '.c-line2 .answers button:nth-of-type(1)', '.c-line2 .answers button:nth-of-type(2)']) {
      const button = `#needs .approval-card ${place}`
      await page.evaluate(where => { const node = document.querySelector(where); node.dataset.old = '1'; node.focus() }, button)
      until += 1000
      await page.waitForFunction(where => { const node = document.querySelector(where); return node && !node.dataset.old }, button)
      assert.equal(await page.evaluate(where => document.activeElement === document.querySelector(where), button), true, `${language}: ${place} keeps the focus`)
    }
  })
})

test('a request that comes while the page is behind or hidden gives a notice, and none while the person looks at it (#1014)', { timeout: 180_000 }, async () => {
  await browserFixture('approval-notice', async ({ page, progress, startServer }) => {
    writeProgress(progress, '# Progress\n')
    await page.addInitScript(() => {
      window.notices = []
      window.Notification = class {
        static permission = 'default'
        static async requestPermission() { this.permission = 'granted'; return 'granted' }
        constructor(title, { body }) { window.notices.push(`${title}: ${body}`) }
        close() {}
      }
    })
    const url = await startServer({ language: 'en' })
    const board = new BoardPage(page)
    await board.open(url)
    const noticesAfter = async command => {
      await askBoard(url, command)
      await page.locator('.approval-command', { hasText: command }).waitFor({ state: 'attached' })
      return page.evaluate(() => window.notices.length)
    }
    await page.locator('[data-settings-toggle]:visible').first().click()
    await page.locator('#settings-notify').click()
    await page.locator('#settings-notify[aria-checked="true"]').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await noticesAfter('npm run looked-at'), 0)
    await page.evaluate(() => { document.hasFocus = () => false })
    assert.equal(await noticesAfter('npm run behind'), 1)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    assert.equal(await noticesAfter('npm run hidden'), 2)
    // No page is paired here, so the AI asks in its own window, and the notice says where to answer.
    assert.deepEqual([...new Set(await page.evaluate(() => window.notices))], ['Waits for your approval: Claude Code\nAsked in its window: answer it there.'])
  })
})
