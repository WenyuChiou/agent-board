import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { browserFixture, writeProgress } from './fixture.mjs'

const progress = `## Synthetic answer guidance
<!-- auto session=a11ce201 agent=codex state=waiting updated=${new Date().toISOString()} -->
### Synthetic launch choice
- [?] Blue or green?
<!-- /auto session=a11ce201 -->
<!-- auto session=a11ce202 agent=codex state=waiting updated=${new Date().toISOString()} -->
### Independent synthetic choice
- [?] Small or large?
<!-- /auto session=a11ce202 -->
`

test('the page Hidden notice restores only its question at desktop and phone widths', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('hidden-notice-restore', async ({ page, progress: file, startServer }) => {
    writeProgress(file, progress)
    const board = new BoardPage(page)
    await board.open(await startServer())
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 1000 })
      const card = page.locator('article.card').filter({ hasText: 'Blue or green?' })
      const detail = await board.openQuestion('Blue or green?')
      await detail.getByRole('button', { name: 'Already answered, hide', exact: true }).click()
      const notice = page.locator('article.lost > .press-result').filter({ hasText: 'Hidden:' })
      await notice.getByRole('button', { name: 'Show again', exact: true }).waitFor()
      await card.waitFor({ state: 'detached' })
      assert.equal(await board.question('Small or large?').count(), 1, 'another question changed')
      // The ordinary poll must keep the matching restore action in the notice.
      await page.waitForResponse(response => new URL(response.url()).pathname === '/api/board')
      await notice.getByRole('button', { name: 'Show again', exact: true }).focus()
      await page.keyboard.press('Enter')
      await card.waitFor()
      assert.equal(await board.question('Small or large?').count(), 1)
      assert.equal(await notice.count(), 0)
    }
  })
})

test('a sent question keeps its documented hide control visible on a phone', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('sent-hide-guidance', async ({ page, progress: file, startServer }) => {
    writeProgress(file, progress)
    await page.setViewportSize({ width: 375, height: 1000 })
    // Only the send result is synthetic: this tests the page's post-Send controls,
    // not a provider or native receiver. Hide and restore still use the real service.
    await page.route('**/api/board', async route => {
      // The page keeps a board request open (#359): one still waiting when the page replaces it or the test
      // closes the page has nobody left to answer, so its forward ending that way is not a failure.
      let response
      try { response = await route.fetch({ maxRetries: 0 }) } catch (error) {
        if (/disposed|closed|aborted/i.test(String(error?.message ?? error))) return
        throw error
      }
      if (response.status() === 304) { await route.fulfill({ response }).catch(() => undefined); return }
      const body = await response.json()
      for (const ask of body.model?.asks ?? []) {
        ask.send = 'send'
        if (ask.text === 'Blue or green?') ask.answers = ['Blue', 'Green', 'Red', 'Gold']
      }
      // A request the page aborted meanwhile cannot be answered any more.
      await route.fulfill({ response, json: body }).catch(() => undefined)
    })
    const sends = []
    await page.route('**/api/act', async route => {
      if (route.request().postDataJSON().type !== 'send') { await route.continue(); return }
      sends.push(route.request().postDataJSON().text)
      await route.fulfill({ json: { ok: true, note: 'Synthetic send accepted.' } })
    })
    page.on('dialog', dialog => dialog.accept())
    const board = new BoardPage(page)
    await board.open(await startServer())
    const card = page.locator('article.card').filter({ hasText: 'Blue or green?' })
    const send = card.getByRole('button', { name: 'Send', exact: true })
    const choices = card.locator('button.choice')
    assert.deepEqual(await choices.allTextContents(), ['Blue', 'Green', 'Red', 'Gold'])
    assert.equal(await send.textContent(), '↑')
    assert.equal(await send.isDisabled(), true)
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 1000 })
      const lastBox = await choices.last().boundingBox()
      const sendBox = await send.boundingBox()
      assert.ok(sendBox.x >= lastBox.x + lastBox.width - 1 || sendBox.y >= lastBox.y + lastBox.height - 1, `send comes after the last choice at ${width}px`)
    }
    const blue = card.getByRole('button', { name: 'Blue', exact: true })
    await blue.focus()
    await page.keyboard.press('Space')
    assert.equal(await blue.getAttribute('aria-pressed'), 'true')
    assert.equal(await send.isEnabled(), true)
    const sheet = await board.openQuestion('Blue or green?')
    const gold = sheet.getByRole('button', { name: 'Gold', exact: true })
    const sheetBlue = sheet.getByRole('button', { name: 'Blue', exact: true })
    assert.equal(await sheetBlue.getAttribute('aria-pressed'), 'true')
    await gold.focus()
    await page.keyboard.press('Enter')
    assert.equal(await sheetBlue.getAttribute('aria-pressed'), 'false')
    assert.equal(await gold.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(sends, [])
    await sheet.getByRole('button', { name: 'Send', exact: true }).focus()
    await page.keyboard.press('Enter')
    const hide = sheet.locator('.state').getByRole('button', { name: 'Already answered, hide', exact: true })
    await hide.waitFor({ state: 'visible' })
    assert.deepEqual(sends, ['Gold'])
    assert.equal(await hide.evaluate(node => node.closest('.card-fold') !== null), false, 'hide stays outside the card fold')
    await hide.click()
    await page.locator('article.lost > .press-result').filter({ hasText: 'Hidden:' }).getByRole('button', { name: 'Show again', exact: true }).waitFor()
  })
})

