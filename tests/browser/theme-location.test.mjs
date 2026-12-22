import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { browserFixture, writeProgress } from './fixture.mjs'

const guideLocations = [
  ['docs/GUIDE.md', ['next to **Close the board**', 'bottom of the expanded sidebar', 'below the tasks on a narrow screen or when the sidebar is collapsed']],
  ['docs/GUIDE.zh-TW.md', ['**關閉看板**旁邊', '展開的側欄底部', '窄螢幕或側欄收起時，則在工作清單下方']],
  ['docs/GUIDE.zh-CN.md', ['**关闭看板**旁边', '展开的侧栏底部', '窄屏幕或侧栏收起时，则在任务列表下方']],
]

test('at 375 px Settings is beside Close the board, traps focus, and fits every language without sideways scrolling', { timeout: 60_000 }, async () => {
  for (const [file, locations] of guideLocations) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    for (const location of locations) assert.ok(text.includes(location), `${file}: missing theme location ${location}`)
  }

  await browserFixture('theme-location', async ({ page, progress, startServer, evidence }) => {
    writeProgress(progress, '## Synthetic project\n### Synthetic task\n- [ ] Check Settings\n')
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 375, height: 700 })
    await board.open(await startServer({ language: null }))
    const footer = page.locator('main > #pfoot')
    const toggle = footer.locator('[data-settings-toggle]')
    assert.equal(await toggle.count(), 1)
    assert.equal(await footer.getByRole('button', { name: 'Close the board', exact: true }).count(), 1)
    const belowTasks = await footer.evaluate(element => element.getBoundingClientRect().top >= document.getElementById('board').getBoundingClientRect().bottom)
    assert.equal(belowTasks, true, 'the phone footer follows the tasks')
    await toggle.scrollIntoViewIfNeeded()
    assert.equal(await toggle.isVisible(), true)
    assert.equal((await toggle.boundingBox()).height >= 48, true)
    assert.equal(await page.locator('[data-theme-toggle]').count(), 0)
    await toggle.click()
    const panel = page.getByRole('dialog', { name: 'Settings', exact: true })
    await panel.waitFor({ state: 'visible' })
    // The agent rows arrive a moment after the panel opens. Check the trap once they are in it, so
    // the last control is the last row's button and not one the list then grows past.
    await page.waitForFunction(() => document.querySelector('#settings-agent-list li') !== null || document.getElementById('settings-result').textContent !== '')
    await page.getByRole('button', { name: 'Close settings', exact: true }).focus()
    await page.keyboard.press('Shift+Tab')
    assert.equal(await panel.evaluate(element => element.contains(document.activeElement)), true)
    await page.keyboard.press('Tab')
    assert.equal(await page.getByRole('button', { name: 'Close settings', exact: true }).evaluate(element => element === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await toggle.evaluate(element => element === document.activeElement), true)
    for (const theme of ['dark', 'light']) {
      await board.chooseTheme(theme)
      assert.equal(await toggle.getAttribute('data-now'), theme)
    }

    for (const [lang, name] of [['zh-TW', '設定'], ['zh-CN', '设置'], ['en', 'Settings']]) {
      await toggle.click()
      await page.locator('#settings-lang').selectOption(lang)
      await page.getByRole('dialog', { name, exact: true }).waitFor({ state: 'visible' })
      await page.getByRole('heading', { name, exact: true }).waitFor({ state: 'visible' })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      assert.equal(await page.locator('#settings').evaluate(element => element.scrollWidth <= element.clientWidth), true)
      // Only controls on screen count: the agent confirm's Yes and Cancel stay hidden until a row's
      // button is pressed, and a hidden control has no box to measure.
      const shortTargets = await page.locator('#settings button, #settings select').evaluateAll(elements => elements.filter(element => element.getClientRects().length > 0 && element.getBoundingClientRect().height < 48).map(element => element.id || element.getAttribute('aria-label') || element.textContent.trim()))
      assert.deepEqual(shortTargets, [])
      await page.screenshot({ path: join(evidence, `settings-${lang}-375.png`), fullPage: true })
      await page.keyboard.press('Escape')
    }

    await page.setViewportSize({ width: 960, height: 700 })
    await page.locator('#side-foot > #pfoot [data-settings-toggle]').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
    await toggle.waitFor({ state: 'visible' })
    assert.equal(await footer.count(), 1, 'collapsing the sidebar returns its footer below the tasks')
  }, { hasTouch: true })
})

