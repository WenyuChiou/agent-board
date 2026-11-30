import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classify, collaboratorLogins, fetchContext, fetchMilestoneRaw, fetchQueue, findStaleLanes, formatLanes, formatMilestoneWork, formatQueue,
  loadBundleSources, loadReviewers, main, parseArgs, parseReviewers, parseWorktrees, pickMilestone, readAway, readClaims, readyCheckOf,
  summarizeMilestoneWork,
} from '../scripts/review-queue.mjs'

const head = 'abcdef0123456789abcdef0123456789abcdef01'
const oldHead = '1234567890123456789012345678901234567890'
const now = '2026-10-20T12:00:00Z'
const pull = (number, fields = {}) => ({
  number, title: `Synthetic change ${number}`, author: { login: 'alice' }, body: '', isDraft: false,
  headRefOid: head, mergeStateStatus: 'CLEAN', additions: 10, deletions: 5, ...fields,
})
const comment = (body, created_at = '2026-10-20T09:00:00Z', id = 1) => ({ body, created_at, id })
const ready = (sha = head, at, id) => comment(`Ready for review ${sha}`, at, id)
// A verdict names its reviewer, as RULES R2 asks; an approval with no name is none (#1974).
const verdict = (kind, sha = head, at, id) => comment(`Review: ${kind} ${sha} by fixture-reviewer`, at, id)
const by = (login, item) => ({ ...item, user: { login } })
// The extra GitHub lookups and the bundle sources, empty: a test of the queue alone must not reach for them.
const noContext = () => ({ roadmapComments: [], collaborators: [], claimed: [], notes: [] })
const noBundle = () => ({ sources: new Set(), note: null })
const quiet = { context: noContext, bundle: noBundle }

test('a pull request whose Ready comment is for its head and has no verdict after it waits on a reviewer', () => {
  const prs = [pull(1, { body: 'Author: `bot-one`, branch' })]
  const comments = { 1: [ready(head.slice(0, 7))] }
  const before = structuredClone({ prs, comments })
  const queue = classify(prs, comments, now)
  assert.equal(queue.needsReviewer.length, 1)
  assert.equal(queue.needsReviewer[0].author, 'bot-one')
  assert.equal(queue.needsReviewer[0].hours, 3)
  assert.deepEqual(queue.approved, [])
  assert.deepEqual({ prs, comments }, before)
})

test('a Ready comment for an older head does not put a pull request in the reviewer queue', () => {
  const queue = classify([pull(1)], { 1: [ready(oldHead)] }, now)
  assert.deepEqual(queue.needsReviewer, [])
  assert.equal(queue.waitingForAuthor[0].number, 1)
})

test('a verdict for an older head does not count against a Ready for the current head', () => {
  const queue = classify([pull(1)], { 1: [ready(head, '2026-10-20T08:00:00Z'), verdict('APPROVE', oldHead, '2026-10-20T10:00:00Z')] }, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [1])
  assert.deepEqual(queue.approved, [])
})

test('a conflicted pull request is listed as needing main before anything else', () => {
  const prs = [pull(1, { mergeStateStatus: 'DIRTY' }), pull(2, { mergeStateStatus: 'DIRTY' })]
  const comments = { 1: [ready()], 2: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z')] }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsMain.map(item => item.number), [1, 2])
  assert.equal(queue.needsMain[0].detail, 'no CI runs until main is merged')
  assert.deepEqual(queue.needsReviewer, [])
  assert.deepEqual(queue.approved, [])
  assert.match(formatQueue(queue), /^No pull requests need a reviewer\./)
})

test('a pull request that is only behind main is queued for review like any other', () => {
  const prs = [pull(1, { mergeStateStatus: 'BEHIND' }), pull(2, { mergeStateStatus: 'BEHIND' })]
  const comments = { 1: [ready()], 2: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z')] }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsMain, [])
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [1])
  assert.deepEqual(queue.approved.map(item => item.number), [2])
})

test('an approved release pull request that is behind main waits for main instead of being listed to merge', () => {
  const comments = { 1: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z')], 2: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z')] }
  const release = { title: 'chore(release): Agent Board 9.9.9' }
  const queue = classify([pull(1, { ...release, behindBy: 3 }), pull(2, { ...release, behindBy: 0 })], comments, now)
  assert.deepEqual(queue.approved.map(item => item.number), [2])
  assert.deepEqual(queue.needsMain.map(item => item.number), [1])
  assert.match(queue.needsMain[0].detail, /merge main first/)
  // An ordinary pull request that is behind main is unchanged.
  assert.deepEqual(classify([pull(3, { behindBy: 3 })], { 3: comments[1] }, now).approved.map(item => item.number), [3])
})

test('fetching compares only a release pull request with main to learn how far behind it is', () => {
  const calls = []
  const run = (program, args) => {
    calls.push(args)
    if (args[0] === 'pr') return JSON.stringify([pull(1, { title: 'chore(release): Agent Board 9.9.9' }), pull(2)])
    if (args.includes('--jq') && args.includes('.behind_by')) return '4\n'
    return ''
  }
  const data = fetchQueue({ repo: 'alice/board' }, { run })
  assert.deepEqual(data.prs.map(pr => pr.behindBy), [4, undefined])
  const compares = calls.filter(args => args.at(-1)?.includes('/compare/'))
  assert.equal(compares.length, 1)
  // behind_by counts the base's commits missing from the head, so main is the base and the release head the head.
  assert.equal(compares[0].at(-1), `repos/alice/board/compare/main...${head}`)
  const failing = (program, args) => {
    if (args[0] === 'pr') return JSON.stringify([pull(1, { title: 'chore(release): Agent Board 9.9.9' })])
    if (args.includes('.behind_by')) throw new Error('network')
    return ''
  }
  const unsure = fetchQueue({ repo: 'alice/board' }, { run: failing })
  assert.equal(unsure.prs[0].behindBy, null)
  const comments = { 1: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z')] }
  const queue = classify(unsure.prs, comments, now)
  assert.deepEqual(queue.approved, [])
  assert.match(queue.needsMain[0].detail, /could not check/)
})

test('the reviewer queue lists the smallest pull request first and marks one Ready for more than four hours', () => {
  const prs = [pull(1, { additions: 30 }), pull(2, { additions: 3 }), pull(3, { additions: 3 })]
  const comments = { 1: [ready(head, '2026-10-20T06:00:00Z')], 2: [ready(head, '2026-10-20T08:00:00Z')], 3: [ready(head, '2026-10-20T07:59:59Z')] }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [3, 2, 1])
  assert.deepEqual(queue.needsReviewer.map(item => item.isOverFourHours), [true, false, true])
  assert.match(formatQueue(queue), /#3  8 lines  alice  Synthetic change 3  Ready 4\.0 h over 4 h/)
})

test('a Reviewing comment after the Ready names who took the review', () => {
  const comments = { 1: [comment('Reviewing: alice', '2026-10-20T07:00:00Z'), ready(head, '2026-10-20T08:00:00Z'), comment(`Reviewing: ${head} by bot-one`, '2026-10-20T10:30:00Z')] }
  const queue = classify([pull(1)], comments, now)
  assert.equal(queue.needsReviewer[0].takenBy, 'bot-one')
  assert.match(formatQueue(queue), /taken by bot-one/)
})

test('a Reviewing comment from the pull request author does not count as taken, even from the shared login', () => {
  const prs = [pull(1, { body: 'Author: codex (x), branch' })]
  const own = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', taking('codex (x)', '2026-10-20T10:30:00Z'))] }, now)
  assert.equal(own.needsReviewer[0].takenBy, null)
  assert.equal(own.needsReviewer[0].lapsedBy, null)
  const other = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', taking('claude', '2026-10-20T10:30:00Z'))] }, now)
  assert.equal(other.needsReviewer[0].takenBy, 'claude')
})

test('a Reviewing claim holds only the head it names (owner, 2026-11-12)', () => {
  const prs = [pull(1, { body: 'Author: codex (x), branch' })]
  const at = '2026-10-20T11:00:00Z'
  for (const body of [`Reviewing: ${oldHead} by claude`, 'Reviewing: claude', `Reviewing: ${head.slice(0, 6)} by claude`, `Reviewing: ${head} claude`, `Reviewing: ${head.slice(0, 7)} (desktop)`, `Reviewing: ${head} by-claude`, `Reviewing: ${head} by `]) {
    const queue = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), comment(body, at)] }, now)
    assert.deepEqual([queue.needsReviewer[0].takenBy, queue.needsReviewer[0].lapsedBy], [null, null], body)
  }
  for (const body of [`Reviewing: ${head} by claude`, `Reviewing: \`${head.slice(0, 7)}\` by claude`, `Reviewing: ${head} By claude`]) {
    const queue = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), comment(body, at)] }, now)
    assert.equal(queue.needsReviewer[0].takenBy, 'claude', body)
  }
  // The open-review count follows the same rule: a claim on an earlier head leaves its reviewer free.
  const one = { maxOpenReviews: 1, rules: [{ authors: ['*'], reviewers: ['claude', 'bot-one'] }] }
  const both = [pull(1, { body: 'Author: codex, branch' }), pull(2)]
  const stale = classify(both, { 1: [ready()], 2: [comment(`Reviewing: ${oldHead} by claude`, at)] }, now, one)
  assert.equal(stale.needsReviewer[0].suggested, 'claude')
  const held = classify(both, { 1: [ready()], 2: [comment(`Reviewing: ${head} by claude`, at)] }, now, one)
  assert.equal(held.needsReviewer[0].suggested, 'bot-one')
  // A late verdict on an earlier head does not answer the claim on the current one; a verdict on the current head does.
  const late = classify(both, { 1: [ready()], 2: [comment(`Reviewing: ${head} by claude`, at), comment(`Review: REQUEST CHANGES ${oldHead} by claude`, '2026-10-20T11:30:00Z')] }, now, one)
  assert.equal(late.needsReviewer[0].suggested, 'bot-one')
  const done = classify(both, { 1: [ready()], 2: [comment(`Reviewing: ${head} by claude`, at), comment(`Review: REQUEST CHANGES ${head} by claude`, '2026-10-20T11:30:00Z')] }, now, one)
  assert.equal(done.needsReviewer[0].suggested, 'claude')
})

test('only a verdict from the same agent, lane included, answers a claim on the head', () => {
  const prs = [pull(1, { body: 'Author: claude, branch' })]
  const claim = comment(`Reviewing: ${head} by codex (desktop)`, '2026-10-20T10:30:00Z', 2)
  const after = (by, id = 3) => [ready(head, '2026-10-20T08:00:00Z', 1), claim, comment(`Review: REQUEST CHANGES ${head} by ${by}`, '2026-10-20T11:00:00Z', id), ready(head, '2026-10-20T11:15:00Z', id + 1)]
  assert.equal(classify(prs, { 1: after('codex (cloud)') }, now).needsReviewer[0].takenBy, 'codex (desktop)')
  assert.equal(classify(prs, { 1: after('codex (desktop)') }, now).needsReviewer[0].takenBy, null)
  const one = { maxOpenReviews: 1, rules: [{ authors: ['*'], reviewers: ['codex', 'bot-one'] }] }
  const both = [pull(1, { body: 'Author: claude, branch' }), pull(2)]
  const open = by => classify(both, { 1: [ready()], 2: [comment(`Reviewing: ${head} by codex (desktop)`, '2026-10-20T11:00:00Z'), comment(`Review: REQUEST CHANGES ${head} by ${by}`, '2026-10-20T11:30:00Z', 2)] }, now, one)
  assert.equal(open('codex (cloud)').needsReviewer[0].suggested, 'bot-one')
  assert.equal(open('codex (desktop)').needsReviewer[0].suggested, 'codex')
})

test('only a verdict naming the reviewer as the claim did answers it, and a malformed claim holds nothing (#1358)', () => {
  const tick = '`'
  const prs = [pull(1, { body: 'Author: claude, branch' })]
  const both = [pull(1, { body: 'Author: claude, branch' }), pull(2)]
  const one = { maxOpenReviews: 1, rules: [{ authors: ['*'], reviewers: ['codex', 'bot-one'] }] }
  const claim = `Reviewing: ${head} by codex (desktop)`
  const verdictOn = (by, sha = head) => by === null ? [] : [comment(`Review: REQUEST CHANGES ${sha} by ${by}`, '2026-10-20T11:00:00Z', 3)]
  const takenBy = (line, by = null, sha) => classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(line, '2026-10-20T10:30:00Z', 2), ...verdictOn(by, sha), ready(head, '2026-10-20T11:15:00Z', 4)] }, now).needsReviewer[0].takenBy
  const suggested = (line, by = null, sha) => classify(both, { 1: [ready(head, '2026-10-20T09:00:00Z', 1)], 2: [comment(line, '2026-10-20T10:45:00Z', 1), ...verdictOn(by, sha)] }, now, one).needsReviewer[0].suggested
  for (const line of [`Reviewing: ${tick}${head} by codex (desktop)`, `Reviewing: ${head}${tick} by codex (desktop)`, `Reviewing: ${head} by ${tick}${tick}`, `Reviewing: ${head} by , x`, `Reviewing: ${head} by ()`, `Reviewing: ${head} by -`]) {
    assert.equal(takenBy(line), null, line)
    assert.equal(suggested(line), 'codex', line)
  }
  for (const line of [`Reviewing: ${tick}${head.slice(0, 7)}${tick} by dot`, `Reviewing: ${head} By dot`, `Reviewing:\t${head}\tby\tdot`, `Reviewing: ${head.toUpperCase()} by dot`]) assert.equal(takenBy(line), 'dot', line)
  assert.equal(takenBy(`Reviewing: ${head} by 小路`), '小路')
  for (const by of ['codex (desktop)', 'Codex  (Desktop)', `${tick}codex (desktop)${tick}`, 'codex (desktop), two notes']) {
    assert.equal(takenBy(claim, by), null, by)
    assert.equal(suggested(claim, by), 'codex', by)
  }
  for (const by of ['codex (cloud)', 'codex', 'codex, lane cloud', 'codex (desktop) - two notes', 'codex (desktop). notes']) {
    assert.equal(takenBy(claim, by), 'codex (desktop)', by)
    assert.equal(suggested(claim, by), 'bot-one', by)
  }
  assert.equal(takenBy(claim, 'codex (desktop)', oldHead), 'codex (desktop)')
  assert.equal(suggested(claim, 'codex (desktop)', oldHead), 'bot-one')
  assert.equal(takenBy(`Reviewing: ${head} by codex`, 'codex (cloud)'), 'codex')
  assert.equal(takenBy(`Reviewing: ${head} by codex`, 'codex'), null)
  const dotPr = [pull(1, { body: 'Author: dot, branch' })]
  for (const by of ['claude code', 'claude: fine']) {
    const queue = classify(dotPr, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(`Reviewing: ${head} by claude`, '2026-10-20T10:30:00Z', 2), ...verdictOn(by), ready(head, '2026-10-20T11:15:00Z', 4)] }, now)
    assert.equal(queue.needsReviewer[0].takenBy, 'claude', by)
  }
  // One comment holding the claim and its verdict leaves nothing open.
  const answeredAtOnce = `${claim}\nReview: REQUEST CHANGES ${head} by codex (desktop)`
  assert.equal(takenBy(answeredAtOnce), null)
  assert.equal(suggested(answeredAtOnce), 'codex')
  // A verdict's head and reviewer come from one line: an unnamed head verdict beside an old-head verdict naming the
  // claimant answers nothing, and a named head verdict on a later line of the comment does answer.
  const mixed = `Review: REQUEST CHANGES ${head}\nReview: APPROVE ${oldHead} by codex (desktop)`
  assert.equal(takenBy(`${claim}\n${mixed}`), 'codex (desktop)')
  assert.equal(suggested(`${claim}\n${mixed}`), 'bot-one')
  const later = (line2, at) => classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(claim, '2026-10-20T10:30:00Z', 2), comment(line2, at, 3), ready(head, '2026-10-20T11:15:00Z', 4)] }, now).needsReviewer[0].takenBy
  // Every line end the regular expressions' `m` flag knows splits the lines alike.
  for (const end of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    const lines = `Review: REQUEST CHANGES ${head}${end}Review: APPROVE ${oldHead} by codex (desktop)`
    assert.equal(later(lines, '2026-10-20T11:00:00Z'), 'codex (desktop)', JSON.stringify(end))
    assert.equal(suggested(`${claim}${end}${lines}`), 'bot-one', JSON.stringify(end))
    assert.equal(later(`Review: APPROVE ${oldHead} by dot${end}Review: REQUEST CHANGES ${head} by codex (desktop)`, '2026-10-20T11:00:00Z'), null, JSON.stringify(end))
    assert.equal(takenBy(`${claim}${end}notes`), 'codex (desktop)', JSON.stringify(end))
  }
})