// A copied answer went nowhere yet: the person who copied the wrong one picks another, with the mouse or the keyboard alone.
test('a copied answer can be changed: the choices come back with the copied one marked, and own words come back in their box', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('change-copied-answer', async ({ page, progress: file, startServer }) => {
    writeProgress(file, progress)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    const board = new BoardPage(page)
    await board.open(await startServer())
    const copied = () => page.evaluate(() => navigator.clipboard.readText())
    const active = () => page.evaluate(() => [document.activeElement.textContent, document.activeElement.getAttribute('aria-pressed')])
    // A part of the card that is folded away is inert: nobody can press it or reach it with Tab.
    const isFolded = async (control, folded) => page.waitForFunction(([element, expected]) => !!element.closest('[inert]') === expected, [await control.elementHandle(), folded])
    const card = board.question('Blue or green?')
    for (const width of [1440, 1000, 375]) {
      await page.setViewportSize({ width, height: 1000 })
      await page.reload()
      await card.getByRole('button', { name: 'green', exact: true }).waitFor()
      await card.getByRole('button', { name: 'Blue', exact: true }).click()
      await card.getByRole('button', { name: 'Copy choice', exact: true }).click()
      await card.getByText('Copied "Blue"').waitFor()
      assert.equal(await copied(), 'Blue')
      await isFolded(card.getByRole('button', { name: 'green', exact: true }), true)
      const change = card.getByRole('button', { name: 'Change', exact: true })
      await change.focus()
      await page.keyboard.press('Enter')
      await isFolded(card.getByRole('button', { name: 'green', exact: true }), false)
      assert.deepEqual(await active(), ['Blue', 'true'], `${width} px: the keyboard is on the choice that was copied`)
      await isFolded(change, true)
      await card.getByRole('button', { name: 'green', exact: true }).click()
      await card.getByRole('button', { name: 'Copy choice', exact: true }).click()
      await card.getByText('Copied "green"').waitFor()
      assert.equal(await copied(), 'green', `${width} px`)
    }
    // The wide panel beside the list answers the same question. Its choices stay after a copy, so another one is picked right there.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.reload()
    await board.openQuestion('Blue or green?')
    const panel = page.locator('#detail-rail')
    await panel.getByRole('button', { name: 'Blue', exact: true }).click()
    const copyChoice = panel.getByRole('button', { name: 'Copy choice', exact: true })
    await copyChoice.focus()
    await page.keyboard.press('Enter')
    await card.getByText('Copied "Blue"').waitFor()
    assert.deepEqual(await active(), ['Copy choice', null], 'the keyboard stays in the panel')
    await isFolded(panel.getByRole('button', { name: 'Write your own', exact: true }), false)
    await panel.getByRole('button', { name: 'green', exact: true }).focus()
    await page.keyboard.press('Enter')
    await copyChoice.focus()
    await page.keyboard.press('Enter')
    await card.getByText('Copied "green"').waitFor()
    assert.equal(await copied(), 'green', 'picked again in the panel')
    await page.setViewportSize({ width: 1000, height: 1000 })
    await page.reload()
    const own = await board.openQuestion('Small or large?')
    await own.getByRole('button', { name: 'Write your own', exact: true }).click()
    const box = own.getByRole('textbox')
    await box.fill('Medium, please')
    await own.getByRole('button', { name: 'Copy answer', exact: true }).click()
    await own.getByText('Copied "Medium, please"').waitFor()
    await own.getByRole('button', { name: 'Change', exact: true }).click()
    await page.waitForFunction(() => document.activeElement.tagName === 'TEXTAREA')
    assert.equal(await box.inputValue(), 'Medium, please', 'the words are in their box again')
    // Own words that read the same as one of the choices are still the person's own: their box comes back, not the choices.
    await box.fill('large')
    await own.getByRole('button', { name: 'Copy answer', exact: true }).click()
    await own.getByText('Copied "large"').waitFor()
    await own.getByRole('button', { name: 'Change', exact: true }).click()
    await page.waitForFunction(() => document.activeElement.tagName === 'TEXTAREA')
    assert.equal(await box.inputValue(), 'large')
  })
})

