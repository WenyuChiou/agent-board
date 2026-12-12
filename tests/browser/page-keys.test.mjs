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

    const search = page.locator('#side-search')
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
