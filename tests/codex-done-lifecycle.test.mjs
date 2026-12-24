import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

const {
  boardConfirmedReport,
  codexEvent,
  codexLifecycleStep,
  localAgentLifecycleStep,
  putCodexBlock,
  validateCodexReport,
} = await import('../hooks/codex.ts')
const { STRINGS } = await import('../hooks/strings.ts')

const NOW = '2026-11-09T18:00:00.000Z'
const OWNER = createHash('sha256').update('test-owner-seed').digest('hex')

test('codexLifecycleStep and localAgentLifecycleStep return checked step when state is done (#1226)', () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const s = STRINGS[lang]
    assert.equal(codexLifecycleStep('working', s), `- [ ] ${s.codexLifecycleWorking}`)
    assert.equal(codexLifecycleStep('waiting', s), `- [ ] ${s.codexLifecycle}`)
    assert.equal(codexLifecycleStep('done', s), `- [x] ${s.codexLifecycle}`)

    assert.equal(localAgentLifecycleStep('working', s), `- [ ] ${s.localAgentLifecycleWorking}`)
    assert.equal(localAgentLifecycleStep('waiting', s), `- [ ] ${s.localAgentLifecycle}`)
    assert.equal(localAgentLifecycleStep('done', s), `- [x] ${s.localAgentLifecycle}`)
  }
})

test('codexEvent: a board-confirmed done lifecycle-only session keeps its checked step on subsequent idle Stop event (#1226)', () => {
  const s = STRINGS.en
  // 1. Session start: waiting lifecycle placeholder
  const start = codexEvent(null, { session_id: 's-1226', hook_event_name: 'SessionStart' }, NOW, s)
  assert.equal(start.state, 'waiting')
  assert.deepEqual(start.steps, [`- [ ] ${s.codexLifecycle}`])

  // 2. Mark it done on the board via putCodexBlock and boardConfirmedReport
  const emptyProgress = '# Progress\n\n## Demo\n'
  const textWithBlock = putCodexBlock(emptyProgress, start, OWNER)
  // Simulate board checking the task item to [x] and marking state done
  const doneBlockText = textWithBlock
    .replace('state=waiting', 'state=done')
    .replace(`- [ ] ${s.codexLifecycle}`, `- [x] ${s.codexLifecycle}`)
  const confirmed = boardConfirmedReport(doneBlockText, start, OWNER)
  assert.equal(confirmed.state, 'done')
  assert.deepEqual(confirmed.steps, [`- [x] ${s.codexLifecycle}`])

  // 3. Next idle event: Stop without closing question
  const nextIdle = codexEvent(
    confirmed,
    { session_id: 's-1226', hook_event_name: 'Stop', turn_id: 'turn-2' },
    new Date(Date.parse(NOW) + 10_000).toISOString(),
    s
  )
  assert.equal(nextIdle.state, 'done')
  // The placeholder must remain checked rather than reverting to unchecked
  assert.deepEqual(nextIdle.steps, [`- [x] ${s.codexLifecycle}`])

  // 4. validateCodexReport must validate clean without throwing UNFINISHED_STEPS
  assert.doesNotThrow(() => validateCodexReport(nextIdle, 's-1226'))
  const validated = validateCodexReport(nextIdle, 's-1226')
  assert.equal(validated.state, 'done')
  assert.deepEqual(validated.steps, [`- [x] ${s.codexLifecycle}`])
})

test('codexEvent: UserPromptSubmit following done transitions lifecycle step back to working (#1226)', () => {
  const s = STRINGS.en
  const start = codexEvent(null, { session_id: 's-1226-work', hook_event_name: 'SessionStart' }, NOW, s)
  const doneReport = {
    ...start,
    state: 'done',
    steps: [`- [x] ${s.codexLifecycle}`],
  }

  // Next prompt: user provides a new instruction
  const workingReport = codexEvent(
    doneReport,
    { session_id: 's-1226-work', hook_event_name: 'UserPromptSubmit', turn_id: 'turn-next' },
    new Date(Date.parse(NOW) + 20_000).toISOString(),
    s
  )
  assert.equal(workingReport.state, 'working')
  assert.deepEqual(workingReport.steps, [`- [ ] ${s.codexLifecycleWorking}`])
  assert.doesNotThrow(() => validateCodexReport(workingReport, 's-1226-work'))
})

