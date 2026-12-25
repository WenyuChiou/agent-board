import assert from 'node:assert/strict'
import test from 'node:test'
import { pageFixture, PAGE_NOW } from './page-reader-fixture.mjs'
import { openBoardView, pageDom } from './e2e/lib/surfaces.mjs'

const descendants = node => [node, ...node.childNodes.flatMap(descendants)]

test('the shipped page renders hostile task titles as text through its production API', async () => {
  const title = 'Google <script>alert(1)</script>'
  const fixture = await pageFixture(`## demo\n### ${title}\n- [~] Prepare the synthetic application\n`)
  try {
    const model = await fixture.api()
    const dom = await pageDom(fixture.runtime.servePage(fixture.runtime.s, 'synthetic'), model)
    openBoardView(dom, 'all', fixture.runtime.s.pgOthers)
    assert.ok(dom.cards().some(card => card.textContent.includes(title)), dom.node('board').readText)
    assert.equal(descendants(dom.node('board')).some(node => node.tag === 'script'), false)
  } finally { await fixture.close() }
})

test('the shipped page renders the stopped shelf title through its production API', async () => {
  const title = 'Stopped <plan>'
  const fixture = await pageFixture(`## demo\n<!-- auto session=abcdef12 agent=codex state=ended updated=${new Date(PAGE_NOW - 60000).toISOString().slice(0, 19)}Z -->\n### ${title}\n- [ ] Finish\n<!-- /auto session=abcdef12 -->\n`)
  try {
    const model = await fixture.api()
    const dom = await pageDom(fixture.runtime.servePage(fixture.runtime.s, 'synthetic'), model)
    // Stopped opens with its newest rows, so the title is there without a press (#2722).
    assert.ok(dom.buttons(dom.node('board')).find(button => button.textContent.includes(fixture.runtime.s.pgStopped)))
    assert.ok(dom.cards().some(card => card.textContent.includes(title)), dom.node('board').readText)
    assert.ok(dom.node('board').visibleText.includes(title), dom.node('board').visibleText)
  } finally { await fixture.close() }
})

test('the page keeps a session that works on your answer under Working now, and its row says so', async () => {
  const at = new Date(PAGE_NOW - 60000).toISOString()
  for (const state of ['working', 'waiting']) {
    const fixture = await pageFixture(`## demo\n<!-- auto session=abcdef12 agent=codex state=${state} updated=${at} replied=${at} -->\n### Fix the login page\n- [?] Where should the page go live first?\n- [~] Fix the sign-in page\n<!-- /auto session=abcdef12 -->\n`)
    try {
      const model = await fixture.api(), s = fixture.runtime.s
      assert.equal(model.view.working.length, state === 'working' ? 1 : 0)
      const dom = await pageDom(fixture.runtime.servePage(s, 'synthetic'), model)
      if (state === 'waiting') openBoardView(dom, 'all', s.pgOthers)
      const row = dom.cards().find(card => card.textContent.includes('Fix the login page'))
      const status = descendants(row).find(node => /\bst\b/.test(node.className ?? ''))
      // A session whose turn the person stopped has yet to carry on.
      assert.equal(status?.textContent, state === 'working' ? s.answeredWorking : s.answeredWaiting)
    } finally { await fixture.close() }
  }
})
