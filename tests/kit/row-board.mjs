// A synthetic board for the folded row's layout (#2144), and the read of each row's boxes. Every row is a working
// task but RC: a short or a long title against no steps, three steps, 64 cancelled steps and 40 steps; two projects
// whose rows share a title and carry a long Context line; a stopped row, and a stopped row with a long title, a long
// project and a long current step, under the Stopped shelf, which the read opens. All data is made up.
const LONG = 'Rewrite the synthetic importer so that every nightly batch of sample records is checked twice before it is written to the archive folder, then compared with the sample list and signed off'
const WIDE_STEP = 'Check every record of the second sample batch against the list and note each one that differs from the first batch read'
const CONTEXT = 'Context for this synthetic plan: the sample importer was split in two last week, the first half reads the sample files, the second half writes the archive folder, and both halves share one list of sample records'
const LONG_PROJECT = 'long-named-sample-project-for-the-nightly-importer'
const steps = (done, now, todo, dropped, current = 'Check the second sample batch against the list') => [
  ...Array.from({ length: done }, (_, n) => `- [x] Read sample file ${n + 1}`),
  ...Array.from({ length: now }, () => `- [~] ${current}`),
  ...Array.from({ length: todo }, (_, n) => `- [ ] Write sample note ${n + 1}`),
  ...Array.from({ length: dropped }, (_, n) => `- [-] Dropped sample step ${n + 1}`),
]
// [name, project, title, state, lines]. The name is kept apart from the title, since two rows share a title.
const ROWS = [
  ['R1', 'sample-project', 'Short plan', 'working', []],
  ['R2', 'sample-project', 'Short plan', 'working', steps(1, 1, 1, 0)],
  ['R3', 'sample-project', 'Short plan', 'working', steps(1, 1, 0, 64)],
  ['R4', 'sample-project', 'Short plan', 'working', steps(1, 1, 38, 0)],
  ['R5', 'sample-project', LONG, 'working', steps(1, 1, 1, 0, WIDE_STEP)],
  ['R6', 'sample-project', LONG, 'working', steps(1, 1, 0, 64)],
  ['R7', 'sample-project', LONG, 'working', steps(1, 1, 38, 0)],
  ['R8', 'sample-project', 'Same plan', 'working', [...steps(1, 1, 1, 0, WIDE_STEP), `> Context: ${CONTEXT}`]],
  ['R9', 'other-project', 'Same plan', 'working', [...steps(1, 1, 1, 0), '> Context: Short sample context']],
  ['RA', 'sample-project', LONG, 'working', [...steps(1, 1, 2, 64), `> Context: ${CONTEXT}`]],
  ['RB', 'other-project', LONG, 'working', [...steps(1, 1, 38, 0, WIDE_STEP), `> Context: ${CONTEXT}`]],
  ['RC', 'other-project', 'Short stopped plan', 'stopped', [`- [x] ${WIDE_STEP}`, '- [ ] Write sample note 1']],
  ['RD', 'other-project', 'Short own plan', 'own', [`- [x] ${WIDE_STEP}`, '- [ ] Write sample note 1']],
  ['RE', LONG_PROJECT, LONG, 'ended', ['- [x] Read sample file 1', `- [ ] ${WIDE_STEP}`]],
]
export const ROW_NAMES = ROWS.map(([name]) => name)
// What identifies a row on the page: its title, project, n/m and the start of its Context line.
const IDENTITY = ROWS.map(([name, project, title, state, lines]) => ({
  name, project, title, isShelved: state !== 'working',
  count: `${lines.filter(line => line.startsWith('- [x]')).length}/${lines.filter(line => /^- \[[x~ ]\]/.test(line)).length}`,
  context: (lines.find(line => line.startsWith('> Context: ')) ?? '').slice(11, 23),
}))

export const rowBoard = now => {
  const fresh = new Date(now - 60_000).toISOString()
  const future = new Date(now + 3_600_000).toISOString()
  const old = new Date(now - 3 * 3_600_000).toISOString()
  const projects = [...new Set(ROWS.map(([, project]) => project))]
  return projects.flatMap(project => [`## ${project}`, '', ...ROWS.flatMap(([name, own, title, state, lines], index) => {
    if (own !== project) return []
    const id = `${index + 1}a2b3c4d`
    if (state === 'own') return [`### ${title}`, ...lines, '']
    const updated = state === 'stopped' || state === 'ended' ? old : state === 'unsure' ? 'unknown' : fresh
    return [`<!-- auto session=${id} agent=codex state=${state === 'ended' ? 'ended' : 'working'} updated=${updated} -->`, `### ${title}`, ...lines, `<!-- /auto session=${id} -->`, '']
  })]).join('\n')
}

// Keep the row layout checks on every fixture row: the page caps the running rows and folds its shelves.
export const SHOW_ROWS = `
  document.querySelector('#working-now .list-more:not([hidden])')?.click()
  document.querySelectorAll('.shelf-head[aria-expanded="false"]').forEach(head => head.click())
  if (document.querySelector('.shelf-head[aria-expanded="true"] + .fold > .fold-in > p.t-quiet[role="status"]')) return null
`

// Evaluated in the page: each row's boxes (null for a part with no box), every direct child of its meta line, and how far
// the page scrolls sideways. A row is named by IDENTITY, since two rows can share a title.
export const READ_ROWS = `(() => {
  ${SHOW_ROWS}
  const identity = ${JSON.stringify(IDENTITY)}
  const box = node => {
    if (!node || node.getClientRects().length === 0) return null
    const { left, right, top, bottom, width, height } = node.getBoundingClientRect()
    return { left, right, top, bottom, width, height }
  }
  const rows = [...document.querySelectorAll('.row')].filter(row => box(row.querySelector('.r-title'))).map(row => {
    const part = selector => box(row.querySelector(selector))
    const title = row.querySelector('.r-title').textContent
    const project = row.querySelector('.r-meta .r-proj')?.textContent ?? ''
    const context = row.querySelector('.r-meta .r-ctx')?.textContent ?? ''
    const count = row.querySelector('.open-top .pcount')?.textContent ?? '0/0'
    // A stopped section's rows hold no body until pressed, and each has a title of its own there.
    const isShelved = !row.closest('#working-now')
    const known = identity.find(one => one.title === title && one.isShelved === isShelved && (isShelved || (
      (project === '' || one.project === project) && one.count === count && (one.context === '' ? context === '' : context.startsWith(one.context)))))
    return {
      name: known?.name ?? title.slice(0, 2),
      isOpen: row.classList.contains('open'),
      row: part('.row-btn'), title: part('.r-title'), age: part('.r-right'),
      extras: row.querySelectorAll('.row-btn .prog, .row-btn .surf-pill').length,
      parts: [...row.querySelectorAll('.r-meta > *')].map(child => ({ cls: child.className, text: child.textContent.slice(0, 14), box: box(child), isWhole: child.scrollWidth <= child.clientWidth + 1 })),
    }
  })
  const root = document.documentElement
  return { rows, width: innerWidth, isRail: document.getElementById('shell').getAttribute('data-rail') === '1', overflowPx: Math.max(0, root.scrollWidth - root.clientWidth) }
})()`

// The four loads, in this order: the folded sidebar is a press on the page and comes last, since the page keeps it.
export const ROW_VIEWS = [
  { name: 'wide', width: 1280, read: READ_ROWS },
  { name: 'side', width: 800, read: READ_ROWS },
  { name: 'phone', width: 480, read: READ_ROWS },
  { name: 'rail', width: 800, press: '#side-toggle', read: READ_ROWS },
]