test('the author’s own claim holds no review in the counts either, and a second claim by the same name does not restart its two hours', () => {
  const one = { maxOpenReviews: 1, rules: [{ authors: ['*'], reviewers: ['codex', 'bot-one'] }] }
  const own = [pull(1, { body: 'Author: claude, branch' }), pull(2, { body: 'Author: codex, branch' })]
  const queue = classify(own, { 1: [ready(head, '2026-10-20T09:00:00Z', 1)], 2: [ready(head, '2026-10-20T09:00:00Z', 1), comment(`Reviewing: ${head} by codex`, '2026-10-20T11:00:00Z', 2)] }, now, one)
  assert.equal(queue.needsReviewer[1].takenBy, null)
  assert.equal(queue.needsReviewer[0].suggested, 'codex')
  const prs = [pull(1, { body: 'Author: claude, branch' })]
  const again = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(`Reviewing: ${head} by dot`, '2026-10-20T09:00:00Z', 2), comment(`Reviewing: ${head} by dot`, '2026-10-20T11:30:00Z', 3)] }, now)
  assert.deepEqual([again.needsReviewer[0].takenBy, again.needsReviewer[0].lapsedBy], [null, 'dot'])
  // Once answered, a new claim after a new Ready holds again.
  const renewed = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(`Reviewing: ${head} by dot`, '2026-10-20T09:00:00Z', 2), comment(`Review: REQUEST CHANGES ${head} by dot`, '2026-10-20T09:30:00Z', 3), ready(head, '2026-10-20T11:00:00Z', 4), comment(`Reviewing: ${head} by dot`, '2026-10-20T11:30:00Z', 5)] }, now)
  assert.equal(renewed.needsReviewer[0].takenBy, 'dot')
})

test('a second Ready for the same head keeps the claim made after the first, and a claim lapses at two hours to the minute', () => {
  const prs = [pull(1, { body: 'Author: codex (x), branch' })]
  const again = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(`Reviewing: ${head} by claude`, '2026-10-20T10:30:00Z', 2), ready(head, '2026-10-20T11:00:00Z', 3)] }, now)
  assert.equal(again.needsReviewer[0].takenBy, 'claude')
  const answered = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z', 1), comment(`Reviewing: ${head} by claude`, '2026-10-20T10:30:00Z', 2), comment(`Review: REQUEST CHANGES ${head} by claude`, '2026-10-20T10:45:00Z', 3), ready(head, '2026-10-20T11:00:00Z', 4)] }, now)
  assert.deepEqual([answered.needsReviewer[0].takenBy, answered.needsReviewer[0].lapsedBy], [null, null])
  const edge = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), comment(`Reviewing: ${head} by claude`, '2026-10-20T10:00:00Z')] }, now)
  assert.deepEqual([edge.needsReviewer[0].takenBy, edge.needsReviewer[0].lapsedBy], [null, 'claude'])
})

test('an approval named for the pull request author does not count as approved', () => {
  const prs = [pull(1, { body: 'Author: codex (x), branch', files: [] })]
  const own = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered('codex'))] }, now)
  assert.deepEqual(own.approved, [])
  assert.deepEqual(own.approvedNow, [])
  assert.deepEqual(own.waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approval is by the author']])
  const other = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered('claude'))] }, now)
  assert.deepEqual(other.approvedNow.map(item => item.number), [1])
  assert.deepEqual(other.waitingForAuthor, [])
})

test('a reviewer the author\'s lane started new for this review counts as an approval on every tier but a release pull request, as the PR check reads it (#1375, #1974)', () => {
  // The queue reads a one-note lane as the author's own lane, so this shape is the one it would hold as self-approval.
  const fresh = by('WenyuChiou', answered('codex (started new for this review), lane codex'))
  // On the risk tier the Codex review bot's review of the head comes first (#1974).
  const bot = codexState(head, false, '2026-10-20T10:00:00Z', 5)
  const queue = (tier, title, extra = '', items = [bot, fresh]) => classify([pull(1, { body: `Author: codex, branch\nTier: ${tier}${extra}`, files: [], ...(title ? { title } : {}) })], { 1: [ready(head, '2026-10-20T08:00:00Z'), ...items] }, now)
  for (const tier of ['light', 'normal', 'risk']) {
    assert.deepEqual(queue(tier).approvedNow.map(item => item.number), [1], tier)
    assert.deepEqual(queue(tier).waitingForAuthor, [], tier)
  }
  const releaseDetail = 'approved, but a release needs a reviewer outside the maintainer\'s lane, or the owner'
  assert.deepEqual(queue('risk', 'chore(release): Agent Board 9.9.9').waitingForAuthor.map(item => [item.number, item.detail]), [[1, releaseDetail]])
  // On a release a reviewer a lane started does not count whatever its name, nor a verdict on the maintainer route (#1974).
  for (const suffix of ['', ', maintainer route']) {
    const other = by('WenyuChiou', answered(`sonnet_900 (read-only, started new for this review), lane codex${suffix}`))
    assert.deepEqual(queue('risk', 'chore(release): Agent Board 9.9.9', '', [bot, other]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, releaseDetail]], suffix)
  }
  // Nor a line with the maintainer's note and no route (#1974).
  const noted = by('WenyuChiou', answered('sonnet_900 (read-only, started new for this review by the maintainer), lane claude'))
  assert.deepEqual(queue('risk', 'chore(release): Agent Board 9.9.9', '', [bot, noted]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, releaseDetail]])
  assert.deepEqual(queue('normal', undefined, '', [noted]).approvedNow.map(item => item.number), [1])
  // A lane under risk-tier review takes the maintainer route on every tier its body names.
  for (const tier of ['light', 'normal']) {
    assert.deepEqual(queue(tier, undefined, '\nSurface: none').waitingForAuthor.map(item => item.detail), ['approved by the lane; a lane under risk-tier review takes the maintainer route'], tier)
    assert.deepEqual(queue(tier, undefined, '\nSurface: none', [noted]).approvedNow.map(item => item.number), [1], tier)
  }
  // A note is no lane: with the maintainer's note, a reviewer named like an author that names its lane is still the author.
  const laned = (name, tier = 'normal') => classify([pull(1, { body: `Author: codex (local), branch\nTier: ${tier}`, files: [] })], { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered(name))] }, now)
  assert.deepEqual(laned('codex (started new for this review by the maintainer), lane codex, maintainer route').waitingForAuthor.map(item => item.detail), ['approval is by the author'])
  assert.deepEqual(laned('codex (started new for this review), lane codex', '').waitingForAuthor.map(item => item.detail), ['approval is by the author'])
  assert.deepEqual(laned('codex (started new for this review), lane codex').approvedNow.map(item => item.number), [1])
  assert.deepEqual(laned('codex (e2e), lane codex').approvedNow.map(item => item.number), [1])
  const outside = by('WenyuChiou', answered('sonnet_900, lane claude'))
  assert.deepEqual(queue('risk', 'chore(release): Agent Board 9.9.9', '', [bot, outside]).approvedNow.map(item => item.number), [1])
  // A name with two notes is still the author's name: the queue compares it as the PR check does.
  const twoNotes = by('WenyuChiou', answered('codex (read-only, started new for this review by the maintainer), lane codex'))
  assert.deepEqual(queue('normal', undefined, '', [twoNotes]).waitingForAuthor.map(item => item.detail), ['approval is by the author'])
  const twoNotesFresh = by('WenyuChiou', answered('codex (read-only, started new for this review), lane codex'))
  assert.deepEqual(queue('', undefined, '', [twoNotesFresh]).waitingForAuthor.map(item => item.detail), ['approval is by the author'])
  for (const tier of ['light', 'normal']) assert.deepEqual(queue(tier, undefined, '', [fresh]).approvedNow.map(item => item.number), [1], tier)
  assert.deepEqual(queue('risk', undefined, '', [fresh]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approved; the Codex review bot has not reviewed this head']])
  assert.deepEqual(queue('risk', undefined, '', [codexState(oldHead, false, '2026-10-20T10:00:00Z', 5), fresh]).waitingForAuthor.map(item => item.detail), ['approved; the Codex review bot has not reviewed this head'])
  assert.deepEqual(queue('risk', undefined, '\nSurface: none').waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approved by the lane; a lane under risk-tier review takes the maintainer route']])
  // The lane's own note keeps the lane's conditions even when the line ends `, maintainer route`, as the PR check reads it.
  const mixed = by('WenyuChiou', answered('codex (started new for this review), lane codex, maintainer route'))
  assert.deepEqual(queue('risk', undefined, '\nSurface: none', [bot, mixed]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approved by the lane; a lane under risk-tier review takes the maintainer route']])
  assert.deepEqual(queue('risk', undefined, '', [mixed]).waitingForAuthor.map(item => item.detail), ['approved; the Codex review bot has not reviewed this head'])
  const maintainer = by('WenyuChiou', answered('sonnet_900 (started new for this review by the maintainer), lane claude, maintainer route'))
  assert.deepEqual(queue('risk', undefined, '\nSurface: none', [maintainer]).approvedNow.map(item => item.number), [1])
  const plain = classify([pull(1, { body: 'Author: codex, branch\nTier: normal', files: [] })], { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered('codex'))] }, now)
  assert.deepEqual(plain.waitingForAuthor.map(item => item.detail), ['approval is by the author'])
  // A line with the words that does not read as that one note is no approval, as the PR check reads it (#1974).
  const unreadable = by('WenyuChiou', answered('codex (unfinished, lane example, checked by assistant (started new for this review)'))
  for (const tier of ['normal', 'risk']) {
    assert.deepEqual(queue(tier, undefined, '', [bot, unreadable]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'the approval line cannot be read; write it in the R2 form']], tier)
    assert.deepEqual(queue(tier, undefined, '', [bot, unreadable]).approvedNow, [], tier)
  }
  // A note after a line break belongs to the next line, so the author's own name approves nothing (#1974).
  for (const broken of ['\r', '\u2028']) {
    const own = by('WenyuChiou', answered(`codex${broken}Assistant (started new for this review)`))
    assert.deepEqual(queue('normal', undefined, '', [bot, own]).waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approval is by the author']], JSON.stringify(broken))
  }
})

test('a different lane of the same base name is a different agent, not the author', () => {
  const prs = [pull(1, { body: 'Author: codex (phase1), branch', files: [] })]
  const other = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered('codex (e2e)'))] }, now)
  assert.deepEqual(other.approvedNow.map(item => item.number), [1])
  assert.deepEqual(other.waitingForAuthor, [])
  const same = classify(prs, { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', answered('codex (phase1)'))] }, now)
  assert.deepEqual(same.approved, [])
  assert.deepEqual(same.approvedNow, [])
  assert.deepEqual(same.waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'approval is by the author']])
  const taken = classify([pull(1, { body: 'Author: codex (phase1), branch' })], { 1: [ready(head, '2026-10-20T08:00:00Z'), by('WenyuChiou', taking('codex (e2e)', '2026-10-20T10:30:00Z'))] }, now)
  assert.equal(taken.needsReviewer[0].takenBy, 'codex (e2e)')
})