test('--agent-status: a board-confirmed done lifecycle-only session validates clean on status update (#1226)', async () => {
  const { runCodexLocal } = await import('../scripts/codex-local.ts')
  const root = mkdtempSync(join(tmpdir(), 'codex-done-lifecycle-'))
  try {
    const progress = join(root, 'progress.md')
    const s = STRINGS.en
    writeFileSync(progress, '# Progress\n\n## Demo\n')

    const session = 'session-1226'
    // 1. Initial report as waiting with local lifecycle placeholder
    const initRes = await runCodexLocal(
      ['--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--progress-file', progress, '--data-dir', root],
      progress,
      s,
      { conversationId: session }
    )
    assert.equal(initRes, true)

    // Read stored session JSON
    const sessionsDir = join(root, 'sessions')
    const owner = createHash('sha256').update(`antigravity:${session}`).digest('hex')
    const recordFile = join(sessionsDir, `${owner}.json`)
    const initialRecord = JSON.parse(readFileSync(recordFile, 'utf8'))
    assert.equal(initialRecord.state, 'waiting')

    // 2. Mark done on the board
    const textWithBlock = putCodexBlock(readFileSync(progress, 'utf8'), initialRecord, owner)
    const doneBlockText = textWithBlock
      .replace('state=waiting', 'state=done')
      .replace(`- [ ] ${s.localAgentLifecycle}`, `- [x] ${s.localAgentLifecycle}`)
    writeFileSync(progress, doneBlockText)

    // Update stored record to done
    const doneRecord = boardConfirmedReport(doneBlockText, initialRecord, owner)
    assert.equal(doneRecord.state, 'done')
    writeFileSync(recordFile, JSON.stringify(doneRecord, null, 2))

    // 3. Receive next --agent-status event (waiting/idle)
    // Before fix, this would throw UNFINISHED_STEPS
    let failedError = null
    try {
      const statusRes = await runCodexLocal(
        ['--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--progress-file', progress, '--data-dir', root],
        progress,
        s,
        { conversationId: session }
      )
      assert.equal(statusRes, true)
    } catch (err) {
      failedError = err
    }
    assert.equal(failedError, null, `must not throw UNFINISHED_STEPS, caught: ${failedError}`)

    // 4. Stored record remains done with checked lifecycle step
    const updatedRecord = JSON.parse(readFileSync(recordFile, 'utf8'))
    assert.equal(updatedRecord.state, 'done')
    assert.deepEqual(updatedRecord.steps, [`- [x] ${s.localAgentLifecycle}`])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('a skill report and hook turns give one row (#1832)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { boardScreen, boardText, emptyBoardState } = await import('../hooks/board.ts')
  const { boardDocument, collectFinished } = await import('../hooks/board-json.ts')

  const s = STRINGS.en
  const resume = '019a1832-1111-4222-8333-444444444444'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const turnId = blockId('codex', resume)
  assert.notEqual(localId, turnId)

  const baseNow = Date.parse('2026-11-24T16:10:00.000Z')
  const t1 = new Date(baseNow - 120_000).toISOString()
  const t2 = new Date(baseNow - 60_000).toISOString()
  const group = { now: baseNow, repoOf: () => null, versions: { board: '0.25.1', package: null }, unreadable: [] }

  // Phase 1: Codex is still in a live turn; skill wrote source=codex-local and hooks wrote source=turns.
  const liveProgress = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${t1} resume=${resume} -->`,
    '### Synthetic skill task',
    '- [x] Open the board',
    '- [~] Count lines',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t2} resume=${resume} source=turns -->`,
    '### Synthetic hook turn task',
    '- [ ] Working in progress',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')

  const liveView = buildView(parseProgress(liveProgress), [], null, baseNow, 0, {}, s)
  assert.equal(liveView.stopped.length, 0)
  assert.equal(liveView.groups.flatMap(g => g.rows).length, 1)

  const liveModel = serveModel(liveView, [], s, new Set(), false, undefined, false, group)
  assert.equal(liveModel.stopped.length, 0)
  assert.equal(liveModel.view?.all.stopped.length, 0)
  assert.equal(liveModel.view?.all.open.length, 1)
  const liveCodexGroup = liveModel.view?.agents.find(a => a.agent === 'codex')
  assert.equal(liveCodexGroup?.stopped.length, 0)
  assert.equal(liveCodexGroup?.open.length, 1)

  for (const printed of [
    boardText(liveView, [], s, { width: 100, isColor: false }),
    boardScreen(liveView, [], emptyBoardState, s, { width: 100, isColor: false }),
  ]) {
    assert.equal(printed.includes(s.stoppedCount(1)), false)
  }

  const liveDoc = boardDocument(liveView, [], [], s, '', false, baseNow, group)
  assert.equal(liveDoc.counts.stopped, 0)
  assert.equal(liveDoc.stopped.length, 0)
  assert.equal(liveDoc.counts.working + liveDoc.counts.waiting, 1)

  // Phase 2: Both blocks reached state=done; one row under Done, zero under Stopped.
  const t3 = new Date(baseNow - 40_000).toISOString()
  const t4 = new Date(baseNow - 10_000).toISOString()
  const doneProgress = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${t3} resume=${resume} -->`,
    '### Synthetic skill task',
    '- [x] Open the board',
    '- [x] Count lines',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=done updated=${t4} resume=${resume} source=turns -->`,
    '### Synthetic hook turn task',
    '- [x] Reply finished',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')

  const doneView = buildView(parseProgress(doneProgress), [], null, baseNow, 0, {}, s)
  assert.equal(doneView.stopped.length, 0)
  assert.equal(doneView.finished?.length, 1)
  assert.equal(doneView.recent.length, 1)

  const doneModel = serveModel(doneView, [], s, new Set(), false, undefined, false, group)
  assert.equal(doneModel.stopped.length, 0)
  assert.equal(doneModel.view?.all.stopped.length, 0)
  assert.equal(doneModel.view?.all.done.length, 1)
  const doneCodexGroup = doneModel.view?.agents.find(a => a.agent === 'codex')
  assert.equal(doneCodexGroup?.stopped.length, 0)
  assert.equal(doneCodexGroup?.done.length, 1)

  for (const printed of [
    boardText(doneView, [], s, { width: 100, isColor: false }),
    boardScreen(doneView, [], emptyBoardState, s, { width: 100, isColor: false }),
  ]) {
    assert.equal(printed.includes(s.sectionRecent), true)
    assert.equal(printed.includes('Synthetic hook turn task'), true)
    assert.equal(printed.includes(s.stoppedCount(1)), false)
    assert.equal(printed.includes(s.empty), false)
  }

  const doneDoc = boardDocument(doneView, [], [], s, '', false, baseNow, group)
  assert.equal(doneDoc.counts.doneRecently, 1)
  assert.equal(doneDoc.doneRecently.length, 1)
  assert.equal(doneDoc.counts.stopped, 0)
  assert.equal(doneDoc.stopped.length, 0)
  assert.equal(collectFinished(doneProgress, [], [], 7, baseNow).length, 1)

  const withHelperRun = `${doneProgress}\n<!-- auto session=run12345 agent=codex state=done updated=${t4} origin=run parent=${resume} -->\n### Helper run task\n- [x] Subagent finished\n<!-- /auto session=run12345 -->\n`
  assert.equal(collectFinished(withHelperRun, [], [], 7, baseNow).length, 2)

  // Row 2: reverse order (hooks older, skill newer) + equal updated= tie-break by file order.
  const reverseProgress = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t1} resume=${resume} source=turns -->`,
    '### Synthetic hook turn task',
    '- [ ] Working in progress',
    `<!-- /auto session=${turnId} -->`,
    '',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${t2} resume=${resume} -->`,
    '### Synthetic skill task',
    '- [~] Counting lines',
    `<!-- /auto session=${localId} -->`,
    '',
  ].join('\n')
  const reverseView = buildView(parseProgress(reverseProgress), [], null, baseNow, 0, {}, s)
  assert.equal(reverseView.stopped.length, 0)
  assert.equal(reverseView.groups.flatMap(g => g.rows).length, 1)
  assert.equal(serveModel(reverseView, [], s, new Set(), false, undefined, false, group).view?.all.stopped.length, 0)
  assert.equal(boardText(reverseView, [], s, { width: 100, isColor: false }).includes(s.stoppedCount(1)), false)
  const reverseDoc = boardDocument(reverseView, [], [], s, '', false, baseNow, group)
  assert.equal(reverseDoc.counts.stopped, 0)
  assert.equal(reverseDoc.counts.working + reverseDoc.counts.waiting, 1)

  const equalProgress = reverseProgress.replace(`updated=${t1}`, `updated=${t2}`)
  const equalView = buildView(parseProgress(equalProgress), [], null, baseNow, 0, {}, s)
  assert.equal(equalView.stopped.length, 0)
  assert.equal(equalView.groups.flatMap(g => g.rows).map(r => r.title)[0], 'Synthetic skill task')

  // Row 3 (no Copy answer card outside Done): neither model.view.agents nor model.stopped has hasCopyBox outside Done.
  assert.equal(doneModel.view?.all.done.length, 1)
  assert.equal(doneModel.stopped.every(r => r.hasCopyBox === false), true)

  // Row 7: two Codex blocks in same project & same title with different resume=, and two sharing only 8-char block id.
  const resumeA = '019a1832-7777-4222-8333-111111111111'
  const resumeB = '019a1832-7777-4222-8333-222222222222'
  const diffResumeProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=aaaa1111 agent=codex state=working updated=${t2} resume=${resumeA} -->`,
    '### Same title',
    '- [~] Work A',
    '<!-- /auto session=aaaa1111 -->',
    '',
    `<!-- auto session=aaaa1111 agent=codex state=done updated=${t2} resume=${resumeB} -->`,
    '### Same title',
    '- [x] Work B',
    '<!-- /auto session=aaaa1111 -->',
    '',
  ].join('\n')
  const diffResumeView = buildView(parseProgress(diffResumeProgress), [], null, baseNow, 0, {}, s)
  assert.equal(diffResumeView.active.length, 1)
  assert.equal(diffResumeView.recent.length, 1)
  assert.equal(diffResumeView.stopped.length, 0)

  // Row 8: same resume= text, different agents (codex + opencode) -> two rows, never merged.
  const crossAgentProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=cccc1111 agent=codex state=working updated=${t2} resume=${resume} -->`,
    '### Codex row',
    '- [~] Step C',
    '<!-- /auto session=cccc1111 -->',
    '',
    `<!-- auto session=dddd2222 agent=opencode state=working updated=${t2} resume=${resume} -->`,
    '### OpenCode row',
    '- [~] Step O',
    '<!-- /auto session=dddd2222 -->',
    '',
  ].join('\n')
  const crossAgentView = buildView(parseProgress(crossAgentProgress), [], null, baseNow, 0, {}, s)
  assert.equal(crossAgentView.active.length, 2)
  assert.equal(crossAgentView.stopped.length, 0)

  // Row 9: one block without resume= is never merged with a block sharing its project/title.
  const noResumeProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=eeee1111 agent=codex state=working updated=${t2} resume=${resume} -->`,
    '### Shared title',
    '- [~] Live step',
    '<!-- /auto session=eeee1111 -->',
    '',
    `<!-- auto session=ffff2222 agent=codex state=done updated=${t1} -->`,
    '### Shared title',
    '- [x] Finished legacy step',
    '<!-- /auto session=ffff2222 -->',
    '',
  ].join('\n')
  const noResumeView = buildView(parseProgress(noResumeProgress), [], null, baseNow, 0, {}, s)
  assert.equal(noResumeView.active.length, 1)
  assert.equal(noResumeView.recent.length, 1)
  assert.equal(noResumeView.stopped.length, 0)

  // Row 10: two blocks of one conversation under different ## headings & titles -> one row, no leftover row under other heading.
  const crossProjectProgress = [
    '# Progress',
    '',
    '## Project Alpha',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${t1} resume=${resume} -->`,
    '### Skill title',
    '- [~] Doing step',
    `<!-- /auto session=${localId} -->`,
    '',
    '## Project Beta',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t2} resume=${resume} source=turns -->`,
    '### Hook title',
    '- [ ] Working in progress',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const crossProjectView = buildView(parseProgress(crossProjectProgress), [], null, baseNow, 0, {}, s)
  assert.equal(crossProjectView.groups.length, 1)
  assert.equal(crossProjectView.groups[0]?.project, 'Project Beta')
  assert.equal(crossProjectView.groups[0]?.rows.length, 1)
  assert.equal(crossProjectView.groups[0]?.rows[0]?.title, 'Hook title')
  assert.equal(crossProjectView.stopped.length, 0)

  // Row 12: either block carrying origin=run keeps conversation folded as a run (background or starter), never a row or Stopped.
  const runNewerProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex state=working updated=${t1} resume=${resume} -->`,
    '### Helper plain copy',
    '- [~] Running',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t2} resume=${resume} origin=run -->`,
    '### Helper run copy',
    '- [~] Running',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const runView = buildView(parseProgress(runNewerProgress), [], null, baseNow, 0, {}, s)
  assert.equal(runView.active.length, 0)
  assert.equal(runView.stopped.length, 0)
  assert.equal(Boolean(runView.background), true)
})

test('twin blocks keep a fresh working turn live and never pull done to Stopped (#1832)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { boardScreen, boardText, emptyBoardState } = await import('../hooks/board.ts')
  const { boardDocument } = await import('../hooks/board-json.ts')

  const s = STRINGS.en
  const resume = '019a1832-4444-4222-8333-444444444444'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const turnId = blockId('codex', resume)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const tOld = new Date(now - 120_000).toISOString()
  const tMid = new Date(now - 60_000).toISOString()
  const tNew = new Date(now - 20_000).toISOString()
  const tStale = new Date(now - 13 * 3600_000).toISOString()
  const group = { now, repoOf: () => null, versions: { board: '0.25.1', package: null }, unreadable: [] }

  // Row 4: skill already marked done at tNew, while fresh hooks block is still working at tOld -> stays working mid-turn, then Done when turn ends.
  const midTurnProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${tNew} resume=${resume} -->`,
    '### Mid-turn done skill',
    '- [x] Report written',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${tOld} resume=${resume} source=turns -->`,
    '### Live hook turn',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const midTurnView = buildView(parseProgress(midTurnProgress), [], null, now, 0, {}, s)
  assert.equal(midTurnView.stopped.length, 0)
  assert.equal(midTurnView.recent.length, 0)
  assert.equal(midTurnView.active.length, 1)
  assert.equal(midTurnView.active[0]?.auto, 'working')
  assert.equal(midTurnView.active[0]?.rowState, 'working')
  const midDoc = boardDocument(midTurnView, [], [], s, '', false, now, group)
  assert.equal(midDoc.counts.working, 1)
  assert.equal(midDoc.counts.stopped, 0)

  // Row 5: skill done + hooks waiting or ended, in EITHER write order -> one Done entry, never Stopped.
  for (const [hookState, skillTime, hookTime] of [
    ['waiting', tOld, tNew],
    ['waiting', tNew, tOld],
    ['ended', tOld, tNew],
    ['ended', tNew, tOld],
  ]) {
    const row5Progress = [
      '# Progress',
      '',
      '## Demo',
      `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${skillTime} resume=${resume} -->`,
      '### Done skill task',
      '- [x] All done',
      `<!-- /auto session=${localId} -->`,
      '',
      `<!-- auto session=${turnId} agent=codex state=${hookState} updated=${hookTime} resume=${resume} source=turns -->`,
      '### Hook turn task',
      `- [ ] ${s.codexLifecycle}`,
      `<!-- /auto session=${turnId} -->`,
      '',
    ].join('\n')
    const view5 = buildView(parseProgress(row5Progress), [], null, now, 0, {}, s)
    assert.equal(view5.stopped.length, 0, `expected no stopped row for ${hookState} (${skillTime} vs ${hookTime})`)
    assert.equal(view5.active.length, 0)
    assert.equal(view5.recent.length, 1)
    const model5 = serveModel(view5, [], s, new Set(), false, undefined, false, group)
    assert.equal(model5.view?.all.done.length, 1)
    assert.equal(model5.view?.all.stopped.length, 0)
    const doc5 = boardDocument(view5, [], [], s, '', false, now, group)
    assert.equal(doc5.counts.doneRecently, 1)
    assert.equal(doc5.counts.stopped, 0)
    assert.equal(boardText(view5, [], s, { width: 100, isColor: false }).includes(s.sectionRecent), true)
    assert.equal(boardScreen(view5, [], emptyBoardState, s, { width: 100, isColor: false }).includes(s.sectionRecent), true)
  }

  // Row 6: stale or dead-process skill working block paired with fresh working or done hooks block -> fresh state wins.
  for (const [freshState, freshStep] of [
    ['working', `- [ ] ${s.codexLifecycleWorking}`],
    ['done', `- [x] ${s.codexLifecycle}`],
  ]) {
    const row6Progress = [
      '# Progress',
      '',
      '## Demo',
      `<!-- auto session=${turnId} agent=codex state=${freshState} updated=${tMid} resume=${resume} source=turns -->`,
      '### Fresh hook block',
      freshStep,
      `<!-- /auto session=${turnId} -->`,
      '',
      `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${tStale} resume=${resume} -->`,
      '### Stale or gone skill block',
      '- [~] Stuck step',
      `<!-- /auto session=${localId} -->`,
      '',
    ].join('\n')
    const deadKey = `codex:${localId}:${tStale}`
    for (const goneSet of [new Set(), new Set([deadKey])]) {
      const view6 = buildView(parseProgress(row6Progress), [], null, now, 0, {}, s, [], {}, undefined, undefined, [], new Set(), undefined, undefined, undefined, goneSet)
      assert.equal(view6.stopped.length, 0)
      if (freshState === 'working') {
        assert.equal(view6.active.length, 1)
        assert.equal(view6.active[0]?.auto, 'working')
        assert.notEqual(view6.active[0]?.rowState, 'ended')
        assert.notEqual(view6.active[0]?.rowState, 'unsure')
      } else {
        assert.equal(view6.recent.length, 1)
      }
    }
  }
})

test('an open question on a folded twin appears once under Needs you and clears on answer (#1832)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { boardDocument } = await import('../hooks/board-json.ts')
  const { emptyQuestions, observeQuestions } = await import('../hooks/questions.ts')

  const s = STRINGS.en
  const resume = '019a1832-5555-4222-8333-555555555555'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const turnId = blockId('codex', resume)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const t1 = new Date(now - 120_000).toISOString()
  const t2 = new Date(now - 60_000).toISOString()
  const group = { now, repoOf: () => null, versions: { board: '0.25.1', package: null }, unreadable: [] }

  // Row 11 (forward): loser (skill) has open [?], winner (hooks) has none; persisted ledger ID matches.
  const loserAskingProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=waiting updated=${t1} resume=${resume} -->`,
    '### Asking skill copy',
    '- [?] Which database should we use? — Postgres or SQLite?',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t2} resume=${resume} source=turns -->`,
    '### Active hook copy',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')

  const observed = observeQuestions(emptyQuestions(), parseProgress(loserAskingProgress), null, [], now - 90 * 60_000, true, 'writer:1').ledger
  const recL = observed.records.find(r => r.source?.session === localId)
  assert.ok(recL)

  const forwardView = buildView(parseProgress(loserAskingProgress), [], null, now, 0, {}, s, [], {}, observed)
  assert.equal(forwardView.waiting.length, 1)
  assert.equal(forwardView.waiting[0]?.sessionId, resume)
  assert.equal(forwardView.waiting[0]?.text, 'Which database should we use?')
  assert.equal(forwardView.waiting[0]?.questionId, recL.id)
  assert.equal(forwardView.waiting[0]?.hideKey, recL.id)
  assert.equal(forwardView.waiting[0]?.ageStage, 'pending')
  assert.equal(observed.records.some(r => r.id === recL.id && r.isWaiting && r.isPresent), true)
  const forwardModel = serveModel(forwardView, [], s, new Set(), false, undefined, false, group)
  assert.equal(forwardModel.asks.length, 1)
  assert.equal(forwardModel.asks[0]?.sessionId, resume)
  const forwardDoc = boardDocument(forwardView, [], [], s, '', false, now, group)
  assert.equal(forwardDoc.needs.length, 1)

  // The four-day carried ask stays current and keeps its ID.
  const agedObserved = observeQuestions(emptyQuestions(), parseProgress(loserAskingProgress), null, [], now - 4 * 86_400_000, true, 'writer:1').ledger
  const agedRecL = agedObserved.records.find(r => r.source?.session === localId)
  assert.ok(agedRecL)
  const agedView = buildView(parseProgress(loserAskingProgress), [], null, now, 0, {}, s, [], {}, agedObserved)
  assert.equal(agedView.waiting.length, 1)
  assert.equal(agedView.waiting[0]?.questionId, agedRecL.id)
  assert.equal(agedView.waiting[0]?.ageStage, 'pending')

  // Duplicate identical [?] on both twins is still asked only once.
  const bothAskingProgress = loserAskingProgress.replace(
    `- [ ] ${s.codexLifecycleWorking}`,
    '- [?] Which database should we use? — Postgres or SQLite?',
  )
  const bothView = buildView(parseProgress(bothAskingProgress), [], null, now, 0, {}, s)
  assert.equal(bothView.waiting.length, 1)

  // Answering via persisted recL.id clears Needs you and stays gone even after loser leaves progress.md (no resurfacing).
  const answeredView = buildView(parseProgress(loserAskingProgress), [], null, now, 0, {}, s, [recL.id], {}, observed)
  assert.equal(answeredView.waiting.length, 0)
  // Marked-answered carried ask on an ended winner remains visible in view.hidden so it can still be unhidden (#1832).
  const endedWinnerAnswered = buildView(parseProgress(loserAskingProgress.replace('state=working', 'state=ended')), [], null, now, 0, {}, s, [recL.id], {}, observed)
  assert.equal(endedWinnerAnswered.hidden.some(item => item.hideKey === recL.id), true)
  const winnerOnlyProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t2} resume=${resume} source=turns -->`,
    '### Active hook copy',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const afterLoserRemoved = buildView(parseProgress(winnerOnlyProgress), [], null, now, 0, {}, s, [recL.id], {}, observed)
  assert.equal(afterLoserRemoved.waiting.length, 0)
  assert.equal(afterLoserRemoved.older?.length ?? 0, 0)

  // Replying on winner AFTER loser updated clears carried-over question; OLDER reply on winner does NOT swallow a fresher ask on loser.
  const repliedAfterLoser = loserAskingProgress.replace(
    `updated=${t2} resume=${resume}`,
    `updated=${t2} replied=${new Date(now - 10_000).toISOString()} resume=${resume}`,
  )
  assert.equal(buildView(parseProgress(repliedAfterLoser), [], null, now, 0, {}, s).waiting.length, 0)

  const winnerOlderReply = loserAskingProgress
    .replace(`updated=${t1} resume=${resume}`, `updated=${new Date(now - 30_000).toISOString()} resume=${resume}`)
    .replace(`updated=${t2} resume=${resume}`, `updated=${new Date(now - 60_000).toISOString()} replied=${new Date(now - 50_000).toISOString()} resume=${resume}`)
  assert.equal(buildView(parseProgress(winnerOlderReply), [], null, now, 0, {}, s).waiting.length, 1)

  // Row 11 (reverse): winner has open [?], loser has none.
  const winnerAskingProgress = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${t1} resume=${resume} -->`,
    '### Quiet skill copy',
    '- [~] Preparing rollout',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=waiting updated=${t2} resume=${resume} source=turns -->`,
    '### Asking hook copy',
    '- [?] Deploy to staging now?',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const reverseView = buildView(parseProgress(winnerAskingProgress), [], null, now, 0, {}, s)
  assert.equal(reverseView.waiting.length, 1)
  assert.equal(reverseView.waiting[0]?.text, 'Deploy to staging now?')
  const reverseHideKey = reverseView.waiting[0]?.hideKey ?? ''
  assert.equal(buildView(parseProgress(winnerAskingProgress), [], null, now, 0, {}, s, [reverseHideKey]).waiting.length, 0)
})