test('a press of Space turns each switch in Settings, shows it, and leaves the focus on it (#2683)', { timeout: 120_000 }, async () => {
  await browserFixture('settings-switches', async ({ page, progress, startServer, evidence }) => {
    writeProgress(progress, '## Synthetic project\n### Synthetic task\n- [ ] Check the switches\n')
    // A headless browser refuses notifications whatever it is told, so this page gets one that is allowed.
    await page.addInitScript(() => { window.Notification = class { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted') } } })
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await board.open(await startServer({ language: null }))
    // A page opened by a test may not switch these two on the real board, so they are answered here, after a moment: a button
    // disabled for that long loses the focus. The board is not read again meanwhile, since it would say what it still has.
    await page.route(/\/api\/(?:approvals|version-check)\/switch/, async route => {
      await page.route(/\/api\/board/, () => {})
      await new Promise(resolve => setTimeout(resolve, 300))
      await route.fulfill({ json: { isOff: !route.request().postDataJSON().enabled } })
    })
    await page.locator('[data-settings-toggle]:visible').first().click()
    const panel = page.getByRole('dialog', { name: 'Settings', exact: true })
    await panel.waitFor({ state: 'visible' })
    assert.equal(await panel.locator('section').first().getAttribute('id'), 'settings-agents')
    for (const name of ['Notifications', 'Approvals on the board', 'Check for new versions']) {
      const toggle = panel.getByRole('switch', { name, exact: true })
      const shown = async () => ({ word: (await toggle.textContent()).trim(), track: await toggle.evaluate(element => getComputedStyle(element, '::before').backgroundColor), knob: await toggle.evaluate(element => getComputedStyle(element, '::after').left) })
      const wasOn = await toggle.getAttribute('aria-checked') === 'true'
      const before = await shown()
      assert.equal(before.word, wasOn ? 'On' : 'Off')
      await toggle.focus()
      await page.keyboard.press('Space')
      await panel.getByRole('switch', { name, exact: true, checked: !wasOn }).waitFor()
      const after = await shown()
      assert.equal(after.word, wasOn ? 'Off' : 'On')
      assert.notEqual(after.track, before.track, `${name}: the track changes its colour`)
      assert.notEqual(after.knob, before.knob, `${name}: the knob moves`)
      assert.equal(await toggle.evaluate(element => element === document.activeElement), true, `${name}: the focus stays on the switch`)
      await page.screenshot({ path: join(evidence, `switch-${name.toLowerCase().replaceAll(' ', '-')}.png`) })
    }
    // What the last press did stays in view with the panel scrolled back to the AIs, on a small window and on a phone.
    for (const [width, height] of [[1280, 420], [375, 500]]) {
      await page.setViewportSize({ width, height })
      const seen = await panel.locator('.settings-panel').evaluate(element => {
        element.scrollTop = 0
        const [box, line] = [element, document.getElementById('settings-result')].map(one => one.getBoundingClientRect())
        return { text: document.getElementById('settings-result').textContent.trim(), isLonger: element.scrollHeight > element.clientHeight + 100, isIn: line.height > 0 && line.top >= box.top && line.bottom <= Math.min(box.bottom, innerHeight) + 1 }
      })
      assert.notEqual(seen.text, '')
      assert.deepEqual({ isLonger: seen.isLonger, isIn: seen.isIn }, { isLonger: true, isIn: true }, `${width}px`)
    }
  })
})

test('a page whose session ended or moved closes Settings, so the sentence that says what to do shows (#2705)', { timeout: 120_000 }, async () => {
  await browserFixture('settings-session-lost', async ({ page, progress, startServer }) => {
    const step = count => writeProgress(progress, `## Synthetic project\n### Synthetic task\n- [ ] Check the ended page ${count}\n`)
    step(0)
    const board = new BoardPage(page)
    const url = await startServer({ language: null })
    const panel = page.getByRole('dialog', { name: 'Settings', exact: true })
    const refused = route => route.fulfill({ status: 403, json: {} })
    const endings = [
      ['a press the board refuses', /Run agent-board again for a fresh link/, async () => {
        await page.route(/\/api\/version-check\/switch/, refused)
        await panel.getByRole('switch', { name: 'Check for new versions', exact: true }).click()
      }],
      ['a check for news the board refuses', /Run agent-board again for a fresh link/, async count => {
        await page.route(/\/api\/board/, refused)
        step(count)
      }],
      // The board's own two answers: a newer tab took over (this one then tries to close itself, which a browser may
      // refuse), and the board started again.
      ['a newer tab takes over, and the browser keeps this one', /moved to a newer tab/, async count => {
        await page.evaluate(() => { window.close = () => { document.documentElement.dataset.closing = 'asked' } })
        await page.route(/\/api\/board/, route => route.fulfill({ json: { moved: true, superseded: true } }))
        step(count)
        await page.locator('html[data-closing="asked"]').waitFor({ state: 'attached' })
      }],
      ['the board started again', /moved to a newer tab/, async count => {
        await page.route(/\/api\/board/, route => route.fulfill({ json: { moved: true } }))
        step(count)
      }],
      // Close the board is pressed, and Settings opened before the board answers.
      ['the board was closed', /closed/, async () => {
        let answer
        const held = new Promise(resolve => { answer = resolve })
        await page.route(/\/api\/close/, async route => { await held; await route.fulfill({ json: { ok: true } }) })
        await page.keyboard.press('Escape')
        await page.locator('#close:visible').click()
        await page.locator('[data-settings-toggle]:visible').first().click()
        await panel.waitFor({ state: 'visible' })
        answer()
      }],
    ]
    let count = 0
    for (const [width, height] of [[1280, 800], [375, 700]]) for (const [name, words, end] of endings) {
      count += 1
      await page.setViewportSize({ width, height })
      await board.open(url)
      await page.locator('[data-settings-toggle]:visible').first().click()
      await panel.waitFor({ state: 'visible' })
      await end(count)
      const line = page.locator('main > p').first()
      await line.waitFor({ state: 'visible' })
      assert.match(await line.innerText(), words)
      assert.equal(await panel.isVisible(), false, `${name}, ${width}px`)
      const isOnTop = await line.evaluate(element => {
        const { left, top, height } = element.getBoundingClientRect()
        return element.contains(document.elementFromPoint(left + 4, top + height / 2))
      })
      assert.equal(isOnTop, true, `${name}, ${width}px: nothing covers the sentence`)
      await page.unrouteAll({ behavior: 'ignoreErrors' })
    }
  })
})

test('closing the board on a wide window keeps an answer that was typed and not sent (#2705)', { timeout: 60_000 }, async () => {
  await browserFixture('close-keeps-typed-answer', async ({ page, progress, startServer }) => {
    writeProgress(progress, `## Synthetic project\n<!-- auto session=48490001 agent=claude state=waiting updated=${new Date().toISOString()} -->\n### Synthetic task\n- [?] Retry the synthetic upload?\n  - Yes\n  - No\n<!-- /auto session=48490001 -->\n`)
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await board.open(await startServer({ language: null }))
    const panel = await board.openQuestion('Retry the synthetic upload?')
    await board.question('Retry the synthetic upload?').getByRole('button', { name: 'Write your own', exact: true }).click()
    const typed = panel.getByRole('textbox')
    await typed.fill('Synthetic words, not sent')
    await page.route(/\/api\/close/, route => route.fulfill({ json: { ok: true } }))
    await page.locator('#close:visible').click()
    await page.locator('main > p').filter({ hasText: /closed/ }).waitFor({ state: 'visible' })
    assert.equal(await typed.isVisible(), true)
    assert.equal(await typed.inputValue(), 'Synthetic words, not sent')
  })
})