for (const [description, author, reviewer, isSame] of [
  ['the same multiword lane', 'Claude Code (desktop)', 'Claude Code (desktop)', true],
  ['a different multiword lane', 'Claude Code (desktop)', 'Claude Code (cloud)', false],
  ['a different multiword base', 'Claude Code (desktop)', 'Claude Review (desktop)', false],
  ['a bare multiword reviewer', 'Claude Code (desktop)', 'Claude Code', true],
  ['a bare multiword author', 'Claude Code', 'Claude Code (cloud)', true],
  ['normalized case, backticks and spacing', '`Claude   Code ( Desktop )`', '`CLAUDE\tCode (desktop)`', true],
  ['comma-separated reviewer context', 'Claude Code (desktop)', 'Claude Code (desktop), review context', true],
  ['distinct dotted names', 'agent.one', 'agent.two', false],
  ['the same dotted name', 'agent.one', 'AGENT.ONE', true],
  ['distinct punctuation prefixes', '@agent', '+agent', false],
  ['the same Unicode name', '小花', '小花', true],
  ['distinct Unicode names', '小花', '小路', false],
  ['the same Unicode lane', '小花 (桌面)', '小花 (桌面)', true],
  ['a different Unicode lane', '小花 (桌面)', '小花 (雲端)', false],
  ['a bare Unicode reviewer', '小花 (桌面)', '小花', true],
  ['matching embedded parentheses', 'Agent (research) Code (desktop)', 'Agent (research) Code (desktop)', true],
  ['a lane after embedded parentheses', 'Agent (research) Code (desktop)', 'Agent (research) Code (cloud)', false],
  ['different text after embedded parentheses', 'Agent (research) One', 'Agent (research) Two', false],
  ['embedded versus trailing parentheses', 'Agent (desktop) Code', 'Agent (desktop)', false],
  ['a lane with no separating space', 'Agent.Code(desktop)', 'Agent.Code(cloud)', false],
  ['an empty lane', 'Claude Code ()', 'Claude Code (cloud)', true],
  ['the same lane followed by prose', 'codex (e2e)', 'codex (e2e) after fix', true],
  ['a different lane followed by prose', 'codex (e2e)', 'codex (phase1) after fix', false],
  ['a multiword name followed by a sentence', 'Claude Code', 'Claude Code. No findings', true],
  ['a different multiword name followed by a sentence', 'Claude Code', 'Claude Review. No findings', false],
  ['a bare name followed by colon context', 'codex (e2e)', 'codex: ok', true],
  ['a lane followed by colon context', 'codex (e2e)', 'codex (e2e): ok', true],
  ['a different lane followed by colon context', 'codex (e2e)', 'codex (phase1): ok', false],
  ['a multiword name followed by a dash', 'Claude Code', 'Claude Code - no findings', true],
  ['a multiword name followed by an em dash', 'Claude Code', 'Claude Code — no findings', true],
  ['a dotted name followed by a sentence', 'agent.one', 'agent.one. No findings', true],
  ['a different dotted name followed by a sentence', 'agent.one', 'agent.two. No findings', false],
  ['an internal sentence-shaped dot in a name', 'Dr. Agent', 'Dr. Agent. No findings', true],
  ['an internal colon in a name', 'agent:one', 'agent:one: ok', true],
  ['distinct internal colons in names', 'agent:one', 'agent:two: ok', false],
  ['a punctuation-prefixed name followed by context', '@agent', '@agent: ok', true],
  ['a Unicode name followed by a sentence', '小花', '小花。 No findings', true],
  ['a Unicode lane followed by context', '小花 (桌面)', '小花 (桌面)： ok', true],
  ['a different Unicode lane followed by context', '小花 (桌面)', '小花 (雲端)： ok', false],
  ['an embedded-parentheses name and final lane followed by prose', 'Agent (research) Code (desktop)', 'Agent (research) Code (desktop) after fix', true],
  ['a different final lane after embedded parentheses and before prose', 'Agent (research) Code (desktop)', 'Agent (research) Code (cloud) after fix', false],
  ['the same embedded-parentheses name without a lane', 'Agent (research) Code', 'Agent (research) Code', true],
  ['a longer bare name is not a prose suffix', 'Claude Code', 'Claude Code Review', false],
  ['a matching lane followed by words is conservatively refused', 'Agent (desktop)', 'Agent (desktop) Code', true],
  ['a multiword prefix remains distinct before prose', 'Claude', 'Claude Code. No findings', false],
  ['a dotted prefix remains distinct before prose', 'agent', 'agent.one. No findings', false],
  // Round-2 reviewer ruling: ambiguous punctuation-prefix identities are refused conservatively.
  ['an ambiguous sentence-shaped longer name is refused', 'Dr', 'Dr. Agent', true],
  ['an ambiguous sentence-shaped longer name with a lane is refused', 'Dr (desktop)', 'Dr. Agent (cloud)', true],
  ['an ambiguous sentence-shaped longer name before prose is refused', 'Dr', 'Dr. Agent. No findings', true],
  ['an ambiguous dash-bearing longer name is refused', 'Agent', 'Agent — Helper', true],
  ['an ambiguous dash-bearing longer name with a lane is refused', 'Agent (desktop)', 'Agent — Helper (cloud)', true],
  ['an ambiguous dash-bearing longer name before prose is refused', 'Agent (desktop)', 'Agent — Helper (cloud): ok', true],
  ['the same dash-bearing name and lane before prose', 'Agent — Helper (desktop)', 'Agent — Helper (desktop): ok', true],
  ['different lanes of a dash-bearing name before prose', 'Agent — Helper (desktop)', 'Agent — Helper (cloud): ok', false],
  ['parenthesized detail within explicit verdict prose', 'codex (e2e)', 'codex (e2e): ok (checked)', true],
  ['arbitrary words after colon context are refused', 'Agent', 'Agent: okay', true],
  ['arbitrary words after sentence context are refused', 'Agent', 'Agent. No findingsReviewer', true],
  ['another parenthesized after phrase stays in same-lane prose', 'codex (e2e)', 'codex (e2e) after fix (tests) after rerun', true],
  ['another parenthesized after phrase stays in different-lane prose', 'codex (e2e)', 'codex (phase1) after fix (tests) after rerun', false],
  ['round-2 lane followed by LGTM', 'codex (e2e)', 'codex (e2e). LGTM', true],
  ['round-2 lane followed by looks good', 'codex (e2e)', 'codex (e2e): looks good', true],
  ['round-2 multiword name followed by LGTM', 'Claude Code', 'Claude Code. LGTM', true],
  ['round-2 multiword name followed by looks good', 'Claude Code', 'Claude Code - looks good', true],
  ['round-2 semicolon no issues', 'Claude Code', 'Claude Code; no issues', true],
  ['round-2 bare name followed by looks good', 'codex', 'codex. Looks good', true],
  ['different lane before LGTM', 'codex (e2e)', 'codex (phase1). LGTM', false],
  ['different lane before arbitrary words', 'codex (e2e)', 'codex (phase1) following checks', false],
  ['same lane before arbitrary words', 'codex (e2e)', 'codex (e2e) following checks', true],
  ['bare author before explicit lane and prose', 'codex', 'codex (phase1) following checks', true],
  ['same lane before adjacent punctuation and no whitespace', 'codex (e2e)', 'codex (e2e):looks good', false],
  ['an adjacent multiword extension after a lane', 'Agent (desktop)', 'Agent (desktop)Code', false],
  ['an unspaced full-width punctuation remains in the identity', '小花', '小花。Agent', false],
  ['a leading spaced en dash before arbitrary prose', 'Claude Code', 'Claude Code – verified', true],
  ['a different full multiword base before arbitrary prose', 'Claude Code', 'Claude Review; verified', false],
  ['embedded parentheses before a matching final lane and arbitrary prose', 'Agent (research) Code (desktop)', 'Agent (research) Code (desktop) checked', true],
  ['embedded parentheses before a different final lane and arbitrary prose', 'Agent (research) Code (desktop)', 'Agent (research) Code (cloud) checked', false],
  ['punctuation . before arbitrary prose', 'codex', 'codex. reviewed', true],
  ['punctuation . at the end', 'codex', 'codex.', true],
  ['punctuation . without a following boundary', 'codex', 'codex.reviewer', false],
  ['punctuation : before arbitrary prose', 'codex', 'codex: reviewed', true],
  ['punctuation : at the end', 'codex', 'codex:', true],
  ['punctuation : without a following boundary', 'codex', 'codex:reviewer', false],
  ['punctuation ; before arbitrary prose', 'codex', 'codex; reviewed', true],
  ['punctuation ; at the end', 'codex', 'codex;', true],
  ['punctuation ; without a following boundary', 'codex', 'codex;reviewer', false],
  ['punctuation ! before arbitrary prose', 'codex', 'codex! reviewed', true],
  ['punctuation ! at the end', 'codex', 'codex!', true],
  ['punctuation ! without a following boundary', 'codex', 'codex!reviewer', false],
  ['punctuation ? before arbitrary prose', 'codex', 'codex? reviewed', true],
  ['punctuation ? at the end', 'codex', 'codex?', true],
  ['punctuation ? without a following boundary', 'codex', 'codex?reviewer', false],
  ['punctuation 。 before arbitrary prose', 'codex', 'codex。 reviewed', true],
  ['punctuation 。 at the end', 'codex', 'codex。', true],
  ['punctuation 。 without a following boundary', 'codex', 'codex。reviewer', false],
  ['punctuation ！ before arbitrary prose', 'codex', 'codex！ reviewed', true],
  ['punctuation ！ at the end', 'codex', 'codex！', true],
  ['punctuation ！ without a following boundary', 'codex', 'codex！reviewer', false],
  ['punctuation ？ before arbitrary prose', 'codex', 'codex？ reviewed', true],
  ['punctuation ？ at the end', 'codex', 'codex？', true],
  ['punctuation ？ without a following boundary', 'codex', 'codex？reviewer', false],
  ['punctuation ： before arbitrary prose', 'codex', 'codex： reviewed', true],
  ['punctuation ： at the end', 'codex', 'codex：', true],
  ['punctuation ： without a following boundary', 'codex', 'codex：reviewer', false],
  ['punctuation ； before arbitrary prose', 'codex', 'codex； reviewed', true],
  ['punctuation ； at the end', 'codex', 'codex；', true],
  ['punctuation ； without a following boundary', 'codex', 'codex；reviewer', false],
]) {
  test(`approval and Reviewing compare ${description} using the complete agent identity`, () => {
    const prs = [pull(1, { body: `Author: ${author}, branch`, files: [] })]
    const start = ready(head, '2026-10-20T08:00:00Z')
    const approval = classify(prs, { 1: [start, by('WenyuChiou', answered(reviewer))] }, now)
    assert.deepEqual(approval.approved.map(item => item.number), isSame ? [] : [1])
    assert.deepEqual(approval.approvedNow.map(item => item.number), isSame ? [] : [1])
    assert.deepEqual(approval.waitingForAuthor.map(item => item.detail), isSame ? ['approval is by the author'] : [])
    const reviewing = classify(prs, { 1: [start, by('WenyuChiou', taking(reviewer, '2026-10-20T10:30:00Z'))] }, now)
    assert.equal(reviewing.needsReviewer[0].takenBy, isSame ? null : reviewer)
    assert.equal(reviewing.needsReviewer[0].lapsedBy, null)
  })
}

test('an approval with an absent or empty reviewer name is no approval, as the PR check reads it, and an empty Reviewing claims nobody (#1974)', () => {
  const prs = [pull(1, { body: 'Author: Claude Code (desktop), branch', files: [] })]
  for (const suffix of ['', ' by ', ' by ``', ' by , context', ' by \rcodex']) {
    const queue = classify(prs, { 1: [ready(), comment(`Review: APPROVE ${head}${suffix}`, '2026-10-20T10:00:00Z')] }, now)
    assert.deepEqual(queue.approvedNow.map(item => item.number), [], JSON.stringify(suffix))
    assert.deepEqual(queue.waitingForAuthor.map(item => [item.number, item.detail]), [[1, 'the approval line cannot be read; write it in the R2 form']], JSON.stringify(suffix))
  }
  // A request for changes main reads, with a space this check had stopped reading, is still one.
  const split = classify([pull(2, { body: 'Author: codex, branch', files: [] })], { 2: [ready(), comment(`Review: REQUEST CHANGES\u00a0${head} by independent\nReview: APPROVE ${head} by codex`, '2026-10-20T10:00:00Z')] }, now)
  assert.deepEqual(split.approvedNow, [])
  const queue = classify(prs, { 1: [ready(), taking('  ', '2026-10-20T10:00:00Z')] }, now)
  assert.equal(queue.needsReviewer[0].takenBy, null)
  assert.equal(queue.needsReviewer[0].lapsedBy, null)
})

test('an empty Author line falls back to the complete GitHub login for self-review checks', () => {
  for (const body of ['', 'Author:   , branch']) {
    const prs = [pull(1, { body, author: { login: 'agent.one' }, files: [] })]
    const queue = classify(prs, { 1: [ready(), answered('agent.one')] }, now)
    assert.deepEqual(queue.approvedNow, [])
    assert.equal(queue.waitingForAuthor[0].detail, 'approval is by the author')
  }
})

test('drafts are counted, not listed', () => {
  const queue = classify([pull(1, { isDraft: true }), pull(2, { isDraft: true, mergeStateStatus: 'DIRTY' })], { 1: [ready()] }, now)
  assert.equal(queue.drafts, 2)
  assert.deepEqual(queue.needsReviewer, [])
  assert.deepEqual(queue.needsMain, [])
  assert.equal(formatQueue(queue), 'No pull requests need a reviewer.\nDrafts: 2')
})

test('current-head verdicts determine approval or author changes and a new Ready starts another review', () => {
  const prs = [pull(1), pull(2), pull(3), pull(4), pull(5)]
  const comments = {
    1: [ready(head, '2026-10-20T08:00:00Z'), verdict('APPROVE', head, '2026-10-20T09:00:00Z')],
    2: [ready(head, '2026-10-20T08:00:00Z'), verdict('REQUEST CHANGES', head, '2026-10-20T09:00:00Z')],
    3: [ready(head, '2026-10-20T10:00:00Z'), verdict('REQUEST CHANGES', head, '2026-10-20T09:00:00Z')],
    4: [verdict('REQUEST CHANGES', oldHead)],
    5: [verdict('APPROVE', head)],
  }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [3])
  assert.deepEqual(queue.approved.map(item => item.number), [1, 5])
  assert.deepEqual(queue.waitingForAuthor.map(item => item.number), [2, 4])
  assert.ok(queue.waitingForAuthor.every(item => item.detail === 'changes requested'))
})

test('the latest Ready and later take are selected in comment time order', () => {
  const comments = { 1: [
    comment(`Reviewing: ${head} by bot-one`, '2026-10-20T11:00:00Z', 4),
    ready(head, '2026-10-20T10:00:00Z', 3),
    verdict('APPROVE', head, '2026-10-20T09:00:00Z', 2),
    ready(head, '2026-10-20T08:00:00Z', 1),
  ] }
  const queue = classify([pull(1)], comments, now)
  assert.equal(queue.needsReviewer[0].hours, 2)
  assert.equal(queue.needsReviewer[0].takenBy, 'bot-one')
})

test('only a complete 7 to 40 character head prefix in a starting Ready comment counts', () => {
  const prs = [pull(1), pull(2), pull(3), pull(4), pull(5), pull(6)]
  const comments = {
    1: [ready(head.slice(0, 6))],
    2: [ready(`${head}a`)],
    3: [comment(`Earlier text\nReady for review ${head}`)],
    4: [comment(`Ready for review \`${head.slice(0, 7).toUpperCase()}\``)],
    5: [ready(head.slice(0, 40))],
    6: [ready(head.slice(0, 7)), ready(oldHead, '2026-10-20T10:00:00Z')],
  }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [4, 5, 6])
  assert.deepEqual(queue.waitingForAuthor.map(item => item.number), [1, 2, 3])
})

test('the text report cuts titles and cleans GitHub text before printing', () => {
  const prs = [pull(1, { title: `${'x'.repeat(75)}\n ghp_abc123`, body: 'Author: bot-one, branch' })]
  const comments = { 1: [ready(), comment(`Reviewing: ${head} by alice\u001b[31m`, '2026-10-20T10:00:00Z')] }
  const text = formatQueue(classify(prs, comments, now))
  assert.match(text, /Needs a reviewer \(1\)/)
  assert.ok(text.includes('x'.repeat(70)))
  assert.ok(!text.includes('x'.repeat(71)))
  assert.ok(!text.includes('\u001b'))
  assert.ok(!text.includes('ghp_abc123'))
  assert.ok(text.endsWith('Drafts: 0'))
})

test('JSON output cleans GitHub text and has the requested group keys', () => {
  const output = []
  const status = main(['--json'], {
    fetch: () => ({ prs: [pull(1, { title: 'hello\nworld ghp_abc123' })], commentsByNumber: { 1: [ready()] } }),
    ...quiet, lanes: () => ({ stale: [], notes: [] }),
    now: () => now, log: text => output.push(text), error: text => assert.fail(text),
  })
  assert.equal(status, 0)
  const queue = JSON.parse(output[0])
  assert.deepEqual(Object.keys(queue), ['needsReviewer', 'needsMain', 'approved', 'approvedNow', 'approvedOneAtATime', 'waitingForAuthor', 'drafts', 'staleLanes', 'away', 'expiredClaims'])
  assert.equal(queue.needsReviewer[0].title, 'hello world <token>')
})