test('one turn asking in the skill report and in the hooks\' turn block shows one card that leaves on the answer and on the hide (#1829)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { emptyQuestions, observeQuestions, resolveQuestion } = await import('../hooks/questions.ts')

  const s = STRINGS.en
  const question = 'Blue or green?'
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const at = ms => new Date(now - ms).toISOString()
  const dir = encodeURIComponent('/work/board-sitting-1125')
  const group = { now, repoOf: () => null, versions: { board: '0.25.1', package: null }, unreadable: [] }
  const isAsk = card => card.text === question || card.note === question
  const cardsOf = view => [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? [])].filter(isAsk)

  // The 0.25.1 sitting's Codex app row (docs/validation/2026-11-25-parity-0.25.1-sitting.md): two
  // blocks for one conversation, the skill report's (`source=codex-local`, two steps, then the
  // `[?]` step) and the hooks' (`source=turns`). The record has the hooks' block only as it was
  // written after the answer; the open one below is the lane's reading of the card that showed
  // before it (the one with a resume-command copy), in the shape the hooks write a turn that ends
  // on a question: "short label — the question as asked" (digest ASK), the label being the
  // question itself when the reply gave none. Cursor writes the same two blocks, so it shares the case.
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of [`${question} — ${question}`, `Pick a colour — ${question}`]) {
      const name = `${agent}, hooks line "${turnLine}"`
      const resume = '019a1829-1111-4222-8333-444444444444'
      const localSession = createHash('sha256').update(`${agent}:${resume}`).digest('hex')
      const localId = localSession.slice(0, 8)
      const turnId = blockId(agent, resume)
      const local = (state, updated, steps) => [
        `<!-- auto session=${localId} agent=${agent} source=codex-local owner=${localSession} state=${state} updated=${updated} resume=${resume} dir=${dir} -->`,
        '### Pick a colour',
        ...steps,
        `<!-- /auto session=${localId} -->`,
        '',
      ]
      const turns = (state, updated, steps) => [
        `<!-- auto session=${turnId} agent=${agent} state=${state} updated=${updated} resume=${resume} dir=${dir} source=turns -->`,
        '### Pick a colour',
        ...steps,
        `<!-- /auto session=${turnId} -->`,
        '',
      ]
      const progress = (...blocks) => ['# Progress', '', '## board-sitting-1125', ...blocks.flat()].join('\n')
      const asking = progress(
        local('waiting', at(120_000), ['- [x] Open the board', '- [x] Count lines', `- [?] ${question}`]),
        turns('waiting', at(60_000), [`- [?] ${turnLine}`]),
      )
      const ledger = observeQuestions(emptyQuestions(), parseProgress(asking), null, [], now - 50_000, true, 'writer:0').ledger
      assert.equal(ledger.records.filter(record => record.isUnresolved && (record.source?.text ?? '').includes(question)).length, 2, name)

      // While the question is open: one card, on the page too.
      const open = buildView(parseProgress(asking), [], null, now, 0, {}, s, [], {}, ledger)
      const cards = cardsOf(open)
      assert.equal(cards.length, 1, `${name}: ${JSON.stringify(cards.map(card => [card.text, card.note]))}`)
      assert.equal(serveModel(open, [], s, new Set(), false, undefined, false, group).asks.filter(isAsk).length, 1, name)

      // The answer on the board closes the card's copy; the other copy of the question leaves with it.
      const onBoard = resolveQuestion(ledger, cards[0].questionId, now - 40_000)
      assert.deepEqual(cardsOf(buildView(parseProgress(asking), [], null, now, 0, {}, s, [], {}, onBoard)).map(card => card.text), [], `${name}: answered on the board`)

      // The answer in the agent: the skill report ticks the question and goes to done first, with
      // the hooks' block still open on it; then the hooks rewrite theirs as done. No card stays.
      const reported = progress(
        local('done', at(30_000), ['- [x] Open the board', '- [x] Count lines', `- [x] ${question}`]),
        turns('waiting', at(60_000), [`- [?] ${turnLine}`]),
      )
      const answered = progress(
        local('done', at(30_000), ['- [x] Open the board', '- [x] Count lines', `- [x] ${question}`]),
        turns('done', at(10_000), ['- [x] Chose Blue']),
      )
      let after = ledger
      for (const [text, seen, phase] of [[reported, now - 20_000, 'reported'], [answered, now - 5_000, 'both done']]) {
        after = observeQuestions(after, parseProgress(text), null, [], seen, true, 'writer:1').ledger
        assert.deepEqual(cardsOf(buildView(parseProgress(text), [], null, now, 0, {}, s, [], {}, after)).map(card => card.text), [], `${name}: ${phase}`)
      }

      // An older tick answers no later ask: the skill report ticked the question before the hooks
      // asked it again, so the ask keeps its card after the hooks drop the step.
      const askedAgain = progress(
        local('done', at(600_000), ['- [x] Open the board', `- [x] ${question}`]),
        turns('waiting', at(60_000), [`- [?] ${turnLine}`]),
      )
      const droppedAgain = progress(
        local('done', at(600_000), ['- [x] Open the board', `- [x] ${question}`]),
        turns('done', at(10_000), ['- [x] Chose Blue']),
      )
      let again = observeQuestions(emptyQuestions(), parseProgress(askedAgain), null, [], now - 50_000, true, 'writer:0').ledger
      again = observeQuestions(again, parseProgress(droppedAgain), null, [], now - 5_000, true, 'writer:1').ledger
      assert.equal(cardsOf(buildView(parseProgress(droppedAgain), [], null, now, 0, {}, s, [], {}, again)).length, 1, `${name}: asked again after an older tick`)

      // The board first sees the hooks' question only after the skill report ticked it: the tick
      // is still newer than the ask, so no card stays while both blocks remain or once the hooks drop the step.
      const lateReported = observeQuestions(emptyQuestions(), parseProgress(reported), null, [], now - 20_000, true, 'writer:0').ledger
      assert.ok(lateReported.records.some(record => record.isUnresolved && record.firstObserved > now - 30_000), `${name}: first seen after the tick`)
      assert.deepEqual(cardsOf(buildView(parseProgress(reported), [], null, now, 0, {}, s, [], {}, lateReported)).map(card => card.text), [], `${name}: hidden while both blocks stay`)
      const late = observeQuestions(lateReported, parseProgress(answered), null, [], now - 5_000, true, 'writer:1').ledger
      assert.deepEqual(cardsOf(buildView(parseProgress(answered), [], null, now, 0, {}, s, [], {}, late)).map(card => card.text), [], `${name}: first seen after the tick`)

      // The skill report ticks the question and works on, newer than the hooks' block that still
      // asks it: the question stays one card while a block asks it, and leaves when the hooks drop it.
      const working = progress(
        local('working', at(30_000), ['- [x] Open the board', `- [x] ${question}`, '- [~] Apply colour']),
        turns('waiting', at(60_000), [`- [?] ${turnLine}`]),
      )
      const workingDone = progress(
        local('working', at(30_000), ['- [x] Open the board', `- [x] ${question}`, '- [~] Apply colour']),
        turns('done', at(10_000), ['- [x] Chose Blue']),
      )
      let workingLedger = observeQuestions(emptyQuestions(), parseProgress(working), null, [], now - 20_000, true, 'writer:0').ledger
      assert.equal(cardsOf(buildView(parseProgress(working), [], null, now, 0, {}, s, [], {}, workingLedger)).length, 1, `${name}: ticked while the hooks still ask`)
      workingLedger = observeQuestions(workingLedger, parseProgress(workingDone), null, [], now - 5_000, true, 'writer:1').ledger
      assert.deepEqual(cardsOf(buildView(parseProgress(workingDone), [], null, now, 0, {}, s, [], {}, workingLedger)).map(card => card.text), [], `${name}: ticked, then the hooks drop it`)

      // A tick (T1), the hooks ask again (T2), the skill report is rewritten for other work keeping
      // the old tick (T3): the hooks still ask, so the question keeps its card.
      const rewritten = progress(
        local('working', at(30_000), ['- [x] Open the board', `- [x] ${question}`, '- [~] Apply colour']),
        turns('waiting', at(60_000), [`- [?] ${turnLine}`]),
      )
      let reAsk = observeQuestions(emptyQuestions(), parseProgress(askedAgain), null, [], now - 50_000, true, 'writer:0').ledger
      reAsk = observeQuestions(reAsk, parseProgress(rewritten), null, [], now - 20_000, true, 'writer:1').ledger
      assert.equal(cardsOf(buildView(parseProgress(rewritten), [], null, now, 0, {}, s, [], {}, reAsk)).length, 1, `${name}: old tick, re-ask, unrelated rewrite`)

      // The hide: Answered, hide on the one card takes the question off the board.
      const hidden = buildView(parseProgress(asking), [], null, now, 0, {}, s, [cards[0].hideKey], {}, ledger)
      assert.deepEqual(cardsOf(hidden).map(card => card.text), [], `${name}: hidden`)
    }
  }
})

