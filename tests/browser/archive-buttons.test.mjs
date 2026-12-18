import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BoardPage } from './board-page.mjs'
import { browserFixture, monthlyArchive, writeProgress } from './fixture.mjs'

const finishedTitle = 'Finished synthetic inspection'
const activeTitle = 'Active synthetic follow-up'
const fixture = () => `# Progress

## Synthetic archive buttons
<!-- auto session=a2315001 agent=codex state=done updated=${new Date(Date.now() - 60_000).toISOString()} -->
### ${finishedTitle}
- [x] Check the synthetic result
<!-- /auto session=a2315001 -->

<!-- auto session=a2315002 agent=codex state=working updated=${new Date(Date.now() - 1000).toISOString()} -->
### ${activeTitle}
- [~] Draft the synthetic follow-up
<!-- /auto session=a2315002 -->
`

const assertHitTarget = async button => {
  await button.scrollIntoViewIfNeeded()
  const { height, hitsButton } = await button.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width / 2, y + height / 2)
    return { height, hitsButton: node.contains(hit) }
  })
  assert.ok(height >= 24, `expected Archive now to be at least 24 px tall, got ${height} px`)
  assert.ok(hitsButton, 'the centre of Archive now must hit the button or one of its children')
}

for (const { name, label, openRow } of [
  { name: 'Done shelf', label: 'Archive now', openRow: false },
  { name: 'finished row', label: 'Archive', openRow: true },
]) {
  for (const input of ['mouse', 'Enter']) {
    test(`the ${name}'s ${label} archives the finished task with ${input} at 1280 px`, { timeout: 120_000 }, async () => {
      await browserFixture(`archive-${openRow ? 'row' : 'shelf'}-${input.toLowerCase()}`, async ({ page, progress, startServer }) => {
        writeProgress(progress, fixture())
        await page.setViewportSize({ width: 1280, height: 800 })
        const board = new BoardPage(page)
        await board.open(await startServer())
        await board.openView('all', 'done')

        const finished = board.task(finishedTitle)
        await finished.waitFor({ state: 'visible' })
        const scope = openRow ? await board.openTask(finishedTitle) : board.main
        const archive = scope.getByRole('button', { name: label, exact: true })
        if (!openRow) await assertHitTarget(archive)
        if (input === 'mouse') {
          await archive.click()
        } else {
          await archive.focus()
          assert.ok(await archive.evaluate(node => document.activeElement === node), `${label} must take keyboard focus`)
          await page.keyboard.press('Enter')
        }

        await finished.waitFor({ state: 'detached' })
        await board.task(activeTitle).waitFor({ state: 'visible' })
        assert.ok(!readFileSync(progress, 'utf8').includes(finishedTitle))
        const archived = monthlyArchive(progress)
        assert.ok(archived.includes(finishedTitle))
        assert.ok(!archived.includes(activeTitle))
      })
    })
  }
}

test('a second press of the Done shelf\'s Archive now while the first is still answering sends no second request, and Undo brings the task back (#2552)', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-double-press', async ({ page, progress, startServer }) => {
    writeProgress(progress, fixture())
    await page.setViewportSize({ width: 1280, height: 800 })
    // The first answer is held, so the second press comes while the first request is in flight.
    let sent = 0
    let release
    const held = new Promise(done => { release = done })
    await page.route('**/api/archive-shown', async route => {
      sent += 1
      await held
      await route.continue()
    })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    const archive = board.main.getByRole('button', { name: 'Archive now', exact: true })
    await archive.click()
    await archive.click()
    release()
    await finished.waitFor({ state: 'detached' })
    assert.equal(sent, 1, 'a press while one was in flight sent another request')
    const undo = board.main.getByRole('button', { name: 'Undo', exact: true })
    await undo.waitFor({ state: 'visible' })
    await undo.click()
    await finished.waitFor({ state: 'visible' })
    assert.ok(readFileSync(progress, 'utf8').includes(finishedTitle), 'Undo did not put the task back')
  })
})

test('a Done shelf Archive now whose request never answers frees the icon, tells the person, and a second press archives (#2552)', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-no-answer', async ({ page, progress, startServer }) => {
    writeProgress(progress, fixture())
    await page.setViewportSize({ width: 1280, height: 800 })
    // The page waits 30 s for the archive; the test shortens that one wait so it does not sit through it.
    await page.addInitScript(() => {
      const real = window.setTimeout.bind(window)
      window.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30000 ? 400 : ms, ...rest)
    })
    let sent = 0
    await page.route('**/api/archive-shown', async route => {
      sent += 1
      // The first request is never answered; the second goes through.
      if (sent === 1) return
      await route.continue()
    })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    const archive = board.main.getByRole('button', { name: 'Archive now', exact: true })
    await archive.click()
    await page.getByText('did not answer the archive in time', { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 })
    assert.ok(readFileSync(progress, 'utf8').includes(finishedTitle), 'the unanswered press archived the task')
    await archive.click()
    await finished.waitFor({ state: 'detached' })
    assert.equal(sent, 2, 'the second press after the timeout did not send a request')
    assert.ok(!readFileSync(progress, 'utf8').includes(finishedTitle))
  })
})