test('argument parsing rejects invalid and repeated options and help does not fetch', () => {
  assert.deepEqual(parseArgs([]), { repo: 'WenyuChiou/agent-board', roadmap: 209, isJson: false, isHelp: false })
  assert.deepEqual(parseArgs(['--repo', 'alice/board', '--json']), { repo: 'alice/board', roadmap: 209, isJson: true, isHelp: false })
  for (const args of [['--json', '--json'], ['--repo'], ['--repo', '../board'], ['--repo', 'alice/..'], ['--other']]) assert.throws(() => parseArgs(args))
  const output = []
  assert.equal(main(['--help'], { fetch: () => assert.fail('help fetched data'), log: text => output.push(text) }), 0)
  assert.match(output[0], /^Usage: node scripts\/review-queue\.mjs/)
})

test('fetching requests pull request descriptions and reads paginated comment records without network', () => {
  const calls = []
  const run = (program, args, options) => {
    calls.push({ program, args, options })
    if (args[0] === 'pr') return JSON.stringify([pull(1)])
    return [ready(), verdict('APPROVE', oldHead)].map(item => JSON.stringify(item)).join('\n') + '\n'
  }
  const data = fetchQueue({ repo: 'alice/board' }, { run })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.program === 'gh' && call.options.maxBuffer > 0))
  assert.equal(calls[0].args[calls[0].args.indexOf('--json') + 1].split(',').includes('body'), true)
  assert.equal(calls[0].args[calls[0].args.indexOf('--json') + 1].split(',').includes('files'), true)
  assert.equal(calls[0].args[calls[0].args.indexOf('--json') + 1].split(',').includes('reviews'), true)
  assert.deepEqual(calls[0].args.slice(-2), ['--repo', 'alice/board'])
  assert.ok(calls[1].args.includes('--paginate'))
  assert.equal(calls[1].args.at(-1), 'repos/alice/board/issues/1/comments?per_page=100')
  assert.equal(data.commentsByNumber[1].length, 2)
  assert.equal(data.prListComplete, true)
})

// A list at the cap may omit a pull request that names an issue, and a missing body cannot prove it names
// none, so neither counts as a complete list for deciding whether a claim has an open pull request.
test('a pull request list at its cap or with a missing body is reported incomplete', () => {
  const atCap = Array.from({ length: 100 }, (_, index) => pull(index + 1))
  const run = (program, args) => {
    if (args[0] === 'pr') return JSON.stringify(atCap)
    return ''
  }
  assert.equal(fetchQueue({ repo: 'alice/board' }, { run }).prListComplete, false)
  const belowCap = atCap.slice(0, 99)
  const short = (program, args) => {
    if (args[0] === 'pr') return JSON.stringify(belowCap)
    return ''
  }
  assert.equal(fetchQueue({ repo: 'alice/board' }, { run: short }).prListComplete, true)
  const missingBody = [pull(1, { body: null }), pull(2)]
  const missing = (program, args) => {
    if (args[0] === 'pr') return JSON.stringify(missingBody)
    return ''
  }
  assert.equal(fetchQueue({ repo: 'alice/board' }, { run: missing }).prListComplete, false)
  const undefinedBody = [pull(1), { ...pull(2), body: undefined }]
  const undefinedRun = (program, args) => {
    if (args[0] === 'pr') return JSON.stringify(undefinedBody)
    return ''
  }
  // JSON cannot carry undefined, so a body the transport drops reads back as missing.
  assert.equal(fetchQueue({ repo: 'alice/board' }, { run: undefinedRun }).prListComplete, false)
})

test('a GitHub failure is reported without printing raw diagnostics', () => {
  const errors = []
  const status = main([], { fetch: () => { throw new Error('ghp_abc123') }, error: text => errors.push(text) })
  assert.equal(status, 1)
  assert.equal(errors.length, 1)
  assert.ok(!errors[0].includes('ghp_abc123'))
})

// The map the team's reviewers.json holds, written out with synthetic reviewer names so the tests do not move when its names do.
const team = {
  maxOpenReviews: 2,
  rules: [
    { authors: ['claude', 'codex'], reviewers: ['bot-one', 'bot-two'] },
    { authors: ['bot-one'], reviewers: ['claude', 'bot-two'] },
    { authors: ['*'], reviewers: ['claude', 'bot-one', 'bot-two'] },
  ],
}
const byAgent = agent => pull(1, { body: `Author: ${agent}, branch` })
const taking = (name, at = '2026-10-20T10:30:00Z') => comment(`Reviewing: ${head} by ${name}`, at)
const answered = name => comment(`Review: APPROVE ${head} by ${name}`, '2026-10-20T11:00:00Z')