test('a done block shows under Done on the page, the terminal board and --json, never under Stopped (#1832)', async () => {
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { boardScreen, boardText, emptyBoardState } = await import('../hooks/board.ts')
  const { boardDocument } = await import('../hooks/board-json.ts')
  const { deriveRowState } = await import('../hooks/row-state.ts')

  const s = STRINGS.en
  const resume = '019a1832-2222-4222-8333-555555555555'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const updated = new Date(now - 120_000).toISOString()
  const group = { now, repoOf: () => null, versions: { board: '0.25.1', package: null }, unreadable: [] }

  const progress = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${updated} resume=${resume} -->`,
    '### Done task from skill',
    '- [x] Step one',
    '- [x] Step two',
    `<!-- /auto session=${localId} -->`,
    '',
  ].join('\n')

  const projects = parseProgress(progress)
  const view = buildView(projects, [], null, now, 0, {}, s)
  assert.equal(view.stopped.length, 0)
  assert.equal(view.recent.length, 1)

  const model = serveModel(view, [], s, new Set(), false, undefined, false, group)
  assert.equal(model.stopped.length, 0)
  assert.equal(model.view?.all.done.length, 1)
  assert.equal(model.view?.agents.find(a => a.agent === 'codex')?.done.length, 1)

  for (const printed of [
    boardText(view, [], s, { width: 100, isColor: false }),
    boardScreen(view, [], emptyBoardState, s, { width: 100, isColor: false }),
  ]) {
    assert.equal(printed.includes(s.sectionRecent), true)
    assert.equal(printed.includes('Done task from skill'), true)
    assert.equal(printed.includes(s.empty), false)
    assert.equal(printed.includes(s.stoppedCount(1)), false)
  }

  const doc = boardDocument(view, [], [], s, '', false, now, group)
  assert.equal(doc.counts.doneRecently, 1)
  assert.equal(doc.doneRecently[0]?.title, 'Done task from skill')
  assert.equal(doc.counts.stopped, 0)
  assert.equal(doc.stopped.length, 0)

  const doneTask = projects[0].tasks[0]
  assert.equal(
    deriveRowState({
      auto: doneTask.auto,
      steps: doneTask.steps,
      mirror: null,
      events: { hasSessionEnd: false, lastEventAt: now - 120_000, host: 'codex' },
      liveness: 'dead',
      now,
      hasOpenAsk: false,
    }),
    'toCheck',
  )
})

test('archiving a winning row or tidying removes its hidden older twin copy so it does not resurrect (#1832)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { takeArchivable, takeTask } = await import('../hooks/blocks.ts')
  const { buildView } = await import('../hooks/view.ts')

  const s = STRINGS.en
  const resume = '019a1832-3333-4222-8333-666666666666'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const turnId = blockId('codex', resume)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const t1 = new Date(now - 120_000).toISOString()
  const t2 = new Date(now - 60_000).toISOString()

  const endedText = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=working updated=${t1} resume=${resume} -->`,
    '### Older skill copy',
    '- [~] Counting lines',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=ended updated=${t2} resume=${resume} source=turns -->`,
    '### Winning hook copy',
    '- [ ] Finished turn',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')

  const view = buildView(parseProgress(endedText), [], null, now, 0, {}, s)
  assert.equal(view.stopped.length, 1)
  const winnerArchive = view.stopped[0]?.archive
  assert.ok(winnerArchive)
  const archived = takeTask(endedText, winnerArchive, now, s)
  assert.ok(archived)
  assert.equal(parseProgress(archived.text).flatMap(p => p.tasks).length, 0)
  assert.equal(archived.entries.length, 2)

  const doneText = endedText.replace(`state=ended updated=${t2}`, `state=done updated=${t2}`).replace('- [ ] Finished turn', '- [x] Finished turn')
  const tidied = takeArchivable(doneText, now, undefined, s, true)
  assert.equal(parseProgress(tidied.text).flatMap(p => p.tasks).length, 0)
  assert.equal(tidied.entries.length, 2)

  // Asking older twin is NOT swept by takeTask so unretained [?] steps are never lost (#1832).
  const askingTwinText = endedText.replace('- [~] Counting lines', '- [?] Blue or green?')
  const askingView = buildView(parseProgress(askingTwinText), [], null, now, 0, {}, s)
  const askingArchived = takeTask(askingTwinText, askingView.stopped[0].archive, now, s)
  assert.ok(askingArchived)
  assert.equal(askingArchived.entries.length, 1)
  assert.equal(parseProgress(askingArchived.text).flatMap(p => p.tasks).length, 1)

  // sweepTwins = false (used by previewTidy / bulkTidy) removes only the targeted block.
  const singleOnly = takeTask(endedText, winnerArchive, now, s, {}, undefined, new Set(), false)
  assert.ok(singleOnly)
  assert.equal(singleOnly.entries.length, 1)
  assert.equal(parseProgress(singleOnly.text).flatMap(p => p.tasks).length, 1)

  // Older twin holding a separate hand-kept `###` task inside its markers is never swept (#1832).
  const extraTaskTwinText = endedText.replace(
    `- [~] Counting lines\n<!-- /auto session=${localId} -->`,
    `- [~] Counting lines\n### Unrelated hand-kept task\n- [ ] Keep this open work\n<!-- /auto session=${localId} -->`,
  )
  const extraTaskView = buildView(parseProgress(extraTaskTwinText), [], null, now, 0, {}, s)
  const extraTaskArchived = takeTask(extraTaskTwinText, extraTaskView.stopped[0].archive, now, s)
  assert.ok(extraTaskArchived)
  assert.equal(extraTaskArchived.entries.length, 1)
  assert.ok(extraTaskArchived.text.includes('Keep this open work'))
  assert.ok(parseProgress(extraTaskArchived.text).flatMap(p => p.tasks).some(t => t.title === 'Unrelated hand-kept task'))

  const extraTaskDoneText = extraTaskTwinText.replace(`state=ended updated=${t2}`, `state=done updated=${t2}`).replace('- [ ] Finished turn', '- [x] Finished turn')
  const extraTaskTidied = takeArchivable(extraTaskDoneText, now, undefined, s, true)
  assert.equal(extraTaskTidied.entries.length, 1)
  assert.ok(extraTaskTidied.text.includes('Keep this open work'))
  assert.ok(parseProgress(extraTaskTidied.text).flatMap(p => p.tasks).some(t => t.title === 'Unrelated hand-kept task'))

  // Row 13 (reverse-order Row-5 sweep + unrelated same-prefix session + adjacent hand-kept work + live duplicate archive).
  const row5SweepText = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${t1} resume=${resume} -->`,
    '### Done skill copy',
    '- [x] Done step',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=ended updated=${t2} resume=${resume} source=turns -->`,
    '### Ended hook copy',
    `- [ ] ${s.codexLifecycle}`,
    `<!-- /auto session=${turnId} -->`,
    '',
    `<!-- auto session=${localId} agent=codex state=working updated=${t2} resume=019a1832-9999-4222-8333-999999999999 -->`,
    '### Other conversation sharing 8-char prefix',
    '- [~] Must remain',
    `<!-- /auto session=${localId} -->`,
    '',
    '### Adjacent hand-kept task',
    '- [ ] Must remain untouched',
    '',
  ].join('\n')
  const row5Tidied = takeArchivable(row5SweepText, now, undefined, s, true)
  assert.equal(row5Tidied.entries.length, 2)
  assert.ok(row5Tidied.text.includes('Must remain'))
  assert.ok(row5Tidied.text.includes('Must remain untouched'))
  assert.ok(!row5Tidied.text.includes('Done skill copy'))
  assert.ok(!row5Tidied.text.includes('Ended hook copy'))

  // Row 13: archiving only the hidden duplicate keeps live winner writable and its row alive.
  const liveTwinText = endedText.replace(`state=ended updated=${t2}`, `state=working updated=${t2}`)
  const liveDupRemoved = takeTask(liveTwinText, { project: 'board-sitting-1125', title: 'Older skill copy', line: 4, session: localId, isDuplicate: true }, now, s)
  assert.ok(liveDupRemoved)
  assert.equal(liveDupRemoved.entries.length, 1)
  assert.ok(liveDupRemoved.text.includes('Winning hook copy'))
  assert.equal(buildView(parseProgress(liveDupRemoved.text), [], null, now, 0, {}, s).active.length, 1)

  // Row 14: cut-off (unclosed) folded twin is never removed; changed file between read and write causes takeTask to bail out.
  const unclosedTwinText = endedText.replace(`<!-- /auto session=${localId} -->`, '')
  const unclosedView = buildView(parseProgress(unclosedTwinText), [], null, now, 0, {}, s)
  assert.equal(unclosedView.stopped.length, 1)
  const takeOnUnclosedWinner = takeTask(unclosedTwinText, unclosedView.stopped[0].archive, now, s)
  assert.ok(takeOnUnclosedWinner)
  assert.equal(takeOnUnclosedWinner.entries.length, 1)
  assert.ok(takeOnUnclosedWinner.text.includes('Older skill copy'))
  const tidiedUnclosed = takeArchivable(unclosedTwinText, now, undefined, s, true)
  assert.equal(tidiedUnclosed.entries.length, 0)
  assert.ok(tidiedUnclosed.text.includes('Older skill copy'))
  assert.equal(takeTask(liveTwinText, winnerArchive, now, s), null)

  // Row 4 / Row 13 safety: mid-turn done skill block (t2 > t1) NEVER sweeps a live fresh working hooks block (t1).
  const midTurnRow4Text = [
    '# Progress',
    '',
    '## board-sitting-1125',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${t2} resume=${resume} -->`,
    '### Done skill mid-turn',
    '- [x] Report finished',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t1} resume=${resume} source=turns -->`,
    '### Live working hooks',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const midTurnTidied = takeArchivable(midTurnRow4Text, now, undefined, s, true)
  assert.equal(midTurnTidied.entries.length, 0)
  assert.ok(midTurnTidied.text.includes('Live working hooks'))
  const directTakeOnMidTurnSkill = takeTask(midTurnRow4Text, { project: 'board-sitting-1125', title: 'Done skill mid-turn', line: 4, session: localId }, now, s)
  assert.ok(directTakeOnMidTurnSkill)
  assert.equal(directTakeOnMidTurnSkill.entries.length, 1)
  assert.ok(directTakeOnMidTurnSkill.text.includes('Live working hooks'))
})

