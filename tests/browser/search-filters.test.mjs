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

    const search = page.locator('#search')
    await search.waitFor({ state: 'visible' })
    await page.keyboard.press('/')
    assert.equal(await search.evaluate(node => document.activeElement === node), true, '/ focuses the search box')

    await search.fill('weather')
    await cardShown(board, 'Use ECMWF or GFS grid?')
    await cardHidden(board, 'Round totals per line or invoice?')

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

test("a search for an AI's name hides the other AIs' cards", { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('ai-name-search', async ({ page, progress, startServer }) => {
    writeProgress(progress, [
      block('s1848011', 'codex', 'waiting', 'alpha-repo', 'Ship the first build', ['- [?] Deploy the first artifacts?']),
      block('s1848012', 'claude', 'waiting', 'beta-repo', 'Check the second change', ['- [?] Approve the second diff?']),
      block('s1848013', 'antigravity', 'waiting', 'gamma-repo', 'Review the third run', ['- [?] Merge the third fix?']),
    ].join('\n\n'))
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    for (const q of ['Deploy the first artifacts?', 'Approve the second diff?', 'Merge the third fix?']) {
      await board.question(q).waitFor({ state: 'visible' })
    }

    const search = page.locator('#search')
    await search.fill('codex')
    await cardShown(board, 'Deploy the first artifacts?')
    await cardHidden(board, 'Approve the second diff?')
    await cardHidden(board, 'Merge the third fix?')

    await search.fill('')
    await cardShown(board, 'Approve the second diff?')
    await cardShown(board, 'Merge the third fix?')
  })
})

// #2734: an answer typed and not sent stays with its card while a search keeps the card off the page.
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
      const search = fixture.page.locator('#search')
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