test('the suggested reviewer is never the agent that wrote the pull request', () => {
  const everyone = { maxOpenReviews: 2, rules: [{ authors: ['*'], reviewers: ['claude', 'bot-one'] }] }
  const prs = [pull(1, { body: 'Author: claude (PM), branch' }), pull(2, { body: 'Author: bot-one, branch' })]
  const comments = { 1: [ready(head, '2026-10-20T09:00:00Z')], 2: [ready(head, '2026-10-20T09:00:00Z')] }
  const queue = classify(prs, comments, now, everyone)
  assert.deepEqual(queue.needsReviewer.map(item => [item.number, item.suggested]), [[1, 'bot-one'], [2, 'claude']])
  assert.match(formatQueue(queue), /#1 .*suggested: bot-one\n( {4}.*\n)*#2 .*suggested: claude\n/)
})

test('a reviewer already holding two open reviews is not suggested', () => {
  const target = [byAgent('claude')]
  const open = { 2: [taking('bot-one')], 3: [taking('Bot-One (PM)')] }
  const done = { 4: [taking('bot-one'), answered('bot-one')] }
  const prs = [...target, pull(2), pull(3, { isDraft: true }), pull(4)]
  const busy = classify(prs, { 1: [ready()], ...open, ...done }, now, team)
  assert.equal(busy.needsReviewer[0].suggested, 'bot-two')
  // A Reviewing comment answered by a later verdict from the same name is no longer open.
  const free = classify(prs.filter(pr => pr.number !== 3), { 1: [ready()], 2: open[2], ...done }, now, team)
  assert.equal(free.needsReviewer[0].suggested, 'bot-one')
})

test('a Reviewing comment with no verdict lapses after two hours and frees its reviewer', () => {
  const comments = {
    1: [ready(head, '2026-10-20T06:00:00Z'), taking('bot-two', '2026-10-20T09:00:00Z')],
    2: [taking('bot-one', '2026-10-20T09:00:00Z')], 3: [taking('bot-one', '2026-10-20T09:00:00Z')],
    4: [ready(head, '2026-10-20T10:00:00Z')],
  }
  const prs = [byAgent('claude'), pull(2), pull(3), pull(4, { body: 'Author: codex, branch' })]
  const held = classify(prs, comments, '2026-10-20T10:59:00Z', team)
  assert.deepEqual([held.needsReviewer[0].takenBy, held.needsReviewer[0].lapsedBy], ['bot-two', null])
  // bot-one holds two reviews, so the fresh pull request goes to bot-two.
  assert.equal(held.needsReviewer[1].suggested, 'bot-two')
  const lapsed = classify(prs, comments, '2026-10-20T11:01:00Z', team)
  assert.deepEqual([lapsed.needsReviewer[0].takenBy, lapsed.needsReviewer[0].lapsedBy], [null, 'bot-two'])
  assert.equal(lapsed.needsReviewer[1].suggested, 'bot-one')
  assert.match(formatQueue(lapsed), /#1 .*review by bot-two lapsed/)
})

test('a pull request Ready for more than four hours suggests the next reviewer and says it escalated', () => {
  const prs = [byAgent('codex'), pull(2, { body: 'Author: codex, branch', additions: 20 })]
  const comments = { 1: [ready(head, '2026-10-20T07:00:00Z')], 2: [ready(head, '2026-10-20T09:00:00Z')] }
  const queue = classify(prs, comments, now, team)
  assert.deepEqual(queue.needsReviewer.map(item => [item.number, item.suggested, item.isEscalated]), [[1, 'bot-two', true], [2, 'bot-one', false]])
  const text = formatQueue(queue)
  assert.match(text, /#1 .*over 4 h {2}suggested: bot-two escalated\n/)
  assert.match(text, /#2 .*suggested: bot-one\n/)
  // With only one name left there is nothing to skip to, so that name is kept and nothing counts as skipped.
  const busy = classify([byAgent('codex'), pull(3), pull(4)], { 1: comments[1], 3: [taking('bot-one')], 4: [taking('bot-one')] }, now, team)
  assert.deepEqual([busy.needsReviewer[0].suggested, busy.needsReviewer[0].isEscalated], ['bot-two', false])
})

test('an author with no rule of its own gets the catch-all reviewers', () => {
  const prs = [byAgent('dot (Muse)'), pull(2, { author: { login: 'alice' } })]
  const queue = classify(prs, { 1: [ready()], 2: [ready()] }, now, team)
  assert.deepEqual(queue.needsReviewer.map(item => item.suggested), ['claude', 'claude'])
  // The first rule that matches wins, even when a later one names the author.
  const reordered = { ...team, rules: [team.rules[2], team.rules[0]] }
  assert.equal(classify([byAgent('codex')], { 1: [ready()] }, now, reordered).needsReviewer[0].suggested, 'claude')
})

test('a missing reviewers file prints one note and suggests nobody', () => {
  const unreadable = () => loadReviewers({ read: () => { throw Object.assign(new Error('ENOENT: C:\\private\\reviewers.json'), { code: 'ENOENT' }) } })
  assert.equal(unreadable().map, null)
  assert.equal(loadReviewers({ read: () => '{ not json' }).map, null)
  assert.equal(loadReviewers({ read: () => '{"rules":[]}' }).map, null)
  const fetch = () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } })
  const text = []
  assert.equal(main([], { fetch, ...quiet, lanes: () => ({ stale: [], notes: [] }), reviewers: unreadable, now: () => now, log: line => text.push(line), error: line => assert.fail(line) }), 0)
  assert.equal(text[0].split('\n').filter(line => line.startsWith('Note:')).length, 1)
  assert.ok(!text[0].includes('suggested:'))
  assert.ok(!text[0].includes('private'))
  const json = []
  assert.equal(main(['--json'], { fetch, ...quiet, lanes: () => ({ stale: [], notes: [] }), reviewers: unreadable, now: () => now, log: line => json.push(line), error: line => assert.fail(line) }), 0)
  const queue = JSON.parse(json[0])
  assert.equal('suggested' in queue.needsReviewer[0], false)
  assert.equal(queue.notes.length, 1)
})

test('the reviewers file in the repository is readable and ends with a catch-all rule', () => {
  const { map, note } = loadReviewers()
  assert.equal(note, null)
  assert.ok(map.maxOpenReviews >= 1)
  assert.deepEqual(map.rules.at(-1).authors, ['*'])
})

test('approved pull requests touching the bundle or the string tables merge one at a time and the rest merge smallest first', () => {
  const touching = (...paths) => ({ files: paths.map(path => ({ path, additions: 1, deletions: 0 })) })
  const prs = [
    pull(1, { additions: 30, deletions: 10, ...touching('hooks/board-script-1.ts', 'scripts/x.mjs') }),
    pull(2, { additions: 20, deletions: 10, ...touching('docs/a.md') }),
    pull(3, { additions: 3, deletions: 2, ...touching('scripts/b.mjs') }),
    pull(4, { additions: 5, deletions: 5, ...touching('hooks/strings-en.ts') }),
    pull(5, { additions: 10, deletions: 5, ...touching('hooks/i18n.ts', 'hooks/strings-zh-cn.ts') }),
    pull(6, { additions: 15, deletions: 5, ...touching('hooks/register.tsx') }),
    pull(7, { additions: 1, deletions: 1, ...touching('hooks/board-script.ts') }),
  ]
  const readyAt = { 1: '08:00', 2: '05:00', 3: '05:00', 4: '06:00', 5: '07:00', 6: '05:00', 7: '09:00' }
  const comments = Object.fromEntries(prs.map(pr => [pr.number, [ready(head, `2026-10-20T${readyAt[pr.number]}:00Z`), verdict('APPROVE', head, '2026-10-20T10:00:00Z')]]))
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.approvedNow.map(item => item.number), [3, 6, 2])
  assert.deepEqual(queue.approvedOneAtATime.map(item => item.number), [4, 5, 1, 7])
  assert.deepEqual(queue.approved.map(item => item.number), [1, 2, 3, 4, 5, 6, 7])
  const order = formatQueue(queue).split('\n').filter(line => /^(#\d|Merge now|One at a time)/.test(line)).map(line => line.slice(0, 3))
  assert.deepEqual(order, ['Mer', '#3 ', '#6 ', '#2 ', 'One', '#4 ', '#5 ', '#1 ', '#7 '])
  // Without a file list a pull request cannot be shown to be clear of the shared files.
  const unknown = classify([pull(8)], { 8: [ready(), verdict('APPROVE')] }, now)
  assert.deepEqual([unknown.approvedNow.length, unknown.approvedOneAtATime.length], [0, 1])
})

const porcelain = [
  'worktree C:/repo\nHEAD aaa\nbranch refs/heads/main',
  'worktree C:/wt/old\nHEAD bbb\nbranch refs/heads/lane/old',
  'worktree C:/wt/fresh\nHEAD ccc\nbranch refs/heads/lane/fresh',
  'worktree C:/wt/pr\nHEAD ddd\nbranch refs/heads/lane/has-pr',
  'worktree C:/wt/empty\nHEAD eee\nbranch refs/heads/lane/empty',
  'worktree C:/wt/detached\nHEAD fff\ndetached',
].join('\n\n') + '\n'
const laneNow = '2026-10-30T12:00:00Z'
const secondsAgo = hours => String(Math.floor((Date.parse(laneNow) - hours * 3600000) / 1000))

test('worktree listing keeps detached worktrees and marks them', () => {
  assert.deepEqual(parseWorktrees(porcelain).map(lane => lane.branch), ['main', 'lane/old', 'lane/fresh', 'lane/has-pr', 'lane/empty', null])
  assert.equal(parseWorktrees(porcelain).at(-1).isDetached, true)
})

test('a lane older than 2 hours with no open pull request is listed with its age', () => {
  const run = (cmd, args) => {
    if (cmd === 'git' && args[0] === 'worktree') return porcelain
    if (cmd === 'git') return { 'main..lane/old': secondsAgo(5), 'main..lane/fresh': secondsAgo(1), 'main..lane/has-pr': secondsAgo(9), 'main..lane/empty': '', 'main..fff': secondsAgo(1) }[args.at(-1)] + '\n'
    return JSON.stringify(args[args.indexOf('--head') + 1] === 'lane/has-pr' ? [{ number: 7 }] : [])
  }
  const result = findStaleLanes({ repo: 'a/b' }, { run, now: () => laneNow, birth: () => Date.parse(laneNow) - 3 * 3600000 })
  assert.deepEqual(result.stale.map(lane => [lane.branch, lane.hours]), [['lane/old', 5], ['lane/empty', 3]])
  assert.equal(formatLanes(result), 'Lanes over 2 h without a pull request (2)\nlane/old  5.0 h  no PR\nlane/empty  3.0 h  no PR')
})

test('a failed pull request lookup still lists the lane and adds a note', () => {
  const run = (cmd, args) => {
    if (cmd === 'git' && args[0] === 'worktree') return porcelain
    if (cmd === 'git') return secondsAgo(4) + '\n'
    throw new Error('ghp_abc123')
  }
  const result = findStaleLanes({ repo: 'a/b' }, { run, now: () => laneNow })
  assert.equal(result.stale.length, 5)
  assert.match(formatLanes(result), /lane\/old {2}4\.0 h {2}no PR \(unchecked\)/)
  assert.match(formatLanes(result), /Note: lane\/old: pull request lookup failed/)
  assert.ok(!formatLanes(result).includes('ghp_abc123'))
})

test('a failed worktree listing prints a note and the queue still prints', () => {
  const result = findStaleLanes({ repo: 'a/b' }, { run: () => { throw new Error('boom') }, now: () => laneNow })
  assert.equal(formatLanes(result), 'Note: lane check skipped: git worktree list failed')
  const output = []
  main([], { fetch: () => ({ prs: [], commentsByNumber: {} }), ...quiet, lanes: () => { throw new Error('x') }, now: () => now, log: text => output.push(text) })
  assert.match(output[0], /Drafts: 0\nNote: lane check skipped: lookup failed$/)
})

const fakeRun = listing => (cmd, args) => {
  if (cmd === 'git' && args[0] === 'worktree') return listing
  if (cmd === 'git') return secondsAgo(6) + '\n'
  return '[]'
}

test('a detached lane older than 2 hours is listed without a branch', () => {
  const result = findStaleLanes({ repo: 'a/b' }, { run: fakeRun(porcelain), now: () => laneNow })
  assert.ok(formatLanes(result).split('\n').some(line => line === 'detached (detached)  6.0 h  detached, no branch'))
})

test('a main checkout on a detached HEAD does not hide the first lane', () => {
  const listing = ['worktree C:/repo\nHEAD aaa\ndetached', 'worktree C:/wt/first\nHEAD bbb\nbranch refs/heads/lane/first'].join('\n\n') + '\n'
  const result = findStaleLanes({ repo: 'a/b' }, { run: fakeRun(listing), now: () => laneNow })
  assert.deepEqual(result.stale.map(lane => lane.branch), ['lane/first'])
})

test('a folder time of 0 prints a note instead of a huge age', () => {
  const run = (cmd, args) => {
    if (cmd === 'git' && args[0] === 'worktree') return porcelain
    if (cmd === 'git') return ''
    return '[]'
  }
  const result = findStaleLanes({ repo: 'a/b' }, { run, now: () => laneNow, birth: () => 0 })
  assert.deepEqual(result.stale, [])
  assert.match(formatLanes(result), /Note: lane.old: age unknown/)
})

// Review bots: Codex's state comment and Greptile's mention of the head.
const codexState = (sha, hasFindings, at, id, login = 'chatgpt-codex-connector[bot]') =>
  by(login, comment(`Codex review\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, has_unresolved_findings: hasFindings } })} -->`, at, id))
const botsOf = (items, fields) => classify([pull(1, fields)], { 1: [ready(), ...items] }, now).needsReviewer[0].bots

test('the newest Codex review state decides whether the head is clean, open, stale or not reviewed', () => {
  const stateOf = (...items) => botsOf(items).codex
  assert.equal(stateOf(), 'none')
  assert.equal(stateOf(codexState(head, false, '2026-10-20T10:00:00Z', 2)), 'clean')
  assert.equal(stateOf(codexState(head.slice(0, 7), true, '2026-10-20T10:00:00Z', 2)), 'open')
  // The bot's name without `[bot]` counts only from a Bot account, as the PR check reads it (#1974).
  assert.equal(stateOf({ ...codexState(head, false, '2026-10-20T10:00:00Z', 2), user: { login: 'chatgpt-codex-connector', type: 'Bot' } }), 'clean')
  assert.equal(stateOf(codexState(head, false, '2026-10-20T10:00:00Z', 2, 'chatgpt-codex-connector')), 'none')
  assert.equal(stateOf(codexState(oldHead, false, '2026-10-20T10:00:00Z', 2)), 'stale')
  // The newest comment wins, whatever order they are listed in; a state for an older head is stale even when an earlier one fits.
  const older = codexState(head, true, '2026-10-20T09:30:00Z', 2)
  assert.equal(stateOf(codexState(head, false, '2026-10-20T10:30:00Z', 3), older), 'clean')
  assert.equal(stateOf(codexState(oldHead, false, '2026-10-20T09:30:00Z', 2), codexState(head, true, '2026-10-20T10:30:00Z', 3)), 'open')
  assert.equal(stateOf(older, codexState(oldHead, false, '2026-10-20T10:30:00Z', 3)), 'stale')
})

test('a Codex state comment from someone else or with unreadable JSON is passed over', () => {
  const marker = json => by('chatgpt-codex-connector[bot]', comment(`<!-- codex-review-state:v1 ${json} -->`, '2026-10-20T11:00:00Z', 9))
  const clean = codexState(head, false, '2026-10-20T10:00:00Z', 2)
  assert.equal(botsOf([by('alice', comment(clean.body, '2026-10-20T10:00:00Z', 2))]).codex, 'none')
  const unreadable = ['{ not json', '{"code_review":{"commit_sha":"zzzzzzz","has_unresolved_findings":false}}', `{"code_review":{"commit_sha":"${head}"}}`, '{"code_review":null}']
  for (const json of unreadable) {
    assert.equal(botsOf([clean, marker(json)]).codex, 'clean', json)
    assert.equal(botsOf([marker(json)]).codex, 'none', json)
  }
})

// The same state comment carries Codex's security review, which fails on its own when the paying account is out of usage.
const securityState = (sha, status, hasFindings, at, id) =>
  by('chatgpt-codex-connector[bot]', comment(`<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, has_unresolved_findings: false, status: 'completed' }, security_review: { commit_sha: sha, has_unresolved_findings: hasFindings, status } })} -->`, at, id))

test('Codex security review shows as skipped when it did not complete on the head, and open when it left findings', () => {
  const stateOf = (...items) => botsOf(items).codexSecurity
  assert.equal(stateOf(), 'none')
  assert.equal(stateOf(codexState(head, false, '2026-10-20T10:00:00Z', 2)), 'none')
  // A failed run reports findings as well; it still counts as not run, since nothing was reviewed.
  assert.equal(stateOf(securityState(head, 'failed', true, '2026-10-20T10:00:00Z', 2)), 'skipped')
  assert.equal(stateOf(securityState(head, 'in_progress', null, '2026-10-20T10:00:00Z', 2)), 'skipped')
  assert.equal(stateOf(securityState(head, 'completed', false, '2026-10-20T10:00:00Z', 2)), 'clean')
  // A completed review that does not say false or true is unknown, never clean.
  for (const findings of [null, undefined, 'true', 'false', 0, 1])
    assert.equal(stateOf(securityState(head, 'completed', findings, '2026-10-20T10:00:00Z', 2)), 'unknown', String(findings))
  assert.equal(stateOf(securityState(head.slice(0, 7), 'completed', true, '2026-10-20T10:00:00Z', 2)), 'open')
  assert.equal(stateOf(securityState(oldHead, 'failed', true, '2026-10-20T10:00:00Z', 2)), 'stale')
  assert.equal(stateOf(securityState(head, 'failed', true, '2026-10-20T09:00:00Z', 2), securityState(head, 'completed', false, '2026-10-20T10:00:00Z', 3)), 'clean')
  assert.equal(stateOf(by('alice', comment(securityState(head, 'failed', true, '2026-10-20T10:00:00Z', 2).body, '2026-10-20T10:00:00Z', 2))), 'none')
  // The code review keeps its own state beside it.
  assert.equal(botsOf([securityState(head, 'failed', true, '2026-10-20T10:00:00Z', 2)]).codex, 'clean')
})

test('the queue names a security review that did not run or left findings, and nothing else about it', () => {
  const prs = [pull(1), pull(2), pull(3), pull(4)]
  const comments = {
    1: [ready(), securityState(head, 'failed', true, '2026-10-20T10:00:00Z', 2)],
    2: [ready(), securityState(head, 'completed', true, '2026-10-20T10:00:00Z', 2)],
    3: [ready(), securityState(head, 'completed', false, '2026-10-20T10:00:00Z', 2)],
    4: [ready(), securityState(head, 'completed', null, '2026-10-20T10:00:00Z', 2)],
  }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [1, 2, 3, 4])
  assert.deepEqual(queue.needsReviewer.map(item => item.bots.codexSecurity), ['skipped', 'open', 'clean', 'unknown'])
  const text = formatQueue(queue)
  assert.match(text, /\n#1 .*\n {4}codex: no findings {2}codex security: did not run on this head \(usage limit or failure\); review security yourself\n/)
  assert.match(text, /\n#2 .*\n {4}codex: no findings {2}codex security: findings open — answer each before approving\n/)
  assert.match(text, /\n#3 .*\n {4}codex: no findings\n/)
  assert.match(text, /\n#4 .*\n {4}codex: no findings\n/)
})

test('Greptile shows as reviewed only when a comment or review of its own mentions the head', () => {
  const said = (login, body) => by(login, comment(body, '2026-10-20T10:00:00Z', 2))
  const isReviewed = (items, reviews) => botsOf(items, { reviews }).greptile
  assert.equal(isReviewed([]), false)
  assert.equal(isReviewed([said('greptile-apps[bot]', `Last reviewed commit: ${head.slice(0, 7)}`)]), true)
  assert.equal(isReviewed([said('Greptile-Apps', `reviewed ${head}`)]), true)
  assert.equal(isReviewed([said('greptile-apps[bot]', `reviewed ${oldHead}`)]), false)
  assert.equal(isReviewed([said('alice', `Greptile says ${head}`)]), false)
  assert.equal(isReviewed([], [{ author: { login: 'greptile-apps' }, body: '', commit: { oid: head } }]), true)
  assert.equal(isReviewed([], [{ author: { login: 'greptile-apps' }, body: `see ${head.slice(0, 10)}`, commit: { oid: oldHead } }]), true)
  assert.equal(isReviewed([], [{ author: { login: 'greptile-apps' }, body: 'looks fine', commit: { oid: oldHead } }]), false)
  assert.equal(isReviewed([], [{ author: { login: 'alice' }, body: '', commit: { oid: head } }]), false)
})

test('a missing bot review leaves a pull request where it was and the text shows what each bot said', () => {
  const prs = [pull(1), pull(2), pull(3), pull(4)]
  const comments = {
    1: [ready()],
    2: [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z', 2), codexState(head, true, '2026-10-20T09:30:00Z', 3)],
    3: [ready(), codexState(head, false, '2026-10-20T10:00:00Z', 2), by('greptile-apps[bot]', comment(`Reviewed ${head.slice(0, 7)}`, '2026-10-20T10:00:00Z', 3))],
    4: [verdict('REQUEST CHANGES', head, '2026-10-20T10:00:00Z')],
  }
  const queue = classify(prs, comments, now)
  assert.deepEqual(queue.needsReviewer.map(item => item.number), [1, 3])
  assert.deepEqual(queue.approved.map(item => item.number), [2])
  assert.deepEqual(queue.waitingForAuthor.map(item => item.number), [4])
  assert.deepEqual(queue.needsReviewer[0].bots, { codex: 'none', codexSecurity: 'none', greptile: false })
  const text = formatQueue(queue)
  assert.match(text, /\n#1 .*\n {4}codex: not on this head \(ask @codex review\)\n#3 /)
  assert.match(text, /\n#3 .*\n {4}codex: no findings {2}greptile: reviewed\n/)
  assert.match(text, /\n#2 .*\n {4}codex: findings open — answer each P0\/P1 before approving\n/)
  // Greptile is only named when it reviewed, and the author's own group shows no bot lines.
  assert.equal(text.split('\n').filter(line => line.includes('greptile')).length, 1)
  assert.ok(!/#4 .*\n {4}/.test(text))
})

test('the roadmap issue defaults to 209 and --roadmap changes it', () => {
  assert.equal(parseArgs(['--roadmap', '312']).roadmap, 312)
  for (const args of [['--roadmap'], ['--roadmap', '0'], ['--roadmap', 'x'], ['--roadmap', '-3'], ['--roadmap', '1', '--roadmap', '2']]) assert.throws(() => parseArgs(args), args.join(' '))
  let seen
  const status = main(['--roadmap', '312'], {
    fetch: () => ({ prs: [], commentsByNumber: {} }), context: options => { seen = options; return noContext() }, bundle: noBundle,
    lanes: () => ({ stale: [], notes: [] }), now: () => now, log: () => {},
  })
  assert.equal(status, 0)
  assert.equal(seen.roadmap, 312)
})

test('the extra lookups are GitHub calls through the injected runner and read their answers', () => {
  const calls = []
  const run = (program, args) => {
    calls.push({ program, args })
    if (args[0] === 'issue') return JSON.stringify([{ number: 7, title: 'Synthetic', comments: [] }])
    if (args.at(-1).includes('/collaborators')) return 'Alice\nbob\n\ncarol\n'
    return JSON.stringify(by('bob', comment('Away: until 2026-10-22'))) + '\n'
  }
  const extra = fetchContext({ repo: 'alice/board', roadmap: 312 }, { run })
  assert.equal(calls.length, 4)
  assert.ok(calls.every(call => call.program === 'gh'))
  assert.equal(calls[0].args.at(-1), 'repos/alice/board/issues/312/comments?per_page=100')
  assert.equal(calls[1].args.at(-1), 'repos/alice/board/collaborators?per_page=100')
  assert.ok(calls[1].args.includes('.[] | select(.permissions.push or .permissions.admin) | .login'))
  assert.deepEqual(calls[2].args.slice(0, 6), ['issue', 'list', '--label', 'claimed', '--state', 'open'])
  assert.ok(calls[2].args.includes('number,title,comments'))
  assert.equal(calls[3].args.at(-1), 'repos/alice/board/milestones?state=open&per_page=100')
  assert.equal(extra.roadmapComments.length, 1)
  assert.deepEqual(extra.collaborators, ['Alice', 'bob', 'carol'])
  assert.deepEqual(extra.claimed.map(issue => issue.number), [7])
  assert.equal(extra.milestoneRaw.milestone, null)
  assert.deepEqual(extra.notes, [])
  // The repository owner is not counted, and each login counts once.
  assert.deepEqual(collaboratorLogins(['Alice', 'bob', 'Bob', 'carol'], 'alice/board'), ['bob', 'carol'])
})

test('a failed lookup of away notices, collaborators, claims or milestone work adds one note each and the queue still prints', () => {
  const extra = fetchContext({ repo: 'alice/board', roadmap: 209 }, { run: () => { throw new Error('ghp_abc123 C:\\private\\gh.exe') } })
  assert.deepEqual([extra.roadmapComments, extra.collaborators, extra.claimed, extra.milestoneRaw], [null, null, null, null])
  assert.equal(extra.notes.length, 4)
  // Without the roadmap comments a Back cannot be seen, and the note says a waiting or due notice may be stale.
  assert.match(extra.notes[0], /^away notices could not be read.* a Back cannot be seen: a waiting or due notice may be stale$/)
  const fetch = () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } })
  const lanes = () => ({ stale: [], notes: [] })
  const output = []
  assert.equal(main([], { fetch, context: () => extra, bundle: noBundle, lanes, now: () => now, log: text => output.push(text), error: text => assert.fail(text) }), 0)
  assert.equal(output[0].split('\n').filter(line => line.startsWith('Note:')).length, 4)
  assert.match(output[0], /\n#1 /)
  assert.ok(!/ghp_abc123|private|Away:|claim expired/.test(output[0]))
  // A lookup that throws as a whole is one note too.
  const thrown = []
  assert.equal(main(['--json'], { fetch, context: () => { throw new Error('x') }, bundle: noBundle, lanes, now: () => now, log: text => thrown.push(text), error: text => assert.fail(text) }), 0)
  assert.equal(JSON.parse(thrown[0]).notes.length, 1)
})

const away = (login, body, at, id) => by(login, comment(body, at, id))

test('an Away comment sets a login away through its date, Back ends it and only the first line counts', () => {
  const comments = [
    away('Bob', 'Away: until 2026-10-22\nvisiting family', '2026-10-18T08:00:00Z', 1),
    away('carol', 'Away: until 2026-10-19', '2026-10-15T08:00:00Z', 2),
    away('dave', 'Away: until 2026-10-30', '2026-10-18T08:00:00Z', 3),
    away('dave', 'Back', '2026-10-19T08:00:00Z', 4),
    away('erin', 'Away: until 2026-10-20', '2026-10-19T08:00:00Z', 5),
    away('frank', 'Thanks!\nAway: until 2026-10-25', '2026-10-18T08:00:00Z', 6),
    away('gina', 'Away: until 2026-10-24', '2026-10-17T08:00:00Z', 7),
    away('gina', 'Back from the clinic', '2026-10-18T08:00:00Z', 8),
    away('gina', 'Away: until 2026-10-26', '2026-10-19T08:00:00Z', 9),
    comment('Away: until 2026-10-25', '2026-10-19T08:00:00Z', 10),
  ]
  // Time decides the order, not the position in the list.
  const result = readAway([...comments].reverse(), now)
  assert.deepEqual(result.active, [{ login: 'Bob', until: '2026-10-22' }, { login: 'erin', until: '2026-10-20' }, { login: 'gina', until: '2026-10-26' }])
  assert.deepEqual(result.notes, [])
})

test('an Away date more than 14 days after the comment is ignored with a note while its date is ahead', () => {
  const result = readAway([
    away('heidi', 'Away: until 2026-11-01', '2026-10-18T08:00:00Z', 1),
    away('ivan', 'Away: until 2026-11-02', '2026-10-18T23:00:00Z', 2),
    away('judy', 'Away: until 2026-03-01', '2026-01-01T08:00:00Z', 3),
    away('ken', 'Away: until 2026-02-30', '2026-10-18T08:00:00Z', 4),
    away('lena', 'Away: until 2026-10-21', '2026-10-19T08:00:00Z', 5),
    away('lena', 'Away: until 2026-12-31', '2026-10-19T09:00:00Z', 6),
  ], now)
  assert.deepEqual(result.active.map(item => [item.login, item.until]), [['heidi', '2026-11-01'], ['lena', '2026-10-21']])
  assert.deepEqual(result.notes, [
    'Away notice by ivan ignored: 2026-11-02 is more than 14 days after the comment',
    'Away notice by lena ignored: 2026-12-31 is more than 14 days after the comment',
  ])
})

const claimIssue = (number, ...comments) => ({ number, title: `Synthetic issue ${number}`, comments })
const claimBy = (login, body, createdAt) => ({ author: { login }, body, createdAt })

test('a claim past its time with no open pull request is listed as expired', () => {
  const issues = [
    claimIssue(10, claimBy('alice', 'Claim: codex, fix/a, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z')),
    claimIssue(11, claimBy('alice', 'Claim: codex, fix/b, until 2026-10-21 09:00 UTC', '2026-10-19T09:00:00Z')),
    claimIssue(12, claimBy('alice', 'Claim: codex, fix/c, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z'), claimBy('alice', 'Claim: codex, fix/c, until 2026-10-25 09:00 UTC', '2026-10-19T10:00:00Z')),
    claimIssue(13, claimBy('alice', 'Claim: codex, fix/d, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z')),
    claimIssue(14, claimBy('alice', 'Claim: codex, fix/e, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z'), claimBy('bob', 'Claim taken over: codex, fix/e2', '2026-10-20T08:00:00Z')),
    claimIssue(15, claimBy('bob', 'Claim: codex, fix/f, waiting for a slot', '2026-10-12T09:00:00Z')),
    claimIssue(16, claimBy('bob', 'Claim: codex, fix/g, waiting for a slot', '2026-10-15T09:00:00Z')),
    claimIssue(17, claimBy('alice', 'I will look at this', '2026-10-18T09:00:00Z')),
    claimIssue(18, claimBy('alice', 'Claim: codex, fix/h, until soon', '2026-10-18T09:00:00Z')),
    claimIssue(19),
  ]
  const prs = [pull(1, { body: 'Fixes #13\nAuthor: codex, fix/d' })]
  assert.deepEqual(readClaims(issues, prs, now), [{ number: 10, login: 'alice' }, { number: 15, login: 'bob' }, { number: 18, login: 'alice' }])
  // A draft pull request counts as a linked one.
  assert.deepEqual(readClaims(issues.slice(0, 1), [pull(3, { isDraft: true, body: 'Part of #10' })], now), [])
})

test('away notices and expired claims print after the queue and appear in the JSON', () => {
  const extra = {
    roadmapComments: [away('Bob', 'Away: until 2026-10-22', '2026-10-18T08:00:00Z', 1)],
    collaborators: ['Owner1', 'alice', 'bob'],
    claimed: [claimIssue(10, claimBy('carol', 'Claim: codex, fix/x, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z'))],
    notes: [],
  }
  const run = argv => {
    const output = []
    const status = main(argv, {
      fetch: () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } }), context: () => extra, bundle: noBundle,
      lanes: () => ({ stale: [], notes: [] }), now: () => now, log: text => output.push(text), error: text => assert.fail(text),
    })
    assert.equal(status, 0)
    return output[0]
  }
  const lines = run(['--repo', 'owner1/board']).split('\n')
  assert.deepEqual(lines.slice(lines.indexOf('Drafts: 0') + 1), ['Away: Bob until 2026-10-22', 'claim expired: #10 carol — relabel to ready (CONTRIBUTING rule 3)'])
  const queue = JSON.parse(run(['--repo', 'owner1/board', '--json']))
  assert.deepEqual(queue.away, [{ login: 'Bob', until: '2026-10-22' }])
  assert.deepEqual(queue.expiredClaims, [{ number: 10, login: 'carol' }])
  assert.equal('notes' in queue, false)
})

// An incomplete pull request list cannot prove an issue has no open pull request, so the queue lists no expired
// claim from it and says why, instead of presenting the truncated list as complete.
test('an incomplete pull request list lists no expired claim and notes the truncation', () => {
  const extra = {
    roadmapComments: [], collaborators: [], claimed: [claimIssue(10, claimBy('carol', 'Claim: codex, fix/x, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z'))],
    notes: [],
  }
  const run = argv => {
    const output = []
    const status = main(argv, {
      fetch: () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] }, prListComplete: false }), context: () => extra, bundle: noBundle,
      lanes: () => ({ stale: [], notes: [] }), now: () => now, log: text => output.push(text), error: text => assert.fail(text),
    })
    assert.equal(status, 0)
    return output[0]
  }
  const lines = run(['--repo', 'owner1/board']).split('\n')
  assert.deepEqual(lines.slice(lines.indexOf('Drafts: 0') + 1), ['Note: Pull request list may be truncated (at its 100-item limit, or a pull request body could not be read), so expired claims are not listed.'])
  const queue = JSON.parse(run(['--repo', 'owner1/board', '--json']))
  assert.deepEqual(queue.expiredClaims, [])
  assert.equal(queue.notes.length, 1)
  assert.match(queue.notes[0], /Pull request list may be truncated/)
})

test('JSON lists the bots of each pull request', () => {
  const output = []
  const status = main(['--json'], {
    fetch: () => ({
      prs: [pull(1), pull(2, { title: 'Second' })],
      commentsByNumber: { 1: [ready(head, '2026-10-19T11:00:00Z'), codexState(head, false, '2026-10-20T10:00:00Z', 2)], 2: [ready()] },
    }),
    ...quiet, lanes: () => ({ stale: [], notes: [] }), now: () => now, log: text => output.push(text), error: text => assert.fail(text),
  })
  assert.equal(status, 0)
  const [first, second] = JSON.parse(output[0]).needsReviewer
  assert.deepEqual([first.number, first.bots], [1, { codex: 'clean', codexSecurity: 'none', greptile: false }])
  assert.deepEqual([second.number, second.bots], [2, { codex: 'none', codexSecurity: 'none', greptile: false }])
})

test('a pull request touching a bundle source or the release table merges one at a time', () => {
  const touching = (...paths) => ({ files: paths.map(path => ({ path, additions: 1, deletions: 0 })) })
  const prs = [
    pull(1, touching('hooks/board.ts')), pull(2, touching('hooks/released.ts')), pull(3, touching('hooks/board-script-1.ts')),
    pull(4, touching('docs/a.md')), pull(5, touching('hooks/register.tsx')),
  ]
  const comments = Object.fromEntries(prs.map(pr => [pr.number, [ready(), verdict('APPROVE', head, '2026-10-20T10:00:00Z', 2)]]))
  const withSources = classify(prs, comments, now, null, { bundleSources: new Set(['scripts/board-cli.ts', 'hooks/board.ts']) })
  assert.deepEqual(withSources.approvedOneAtATime.map(item => item.number), [1, 2, 3])
  assert.deepEqual(withSources.approvedNow.map(item => item.number), [4, 5])
  // When the sources could not be read, the release table and the generated parts still count.
  const without = classify(prs, comments, now)
  assert.deepEqual(without.approvedOneAtATime.map(item => item.number), [2, 3])
  assert.deepEqual(without.approvedNow.map(item => item.number), [1, 4, 5])
})

test('the bundle sources are read from the repository and a failure leaves a note without a path', () => {
  const loaded = loadBundleSources()
  assert.equal(loaded.note, null)
  assert.ok(loaded.sources.has('scripts/board-cli.ts'))
  const failed = loadBundleSources({ read: () => { throw new Error('C:\\private\\board.ts') } })
  assert.equal(failed.sources, null)
  assert.match(failed.note, /^bundle sources could not be read/)
  assert.ok(!failed.note.includes('private'))
  const output = []
  const status = main([], {
    fetch: () => ({ prs: [], commentsByNumber: {} }), context: noContext, bundle: () => failed, lanes: () => ({ stale: [], notes: [] }),
    now: () => now, log: text => output.push(text), error: text => assert.fail(text),
  })
  assert.equal(status, 0)
  assert.match(output[0], /Drafts: 0\nNote: bundle sources could not be read/)
})

const reviewersFile = (patch = {}) => JSON.stringify({ maxOpenReviews: 2, rules: [{ authors: ['claude'], reviewers: ['bot-one'] }, { authors: ['*'], reviewers: ['bot-two'] }], ...patch })
const ruleFile = (authors, reviewers) => reviewersFile({ rules: [{ authors, reviewers }] })

test('a maxOpenReviews that is not a whole number of at least 1 makes the reviewers file unusable', () => {
  assert.equal(parseReviewers(reviewersFile({ maxOpenReviews: undefined })).maxOpenReviews, 2)
  assert.equal(parseReviewers(reviewersFile({ maxOpenReviews: 3 })).maxOpenReviews, 3)
  for (const bad of [0, -1, 1.5, '2', true, [2]]) {
    assert.throws(() => parseReviewers(reviewersFile({ maxOpenReviews: bad })), /invalid reviewers file/, JSON.stringify(bad))
    assert.equal(loadReviewers({ read: () => reviewersFile({ maxOpenReviews: bad }) }).map, null, JSON.stringify(bad))
  }
})

test('a name in a rule with no letters or digits, or a missing list, makes the reviewers file unusable', () => {
  assert.deepEqual(parseReviewers(ruleFile(['Claude (PM)'], [' Bot-One '])).rules, [{ authors: ['claude'], reviewers: ['bot-one'] }])
  for (const bad of ['', '  ', '!!', '--', 7, null, {}]) {
    assert.throws(() => parseReviewers(ruleFile([bad], ['bot-one'])), /rules must list names/, `author ${JSON.stringify(bad)}`)
    assert.throws(() => parseReviewers(ruleFile(['claude'], ['bot-one', bad])), /rules must list names/, `reviewer ${JSON.stringify(bad)}`)
  }
  for (const missing of [[], 'claude', undefined]) {
    assert.throws(() => parseReviewers(ruleFile(missing, ['bot-one'])), /rules must list names/, `authors ${JSON.stringify(missing)}`)
    assert.throws(() => parseReviewers(ruleFile(['claude'], missing)), /rules must list names/, `reviewers ${JSON.stringify(missing)}`)
  }
})

test('the star is accepted as an author and refused as a reviewer', () => {
  assert.deepEqual(parseReviewers(ruleFile(['*'], ['bot-one'])).rules[0].authors, ['*'])
  assert.deepEqual(parseReviewers(ruleFile([' * ', 'claude'], ['bot-one'])).rules[0].authors, ['*', 'claude'])
  for (const reviewers of [['*'], ['bot-one', '*'], [' * ']]) {
    assert.throws(() => parseReviewers(ruleFile(['claude'], reviewers)), /rules must list names/, JSON.stringify(reviewers))
  }
})

test('a reviewers file that starts with a byte order mark is read', () => {
  const text = `\uFEFF${reviewersFile()}`
  assert.throws(() => JSON.parse(text))
  assert.equal(parseReviewers(text).rules.length, 2)
  const loaded = loadReviewers({ read: () => text })
  assert.equal(loaded.note, null)
  assert.equal(loaded.map.maxOpenReviews, 2)
})


const milestone = (number, title, created_at, state = 'open') => ({ number, title, state, created_at })
const milestoneIssue = (number, fields = {}) => ({
  number, title: `Synthetic task ${number}`, state: 'open', labels: [], assignees: [], created_at: '2026-10-19T00:00:00Z', ...fields,
})
const label = name => ({ name })
const assignee = login => ({ login })
const issueComment = (body, created_at, login = 'alice', id = 1) => ({ body, created_at, id, user: { login } })
const readyCheck = (verdict, at = '2026-10-19T09:00:00Z', extra = '') => issueComment(`Ready check: ${verdict} by checker, lane AB03${extra ? `\n${extra}` : ''}`, at)
const milestoneRaw = (issues, commentsByNumber, fields = {}) => ({
  milestone: { number: 15, title: '0.26.0 The mainstream AIs end to end' },
  issues, commentsByNumber, milestonedAt: {}, firstStates: {}, notes: [], isUncertain: false, ...fields,
})
const summarize = (raw, prs = [], prListComplete = true) => summarizeMilestoneWork(raw, { prs, prListComplete, now })

test('the release in work is the open milestone with the lowest version', () => {
  const open = [
    milestone(2, 'Phase 2', '2026-10-20T03:36:25Z'),
    milestone(15, '0.26.0', '2026-11-18T11:41:04Z'),
    milestone(16, 'Backlog', '2026-11-18T11:41:05Z'),
    milestone(18, '0.27.0', '2026-11-25T03:09:16Z'),
  ]
  assert.equal(pickMilestone(open).number, 15)
  assert.equal(pickMilestone([...open, milestone(19, 'Backlog', '2026-11-26T00:00:00Z')]).number, 15)
  assert.equal(pickMilestone(open.map(item => item.number === 15 ? { ...item, state: 'closed' } : item)).number, 18)
  assert.equal(pickMilestone([milestone(20, 'backlog ', '2026-11-26T00:00:00Z'), milestone(15, '0.26.0', '2026-11-18T11:41:04Z')]).number, 15)
  assert.equal(pickMilestone([milestone(21, 'Same day', '2026-11-25T03:09:16Z'), milestone(18, '0.27.0', '2026-11-25T03:09:16Z')]).number, 18)
  assert.equal(pickMilestone([
    milestone(18, '0.27.0', '2026-11-25T03:09:16Z'),
    milestone(19, '0.26.1 DeepSeek', '2026-11-26T00:00:00Z'),
    milestone(15, '0.26.0', '2026-11-18T11:41:04Z'),
  ]).number, 15)
  assert.equal(pickMilestone([
    milestone(19, '0.26.10', '2026-11-26T00:00:00Z'),
    milestone(15, '0.26.9', '2026-11-18T11:41:04Z'),
  ]).number, 15)
  assert.equal(pickMilestone([]), null)
  assert.equal(pickMilestone(), null)
})

test('with no release milestone the newest open milestone that is not Backlog wins', () => {
  const open = [
    milestone(2, 'Phase 2', '2026-10-20T03:36:25Z'),
    milestone(21, 'Same day', '2026-11-25T03:09:16Z'),
    milestone(22, 'Later day', '2026-11-25T03:09:16Z'),
  ]
  assert.equal(pickMilestone(open).number, 22)
  assert.equal(pickMilestone([...open, milestone(19, 'Backlog', '2026-11-26T00:00:00Z')]).number, 22)
})

test('a Ready check verdict comes from the first unquoted check line', () => {
  assert.equal(readyCheckOf('Ready check: READY by muse, lane AB03'), 'ready')
  assert.equal(readyCheckOf('Ready check: NOT READY by muse, lane AB03'), 'not ready')
  assert.equal(readyCheckOf('Ready check: needs-owner by codex, lane codex'), 'needs-owner')
  assert.equal(readyCheckOf('  Ready check: READY by muse'), 'ready')
  assert.equal(readyCheckOf('Ready check: READY by muse\n1. Goal clear: yes.\nFirst: #12'), 'ready')
  assert.equal(readyCheckOf('Quoting an old one:\nReady check: READY by muse'), 'ready')
  assert.equal(readyCheckOf('[AB01 PM-main · Claude Opus 5.5] Ready check: READY by muse'), 'ready')
  assert.equal(readyCheckOf('#1926 Ready check: NOT READY by codex_775'), 'not ready')
  assert.equal(readyCheckOf('A signature line\n\nReady check: READY by muse'), 'ready')
  assert.equal(readyCheckOf('> Ready check: READY by muse'), null)
  assert.equal(readyCheckOf('  > Ready check: READY by muse'), null)
  assert.equal(readyCheckOf('My own check below\n> Ready check: NOT READY by old\nReady check: READY by muse'), 'ready')
  assert.equal(readyCheckOf('Ready check: the goal is clear'), 'unknown')
  assert.equal(readyCheckOf(''), null)
  assert.equal(readyCheckOf(null), null)
})

test('really free counts ready issues with no assignee, live claim, pull request, recent work comment or blocked label', () => {
  const issues = [
    milestoneIssue(1, { labels: [label('ready')] }),
    milestoneIssue(2, { labels: [label('ready')], assignees: [assignee('alice')] }),
    milestoneIssue(3, { labels: [label('ready')] }),
    milestoneIssue(4, { labels: [label('ready')] }),
    milestoneIssue(5, { labels: [label('ready')] }),
    milestoneIssue(6, { labels: [label('ready')] }),
    milestoneIssue(7, { labels: [label('ready'), label('blocked')] }),
    milestoneIssue(8, { labels: [label('ready'), label('claimed')] }),
    milestoneIssue(9, { labels: [label('ready')] }),
    milestoneIssue(10, { labels: [label('for-agent')] }),
    milestoneIssue(11, { labels: [label('ready')] }),
  ]
  const comments = {
    // A live timed claim takes the issue.
    3: [issueComment('Claim: codex, fix/c, until 2026-10-21 09:00 UTC', '2026-10-19T09:00:00Z', 'bob')],
    // A claim waiting for a slot posted less than 7 days ago is live; one 8 days old has run out.
    4: [issueComment('Claim: codex, fix/d, waiting for a slot', '2026-10-15T09:00:00Z', 'bob')],
    5: [issueComment('Claim: codex, fix/e, waiting for a slot', '2026-10-12T09:00:00Z', 'bob')],
    // A work comment in the last 24 hours takes the issue; one a day older does not.
    6: [issueComment('Working on this now', '2026-10-20T11:00:00Z', 'carol')],
    9: [issueComment('Working on this now', '2026-10-19T11:00:00Z', 'carol')],
    // A claimed label alone does not take the issue.
    11: [issueComment('Claim taken over: codex, fix/k', '2026-10-20T11:00:00Z', 'bob')],
  }
  const prs = [pull(1, { body: 'Fixes #9\nAuthor: codex, fix/i' })]
  const work = summarize(milestoneRaw(issues, comments), prs)
  assert.equal(work.open, 11)
  assert.equal(work.ready, 10)
  // Free: #1, #5 (slot wait ran out) and #8 (label alone). #10 is not ready; #11 is taken by the takeover line in the last 24 hours.
  assert.equal(work.reallyFree, 3)
  assert.deepEqual(work.unchecked.map(item => item.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
})

test('a claim in the shape pr-check reads holds the issue, and a handover ends it', () => {
  const issues = [
    milestoneIssue(1, { labels: [label('ready')] }),
    milestoneIssue(2, { labels: [label('ready')] }),
    milestoneIssue(3, { labels: [label('ready')] }),
    milestoneIssue(4, { labels: [label('ready')] }),
  ]
  const comments = {
    // An "until" time with a T and a Z, posted more than 24 hours ago, still holds the issue.
    1: [issueComment('Claim: codex, fix/a, until 2026-11-28T12:00Z', '2026-10-19T09:00:00Z', 'bob')],
    // A handover from the same login ends the claim, so the issue is free again.
    2: [
      issueComment('Claim: codex, fix/b, until 2026-10-21 09:00 UTC', '2026-10-19T09:00:00Z', 'bob'),
      issueComment('Handover: fix/b, done: nothing left', '2026-10-19T10:00:00Z', 'bob'),
    ],
    // A claim after the handover holds it again.
    3: [
      issueComment('Claim: codex, fix/c, until 2026-10-21 09:00 UTC', '2026-10-19T09:00:00Z', 'bob'),
      issueComment('Handover: fix/c, done: nothing left', '2026-10-19T10:00:00Z', 'bob'),
      issueComment('Claim: codex, fix/c, until 2026-10-22 09:00 UTC', '2026-10-19T11:00:00Z', 'bob'),
    ],
    // A claim with no readable time holds the issue for two days after its comment.
    4: [issueComment('Claim: codex, fix/d, until soon', '2026-10-19T09:00:00Z', 'bob')],
  }
  const work = summarize(milestoneRaw(issues, comments))
  assert.equal(work.reallyFree, 1)
  assert.equal(work.ready, 4)
})

test('a takeover handed over by its holder frees the issue and lists the expired claim', () => {
  const issues = [
    milestoneIssue(1, { labels: [label('ready')] }),
    milestoneIssue(2, { labels: [label('ready')] }),
    milestoneIssue(3, { labels: [label('ready')] }),
  ]
  const comments = {
    // Alice's claim ran out, Bob took it over, then Bob handed it over: free, and the expired claim is listed.
    1: [
      issueComment('Claim: codex, fix/a, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z', 'alice'),
      issueComment('Claim taken over: codex, fix/a2', '2026-10-19T10:00:00Z', 'bob'),
      issueComment('Handover: fix/a2, done: nothing left', '2026-10-19T11:00:00Z', 'bob'),
    ],
    // A takeover with no handover still holds the issue.
    2: [
      issueComment('Claim: codex, fix/b, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z', 'alice'),
      issueComment('Claim taken over: codex, fix/b2', '2026-10-19T10:00:00Z', 'bob'),
    ],
    // A handover from someone other than the takeover holder does not release it.
    3: [
      issueComment('Claim: codex, fix/c, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z', 'alice'),
      issueComment('Claim taken over: codex, fix/c2', '2026-10-19T10:00:00Z', 'bob'),
      issueComment('Handover: fix/c2, done: nothing left', '2026-10-19T11:00:00Z', 'carol'),
    ],
  }
  const work = summarize(milestoneRaw(issues, comments))
  assert.equal(work.reallyFree, 1)
  assert.deepEqual(work.expiredClaims, [{ number: 1, login: 'alice' }])
})

test('the clock is read after the GitHub reads, so a comment posted during them counts', () => {
  let clock = Date.parse('2026-10-20T00:00:00Z')
  const extra = {
    roadmapComments: [], collaborators: [], claimed: [],
    milestoneRaw: milestoneRaw(
      [milestoneIssue(1, { labels: [label('ready')], assignees: [assignee('alice')] })],
      { 1: [issueComment('Working on this now', '2026-10-20T11:00:00Z', 'alice')] },
    ),
    notes: [],
  }
  const output = []
  const status = main(['--json'], {
    fetch: () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } }),
    context: () => { clock = Date.parse('2026-10-20T12:00:00Z'); return extra },
    bundle: noBundle, lanes: () => ({ stale: [], notes: [] }),
    now: () => new Date(clock), log: text => output.push(text), error: text => assert.fail(text),
  })
  assert.equal(status, 0)
  const queue = JSON.parse(output[0])
  assert.equal(queue.milestoneWork.reallyFree, 0)
  assert.deepEqual(queue.milestoneWork.idleAssignees, [])
})

