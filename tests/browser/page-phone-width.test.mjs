import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { boardClient } from '../../scripts/message-client.mjs'
import { BoardPage } from './board-page.mjs'
import { browserFixture, writeProgress } from './fixture.mjs'

const block = (index, agent) => `## Synthetic phone project ${index}
<!-- auto session=${String(47710000 + index)} agent=${agent} state=waiting updated=${new Date().toISOString()} -->
### Synthetic phone task ${index} with a title long enough that it has to be cut to the width of the screen
- [?] Choose synthetic option ${index} A or B?
- [ ] Keep the page tall enough to scroll
<!-- /auto session=${String(47710000 + index)} -->
`

// Everything outside a box that scrolls on purpose (the icon row) has to end inside the screen.
const pastTheEdge = () => {
  const edge = document.documentElement.clientWidth
  const scrolls = node => { for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) if (/(auto|scroll)/.test(getComputedStyle(up).overflowX) && up.scrollWidth > up.clientWidth) return true; return false }
  const out = []
  for (const node of document.querySelectorAll('body *')) {
    const box = node.getBoundingClientRect()
    if (!box.width || !box.height || getComputedStyle(node).visibility === 'hidden') continue
    if (box.right > edge + 1 && !scrolls(node) && !node.closest('svg')) out.push(`${node.tagName.toLowerCase()}${node.className && typeof node.className === 'string' ? '.' + node.className.split(' ')[0] : ''} ${Math.round(box.right)}>${edge}`)
  }
  return { page: document.documentElement.scrollWidth - edge, out: out.slice(0, 8) }
}

test('at phone widths nothing on the page runs past its edge', { timeout: 180_000 }, async () => {
  await browserFixture('page-phone-width', async ({ page, progress, startServer }) => {
    const agents = ['claude', 'codex', 'cursor', 'gemini', 'grok', 'muse', 'hermes', 'opencode', 'antigravity', 'deepseek']
    writeProgress(progress, agents.map((agent, index) => block(index, agent)).join('\n'))
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 375, height: 700 })
    await board.open(await startServer())
    await page.locator('#search').waitFor({ state: 'visible' })

    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme })
      for (const width of [320, 375, 414]) {
        await page.setViewportSize({ width, height: 700 })
        await page.waitForFunction(count => document.querySelectorAll('li.row, article.card').length >= count, 1)
        for (const where of ['top', 'bottom']) {
          await page.evaluate(place => scrollTo(0, place === 'top' ? 0 : document.documentElement.scrollHeight), where)
          const found = await page.evaluate(pastTheEdge)
          assert.equal(found.page <= 0, true, `${scheme} ${width}px ${where}: the page scrolls sideways by ${found.page}px`)
          assert.deepEqual(found.out, [], `${scheme} ${width}px ${where}: boxes end past the screen edge`)
        }
      }
    }
  })
})

// An open block cuts 4px outside its edge for the focus ring; a long line inside it must not push it wider than its card.
test('an open question and an open row with a long line keep to the width of the page', { timeout: 120_000 }, async () => {
  await browserFixture('open-long-line', async ({ page, progress, startServer }) => {
    const path = `C:/synthetic/${'a-very-long-folder-name/'.repeat(8)}report.txt`
    const note = `kept in ${path} and read again by the next run, which writes its own report beside it`
    const long = (id, project, title, state, steps) => `## ${project}\n<!-- auto session=${id} agent=codex state=${state} updated=${new Date().toISOString()} -->\n### ${title}\n- [x] Read the log — ${note}\n${steps}\n- [ ] Write it down — ${note}\n<!-- /auto session=${id} -->\n`
    writeProgress(progress, [
      long('47710301', 'Synthetic asking work', 'Pick the folder', 'waiting', `- [?] Which folder is the right one for ${path}?\n<!-- options=["The first one","${path}"] -->`),
      long('47710302', 'Synthetic running work', 'Copy the report', 'working', `- [~] Copy ${path} — ${note}`),
    ].join('\n'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 375, height: 800 })
    await board.open(await startServer())
    for (const width of [375, 1000]) {
      for (const what of ['question', 'row']) {
        await page.setViewportSize({ width, height: 800 })
        await page.reload()
        const opened = what === 'question' ? await board.openQuestion('Which folder is the right one') : await board.openTask('Copy the report')
        await opened.waitFor()
        const found = await page.evaluate(pastTheEdge)
        assert.equal(found.page <= 0, true, `${width}px, open ${what}: the page scrolls sideways by ${found.page}px`)
        assert.deepEqual(found.out, [], `${width}px, open ${what}: boxes end past the screen edge`)
      }
    }
  })
})