test('a Done shelf Archive now whose answer comes after the page stopped waiting still offers Undo, and Undo brings the task back (#2552)', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-late-answer', async ({ page, progress, startServer }) => {
    writeProgress(progress, fixture())
    await page.setViewportSize({ width: 1280, height: 800 })
    // The page waits 30 s for the archive; the test shortens that one wait so it does not sit through it.
    await page.addInitScript(() => {
      const real = window.setTimeout.bind(window)
      window.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30000 ? 400 : ms, ...rest)
    })
    // The board archives at once; only its answer reaches the page, after the page has stopped waiting for it.
    let release
    const held = new Promise(done => { release = done })
    await page.route('**/api/archive-shown', async route => { const response = await route.fetch(); await held; await route.fulfill({ response }).catch(() => {}) })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    await board.main.getByRole('button', { name: 'Archive now', exact: true }).click()
    await page.getByText('did not answer the archive in time', { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 })
    release()
    const undo = board.main.getByRole('button', { name: 'Undo', exact: true })
    await undo.waitFor({ state: 'visible', timeout: 15_000 })
    assert.ok(!readFileSync(progress, 'utf8').includes(finishedTitle), 'the late answer did not archive the task')
    await undo.click()
    await finished.waitFor({ state: 'visible' })
    assert.ok(readFileSync(progress, 'utf8').includes(finishedTitle), 'Undo did not put the task back')
  })
})

test('a late Done shelf Archive now answer does not bring back its Undo after a newer press archived another task (#2552)', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-late-stale', async ({ page, progress, startServer }) => {
    writeProgress(progress, fixture())
    await page.setViewportSize({ width: 1280, height: 800 })
    // The page waits 30 s for the archive; the test shortens that one wait so it does not sit through it.
    await page.addInitScript(() => {
      const real = window.setTimeout.bind(window)
      window.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30000 ? 400 : ms, ...rest)
    })
    // The board archives at once; only its answer reaches the page late.
    let release
    const held = new Promise(done => { release = done })
    await page.route('**/api/archive-shown', async route => { const response = await route.fetch(); await held; await route.fulfill({ response }).catch(() => {}) })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    await board.main.getByRole('button', { name: 'Archive now', exact: true }).click()
    await page.getByText('did not answer the archive in time', { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 })
    await finished.waitFor({ state: 'detached' })
    // A second task finishes and the person archives it from its row: the board's Undo is now for that task.
    const secondTitle = 'Second synthetic inspection'
    writeProgress(progress, `${readFileSync(progress, 'utf8').replace(/\s*$/, '\n')}\n<!-- auto session=a2315003 agent=codex state=done updated=${new Date(Date.now() - 30_000).toISOString()} -->\n### ${secondTitle}\n- [x] Check the second result\n<!-- /auto session=a2315003 -->\n`)
    const second = board.task(secondTitle)
    await second.waitFor({ state: 'visible', timeout: 15_000 })
    const row = await board.openTask(secondTitle)
    await row.getByRole('button', { name: 'Archive', exact: true }).click()
    await second.waitFor({ state: 'detached' })
    // The first archive's answer arrives now; it must not offer the Undo the board no longer holds.
    release()
    await new Promise(done => setTimeout(done, 1500))
    const undo = page.getByRole('button', { name: 'Undo', exact: true })
    assert.equal(await undo.count(), 1, 'the page offers a second Undo, or none')
    await undo.click()
    await second.waitFor({ state: 'visible' })
    const now = readFileSync(progress, 'utf8')
    assert.ok(now.includes(secondTitle), 'Undo did not put the second task back')
    assert.ok(!now.includes(finishedTitle), 'Undo put back the first archive instead')
  })
})

test('a Done shelf Archive now answer that comes in time, after the person archived another task from its row, does not offer its Undo (#2552)', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-intime-stale', async ({ page, progress, startServer }) => {
    writeProgress(progress, fixture())
    await page.setViewportSize({ width: 1280, height: 800 })
    // The board archives half a second after the click (as on a slow runner), and only its answer reaches the page late.
    let release
    const held = new Promise(done => { release = done })
    await page.route('**/api/archive-shown', async route => { await new Promise(done => setTimeout(done, 500)); const response = await route.fetch(); await held; await route.fulfill({ response }).catch(() => {}) })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    // The answer is held within the page's 30 s wait; the next reading of the board already shows the task archived.
    await board.main.getByRole('button', { name: 'Archive now', exact: true }).click()
    // The file is read and written again below: wait until the board has written the archive, or that write puts the first
    // task back (the click returns before the board answers).
    for (const end = Date.now() + 15_000; readFileSync(progress, 'utf8').includes(finishedTitle);) {
      assert.ok(Date.now() < end, 'the board did not archive the first task')
      await new Promise(done => setTimeout(done, 50))
    }
    // A second task finishes and the person archives it from its row: the board's Undo is now for that task.
    const secondTitle = 'Second synthetic inspection'
    writeProgress(progress, `${readFileSync(progress, 'utf8').replace(/\s*$/, '\n')}\n<!-- auto session=a2315003 agent=codex state=done updated=${new Date(Date.now() - 30_000).toISOString()} -->\n### ${secondTitle}\n- [x] Check the second result\n<!-- /auto session=a2315003 -->\n`)
    const second = board.task(secondTitle)
    await second.waitFor({ state: 'visible', timeout: 15_000 })
    const row = await board.openTask(secondTitle)
    await row.getByRole('button', { name: 'Archive', exact: true }).click()
    await second.waitFor({ state: 'detached' })
    // The first archive's answer arrives now, still in time; it must not offer the Undo the board no longer holds.
    release()
    await new Promise(done => setTimeout(done, 1500))
    const undo = page.getByRole('button', { name: 'Undo', exact: true })
    assert.equal(await undo.count(), 1, 'the page offers a second Undo, or none')
    await undo.click()
    await second.waitFor({ state: 'visible' })
    const now = readFileSync(progress, 'utf8')
    assert.ok(now.includes(secondTitle), 'Undo did not put the second task back')
    assert.ok(!now.includes(finishedTitle), 'Undo put back the first archive instead')
  })
})