test('unchecked issues list oldest first with their time in the milestone', () => {
  const issues = [
    milestoneIssue(1, { created_at: '2026-10-19T00:00:00Z' }),
    milestoneIssue(2, { created_at: '2026-10-18T00:00:00Z' }),
    milestoneIssue(3, { created_at: '2026-10-17T00:00:00Z' }),
    milestoneIssue(4, { created_at: '2026-10-16T00:00:00Z' }),
  ]
  const comments = { 4: [readyCheck('READY')] }
  const raw = milestoneRaw(issues, comments, { milestonedAt: { 1: Date.parse('2026-10-19T12:00:00Z'), 2: Date.parse('2026-10-10T12:00:00Z') } })
  const work = summarize(raw)
  assert.deepEqual(work.unchecked.map(item => item.number), [2, 3, 1])
  assert.deepEqual(work.unchecked.map(item => item.days), [10.0, 3.5, 1.0])
  // A checked issue is not listed even when its check has no verdict.
  const checked = summarize(milestoneRaw([milestoneIssue(5)], { 5: [issueComment('Ready check: looking into it', '2026-10-19T09:00:00Z')] }))
  assert.deepEqual(checked.unchecked, [])
  // A check posted in an older shape still counts: a signature line first, the check
  // on a later line, or an issue number before it. A quoted check alone does not.
  const shaped = summarize(milestoneRaw([
    milestoneIssue(6),
    milestoneIssue(7),
    milestoneIssue(8),
    milestoneIssue(9),
  ], {
    6: [issueComment('[AB01 PM-main · Claude Opus 5.5]\n\nReady check: READY by pm', '2026-10-19T09:00:00Z')],
    7: [issueComment('#1926 Ready check: NOT READY by codex_775', '2026-10-19T09:00:00Z')],
    8: [issueComment('> Ready check: READY by old', '2026-10-19T09:00:00Z')],
    9: [issueComment('Ready check: READY by muse', '2026-10-19T09:00:00Z')],
  }))
  assert.deepEqual(shaped.unchecked.map(item => item.number), [8])
})

