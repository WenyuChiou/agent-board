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

// The room inside the card's padding, and how much of it the card's text has.
const widths = () => {
  const card = document.querySelector('.approvals .card')
  const style = getComputedStyle(card)
  return {
    room: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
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
    const approvals = page.locator('.approvals[data-sec="others"]')
    await approvals.locator('.approval-detail summary').click()
    await approvals.locator('.approval-command').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.approvals[data-sec="needs"] .card').count(), 0)

    for (const width of [1440, 1024, 800, 375, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const found = await page.evaluate(widths)
      assert.ok(found.room > 200, `${width}px: ${JSON.stringify(found)}`)
      assert.ok(Math.abs(found.body - found.room) <= 1, `${width}px: the card's text is narrower than the card: ${JSON.stringify(found)}`)
      assert.ok(Math.abs(found.command - found.room) <= 1, `${width}px: the command is narrower than the card: ${JSON.stringify(found)}`)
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
