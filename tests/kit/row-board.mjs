// A synthetic board for the folded row's layout (#2144), and the read of each row's boxes. Every row is a working
// task: a short or a long title against no steps, three steps, 64 cancelled steps and 40 steps. All data is made up.
const LONG = 'Rewrite the synthetic importer so that every nightly batch of sample records is checked twice before it is written to the archive folder, then compared with the sample list and signed off'
const steps = (done, now, todo, dropped, current = 'Check the second sample batch against the list') => [
  ...Array.from({ length: done }, (_, n) => `- [x] Read sample file ${n + 1}`),
  ...Array.from({ length: now }, () => `- [~] ${current}`),
  ...Array.from({ length: todo }, (_, n) => `- [ ] Write sample note ${n + 1}`),
  ...Array.from({ length: dropped }, (_, n) => `- [-] Dropped sample step ${n + 1}`),
]
const ROWS = [
  ['R1 Short plan', []],
  ['R2 Short plan', steps(1, 1, 1, 0)],
  ['R3 Short plan', steps(1, 1, 0, 64)],
  ['R4 Short plan', steps(1, 1, 38, 0)],
  [`R5 ${LONG}`, steps(1, 1, 1, 0, 'Check every record of the second sample batch against the list and note each one that differs from the first batch read')],
  [`R6 ${LONG}`, steps(1, 1, 0, 64)],
  [`R7 ${LONG}`, steps(1, 1, 38, 0)],
]

export const rowBoard = now => {
  const at = new Date(now - 60_000).toISOString()
  return ['## sample-project', '', ...ROWS.flatMap(([title, lines], index) => {
    const id = `${index + 1}a2b3c4d`
    return [`<!-- auto session=${id} agent=codex state=working updated=${at} -->`, `### ${title}`, ...lines, `<!-- /auto session=${id} -->`, '']
  })].join('\n')
}

// Evaluated in the page: each row's boxes (null for a part with no box), and how far the page scrolls sideways.
export const READ_ROWS = `(() => {
  const box = node => {
    if (!node || node.getClientRects().length === 0) return null
    const { left, right, width, height } = node.getBoundingClientRect()
    return { left, right, width, height }
  }
  const rows = [...document.querySelectorAll('.row')].filter(row => box(row.querySelector('.r-title'))).map(row => {
    const part = selector => box(row.querySelector(selector))
    return {
      name: row.querySelector('.r-title').textContent.slice(0, 2),
      isOpen: row.classList.contains('open'),
      row: part('.row-btn'), text: part('.r-text'), title: part('.r-title'), age: part('.r-right'),
      bar: part('.r-meta .pbar'), count: part('.r-meta .pcount'), step: part('.r-meta .r-step'),
      project: part('.r-meta .r-proj'), mark: part('.r-meta .surf-pill'),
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