test('non-Claude ended row without a target gets send=none and no Copy answer box (#1832)', async () => {
  const { serveModel } = await import('../hooks/serve.ts')
  const s = STRINGS.en
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const endedRow = {
    key: 'board-sitting-1125::Stopped copy',
    project: 'board-sitting-1125',
    title: 'Stopped copy',
    context: '',
    done: 1,
    total: 1,
    status: s.sessionEnded,
    tone: 'quiet',
    when: '1 min ago',
    at: now - 60_000,
    isHere: false,
    auto: 'ended',
    steps: [],
    cells: [],
    left: [],
    next: null,
    due: null,
    pr: '',
    agent: 'codex',
    resume: null,
    question: null,
    handoff: '',
    archive: { project: 'board-sitting-1125', title: 'Stopped copy', line: 3, session: 'aabbccdd' },
    confirm: null,
    target: null,
  }
  const fakeView = {
    now,
    current: null,
    pr: null,
    overview: { waiting: 0, active: 0, due: 0, today: 0, idle: 0, stopped: 1 },
    focus: null,
    waiting: [],
    hidden: [],
    idle: [],
    stopped: [endedRow],
    due: [],
    active: [],
    groups: [],
    recent: [],
  }
  const model = serveModel(fakeView, [], s)
  assert.equal(model.stopped.length, 1)
  assert.equal(model.stopped[0]?.send, 'none')
  assert.equal(model.stopped[0]?.hasCopyBox, false)
})

test('after folding to one row both writers keep writing and othersNote deduplicates (#1832)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { putCodexBlock } = await import('../hooks/codex.ts')
  const { confirmTask, upsertAutoBlock } = await import('../hooks/blocks.ts')
  const { emptyMirror } = await import('../hooks/mirror.ts')
  const { othersNote } = await import('../hooks/others.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { sendPlan } = await import('../hooks/serve.ts')

  const s = STRINGS.en
  const resume = '019a1832-6666-4222-8333-666666666666'
  const owner = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const turnId = blockId('codex', resume)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const peer = { sessionId: '99990000', agent: 'codex', resume: '99990000-0000-4000-8000-000000000099' }

  const skillReport1 = {
    agent: 'codex',
    session: resume,
    project: 'Demo',
    title: 'Skill feature',
    state: 'working',
    updated: new Date(now - 90_000).toISOString(),
    steps: ['- [~] Writing code'],
  }
  const hookMirror1 = {
    ...emptyMirror(turnId, 'Demo', now - 60_000, ''),
    agent: 'codex',
    resume,
    title: 'Hook turn',
    cwd: '/tmp/demo',
    source: 'turns',
  }
  const hookMirror1WithTask = { ...hookMirror1, tasks: [{ id: '1', subject: s.codexLifecycleWorking, status: 'in_progress', waiting: null, blocked: null }] }

  let text = '# Progress\n\n## Demo\n'
  text = putCodexBlock(text, skillReport1, owner)
  text = upsertAutoBlock(text, hookMirror1WithTask, s)

  // Both writers write again cleanly: no BLOCK_CONFLICT / BLOCK_NOT_VISIBLE, still 2 blocks and 1 row.
  text = putCodexBlock(text, { ...skillReport1, updated: new Date(now - 30_000).toISOString(), steps: ['- [x] Writing code', '- [~] Testing'] }, owner)
  text = upsertAutoBlock(text, { ...hookMirror1WithTask, updated: now - 15_000 }, s)

  const blocks = parseProgress(text).flatMap(p => p.tasks)
  assert.equal(blocks.length, 2)

  const liveView = buildView(parseProgress(text), [], null, now, 0, {}, s)
  assert.equal(liveView.active.length, 1)
  assert.equal(liveView.stopped.length, 0)
  const target = liveView.active[0]?.target
  assert.ok(target)
  const plan = sendPlan(target, 'Please run tests', false)
  assert.ok(plan)
  assert.equal(plan.args.includes(resume), true)

  // Also verify dir=, sendPlan, and confirmTask (confirmKey) survive when codex-local (dir: null) wins over source=turns (has dir=).
  text = putCodexBlock(text, { ...skillReport1, updated: new Date(now - 10_000).toISOString(), steps: ['- [x] Writing code', '- [~] Testing'] }, owner)
  const skillWinnerView = buildView(parseProgress(text), [], null, now, 0, {}, s)
  assert.equal(skillWinnerView.active.length, 1)
  const skillWinnerTarget = skillWinnerView.active[0]?.target
  assert.ok(skillWinnerTarget?.dir)
  assert.equal(sendPlan(skillWinnerTarget, 'Follow up', false)?.args.includes(resume), true)

  const endedTextWithInheritedDir = putCodexBlock(
    upsertAutoBlock('# Progress\n\n## Demo\n', { ...hookMirror1WithTask, state: 'ended', updated: now - 20_000 }, s),
    { ...skillReport1, state: 'ended', updated: new Date(now - 10_000).toISOString(), steps: ['- [~] Finish stopped step'] },
    owner,
  )
  const stoppedView = buildView(parseProgress(endedTextWithInheritedDir), [], null, now, 0, {}, s)
  assert.equal(stoppedView.stopped.length, 1)
  assert.equal(stoppedView.stopped[0]?.target?.dir, '/tmp/demo')
  assert.ok(stoppedView.stopped[0]?.confirm)
  const confirmed = confirmTask(endedTextWithInheritedDir, stoppedView.stopped[0].confirm, now, s)
  assert.ok(confirmed)
  assert.equal(confirmed.text.includes('- [x] Finish stopped step'), true)

  // othersNote lists the open conversation once (never twice).
  const openNote = othersNote(parseProgress(text), ['Demo'], peer, now, s)
  assert.ok(openNote)
  const listedLines = openNote.split('\n').filter(line => line.startsWith('- '))
  assert.equal(listedLines.length, 1)

  // Once skill marks done while hooks is waiting/ended, othersNote omits the finished conversation.
  text = putCodexBlock(text, { ...skillReport1, state: 'done', updated: new Date(now - 5_000).toISOString(), steps: ['- [x] Writing code', '- [x] Testing'] }, owner)
  text = upsertAutoBlock(text, { ...hookMirror1WithTask, state: 'ended', updated: now - 1_000, tasks: [{ id: '1', subject: s.codexLifecycle, status: 'todo', waiting: null, blocked: null }] }, s)
  assert.equal(othersNote(parseProgress(text), ['Demo'], peer, now, s), null)
})

