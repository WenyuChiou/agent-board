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

// #2499: with one project picked, the Done section's Archive now took every finished task on the
// board, in every project, and offered no Undo.
const otherTitle = 'Other synthetic finished task'
const handTitle = 'Hand-kept synthetic finished task'
const twoProjects = () => `# Progress

## synthetic-picked-repo
<!-- auto session=a2499001 agent=codex state=done updated=${new Date(Date.now() - 60_000).toISOString()} -->
### ${finishedTitle}
- [x] Check the synthetic result
<!-- /auto session=a2499001 -->

## synthetic-other-repo
<!-- auto session=a2499002 agent=claude state=done updated=${new Date(Date.now() - 90_000).toISOString()} -->
### ${otherTitle}
- [x] Close the synthetic loop
<!-- /auto session=a2499002 -->

### ${handTitle}
- [x] Write the synthetic note
`

test('Archive now in a Done section filtered to one project archives only that project\'s task and offers Undo', { timeout: 120_000 }, async () => {
  await browserFixture('archive-shelf-filtered', async ({ page, progress, startServer }) => {
    writeProgress(progress, twoProjects())
    await page.setViewportSize({ width: 1280, height: 800 })
    const board = new BoardPage(page)
    await board.open(await startServer())
    await board.openView('all', 'done')
    await board.task(otherTitle).waitFor({ state: 'visible' })

    const projectChip = page.locator('#filter-bar [data-filter-kind="project"] button.f-chip')
    await projectChip.click()
    await page.locator('#filter-bar [data-filter-kind="project"] .f-menu').getByRole('menuitemcheckbox', { name: /synthetic-picked-repo/ }).click()
    assert.equal(await projectChip.getAttribute('data-active'), '1')
    await page.keyboard.press('Escape')
    const finished = board.task(finishedTitle)
    await finished.waitFor({ state: 'visible' })
    await board.task(otherTitle).waitFor({ state: 'hidden' })

    await board.main.getByRole('button', { name: 'Archive now', exact: true }).click()
    await finished.waitFor({ state: 'detached' })
    const after = readFileSync(progress, 'utf8')
    assert.ok(!after.includes(finishedTitle), 'the shown task is archived')
    assert.ok(after.includes(otherTitle), 'another project\'s finished session stays on the board')
    assert.ok(after.includes(handTitle), 'another project\'s finished hand-kept task stays on the board')
    const archived = monthlyArchive(progress)
    assert.ok(archived.includes(finishedTitle))
    assert.ok(!archived.includes(otherTitle) && !archived.includes(handTitle))

    const undo = page.getByRole('button', { name: 'Undo', exact: true }).first()
    await undo.waitFor({ state: 'visible' })
    await undo.click()
    await finished.waitFor({ state: 'visible' })
    assert.ok(readFileSync(progress, 'utf8').includes(finishedTitle), 'Undo puts the task back')
  })
})