test('expired claims list only when no pull request, takeover or recent work comment stands behind them', () => {
  const claim = (until, at) => issueComment(`Claim: codex, fix/x, until ${until} UTC`, at, 'bob')
  const issues = [1, 2, 3, 4, 5].map(number => milestoneIssue(number, { labels: [label('claimed')] }))
  const comments = {
    1: [claim('2026-10-19 09:00', '2026-10-18T09:00:00Z')],
    2: [claim('2026-10-19 09:00', '2026-10-18T09:00:00Z')],
    3: [claim('2026-10-19 09:00', '2026-10-18T09:00:00Z'), issueComment('Claim taken over: codex, fix/y', '2026-10-20T08:00:00Z', 'carol')],
    4: [claim('2026-10-19 09:00', '2026-10-18T09:00:00Z'), issueComment('Working on this now', '2026-10-20T11:00:00Z', 'carol')],
    5: [claim('2026-10-21 09:00', '2026-10-19T09:00:00Z')],
  }
  const prs = [pull(1, { body: 'Fixes #2\nAuthor: codex, fix/b' })]
  const work = summarize(milestoneRaw(issues, comments), prs)
  assert.deepEqual(work.expiredClaims, [{ number: 1, login: 'bob' }])
  // A renewed claim is live, so it is neither expired nor stale-labelled.
  const renewed = summarize(milestoneRaw([milestoneIssue(6, { labels: [label('claimed')] })], {
    6: [claim('2026-10-19 09:00', '2026-10-18T09:00:00Z'), claim('2026-10-25 09:00', '2026-10-19T10:00:00Z')],
  }))
  assert.deepEqual(renewed.expiredClaims, [])
  assert.deepEqual(renewed.staleClaimed, [])
})

test('a claimed label with no live claim behind it is listed, a live or taken-over one is not', () => {
  const issues = [
    milestoneIssue(1, { labels: [label('claimed')] }),
    milestoneIssue(2, { labels: [label('claimed')] }),
    milestoneIssue(3, { labels: [label('claimed')] }),
    milestoneIssue(4, { labels: [label('ready')] }),
  ]
  const comments = {
    1: [issueComment('Claim: codex, fix/a, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z', 'bob')],
    2: [issueComment('Claim: codex, fix/b, until 2026-10-21 09:00 UTC', '2026-10-19T09:00:00Z', 'bob')],
    3: [
      issueComment('Claim: codex, fix/c, until 2026-10-19 09:00 UTC', '2026-10-18T09:00:00Z', 'bob'),
      issueComment('Claim taken over: codex, fix/c2', '2026-10-20T08:00:00Z', 'carol'),
    ],
  }
  const work = summarize(milestoneRaw(issues, comments))
  assert.deepEqual(work.staleClaimed, [{ number: 1 }])
})

