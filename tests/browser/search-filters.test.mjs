import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { browserFixture, replaceProgress, writeProgress } from './fixture.mjs'

const block = (session, agent, state, project, title, steps) => `## ${project}
<!-- auto session=${session} agent=${agent} state=${state} updated=${new Date().toISOString()} -->
### ${title}
${steps.join('\n')}
<!-- /auto session=${session} -->`

const cardHidden = (board, questionText) => board.question(questionText).waitFor({ state: 'hidden' })
const cardShown = (board, questionText) => board.question(questionText).waitFor({ state: 'visible' })

test('one word finds a card by project name', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('search-by-project', async ({ page, progress, startServer }) => {
    writeProgress(progress, [
      block('s1848001', 'codex', 'waiting', 'weather-model', 'Forecast calibration', ['- [x] Download station normals', '- [?] Use ECMWF or GFS grid?']),
      block('s1848002', 'claude', 'waiting', 'billing-api', 'Invoice tax audit', ['- [x] Verify VAT rounding rules', '- [?] Round totals per line or invoice?']),
      block('s1848003', 'gemini', 'working', 'search-index', 'Rebuild stemming cache', ['- [~] Tokenize UTF-8 phrases']),
    ].join('\n\n'))
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.question('Use ECMWF or GFS grid?').waitFor({ state: 'visible' })
    await board.question('Round totals per line or invoice?').waitFor({ state: 'visible' })

    const search = page.locator('#side-search')
    await search.waitFor({ state: 'visible' })
    await page.keyboard.press('/')
    assert.equal(await search.evaluate(node => document.activeElement === node), true, '/ focuses the sidebar search box')

    await search.fill('weather')
    await cardShown(board, 'Use ECMWF or GFS grid?')
    await cardHidden(board, 'Round totals per line or invoice?')
    await page.locator('#filter-clear').waitFor({ state: 'visible' })

    await page.locator('#view-all').click()
    assert.equal(await search.inputValue(), 'weather', 'All keeps the existing search')
    await cardShown(board, 'Use ECMWF or GFS grid?')
    await search.fill('UTF-8 phrases')
    await cardHidden(board, 'Use ECMWF or GFS grid?')
    await cardHidden(board, 'Round totals per line or invoice?')
    await board.task('Rebuild stemming cache').waitFor({ state: 'visible' })

    await search.fill('Invoice tax audit')
    await cardShown(board, 'Round totals per line or invoice?')
    await cardHidden(board, 'Use ECMWF or GFS grid?')

    await search.press('Escape')
    assert.equal(await search.inputValue(), '', 'Esc clears the search query')
    await cardShown(board, 'Use ECMWF or GFS grid?')
    await cardShown(board, 'Round totals per line or invoice?')
  })
})

test("the AI chip set to Codex hides the other AIs' cards", { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('ai-chip-filter', async ({ page, progress, startServer }) => {
    writeProgress(progress, [
      block('s1848011', 'codex', 'waiting', 'alpha-cli', 'Ship Codex build', ['- [?] Deploy Codex artifacts?']),
      block('s1848012', 'claude', 'waiting', 'beta-repo', 'Check Claude PR', ['- [?] Approve Claude diff?']),
      block('s1848013', 'antigravity', 'waiting', 'gamma-app', 'Review Antigravity run', ['- [?] Merge Antigravity fix?']),
    ].join('\n\n'))
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    for (const q of ['Deploy Codex artifacts?', 'Approve Claude diff?', 'Merge Antigravity fix?']) {
      await board.question(q).waitFor({ state: 'visible' })
    }

    const aiChip = page.locator('#filter-bar [data-filter-kind="agent"] button.f-chip')
    await aiChip.click()
    const aiMenu = page.locator('#filter-bar [data-filter-kind="agent"] .f-menu')
    await aiMenu.waitFor({ state: 'visible' })
    const codexOpt = aiMenu.getByRole('menuitemcheckbox', { name: /Codex/ })
    await codexOpt.click()

    await cardShown(board, 'Deploy Codex artifacts?')
    await cardHidden(board, 'Approve Claude diff?')
    await cardHidden(board, 'Merge Antigravity fix?')
    assert.equal(await page.locator('#side-agents [data-agent="codex"]').getAttribute('aria-pressed'), 'true')
    await page.locator('#filter-clear').waitFor({ state: 'visible' })

    await aiMenu.getByRole('menuitemcheckbox', { name: /Claude/ }).click()
    await cardShown(board, 'Deploy Codex artifacts?')
    await cardShown(board, 'Approve Claude diff?')
    await cardHidden(board, 'Merge Antigravity fix?')

    const interfaceChip = page.locator('#filter-bar [data-filter-kind="interface"] button.f-chip')
    await interfaceChip.click()
    const ifaceMenu = page.locator('#filter-bar [data-filter-kind="interface"] .f-menu')
    await ifaceMenu.waitFor({ state: 'visible' })
    await ifaceMenu.getByRole('menuitemcheckbox', { name: /CLI/ }).waitFor()
    await ifaceMenu.getByRole('menuitemcheckbox', { name: /App/ }).waitFor()

    await page.locator('#filter-clear').click()
    await cardShown(board, 'Deploy Codex artifacts?')
    await cardShown(board, 'Approve Claude diff?')
    await cardShown(board, 'Merge Antigravity fix?')
    await page.locator('#filter-clear').waitFor({ state: 'hidden' })

    // Narrow drawer: Tab moves forward and backward across Close, search and Needs you without trapping.
    await page.setViewportSize({ width: 400, height: 800 })
    await page.locator('#drawer-btn').click()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'drawer-close')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'side-search')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'view-needs')
    await page.keyboard.press('Shift+Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'side-search')
    await page.keyboard.press('Shift+Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'drawer-close')
  })
})