test('folded twin handoffs, takeArchivable staleMs, and collectFinished foldOptions (#1832 bot P1 fixes)', async () => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { sessionPushNote } = await import('../hooks/others.ts')
  const { takeArchivable } = await import('../hooks/blocks.ts')
  const { collectFinished } = await import('../hooks/board-json.ts')

  const s = STRINGS.en
  const resume = '019a1832-7777-4222-8333-777777777777'
  const localSession = createHash('sha256').update(`codex:${resume}`).digest('hex')
  const localId = localSession.slice(0, 8)
  const turnId = blockId('codex', resume)
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const tOld = new Date(now - 120_000).toISOString()
  const tMid = new Date(now - 60_000).toISOString()
  const t13h = new Date(now - 13 * 3600_000).toISOString()

  // 1. Folded twin Handoff: / Transferred / running still push once, while losing done twin emits no finished notice.
  const pushBoard = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${tOld} resume=${resume} -->`,
    '### Skill task',
    '- [x] Done step - Handed to reviewer',
    '- [>] Ping @reviewer for smoke check',
    '> Handoff: @reviewer — review PR',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${tMid} resume=${resume} source=turns -->`,
    '### Hook turn',
    `- [ ] ${s.codexLifecycleWorking}`,
    '> Handoff: @reviewer — review PR',
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  const push = sessionPushNote(parseProgress(pushBoard), ['Demo'], { sessionId: 'rev12345', agent: 'reviewer', title: 'Review work', steps: ['- [?] Waiting for Skill task'] }, new Set(), now, s)
  assert.ok(push.note)
  assert.equal(push.keys.filter(k => k.startsWith('handoff:')).length, 3)
  assert.equal(push.keys.some(k => k.startsWith('waited:')), false)

  // 2. takeArchivable forwards custom staleMs into pickTwinWinner / outrankedBy.
  const archiveBoard = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${t13h} resume=${resume} -->`,
    '### Old done skill',
    '- [x] Done step',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${t13h} resume=${resume} source=turns -->`,
    '### 13h working hook',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  assert.equal(takeArchivable(archiveBoard, now, undefined, s).entries.length, 2)
  assert.equal(takeArchivable(archiveBoard, now, undefined, s, false, undefined, undefined, { staleMs: 24 * 3600_000 }).entries.length, 0)

  // 3. collectFinished honours staleMs and gone when deduplicating twin blocks.
  const { blockKey } = await import('../hooks/session-liveness.ts')
  const finishedBoard = [
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=${localId} agent=codex source=codex-local owner=${localSession} state=done updated=${tMid} resume=${resume} -->`,
    '### Done skill twin',
    '- [x] All done',
    `<!-- /auto session=${localId} -->`,
    '',
    `<!-- auto session=${turnId} agent=codex state=working updated=${tOld} resume=${resume} source=turns agentpid=43210 agentstarted=1700000 -->`,
    '### Older working hook twin',
    `- [ ] ${s.codexLifecycleWorking}`,
    `<!-- /auto session=${turnId} -->`,
    '',
  ].join('\n')
  assert.equal(collectFinished(finishedBoard, [], [], 7, now).length, 0)
  assert.equal(collectFinished(finishedBoard, [], [], 7, now, undefined, '', false, { staleMs: 60_000 }).length, 1)
  assert.equal(collectFinished(finishedBoard, [], [], 7, now, undefined, '', false, { gone: new Set([blockKey({ agent: 'codex', session: turnId, resume, agentPid: 43210, agentStarted: 1700000 })]) }).length, 1)
})

test('sessionPushNote keeps handoff keys stable when the twin winner changes and honours legacy block-id keys (#2307)', async () => {
  const { parseProgress } = await import('../hooks/parse.ts')
  const { sessionPushNote } = await import('../hooks/others.ts')

  const s = STRINGS.en
  const resume = '019a2307-1111-4222-8333-111111111111'
  const resumeOther = '019a2307-2222-4222-8333-222222222222'
  const now = Date.now()
  const tOld = new Date(now - 120_000).toISOString()
  const tMid = new Date(now - 60_000).toISOString()
  const tNew = new Date(now - 10_000).toISOString()
  const own = { sessionId: 'rev23070', agent: 'reviewer', title: 'Review PR', steps: ['- [?] Waiting for Codex'] }

  const skillBlock = [
    `<!-- auto session=aaaa1111 agent=codex source=codex-local owner=${'a'.repeat(64)} state=done updated=${tMid} resume=${resume} -->`,
    '### Skill task',
    '- [x] Done step - Handed to reviewer',
    '- [>] Ping @reviewer for smoke check',
    '> Handoff: @reviewer — finish rollout',
    '<!-- /auto session=aaaa1111 -->',
  ].join('\n')
  const hookWaiting = [
    `<!-- auto session=bbbb2222 agent=codex source=turns state=waiting updated=${tOld} resume=${resume} -->`,
    '### Hook turn',
    '- [?] Need another check',
    '- [x] Done step - Handed to reviewer',
    '- [>] Ping @reviewer for smoke check',
    '> Handoff: @reviewer — finish rollout',
    '<!-- /auto session=bbbb2222 -->',
  ].join('\n')
  const hookWorking = [
    `<!-- auto session=bbbb2222 agent=codex source=turns state=working updated=${tNew} resume=${resume} -->`,
    '### Hook turn',
    `- [ ] ${s.codexLifecycleWorking}`,
    '- [x] Done step - Handed to reviewer',
    '- [>] Ping @reviewer for smoke check',
    '> Handoff: @reviewer — finish rollout',
    '<!-- /auto session=bbbb2222 -->',
  ].join('\n')

  // 1. Call 1 (skill winner aaaa1111) -> Call 2 (hook winner bbbb2222) -> Call 3 (skill block removed).
  const call1 = sessionPushNote(parseProgress(`# Progress\n\n## Demo\n${skillBlock}\n\n${hookWaiting}\n`), ['Demo'], own, new Set(), now, s)
  const handoffKeys = call1.keys.filter(k => k.startsWith('handoff:'))
  assert.equal(handoffKeys.length, 3)

  const flippedProjects = parseProgress(`# Progress\n\n## Demo\n${skillBlock}\n\n${hookWorking}\n`)
  const call2 = sessionPushNote(flippedProjects, ['Demo'], own, new Set(call1.keys), now, s)
  assert.deepEqual(call2, { note: null, keys: [] })

  const archivedProjects = parseProgress(`# Progress\n\n## Demo\n${hookWorking}\n`)
  const call3 = sessionPushNote(archivedProjects, ['Demo'], own, new Set(call1.keys), now, s)
  assert.deepEqual(call3, { note: null, keys: [] })

  // 2. Legacy block-id keys saved under the earlier twin block (aaaa1111) suppress the newer winner (bbbb2222),
  //    migrate to conversation-scoped keys without emitting a note, and stay suppressed after aaaa1111 is archived.
  const legacyKeys = [
    '@reviewer — finish rollout',
    'Done step - Handed to reviewer',
    'Ping @reviewer for smoke check',
  ].map(text => `handoff:aaaa1111:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`)
  const migrated = sessionPushNote(flippedProjects, ['Demo'], own, new Set(legacyKeys), now, s)
  assert.equal(migrated.note, null)
  assert.deepEqual(migrated.keys, handoffKeys)
  assert.deepEqual(sessionPushNote(archivedProjects, ['Demo'], own, new Set([...legacyKeys, ...migrated.keys]), now, s), { note: null, keys: [] })

  // 2b. deliverTurnEvent persists migrated conversation keys when pushResult.note is null so archiving aaaa1111 stays silent.
  const { deliverTurnEvent } = await import('../scripts/hook-delivery.ts')
  const { sha256 } = await import('../hooks/sha256.ts')
  const sandbox = mkdtempSync(join(tmpdir(), 'ab-2307-delivery-'))
  try {
    const geminiSession = '019a2307-9999-4222-8333-999999999999'
    const owner = sha256(`gemini:${geminiSession}`)
    const recordFile = join(sandbox, 'sessions', `${owner}.json`)
    const progress = join(sandbox, 'progress.md')
    const geminiTexts = ['@gemini — finish rollout', 'Done step - Handed to gemini', 'Ping @gemini for smoke check']
    const geminiLegacyKeys = geminiTexts.map(text => `handoff:aaaa1111:${sha256(text).slice(0, 16)}`)
    const expectedConvKeys = geminiTexts.map(text => `handoff:conv:${sha256(`codex\u0000${resume}`).slice(0, 16)}:${sha256(text).slice(0, 16)}`)
    const files = new Map([
      [progress, `# Progress\n\n## Demo\n${skillBlock.replaceAll('reviewer', 'gemini')}\n\n${hookWorking.replaceAll('reviewer', 'gemini')}\n`],
      [recordFile, `${JSON.stringify({ pushed: geminiLegacyKeys }, null, 2)}\n`],
    ])
    const turnArgs = () => ({
      mode: '--codex-event', agent: 'gemini', event: 'BeforeAgent', session: geminiSession,
      report: { project: 'Demo', title: 'Review PR', steps: ['- [?] Waiting for Codex'] },
      raw: {}, folder: sandbox, base: null, progress, home: sandbox, root: sandbox, hookDeadline: Date.now() + 5000,
      s, hash: text => sha256(text), readLocal: file => files.get(file) ?? null,
      atomic: (file, text) => { files.set(file, text) }, checkDeadline: () => {}, hereNames: () => ['Demo'],
    })
    assert.equal(await deliverTurnEvent(turnArgs()), false)
    const persisted = JSON.parse(files.get(recordFile) ?? '{}').pushed ?? []
    for (const old of geminiLegacyKeys) assert.ok(!persisted.includes(old), `expected replaced legacy key ${old} removed`)
    for (const key of expectedConvKeys) assert.ok(persisted.includes(key), `expected migrated key ${key}`)
    files.set(progress, `# Progress\n\n## Demo\n${hookWorking.replaceAll('reviewer', 'gemini')}\n`)
    assert.equal(await deliverTurnEvent(turnArgs()), false)
    assert.deepEqual(JSON.parse(files.get(recordFile) ?? '{}').pushed, persisted)

    // 2c. Full 64-entry pushed history replaces legacy keys in place without evicting an older question key.
    const askText = '@gemini — approve merge?'
    const questionKey = `ask:qqqq0000:${sha256(askText).slice(0, 16)}`
    const askBlock = [
      `<!-- auto session=qqqq0000 agent=codex source=codex-local state=waiting updated=${tNew} -->`,
      '### Open ask',
      `- [?] ${askText}`,
      '<!-- /auto session=qqqq0000 -->',
    ].join('\n')
    const manySteps = Array.from({ length: 63 }, (_, i) => `- [>] Ping @gemini item ${i}`).join('\n')
    const fullLegacyKeys = Array.from({ length: 63 }, (_, i) => `handoff:aaaa1111:${sha256(`Ping @gemini item ${i}`).slice(0, 16)}`)
    const fullConvKeys = Array.from({ length: 63 }, (_, i) => `handoff:conv:${sha256(`codex\u0000${resume}`).slice(0, 16)}:${sha256(`Ping @gemini item ${i}`).slice(0, 16)}`)
    const skillFull = [
      `<!-- auto session=aaaa1111 agent=codex source=codex-local owner=${'a'.repeat(64)} state=done updated=${tMid} resume=${resume} -->`,
      '### Skill full',
      manySteps,
      '<!-- /auto session=aaaa1111 -->',
    ].join('\n')
    const hookFull = [
      `<!-- auto session=bbbb2222 agent=codex source=turns state=working updated=${tNew} resume=${resume} -->`,
      '### Hook full',
      `- [ ] ${s.codexLifecycleWorking}`,
      manySteps,
      '<!-- /auto session=bbbb2222 -->',
    ].join('\n')
    files.set(progress, `# Progress\n\n## Demo\n${askBlock}\n\n${skillFull}\n\n${hookFull}\n`)
    files.set(recordFile, `${JSON.stringify({ pushed: [questionKey, ...fullLegacyKeys] }, null, 2)}\n`)
    assert.equal(await deliverTurnEvent(turnArgs()), false)
    const migratedFull = JSON.parse(files.get(recordFile) ?? '{}').pushed ?? []
    assert.equal(migratedFull.length, 64)
    assert.equal(migratedFull[0], questionKey)
    for (const old of fullLegacyKeys) assert.ok(!migratedFull.includes(old), `expected full-history legacy key ${old} replaced`)
    for (const key of fullConvKeys) assert.ok(migratedFull.includes(key), `expected full-history conv key ${key}`)
    files.set(progress, `# Progress\n\n## Demo\n${askBlock}\n\n${hookFull}\n`)
    assert.equal(await deliverTurnEvent(turnArgs()), false)
    assert.deepEqual(JSON.parse(files.get(recordFile) ?? '{}').pushed, migratedFull)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }

  // 3. Block without resume falls back to auto.session and still deduplicates on Call 2.
  const noResumeBoard = parseProgress([
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=cccc3333 agent=codex state=working updated=${tNew} -->`,
    '### No resume task',
    '> Handoff: @reviewer — check legacy block',
    '<!-- /auto session=cccc3333 -->',
  ].join('\n'))
  const noRes1 = sessionPushNote(noResumeBoard, ['Demo'], own, new Set(), now, s)
  assert.equal(noRes1.keys.length, 1)
  assert.ok(noRes1.keys[0].startsWith('handoff:cccc3333:'), noRes1.keys[0])
  assert.deepEqual(sessionPushNote(noResumeBoard, ['Demo'], own, new Set(noRes1.keys), now, s), { note: null, keys: [] })

  // 4. Separate conversation (resume=resumeOther) with identical handoff wording is not suppressed by resume's keys.
  const otherConvBoard = parseProgress([
    '# Progress',
    '',
    '## Demo',
    `<!-- auto session=dddd4444 agent=codex source=turns state=working updated=${tNew} resume=${resumeOther} -->`,
    '### Other conversation',
    '- [x] Done step - Handed to reviewer',
    '- [>] Ping @reviewer for smoke check',
    '> Handoff: @reviewer — finish rollout',
    '<!-- /auto session=dddd4444 -->',
  ].join('\n'))
  const otherCall = sessionPushNote(otherConvBoard, ['Demo'], own, new Set(call1.keys), now, s)
  assert.equal(otherCall.keys.filter(k => k.startsWith('handoff:')).length, 3)
  assert.ok(otherCall.note !== null)
  for (const key of otherCall.keys) assert.ok(!call1.keys.includes(key))
})

const createTwinArchiveFixture = async (agent, turnLine, { dirPath = '/work/board-sitting-2325', resume = 'resume-2325-r1' } = {}) => {
  const { blockId } = await import('../hooks/inbox.ts')
  const { cutOffSpans, shortId } = await import('../hooks/blocks.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { serveModel } = await import('../hooks/serve.ts')
  const { cutOffScopes, emptyQuestions, observeQuestions, resolveQuestion, withCaptures } = await import('../hooks/questions.ts')

  const question = 'Blue or green?'
  const s = STRINGS.en
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const at = ms => new Date(now - ms).toISOString()
  const dirAttr = dirPath === null ? '' : ` dir=${encodeURIComponent(dirPath)}`
  const dir = dirAttr
  const group = { now, repoOf: () => null, versions: { board: '0.26.0', package: null }, unreadable: [] }
  const isAsk = card => card.text === question || card.note === question
  const cardsOf = view => [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? [])].filter(isAsk)
  const localSession = createHash('sha256').update(`${agent}:${resume}`).digest('hex')
  const localId = shortId(localSession)
  const turnId = blockId(agent, resume)
  const doneLine = `- [x] ${agent === 'cursor' ? s.localAgentLifecycle : s.codexLifecycle}`
  const workingLine = `- [ ] ${agent === 'cursor' ? s.localAgentLifecycleWorking : s.codexLifecycleWorking}`
  const name = `${agent}, hooks line "${turnLine}"`

  const skillBlock = (state, ms, stepLines) => [
    `<!-- auto session=${localId} agent=${agent} source=codex-local owner=${localSession}${dirAttr} state=${state} updated=${at(ms)} resume=${resume} -->`,
    '### Colour question',
    ...stepLines,
    `<!-- /auto session=${localId} -->`,
  ]
  const hooksBlock = (state, ms, stepLines) => [
    `<!-- auto session=${turnId} agent=${agent} state=${state}${dirAttr} updated=${at(ms)} resume=${resume} source=turns -->`,
    '### Turn',
    ...stepLines,
    `<!-- /auto session=${turnId} -->`,
  ]
  const board = blocks => ['# Progress', '', '## board-sitting-2325', ...blocks.flatMap(b => [...b, ''])].join('\n')
  const gone = '# Progress\n\n## board-sitting-2325\n'

  const archiveOpen = ledger => withCaptures(
    ledger,
    ledger.records.filter(record => record.isUnresolved).map(record => ({ version: 1, disposition: 'archived', record })),
  )
  const assertNoCard = (progressText, ledger, label, checkStoppedAsking = false) => {
    const view = buildView(parseProgress(progressText), [], null, now, 0, {}, s, [], {}, ledger)
    assert.deepEqual(cardsOf(view).map(card => card.text), [], `${name}: ${label} view cards`)
    if (checkStoppedAsking) assert.equal(view.stoppedAsking ?? 0, 0, `${name}: ${label} stoppedAsking`)
    const model = serveModel(view, [], s, new Set(), false, undefined, false, group)
    assert.deepEqual(model.asks.filter(isAsk), [], `${name}: ${label} serveModel asks`)
  }
  const observe = (ledger, text, seenAt, writer = 'writer:1', frozen) =>
    observeQuestions(ledger, parseProgress(text), null, [], seenAt, true, writer, undefined, [], [], frozen).ledger

  return {
    agent,
    turnLine,
    question,
    s,
    now,
    at,
    dir,
    group,
    isAsk,
    cardsOf,
    localSession,
    localId,
    turnId,
    doneLine,
    workingLine,
    name,
    skillBlock,
    hooksBlock,
    board,
    gone,
    archiveOpen,
    assertNoCard,
    observe,
    parseProgress,
    buildView,
    cutOffSpans,
    cutOffScopes,
    emptyQuestions,
    resolveQuestion,
  }
}

test('an answered Codex or Cursor twin question seen open in both blocks stays gone after both blocks leave progress.md or archive, while a re-ask after an older tick keeps its card (#2325)', async () => {
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of ['Blue or green? — Blue or green?', 'Pick a colour — Blue or green?']) {
      const f = await createTwinArchiveFixture(agent, turnLine)
      const asking = f.board([
        f.skillBlock('waiting', 50_000, [f.workingLine, `- [?] ${f.question}`]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const reported = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const answered = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('done', 10_000, [`- [x] Turn complete`]),
      ])

      let after = f.observe(f.emptyQuestions(), asking, f.now - 50_000, 'writer:0')
      after = f.observe(after, reported, f.now - 30_000, 'writer:1')
      after = f.observe(after, answered, f.now - 5_000, 'writer:2')

      // Row 1: unarchived removal of both twin blocks
      const removed = f.observe(after, f.gone, f.now - 2_000, 'writer:3')
      f.assertNoCard(f.gone, removed, 'after-order removed')

      // Row 2: archive retention of remaining unresolved twin records
      const archived = f.archiveOpen(after)
      f.assertNoCard(f.gone, archived, 'after-order archived', true)

      // Row 8 guard: re-ask after an older tick MUST keep its card when blocks leave
      const reAskEarlyDone = f.board([
        f.skillBlock('done', 60_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 40_000, [`- [?] ${f.turnLine}`]),
      ])
      const reAskDropped = f.board([
        f.skillBlock('done', 60_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('working', 10_000, [f.workingLine]),
      ])
      let reAskLate = f.observe(f.emptyQuestions(), reAskEarlyDone, f.now - 35_000, 'writer:4')
      reAskLate = f.observe(reAskLate, reAskDropped, f.now - 8_000, 'writer:5')
      const reAskLateGone = f.observe(reAskLate, f.gone, f.now - 2_000, 'writer:6')
      const reAskLateView = f.buildView(f.parseProgress(f.gone), [], null, f.now, 0, {}, f.s, [], {}, reAskLateGone)
      assert.equal(reAskLateView.waiting.filter(f.isAsk).length, 1, `${f.name}: re-ask after older tick keeps pending card`)
      const reAskLateArchView = f.buildView(f.parseProgress(f.gone), [], null, f.now, 0, {}, f.s, [], {}, f.archiveOpen(reAskLate))
      assert.equal(reAskLateArchView.older?.filter(c => f.isAsk(c) && c.canHide).length, 1, `${f.name}: archived re-ask after older tick keeps Older card`)

      // Subcase B of Row 8: first asked & ticked at T1, then hooks re-asked at T2 > T1 and dropped at T3
      const earlierAsking = f.board([
        f.skillBlock('waiting', 70_000, [`- [?] ${f.question}`]),
      ])
      const earlierTicked = f.board([
        f.skillBlock('done', 60_000, [`- [x] ${f.question}`, f.doneLine]),
      ])
      let reAskOpen = f.observe(f.emptyQuestions(), earlierAsking, f.now - 70_000, 'writer:7')
      reAskOpen = f.observe(reAskOpen, earlierTicked, f.now - 55_000, 'writer:8')
      reAskOpen = f.observe(reAskOpen, reAskEarlyDone, f.now - 35_000, 'writer:9')
      reAskOpen = f.observe(reAskOpen, reAskDropped, f.now - 8_000, 'writer:10')
      const reAskOpenGone = f.observe(reAskOpen, f.gone, f.now - 2_000, 'writer:11')
      assert.equal(f.buildView(f.parseProgress(f.gone), [], null, f.now, 0, {}, f.s, [], {}, reAskOpenGone).waiting.filter(f.isAsk).length, 1, `${f.name}: re-ask after prior tick keeps pending card`)
    }
  }
})

test('an answered Codex or Cursor twin question first seen after the skill report ticked it stays gone after both blocks leave progress.md or archive, while another session keeps its card (#2325)', async () => {
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of ['Blue or green? — Blue or green?', 'Pick a colour — Blue or green?']) {
      const f = await createTwinArchiveFixture(agent, turnLine)
      const reported = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const answered = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('done', 10_000, [`- [x] Turn complete`]),
      ])

      let late = f.observe(f.emptyQuestions(), reported, f.now - 20_000, 'writer:0')
      late = f.observe(late, answered, f.now - 5_000, 'writer:1')

      // Row 3: unarchived removal
      const removed = f.observe(late, f.gone, f.now - 2_000, 'writer:2')
      f.assertNoCard(f.gone, removed, 'late-order removed')

      // Row 4: archive retention
      const archived = f.archiveOpen(late)
      f.assertNoCard(f.gone, archived, 'late-order archived', true)

      // Row 10 guard: non-twin ticks never close R1's unanswered hooks question
      const otherAgent = agent === 'codex' ? 'cursor' : 'codex'
      const makeTickVariant = (session, blockAgent, extraAttrs) => [
        `<!-- auto session=${session} agent=${blockAgent} source=codex-local${extraAttrs} state=done updated=${f.at(30_000)} -->`,
        '### Non-twin block',
        `- [x] ${f.question}`,
        `<!-- /auto session=${session} -->`,
      ]
      const variants = [
        [
          'other resume R2 already done',
          [
            `<!-- auto session=other222 agent=${agent} source=codex-local${f.dir} state=done updated=${f.at(30_000)} resume=resume-2325-r2 -->`,
            '### Other session',
            `- [x] ${f.question}`,
            `<!-- /auto session=other222 -->`,
          ],
        ],
        ['resume=null block', makeTickVariant('null3333', agent, f.dir)],
        ['different dir block', makeTickVariant('dir44444', agent, ` dir=${encodeURIComponent('/work/other-2325')}`)],
        ['other project dir=null', makeTickVariant('nodir555', agent, '')],
        ['other agent block', makeTickVariant('ag666666', otherAgent, `${f.dir} resume=resume-2325-r1`)],
      ]
      for (const [label, tickBlock] of variants) {
        const both = label === 'other project dir=null'
          ? [
            '# Progress',
            '',
            '## board-sitting-2325',
            ...f.hooksBlock('working', 10_000, [f.workingLine]),
            '',
            '## other-project',
            ...tickBlock,
            '',
          ].join('\n')
          : f.board([f.hooksBlock('working', 10_000, [f.workingLine]), tickBlock])
        const withR1Ask = f.board([f.hooksBlock('waiting', 50_000, [`- [?] ${f.turnLine}`])])
        let guardLedger = f.observe(f.emptyQuestions(), withR1Ask, f.now - 50_000, 'writer:3')
        guardLedger = f.observe(guardLedger, both, f.now - 10_000, 'writer:4')
        assert.equal(f.buildView(f.parseProgress(both), [], null, f.now, 0, {}, f.s, [], {}, guardLedger).waiting.filter(f.isAsk).length, 1, `${f.name}: ${label} keeps card while blocks remain`)
        const afterLeave = f.observe(guardLedger, f.gone, f.now - 2_000, 'writer:5')
        assert.equal(f.buildView(f.parseProgress(f.gone), [], null, f.now, 0, {}, f.s, [], {}, afterLeave).waiting.filter(f.isAsk).length, 1, `${f.name}: ${label} keeps pending card after leaving`)
        assert.equal(f.buildView(f.parseProgress(f.gone), [], null, f.now, 0, {}, f.s, [], {}, f.archiveOpen(guardLedger)).older?.filter(c => f.isAsk(c) && c.canHide).length, 1, `${f.name}: ${label} keeps Older card after archiving`)
      }
    }
  }
})

test('an answered Codex or Cursor twin question shows no card when the hooks block leaves or archives first and none when the skill block leaves later (#2325)', async () => {
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of ['Blue or green? — Blue or green?', 'Pick a colour — Blue or green?']) {
      const f = await createTwinArchiveFixture(agent, turnLine)
      const asking = f.board([
        f.skillBlock('waiting', 50_000, [`- [?] ${f.question}`]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const reported = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const answered = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('done', 10_000, [`- [x] Turn complete`]),
      ])
      const skillOnly = f.board([f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine])])
      const hooksOnly = f.board([f.hooksBlock('done', 10_000, [`- [x] Turn complete`])])

      for (const order of ['after', 'late']) {
        let baseLedger = order === 'after'
          ? f.observe(f.emptyQuestions(), asking, f.now - 50_000, 'writer:0')
          : f.emptyQuestions()
        baseLedger = f.observe(baseLedger, reported, f.now - 20_000, 'writer:1')
        baseLedger = f.observe(baseLedger, answered, f.now - 5_000, 'writer:2')

        // Pass 1: hooks leaves first (unarchived and archived), skill stays; Pass 2: skill leaves
        const pass1HooksGone = f.observe(baseLedger, skillOnly, f.now - 3_000, 'writer:3')
        f.assertNoCard(skillOnly, pass1HooksGone, `${order} hooks leaves first pass 1`)
        f.assertNoCard(skillOnly, f.archiveOpen(baseLedger), `${order} hooks archives first pass 1`)
        const pass2Gone = f.observe(pass1HooksGone, f.gone, f.now - 1_000, 'writer:4')
        f.assertNoCard(f.gone, pass2Gone, `${order} skill leaves later pass 2`)
        f.assertNoCard(f.gone, f.archiveOpen(pass1HooksGone), `${order} skill leaves later archived`)

        // Symmetrical: skill leaves first, hooks leaves later
        const pass1SkillGone = f.observe(baseLedger, hooksOnly, f.now - 3_000, 'writer:5')
        f.assertNoCard(hooksOnly, pass1SkillGone, `${order} skill leaves first pass 1`)
        const pass2SymGone = f.observe(pass1SkillGone, f.gone, f.now - 1_000, 'writer:6')
        f.assertNoCard(f.gone, pass2SymGone, `${order} hooks leaves later pass 2`)
      }
    }
  }
})

test('a Codex or Cursor twin question whose skill block ticked while the hooks block still asked stays open while asked or frozen and leaves when both blocks leave progress.md together (#2325)', async () => {
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of ['Blue or green? — Blue or green?', 'Pick a colour — Blue or green?']) {
      const f = await createTwinArchiveFixture(agent, turnLine)
      const asking = f.board([
        f.skillBlock('waiting', 50_000, [`- [?] ${f.question}`]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      const reportedAsking = f.board([
        f.skillBlock('done', 30_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])

      // Row 6: skill ticks while hooks still asked, then both leave together before answered is observed
      let reportedLedger = f.observe(f.emptyQuestions(), asking, f.now - 50_000, 'writer:0')
      reportedLedger = f.observe(reportedLedger, reportedAsking, f.now - 20_000, 'writer:1')
      const bothGoneAtOnce = f.observe(reportedLedger, f.gone, f.now - 5_000, 'writer:2')
      f.assertNoCard(f.gone, bothGoneAtOnce, 'both leave together after tick')
      f.assertNoCard(f.gone, f.archiveOpen(reportedLedger), 'both archive together after tick')

      // Row 9a: active working skill tick while hooks still asks keeps card open
      const workingAndAsking = f.board([
        f.skillBlock('working', 30_000, [`- [x] ${f.question}`, f.workingLine]),
        f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
      ])
      let activeLedger = f.observe(f.emptyQuestions(), asking, f.now - 50_000, 'writer:3')
      activeLedger = f.observe(activeLedger, workingAndAsking, f.now - 20_000, 'writer:4')
      assert.equal(f.buildView(f.parseProgress(workingAndAsking), [], null, f.now, 0, {}, f.s, [], {}, activeLedger).waiting.filter(f.isAsk).length, 1, `${f.name}: working skill tick keeps active ask open`)

      // Row 9b: #2102 old tick + newer hooks re-ask + unrelated working skill rewrite keeps card open
      const oldTickAndReAsk = f.board([
        f.skillBlock('working', 10_000, [f.workingLine]),
        f.hooksBlock('waiting', 40_000, [`- [?] ${f.turnLine}`]),
      ])
      let ledger2102 = f.observe(f.emptyQuestions(), f.board([
        f.skillBlock('done', 60_000, [`- [x] ${f.question}`, f.doneLine]),
        f.hooksBlock('waiting', 40_000, [`- [?] ${f.turnLine}`]),
      ]), f.now - 35_000, 'writer:5')
      ledger2102 = f.observe(ledger2102, oldTickAndReAsk, f.now - 10_000, 'writer:6')
      assert.equal(f.buildView(f.parseProgress(oldTickAndReAsk), [], null, f.now, 0, {}, f.s, [], {}, ledger2102).waiting.filter(f.isAsk).length, 1, `${f.name}: #2102 re-ask stays open`)

      // Row 9c: cut-off hooks block (frozen scope) keeps unresolved record and card open
      for (const withSkillPresent of [true, false]) {
        const hooksCut = [
          `<!-- auto session=${f.turnId} agent=${agent} state=waiting${f.dir} updated=${f.at(45_000)} resume=resume-2325-r1 source=turns -->`,
          '### Turn',
          `- [?] ${f.turnLine}`,
        ]
        const cutBoard = withSkillPresent
          ? ['# Progress', '', '## board-sitting-2325', ...f.skillBlock('working', 60_000, [f.workingLine]), '', ...hooksCut, ''].join('\n')
          : ['# Progress', '', '## board-sitting-2325', ...hooksCut, ''].join('\n')
        const cutProjects = f.parseProgress(cutBoard)
        const frozen = f.cutOffScopes(cutProjects, f.cutOffSpans(cutBoard, true))
        assert.equal(frozen.size, 1, `${f.name}: hooks scope frozen (withSkill=${withSkillPresent})`)
        const frozenLedger = f.observe(reportedLedger, cutBoard, f.now - 5_000, 'writer:7', frozen)
        assert.ok(frozenLedger.records.some(r => r.isUnresolved && r.source?.session === f.turnId), `${f.name}: frozen hooks record stays unresolved (withSkill=${withSkillPresent})`)
        const frozenView = f.buildView(cutProjects, [], null, f.now, 0, {}, f.s, [], {}, frozenLedger, undefined, [], frozen)
        assert.equal(f.cardsOf(frozenView).length, 1, `${f.name}: frozen hooks card stays visible (withSkill=${withSkillPresent})`)
      }

      // Guard: changing [?] to unchecked [ ] (todo, not [x]) in skill block alongside an
      // unrelated [x] Read files step does not close hooks twin (with or without dir)
      for (const todoDir of [null, '/work/board-sitting-2325']) {
        const tf = await createTwinArchiveFixture(agent, turnLine, { dirPath: todoDir })
        const todoAsking = tf.board([
          tf.skillBlock('waiting', 50_000, [`- [x] Read files`, `- [?] ${tf.question}`]),
          tf.hooksBlock('waiting', 45_000, [`- [?] ${tf.turnLine}`]),
        ])
        const skillTodo = tf.board([
          tf.skillBlock('working', 30_000, [`- [x] Read files`, `- [ ] ${tf.question}`]),
          tf.hooksBlock('working', 20_000, [tf.workingLine]),
        ])
        let todoLedger = tf.observe(tf.emptyQuestions(), todoAsking, tf.now - 50_000, 'writer:8')
        todoLedger = tf.observe(todoLedger, skillTodo, tf.now - 20_000, 'writer:9')
        assert.equal(tf.buildView(tf.parseProgress(skillTodo), [], null, tf.now, 0, {}, tf.s, [], {}, todoLedger).waiting.filter(tf.isAsk).length, 1, `${tf.name}: unchecked [ ] + [x] Read files keeps card while blocks remain (dir=${todoDir ?? 'none'})`)
        const todoGone = tf.observe(todoLedger, tf.gone, tf.now - 5_000, 'writer:10')
        assert.equal(tf.buildView(tf.parseProgress(tf.gone), [], null, tf.now, 0, {}, tf.s, [], {}, todoGone).waiting.filter(tf.isAsk).length, 1, `${tf.name}: unchecked [ ] + [x] Read files keeps pending card after leaving (dir=${todoDir ?? 'none'})`)
        assert.equal(tf.buildView(tf.parseProgress(tf.gone), [], null, tf.now, 0, {}, tf.s, [], {}, tf.archiveOpen(todoLedger)).older?.filter(c => tf.isAsk(c) && c.canHide).length, 1, `${tf.name}: unchecked [ ] + [x] Read files keeps Older card after archiving (dir=${todoDir ?? 'none'})`)
      }
    }
  }
})

