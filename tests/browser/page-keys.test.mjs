import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { boardClient } from '../../scripts/message-client.mjs'
import { BoardPage } from './board-page.mjs'
import { browserFixture, writeProgress } from './fixture.mjs'

const block = (id, title, question, { age = 0, binding = '' } = {}) => `## Synthetic keyboard review
<!-- auto session=${id} agent=codex state=waiting updated=${new Date(Date.now() - age).toISOString()}${binding} -->
### ${title}
- [?] ${question}
<!-- options=["Morning","Evening"] -->
<!-- /auto session=${id} -->`

const questionButton = (board, text) => board.question(text).getByRole('button', { name: text, exact: true })
const focused = locator => locator.evaluate(node => node === document.activeElement)

test('/ j k Enter Esc work', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('page-key-shortcuts', async ({ page, progress, startServer }) => {
    const first = 'When should we run the first check?'
    const second = 'When should we run the second check?'
    writeProgress(progress, [
      block('47710201', 'First check', first),
      block('47710202', 'Second check', second, { age: 60_000 }),
    ].join('\n\n'))
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    const firstItem = questionButton(board, first)
    const secondItem = questionButton(board, second)
    await firstItem.waitFor({ state: 'visible' })
    await secondItem.waitFor({ state: 'visible' })

    const search = page.locator('#search')
    await page.keyboard.press('/')
    assert.equal(await focused(search), true)
    await page.keyboard.press('Escape')
    await page.keyboard.press('j')
    assert.equal(await focused(firstItem), true)
    await page.keyboard.press('j')
    assert.equal(await focused(secondItem), true)
    await page.keyboard.press('k')
    assert.equal(await focused(firstItem), true)
    await page.keyboard.press('Enter')
    assert.equal(await firstItem.getAttribute('aria-expanded'), 'true')
    assert.equal(await secondItem.getAttribute('aria-expanded'), 'false')
    await page.keyboard.press('Escape')
    assert.equal(await firstItem.getAttribute('aria-expanded'), 'false')
    assert.equal(await focused(firstItem), true)
  })
})

test('a person answers one question with the keyboard only in a 480 px wide page', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('page-key-answer', async ({ page, progress, root, startServer }) => {
    const question = 'When should we run the check?'
    const session = '77777777-7777-4777-8777-777777777771'
    const owner = createHash('sha256').update('codex:' + session).digest('hex')
    const binding = ` owner=${owner} resume=${session} dir=${root.replaceAll('\\', '/')}`
    writeProgress(progress, block(owner.slice(0, 8), 'Choose a time', question, { binding }))
    const url = await startServer({ messages: true })
    const answers = []
    const errors = []
    const receiver = await boardClient(url).attach({
      agent: 'codex', session, turn: 'keyboard-turn', surface: 'Codex local proxy',
      verify: async () => true, canReceive: () => true,
      deliver: async message => {
        answers.push(message.text)
        return 'ACK ' + (message.nonce || message.id) + ' Synthetic reply.'
      },
      onError: error => errors.push(error.message),
    })
    try {
      await page.setViewportSize({ width: 480, height: 812 })
      const board = new BoardPage(page)
      await board.open(url)
      await questionButton(board, question).waitFor({ state: 'visible' })
      await page.keyboard.press('j')
      assert.equal(await focused(questionButton(board, question)), true)
      await page.keyboard.press('Enter')
      const sheet = page.getByRole('dialog', { name: question })
      await sheet.waitFor({ state: 'visible' })
      const send = sheet.getByRole('button', { name: 'Send', exact: true })
      await send.waitFor({ state: 'visible' })
      assert.equal(await focused(sheet.getByRole('button', { name: 'Close', exact: true })), true)
      await page.keyboard.press('Tab')
      assert.equal(await focused(sheet.getByRole('button', { name: 'Morning', exact: true })), true)
      await page.keyboard.press('Tab')
      const evening = sheet.getByRole('button', { name: 'Evening', exact: true })
      assert.equal(await focused(evening), true)
      await page.keyboard.press('Enter')
      assert.equal(await evening.getAttribute('aria-pressed'), 'true')
      await page.keyboard.press('Tab')
      assert.equal(await focused(send), true)
      await page.keyboard.press('Enter')
      await page.getByText('Read · Synthetic reply.', { exact: true }).waitFor({ state: 'visible' })
      assert.deepEqual(answers, ['Evening'])
      assert.deepEqual(errors, [])
    } finally {
      await receiver.close()
    }
  })
})

// How far the ring of the focused control (2px wide, 2px away) stands outside the part of the page that is not cut off, by side.
const CUT_RING = () => {
  const node = document.activeElement
  if (node === document.body) return null
  const look = getComputedStyle(node), at = node.getBoundingClientRect(), room = parseFloat(look.outlineWidth) + parseFloat(look.outlineOffset), cut = []
  // The page's own overflow (body, while the sheet is open) belongs to the window and cuts nothing at body's edge.
  for (let over = node.parentElement; over !== document.body && look.outlineStyle !== 'none'; over = over.parentElement) {
    const style = getComputedStyle(over)
    if (!/hidden|clip/.test(style.overflow)) continue
    const edge = over.getBoundingClientRect(), margin = style.overflow === 'clip' ? parseFloat(style.overflowClipMargin) || 0 : 0
    const sides = { top: edge.top - at.top, bottom: at.bottom - edge.bottom, left: edge.left - at.left, right: at.right - edge.right }
    for (const [side, past] of Object.entries(sides)) if (past + room - margin > 0.6) cut.push(side)
  }
  return { name: node.textContent.slice(0, 40) || node.id, isRinged: look.outlineStyle !== 'none', cut }
}

test('every control the Tab key reaches shows its whole focus ring, on a closed question and on an open one', { concurrency: false, timeout: 120_000 }, async () => {
  await browserFixture('page-key-ring', async ({ page, progress, startServer }) => {
    const question = 'When should we run the first check?'
    writeProgress(progress, [
      block('47710211', 'First check', question),
      `## Synthetic older work\n<!-- auto session=47710212 agent=codex state=ended updated=${new Date(Date.now() - 60 * 60_000).toISOString()} -->\n### Older check\n- [ ] Read the log\n<!-- /auto session=47710212 -->`,
    ].join('\n\n'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const board = new BoardPage(page)
    await board.open(await startServer({ language: null }))
    for (const width of [390, 1000, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      for (const isOpen of [false, true]) {
        if (isOpen) await board.openQuestion(question)
        await page.evaluate(() => { document.activeElement.blur(); scrollTo(0, 0) })
        const names = []
        for (let presses = 0; presses < 40; presses += 1) {
          await page.keyboard.press('Tab')
          const stop = await page.evaluate(CUT_RING)
          if (stop === null) break
          assert.deepEqual(stop.cut, [], `${width} px, ${isOpen ? 'open' : 'closed'}: the ring of "${stop.name}"`)
          if (stop.isRinged) names.push(stop.name)
        }
        for (const name of ['Morning', 'Evening']) assert.ok(names.includes(name), `${width} px, ${isOpen ? 'open' : 'closed'}: ${name} is reached (${names.join(' | ')})`)
      }
      await page.keyboard.press('Escape')
    }
  })
})