test('done-only project selection persists and stays uncheckable when zero-count with another AI', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('done-project-filter', async ({ page, progress, startServer }) => {
    writeProgress(progress, [
      block('s1848021', 'codex', 'done', 'done-only-repo', 'Completed migration', ['- [x] Finish schema update']),
      block('s1848022', 'claude', 'waiting', 'active-repo', 'Pending review', ['- [?] Merge PR now?']),
    ].join('\n\n'))
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await page.locator('#view-all').click()
    await cardShown(board, 'Merge PR now?')

    const projectChip = page.locator('#filter-bar [data-filter-kind="project"] button.f-chip')
    const projectMenu = page.locator('#filter-bar [data-filter-kind="project"] .f-menu')
    await projectChip.click()
    const doneOpt = projectMenu.getByRole('menuitemcheckbox', { name: /done-only-repo/ })
    await doneOpt.click()
    assert.equal(await doneOpt.getAttribute('aria-checked'), 'true')
    assert.equal(await projectChip.getAttribute('data-active'), '1')
    await cardHidden(board, 'Merge PR now?')
    await page.locator('[data-sec="done"] .shelf-head').click()
    await board.task('Completed migration').waitFor({ state: 'visible' })

    await page.locator('#filter-bar [data-filter-kind="agent"] button.f-chip').click()
    await page.locator('#filter-bar [data-filter-kind="agent"] .f-menu').getByRole('menuitemcheckbox', { name: /Claude/ }).click()
    await projectChip.click()
    await doneOpt.waitFor({ state: 'visible' })
    assert.equal(await doneOpt.getAttribute('aria-checked'), 'true')
    assert.equal(await doneOpt.locator('.f-opt-n').textContent(), '0')
    await board.task('Completed migration').waitFor({ state: 'hidden' })
    await cardHidden(board, 'Merge PR now?')
    await doneOpt.click()
    assert.equal(await projectChip.getAttribute('data-active'), '0')
    await cardShown(board, 'Merge PR now?')
  })
})

// #2734: an answer typed and not sent stays with its card while a search or a filter keeps the card off the page.
const TYPED = 'Use GFS, not sent yet'
const waitingBoard = more => [
  block('s2734001', 'codex', 'waiting', 'weather-model', 'Forecast calibration', ['- [?] Use ECMWF or GFS grid?', '  - ECMWF', '  - GFS']),
  block('s2734002', 'claude', 'waiting', 'billing-api', 'Invoice tax audit', ['- [?] Round totals per line or invoice?']),
  ...more,
].join('\n\n')

const typeAndHide = async ({ page, progress, startServer }, width, hide) => {
  writeProgress(progress, waitingBoard([]))
  await page.setViewportSize({ width, height: 900 })
  const board = new BoardPage(page)
  await board.open(await startServer({ language: null }))
  const panel = await board.openQuestion('Use ECMWF or GFS grid?')
  await panel.getByRole('button', { name: 'Write your own', exact: true }).click()
  await panel.getByRole('textbox').fill(TYPED)
  await hide()
  await cardHidden(board, 'Use ECMWF or GFS grid?')
  // A report draws the board again while the card is off the page: its new question shows once that has happened.
  replaceProgress(progress, waitingBoard([
    block('s2734003', 'claude', 'waiting', 'billing-api', 'Invoice export', ['- [?] Export as CSV or JSON?']),
  ]))
  await cardShown(board, 'Export as CSV or JSON?')
  return board
}
const typedAnswer = async board => (await board.openQuestion('Use ECMWF or GFS grid?')).getByRole('textbox').inputValue()

for (const width of [1000, 1440]) {
  test(`an answer typed and not sent is still in its box after a search hid the card and a report came in, at ${width} px (#2734)`, { concurrency: false, timeout: 120_000 }, async () => {
    await browserFixture(`search-keeps-typed-${width}`, async fixture => {
      const search = fixture.page.locator('#side-search')
      const board = await typeAndHide(fixture, width, () => search.fill('billing-api'))
      await search.press('Escape')
      await cardShown(board, 'Use ECMWF or GFS grid?')
      assert.equal(await typedAnswer(board), TYPED)
      // The next draw keeps them as well.
      replaceProgress(fixture.progress, waitingBoard([
        block('s2734004', 'claude', 'waiting', 'billing-api', 'Invoice layout', ['- [?] Portrait or landscape?']),
      ]))
      await cardShown(board, 'Portrait or landscape?')
      assert.equal(await typedAnswer(board), TYPED, 'after one more report')
    })
  })
}

test('an answer typed and not sent is still in its box after the AI filter hid the card and a report came in (#2734)', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('ai-filter-keeps-typed', async fixture => {
    const { page } = fixture
    const board = await typeAndHide(fixture, 1280, async () => {
      await page.locator('#filter-bar [data-filter-kind="agent"] button.f-chip').click()
      await page.locator('#filter-bar [data-filter-kind="agent"] .f-menu').getByRole('menuitemcheckbox', { name: /Claude/ }).click()
    })
    await page.locator('#filter-clear').click()
    await cardShown(board, 'Use ECMWF or GFS grid?')
    assert.equal(await typedAnswer(board), TYPED)
  })
})