// The page loads again when the person presses F5, and by itself when the language changes in Settings.
test('an answer half typed is in its open box after a reload and after a language change, at every width (#2782)', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('half-typed-reload', async ({ page, progress: file, startServer }) => {
    writeProgress(file, `${progress}<!-- auto session=a11ce203 agent=codex state=working updated=${new Date().toISOString()} -->
### Synthetic running task
- [~] Read the synthetic code
<!-- /auto session=a11ce203 -->
`)
    const board = new BoardPage(page)
    await board.open(await startServer({ language: null }))
    // The words of every box a person can see and type in: a part that is folded away is inert.
    const shown = () => page.locator('textarea').evaluateAll(boxes => boxes.filter(box => box.getClientRects().length > 0 && !box.closest('[inert]')).map(box => box.value).filter(Boolean))
    const left = () => page.evaluate(() => sessionStorage.getItem('agent-board.left'))
    for (const width of [1440, 1000, 375]) {
      await page.setViewportSize({ width, height: 1000 })
      const card = await board.openQuestion('Blue or green?')
      await card.getByRole('button', { name: 'Write your own', exact: true }).click()
      await card.getByRole('textbox').fill(`Teal at ${width}`)
      await page.reload()
      await page.locator('#board > *').first().waitFor()
      await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(box => box.value && !box.closest('[inert]')))
      assert.deepEqual(await shown(), [`Teal at ${width}`])
      assert.equal(await left(), null, 'the tab holds nothing while the page is in sight')
      // Emptied by the person, the box stays empty after the next reload.
      await page.locator('textarea').evaluateAll(boxes => boxes.filter(box => box.value).forEach(box => { box.value = ''; box.dispatchEvent(new Event('input')) }))
      await page.reload()
      await page.locator('#board > *').first().waitFor()
      assert.deepEqual(await shown(), [])
    }
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 1000 })
      const row = await board.openTask('Synthetic running task')
      await row.getByRole('textbox').fill(`Also at ${width}`)
      await page.reload()
      await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(box => box.value && !box.closest('[inert]')))
      assert.deepEqual(await shown(), [`Also at ${width}`], 'the row is open as it was left')
      await page.locator('textarea').evaluateAll(boxes => boxes.filter(box => box.value).forEach(box => { box.value = ''; box.dispatchEvent(new Event('input')) }))
      await page.reload()
      await page.locator('#board > *').first().waitFor()
    }
    await page.setViewportSize({ width: 1000, height: 1000 })
    const card = await board.openQuestion('Small or large?')
    await card.getByRole('button', { name: 'Write your own', exact: true }).click()
    await card.getByRole('textbox').fill('Medium, please')
    await page.locator('[data-settings-toggle]:visible').first().click()
    await page.locator('#settings-lang').selectOption('zh-TW')
    await page.getByRole('dialog', { name: '設定', exact: true }).waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    assert.deepEqual(await shown(), ['Medium, please'])
  })
})