test('a Codex or Cursor twin question resolved on the board stays gone after both blocks leave progress.md even without dir (#2325)', async () => {
  for (const agent of ['codex', 'cursor']) {
    for (const turnLine of ['Blue or green? — Blue or green?', 'Pick a colour — Blue or green?']) {
      for (const dirPath of [null, '/work/board-sitting-2325']) {
        for (const resolvedCopy of ['hooks', 'skill']) {
          const f = await createTwinArchiveFixture(agent, turnLine, { dirPath })
          const asking = f.board([
            f.skillBlock('waiting', 50_000, [`- [?] ${f.question}`]),
            f.hooksBlock('waiting', 45_000, [`- [?] ${f.turnLine}`]),
          ])
          const closedBoth = f.board([
            f.skillBlock('done', 10_000, [f.doneLine]),
            f.hooksBlock('done', 10_000, [`- [x] Turn complete`]),
          ])

          const openLedger = f.observe(f.emptyQuestions(), asking, f.now - 50_000, 'writer:0')
          const targetSession = resolvedCopy === 'hooks' ? f.turnId : f.localId
          const target = openLedger.records.find(r => r.isUnresolved && r.source?.session === targetSession)
          assert.ok(target, `${f.name}: found ${resolvedCopy} record`)
          const resolvedLedger = f.resolveQuestion(openLedger, target.id, f.now - 30_000)
          const droppedBoth = f.observe(resolvedLedger, closedBoth, f.now - 10_000, 'writer:1')

          // Unarchived settled removal after both blocks drop & leave
          const removed = f.observe(droppedBoth, f.gone, f.now - 2_000, 'writer:2')
          f.assertNoCard(f.gone, removed, `resolved-${resolvedCopy}-dir-${dirPath ?? 'none'} removed`)

          // Archive retention on open sibling record before gone
          const archived = f.archiveOpen(droppedBoth)
          f.assertNoCard(f.gone, archived, `resolved-${resolvedCopy}-dir-${dirPath ?? 'none'} archived`, true)
        }
      }
    }
  }
})

