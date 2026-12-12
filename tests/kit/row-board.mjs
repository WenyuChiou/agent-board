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
const IDENTITY = ROWS.map(([name, project, title, , lines]) => ({
  name, project, title,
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

// Keep the row layout checks on every fixture row as the page starts in Needs you and caps Working.
export const SHOW_ROWS = `
  if (document.getElementById('shell').getAttribute('data-view') !== 'all') document.getElementById('view-all').click()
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
    const count = row.querySelector('.r-meta .pcount')?.textContent ?? '0/0'
    const children = [...row.querySelectorAll('.r-meta > *')]
    const known = identity.find(one => one.title === title && (project === '' || one.project === project) && one.count === count &&
      (one.context === '' ? !children.some(child => child.classList.length === 0 && /^[A-Z]/.test(child.textContent) && !/^Last:/.test(child.textContent) && !child.classList.contains('st')) : children.some(child => child.textContent.startsWith(one.context))))
    return {
      name: known?.name ?? title.slice(0, 2),
      isOpen: row.classList.contains('open'),
      row: part('.row-btn'), text: part('.r-text'), title: part('.r-title'), age: part('.r-right'),
      bar: part('.r-meta .pbar'), count: part('.r-meta .pcount'), step: part('.r-meta .r-step'),
      project: part('.r-meta .r-proj'), mark: part('.r-meta .surf-pill'),
      floor: parseFloat(getComputedStyle(row.querySelector('.r-meta .r-step') ?? row).minWidth) || 0,
      parts: children.map(child => ({ cls: child.className, text: child.textContent.slice(0, 14), box: box(child) })),
      cells: [...row.querySelectorAll('.r-meta .pbar i')].filter(cell => (box(cell)?.width ?? 0) > 0).length,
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

// Evaluated in the page: the row's text area is made narrower and wider in steps of 2 px, by the width of the list, and at
// each width, from `from` px, every folded row is checked. `extraCss` is added first (a wider font); both are removed at the end. A violation
// is named by row, width and part. A part's edge is held to the text area's, and the step to its floor, to 1/64 px, the
// unit the browser lays out in, so a sub-pixel overflow is a violation. The result also says, for each row, the text-area width at which it first drew one line.
export const READ_SWEEP = (extraCss, from) => `(() => {
  ${SHOW_ROWS}
  const extra = new CSSStyleSheet()
  extra.replaceSync(${JSON.stringify(extraCss)})
  const kept = document.adoptedStyleSheets
  document.adoptedStyleSheets = [...kept, extra]
  const lists = [...document.querySelectorAll('.rows')]
  const shown = node => node.getClientRects().length > 0
  const box = node => { const { left, right, top, bottom, width } = node.getBoundingClientRect(); return { left, right, top, bottom, width } }
  const UNIT = 1 / 64
  const violations = []
  const seen = {}
  let points = 0
  for (let list = ${from}; list <= 1000; list += 2) {
    for (const one of lists) { one.style.setProperty('width', list + 'px', 'important'); one.style.setProperty('max-width', 'none', 'important') }
    points++
    const rows = [...document.querySelectorAll('.row:not(.open)')].filter(row => shown(row.querySelector('.r-title')))
    rows.forEach((row, index) => {
      const line = row.querySelector('.r-in')
      const text = box(row.querySelector('.r-text'))
      const title = box(row.querySelector('.r-title'))
      const isLine = getComputedStyle(line).flexDirection === 'row'
      const parts = [...line.querySelectorAll(':scope > .r-title, .r-meta > *')].filter(shown).map(part => ({ name: part.className || 'step', ...box(part) }))
      const step = row.querySelector('.r-meta .r-step')
      const name = index + ' ' + row.querySelector('.r-title').textContent.slice(0, 8)
      const note = seen[name] ??= { firstLine: null, lastTwoLines: null, flips: 0, was: null }
      if (note.was !== null && note.was !== isLine) note.flips++
      note.was = isLine
      if (isLine) note.firstLine ??= text.width
      else note.lastTwoLines = text.width
      const fail = what => violations.push(name + ' at ' + text.width.toFixed(2) + ' px (' + (isLine ? 'one line' : 'two lines') + '): ' + what)
      for (const part of parts) {
        if (part.right > text.right + UNIT) fail(part.name + ' ends ' + (part.right - text.right).toFixed(2) + ' px past the text area')
        if (part.left < text.left - UNIT) fail(part.name + ' starts ' + (text.left - part.left).toFixed(2) + ' px before the text area')
        if (!isLine && part.name !== 'r-title' && part.top < title.bottom - UNIT) fail(part.name + ' is on the title line in the two-line layout')
      }
      if (isLine) { const byLeft = [...parts].sort((one, two) => one.left - two.left); byLeft.slice(1).forEach((part, at) => { if (part.left < byLeft[at].right - UNIT) fail(part.name + ' overlaps the part before it') }) }
      if (step && shown(step)) {
        const floor = parseFloat(getComputedStyle(step).minWidth)
        if (!(floor >= 60)) fail('the step has no floor, ' + floor)
        if (box(step).width < floor - UNIT) fail('the step is ' + box(step).width.toFixed(2) + ' px, under its floor of ' + floor.toFixed(2))
      }
    })
  }
  for (const one of lists) { one.style.removeProperty('width'); one.style.removeProperty('max-width') }
  document.adoptedStyleSheets = kept
  return { points, violations, rows: seen }
})()`

// A wider font and 8% larger text: the page's sans stack is replaced by a wide face, and the three sizes the row uses grow.
export const WIDE_FONT = ':root{--font-sans:Verdana,"DejaVu Sans",sans-serif;--text-xs:max(14.04px,.8775rem);--text-sm:max(15.12px,.945rem)}body{font-size:15.12px}'
export const SWEEP_VIEWS = [
  { name: 'wide', width: 1280, read: READ_SWEEP('', 440) },
  { name: 'wideFont', width: 1280, read: READ_SWEEP(WIDE_FONT, 440) },
  { name: 'phone', width: 480, read: READ_SWEEP('', 360) },
  { name: 'phoneFont', width: 480, read: READ_SWEEP(WIDE_FONT, 360) },
]