test('assignees with no activity for over 24 hours are listed and never removed', () => {
  const issues = [
    milestoneIssue(1, { assignees: [assignee('Alice')] }),
    milestoneIssue(2, { assignees: [assignee('bob')] }),
    milestoneIssue(3, { assignees: [assignee('carol')] }),
    milestoneIssue(4, { assignees: [assignee('dave'), assignee('erin')] }),
  ]
  const comments = {
    1: [issueComment('A note from the assignee', '2026-10-20T11:00:00Z', 'alice')],
    // Exactly 24 hours ago is not within the last 24 hours.
    2: [issueComment('A note from the assignee', '2026-10-19T12:00:00Z', 'bob')],
    4: [issueComment('A note from one assignee', '2026-10-20T11:00:00Z', 'dave')],
  }
  const prs = [pull(1, { body: 'Fixes #3\nAuthor: codex, fix/c' })]
  const work = summarize(milestoneRaw(issues, comments), prs)
  assert.deepEqual(work.idleAssignees, [{ number: 2, login: 'bob' }, { number: 4, login: 'erin' }])
})

test('a NOT READY issue whose First: issue has closed is due a new check', () => {
  const issues = [
    milestoneIssue(1),
    milestoneIssue(2),
    milestoneIssue(3),
    milestoneIssue(4),
    milestoneIssue(5),
  ]
  const comments = {
    1: [readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: #90')],
    2: [readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: #91')],
    3: [readyCheck('READY', '2026-10-19T09:00:00Z', 'First: #90')],
    4: [readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: answer the question')],
    5: [
      readyCheck('NOT READY', '2026-10-18T09:00:00Z', 'First: #90'),
      readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: #91, then the tests'),
    ],
  }
  const raw = milestoneRaw(issues, comments, { firstStates: { 90: 'closed', 91: 'open' } })
  const work = summarize(raw)
  assert.deepEqual(work.staleFirst, [{ number: 1, first: 90 }])
  // An unreadable First: target marks the section uncertain and lists nothing for it.
  const unknown = summarize(milestoneRaw([milestoneIssue(1)], { 1: [readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: #92')] }, { firstStates: {}, isUncertain: true, notes: ['issue #92 named by a First: line could not be read, so its state is unknown'] }))
  assert.deepEqual(unknown.staleFirst, [])
  assert.equal(unknown.isUncertain, true)
  assert.deepEqual(unknown.uncertain, ['issue #92 named by a First: line could not be read, so its state is unknown'])
})

test('a truncated pull request list marks the free counts uncertain', () => {
  const issues = [milestoneIssue(1, { labels: [label('ready')] })]
  const work = summarize(milestoneRaw(issues, {}), [], false)
  assert.equal(work.reallyFree, 1)
  assert.equal(work.isUncertain, true)
  assert.match(work.uncertain[0], /Pull request list may be truncated/)
  const complete = summarize(milestoneRaw(issues, {}), [])
  assert.equal(complete.isUncertain, false)
  assert.equal('uncertain' in complete, false)
  assert.throws(() => summarizeMilestoneWork(milestoneRaw(issues, {}), { prs: [], prListComplete: true, now: 'not a date' }), /invalid current time/)
  assert.equal(summarizeMilestoneWork(null, { prs: [], prListComplete: true, now }).milestone, null)
})

test('the milestone section prints every list, and nothing when there is no milestone', () => {
  const work = {
    milestone: { number: 15, title: '0.26.0 The mainstream AIs end to end' },
    open: 5, ready: 3, reallyFree: 1,
    unchecked: [{ number: 2, title: 'Old task', since: 0, days: 10.0 }, { number: 1, title: 'New task', since: 0, days: 1.0 }],
    expiredClaims: [{ number: 3, login: 'bob' }],
    staleClaimed: [{ number: 4 }],
    idleAssignees: [{ number: 5, login: 'carol' }],
    staleFirst: [{ number: 6, first: 90 }],
    isUncertain: true, uncertain: ['comments for #7 could not be read, so its Ready check and claim state are unknown'],
  }
  assert.equal(formatMilestoneWork(work), [
    'Milestone 0.26.0 The mainstream AIs end to end (#15): open 5, ready 3, really free 1',
    'No Ready check (2, oldest first)',
    '#2  10.0 d  Old task',
    '#1  1.0 d  New task',
    'Claims past their time, no pull request (1)',
    '#3 bob — claim ran out, no pull request',
    'Claimed labels with no live claim (1)',
    '#4 — claimed label with no live claim',
    'Assignees with no activity for over 24 hours (1)',
    '#5 carol — no activity for over 24 hours (listed, never removed)',
    'NOT READY with a closed First: (1)',
    '#6 — First: #90 closed, due a new check',
    'uncertain: comments for #7 could not be read, so its Ready check and claim state are unknown',
  ].join('\n'))
  const empty = { ...work, unchecked: [], expiredClaims: [], staleClaimed: [], idleAssignees: [], staleFirst: [], isUncertain: false, uncertain: [] }
  assert.equal(formatMilestoneWork(empty), 'Milestone 0.26.0 The mainstream AIs end to end (#15): open 5, ready 3, really free 1')
  assert.equal(formatMilestoneWork({ milestone: null }), '')
  assert.equal(formatMilestoneWork(null), '')
})

test('the queue prints the milestone section in text and JSON when the context fetched it', () => {
  const extra = {
    roadmapComments: [], collaborators: [], claimed: [],
    milestoneRaw: milestoneRaw(
      [milestoneIssue(1, { labels: [label('ready')] }), milestoneIssue(2, { labels: [label('ready')] })],
      { 2: [readyCheck('READY')] },
    ),
    notes: [],
  }
  const run = argv => {
    const output = []
    const status = main(argv, {
      fetch: () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } }), context: () => extra, bundle: noBundle,
      lanes: () => ({ stale: [], notes: [] }), now: () => now, log: text => output.push(text), error: text => assert.fail(text),
    })
    assert.equal(status, 0)
    return output[0]
  }
  const text = run(['--repo', 'owner1/board'])
  assert.match(text, /Milestone 0\.26\.0 The mainstream AIs end to end \(#15\): open 2, ready 2, really free 2/)
  assert.match(text, /No Ready check \(1, oldest first\)\n#1  1\.5 d  Synthetic task 1/)
  const queue = JSON.parse(run(['--repo', 'owner1/board', '--json']))
  assert.equal(queue.milestoneWork.open, 2)
  assert.equal(queue.milestoneWork.reallyFree, 2)
  assert.deepEqual(queue.milestoneWork.unchecked.map(item => item.number), [1])
  // A context without milestone data keeps the old shape: no section, no key.
  const plainExtra = { roadmapComments: [], collaborators: [], claimed: [], notes: [] }
  const plainOutput = []
  const plainStatus = main(['--json'], {
    fetch: () => ({ prs: [pull(1)], commentsByNumber: { 1: [ready()] } }), context: () => plainExtra, bundle: noBundle,
    lanes: () => ({ stale: [], notes: [] }), now: () => now, log: text => plainOutput.push(text), error: text => assert.fail(text),
  })
  assert.equal(plainStatus, 0)
  assert.equal('milestoneWork' in JSON.parse(plainOutput[0]), false)
  assert.ok(!plainOutput[0].includes('Milestone '))
})

test('fetching the milestone reads milestones, issues, comments, timelines and First: states', () => {
  const calls = []
  const json = value => JSON.stringify(value)
  const run = (program, args) => {
    calls.push(args.at(-1))
    const path = args.at(-1)
    if (path.includes('/milestones')) return [milestone(15, '0.26.0', '2026-11-18T11:41:04Z'), milestone(16, 'Backlog', '2026-11-18T11:41:05Z')].map(json).join('\n')
    if (path.includes('/issues?milestone=')) {
      return [milestoneIssue(1), { ...milestoneIssue(2), pull_request: {} }, milestoneIssue(3)].map(json).join('\n')
    }
    if (path.includes('/issues/1/comments')) return [issueComment('Ready check: NOT READY by checker', '2026-10-19T09:00:00Z')].map(json).join('\n')
    if (path.includes('/issues/3/comments')) throw new Error('gh failed')
    if (path.includes('/issues/3/timeline')) return [
      json({ event: 'milestoned', created_at: '2026-10-18T00:00:00Z', milestone: { title: '0.26.0' } }),
      json({ event: 'milestoned', created_at: '2026-10-19T00:00:00Z', milestone: { title: 'Another milestone' } }),
    ].join('\n')
    if (path.includes('/issues/90')) return 'closed'
    return ''
  }
  // Issue 1 is checked with a First: line naming #90, which is closed; issue 3 has no check and its
  // comments fail, so its time falls back to when it was opened and the result is uncertain.
  const commentsFor1 = [readyCheck('NOT READY', '2026-10-19T09:00:00Z', 'First: #90')]
  const runWithFirst = (program, args) => {
    if (args.at(-1).includes('/issues/1/comments')) {
      calls.push(args.at(-1))
      return commentsFor1.map(json).join('\n')
    }
    return run(program, args)
  }
  const raw = fetchMilestoneRaw({ repo: 'alice/board' }, { run: runWithFirst })
  assert.equal(raw.milestone.number, 15)
  assert.deepEqual(raw.issues.map(item => item.number), [1, 3])
  assert.deepEqual(Object.keys(raw.commentsByNumber).map(Number).sort((a, b) => a - b), [1, 3])
  assert.deepEqual(raw.commentsByNumber[3], [])
  assert.equal(raw.milestonedAt[3], Date.parse('2026-10-18T00:00:00Z'))
  assert.deepEqual(raw.firstStates, { 90: 'closed' })
  assert.equal(raw.isUncertain, true)
  assert.deepEqual(raw.notes, ['comments for #3 could not be read, so its Ready check and claim state are unknown'])
  assert.deepEqual(calls, [
    'repos/alice/board/milestones?state=open&per_page=100',
    'repos/alice/board/issues?milestone=15&state=open&per_page=100',
    'repos/alice/board/issues/1/comments?per_page=100',
    'repos/alice/board/issues/3/comments?per_page=100',
    'repos/alice/board/issues/3/timeline?per_page=100',
    'repos/alice/board/issues/90',
  ])
  // No open milestone that is not Backlog means no further reads.
  const noMilestone = fetchMilestoneRaw({ repo: 'alice/board' }, { run: () => '[]\n' })
  assert.equal(noMilestone.milestone, null)
  assert.deepEqual(noMilestone.issues, [])
  // A milestones list that cannot be read throws, so the caller notes it and lists nothing.
  assert.throws(() => fetchMilestoneRaw({ repo: 'alice/board' }, { run: () => { throw new Error('gh failed') } }), /gh failed/)
})

test('the queue reads each verdict comment as the PR check reads it: a bot or outside approval is no approval, and the check and the queue agree on every line (#1926)', async () => {
  const { verdict: prVerdict } = await import('../scripts/pr-check.mjs')
  const at = '2026-10-20T10:00:00Z'
  const bot = item => ({ ...item, user: { login: 'review-helper[bot]', type: 'Bot' } })
  const outside = item => ({ ...item, author_association: 'CONTRIBUTOR', user: { login: 'visitor', type: 'User' } })
  const team = item => ({ ...item, author_association: 'COLLABORATOR', user: { login: 'carol', type: 'User' } })
  const cases = [
    ['team approval', team(verdict('APPROVE', head, at))],
    ['bot approval', bot(verdict('APPROVE', head, at))],
    ['outside approval', outside(verdict('APPROVE', head, at))],
    ['bot request for changes', bot(verdict('REQUEST CHANGES', head, at))],
    ['outside request for changes', outside(verdict('REQUEST CHANGES', head, at))],
    ['approval with no reviewer name', team(comment(`Review: APPROVE ${head}`, at))],
    ['fenced approval', team(comment(`\`\`\`\nReview: APPROVE ${head} by fixture-reviewer\n\`\`\``, at))],
  ]
  for (const [name, item] of cases) {
    const comments = [ready(head, '2026-10-20T08:00:00Z'), item]
    const queue = classify([pull(1, { body: 'Tier: normal' })], { 1: comments }, now)
    const isQueueApproved = queue.approved.some(entry => entry.number === 1)
    const isCheckApproved = prVerdict(comments, head, { number: 1, tier: 'normal' }).problems.length === 0
    assert.equal(isQueueApproved, isCheckApproved, name)
  }
  // The two that #1926 is about, by name: neither a bot's nor an outside approval puts the pull request in Approved.
  for (const item of [bot(verdict('APPROVE', head, at)), outside(verdict('APPROVE', head, at))]) {
    const queue = classify([pull(1)], { 1: [ready(head, '2026-10-20T08:00:00Z'), item] }, now)
    assert.deepEqual(queue.approved, [])
    assert.deepEqual(queue.needsReviewer.map(entry => entry.number), [1])
  }
})

test('a bot\'s verdict line does not answer a Reviewing claim, so the review stays taken (#1926)', () => {
  const claim = comment(`Reviewing: ${head} by muse, lane AB03`, '2026-10-20T11:00:00Z')
  const botLine = { ...comment(`Review: APPROVE ${head} by muse, lane AB03`, '2026-10-20T11:30:00Z'), user: { login: 'review-helper[bot]', type: 'Bot' } }
  const queue = classify([pull(1)], { 1: [ready(head, '2026-10-20T10:00:00Z'), claim, botLine] }, now)
  assert.equal(queue.needsReviewer[0].takenBy, 'muse, lane AB03')
  const answered = classify([pull(1)], { 1: [ready(head, '2026-10-20T10:00:00Z'), claim, comment(`Review: REQUEST CHANGES ${head} by muse, lane AB03`, '2026-10-20T11:30:00Z')] }, now)
  assert.deepEqual(answered.needsReviewer, [])
})

test("a fenced approval and a bot's request for changes leave the pull request waiting for a reviewer, as the merge check reads them (#1926)", () => {
  const at = '2026-10-20T10:00:00Z'
  const team = item => ({ ...item, author_association: 'COLLABORATOR', user: { login: 'carol', type: 'User' } })
  const fenced = team(comment(`\`\`\`\nReview: APPROVE ${head} by fixture-reviewer\n\`\`\``, at))
  const botChanges = { ...verdict('REQUEST CHANGES', head, at), user: { login: 'review-helper[bot]', type: 'Bot' } }
  for (const item of [fenced, botChanges]) {
    const queue = classify([pull(1)], { 1: [ready(head, '2026-10-20T08:00:00Z'), item] }, now)
    assert.deepEqual(queue.approved, [])
    assert.deepEqual(queue.needsReviewer.map(entry => entry.number), [1])
  }
})