test('pressing a waiting question opens its sheet with its answers', { timeout: 120_000 }, async () => {
  await browserFixture('phone-question-sheet', async ({ page, progress, startServer }) => {
    writeProgress(progress, [
      '## Synthetic phone review',
      `<!-- auto session=47710101 agent=codex state=waiting updated=${new Date().toISOString()} -->`,
      '### Choose the launch window',
      '- [?] Which window works?',
      '<!-- options=["Morning","Afternoon","Evening"] -->',
      '<!-- /auto session=47710101 -->',
    ].join('\n'))
    await page.setViewportSize({ width: 375, height: 812 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    const question = board.question('Which window works?').getByRole('button', { name: 'Which window works?', exact: true })
    await question.click()

    const sheet = page.getByRole('dialog', { name: 'Which window works?' })
    await sheet.waitFor({ state: 'visible' })
    const bounds = await sheet.boundingBox()
    assert.equal(await sheet.evaluate(node => getComputedStyle(node).position), 'fixed')
    assert.ok(bounds.y > 0 && Math.abs(bounds.y + bounds.height - 812) <= 1, JSON.stringify(bounds))
    for (const name of ['Morning', 'Afternoon', 'Evening']) {
      const answer = sheet.getByRole('button', { name, exact: true })
      await answer.waitFor({ state: 'visible' })
      const target = await answer.boundingBox()
      assert.ok(target.height >= 44, `${name}: ${target.height}px`)
    }
  })
})

test('with an agent active on both CLI and App, each search word finds its own work, and narrow windows keep finished work folded', { timeout: 180_000 }, async () => {
  await browserFixture('page-multi-surface', async ({ page, progress, root, startServer }) => {
    const cliSession = '88888888-8888-4888-8888-888888888881'
    const appSession = '88888888-8888-4888-8888-888888888882'
    const cliOwner = createHash('sha256').update('codex:' + cliSession).digest('hex')
    const appOwner = createHash('sha256').update('codex:' + appSession).digest('hex')
    const dir = root.replaceAll('\\', '/')
    writeProgress(progress, [
      '## Synthetic CLI project',
      `<!-- auto session=${cliOwner.slice(0, 8)} agent=codex owner=${cliOwner} state=waiting updated=${new Date().toISOString()} resume=${cliSession} dir=${dir} -->`,
      '### Synthetic CLI branch',
      '- [?] Ship CLI patch?',
      `<!-- /auto session=${cliOwner.slice(0, 8)} -->`,
      '',
      '## Synthetic App project',
      `<!-- auto session=${appOwner.slice(0, 8)} agent=codex owner=${appOwner} state=working updated=${new Date().toISOString()} resume=${appSession} dir=${dir} -->`,
      '### Synthetic App build',
      '- [~] Running desktop check',
      `<!-- /auto session=${appOwner.slice(0, 8)} -->`,
      '',
      '## Synthetic Done project',
      `<!-- auto session=dd440011 agent=claude state=done updated=${new Date(Date.now() - 2 * 60_000).toISOString()} -->`,
      '### Freshly finished AI run',
      '- [x] Verified deploy',
      '<!-- /auto session=dd440011 -->',
      '',
    ].join('\n'))
    const url = await startServer({ messages: true })
    const attach = (session, surface, turn) => boardClient(url).attach({
      agent: 'codex', session, turn, surface,
      verify: async () => true, canReceive: () => true,
      deliver: async msg => 'ACK ' + (msg.nonce || msg.id),
      onError: () => {},
    })
    const cliRecv = await attach(cliSession, 'Codex CLI', 'cli-turn')
    const appRecv = await attach(appSession, 'Codex desktop app', 'app-turn')
    try {
      const board = new BoardPage(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await board.open(url)
      const search = page.locator('#search')
      await search.fill('app')
      await board.question('Ship CLI patch?').waitFor({ state: 'hidden' })
      await board.task('Synthetic App build').waitFor({ state: 'visible' })
      await search.fill('cli')
      await board.question('Ship CLI patch?').waitFor({ state: 'visible' })
      await board.task('Synthetic App build').waitFor({ state: 'hidden' })
      await search.fill('')

      await page.setViewportSize({ width: 375, height: 700 })
      const overflow = await page.evaluate(pastTheEdge)
      assert.equal(overflow.page <= 0, true, JSON.stringify(overflow))
      assert.deepEqual(overflow.out, [])

      // Right-1/4 cockpit widths (480px and 560px): bulk archive hides on the narrow window and finished work stays folded.
      await page.setViewportSize({ width: 480, height: 900 })
      assert.equal(await page.locator('#tidy-bulk').isVisible(), false, '480px HUD hides #tidy-bulk')
      await page.locator('[data-sec="done"] .shelf').waitFor({ state: 'visible' })
      assert.equal(await page.locator('[data-sec="done"] .shelf.open').count(), 0, '480px HUD keeps Done collapsed on initial load to preserve Working rows')
      await page.locator('[data-sec="done"] .shelf-head').click()
      await page.locator('[data-sec="done"] .shelf.open').waitFor({ state: 'visible' })
      const hud480 = await page.evaluate(pastTheEdge)
      assert.equal(hud480.page <= 0, true, JSON.stringify(hud480))
      assert.deepEqual(hud480.out, [])

      await page.setViewportSize({ width: 560, height: 900 })
      assert.equal(await page.locator('#tidy-bulk').isVisible(), false, '560px HUD hides #tidy-bulk in All')
      const hud560 = await page.evaluate(pastTheEdge)
      assert.equal(hud560.page <= 0, true, JSON.stringify(hud560))
      assert.deepEqual(hud560.out, [])
    } finally {
      await Promise.all([cliRecv.close(), appRecv.close()])
    }
  })
})

test('a count at the top of a phone page brings its part into sight below the top bar (#2722)', { timeout: 120_000 }, async () => {
  await browserFixture('count-below-bar', async ({ page, progress, startServer }) => {
    const working = index => block(index, index % 2 ? 'claude' : 'codex').replace('state=waiting', 'state=working').replace('- [?] Choose', '- [~] Read')
    writeProgress(progress, [...Array.from({ length: 4 }, (_, index) => block(index, 'claude')), ...Array.from({ length: 14 }, (_, index) => working(index + 4))].join('\n'))
    const board = new BoardPage(page)
    await page.setViewportSize({ width: 375, height: 700 })
    await board.open(await startServer())
    await page.locator('#jump-run').press('Enter')
    const heading = page.locator('#board [data-sec="working"] .sec-head')
    await page.waitForFunction(() => document.querySelector('#board [data-sec="working"] .sec-head').getBoundingClientRect().top < 120)
    const [bar, top] = [await page.locator('#head').boundingBox(), await heading.boundingBox()]
    assert.equal(bar.y, 0, 'the top bar stays at the top')
    assert.ok(top.y >= bar.height, `heading at ${top.y}, under a bar that ends at ${bar.height}`)
    // The keyboard goes on from the part the count brought in, so nothing scrolls back up.
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest('[data-sec="working"]'))), true, 'the next Tab is in the running part')
    assert.ok((await heading.boundingBox()).y < 120, 'the part stays in sight')
  })
})