test('a question whose line was gone and that is asked again in the same words is one open question (#2680)', async () => {
  const { parseProgress } = await import('../hooks/parse.ts')
  const { buildView } = await import('../hooks/view.ts')
  const { emptyQuestions, observeQuestions } = await import('../hooks/questions.ts')
  const now = Date.parse('2026-11-24T16:10:00.000Z')
  const words = 'Ship it today or on Monday?'
  const block = (session, state, steps, minutes) => [`<!-- auto session=${session} agent=codex state=${state} updated=${new Date(now - minutes * 60_000).toISOString()} resume=${session}-1111-4222-8333-555555555555 -->`,
    `### Task ${session}`, ...steps, `<!-- /auto session=${session} -->`, '']
  // Two sessions ask the same words, and the second asks them on two lines.
  const other = block('019a2222', 'waiting', [`- [?] ${words}`, `- [?] ${words}`], 9)
  const boardOf = (state, steps, minutes) => parseProgress(['# Progress', '', '## Demo', ...block('019a1111', state, steps, minutes), ...other].join('\n'))
  const open = (ledger, session) => ledger.records.filter(one => one.isUnresolved && one.source.session === session).length
  let ledger = emptyQuestions()
  const pass = (state, steps, minutes) => {
    const progress = boardOf(state, steps, minutes)
    ledger = observeQuestions(ledger, progress, null, [], now - minutes * 60_000, true, 'writer:1').ledger
    assert.equal(open(ledger, '019a2222'), 2)
    return buildView(progress, [], null, now, 0, {}, STRINGS.en, [], {}, ledger).waiting.filter(one => one.sessionId?.startsWith('019a1111')).length
  }
  assert.equal(pass('waiting', [`- [?] ${words}`], 8), 1)
  for (const minutes of [7, 5]) {
    pass('working', ['- [~] Update the guide'], minutes)
    assert.equal(open(ledger, '019a1111'), 1)
    assert.equal(pass('waiting', [`- [?] ${words}`], minutes - 1), 1)
    assert.equal(open(ledger, '019a1111'), 1)
  }
  assert.equal(pass('working', [`- [x] ${words}`], 3), 0)
  assert.equal(open(ledger, '019a1111'), 0)
})
