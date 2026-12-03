// The live check of #2142: `agent-board --json` on the kit's huge home, in a synthetic world of its own. It counts
// the items whose hand-kept task carries a writer trailer (`<!-- session=<id> -->`, with or without `agent=`) and still
// shows no AI. A task with no trailer is a person's and names no AI; it is counted apart, not as an orphan.
//   node tests/kit/orphans.mjs      prints `orphans=<n> trailered=<n> untrailered=<n>`
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { makeWorld } from '../e2e/lib/world.mjs'
import { runProcess } from '../e2e/lib/surfaces.mjs'
import { parseProgress } from '../../hooks/parse.ts'
import { heavyProgress } from './heavy-text.ts'

const LISTS = ['needs', 'queued', 'working', 'waiting', 'stopped', 'doneRecently', 'doneToday']

export const countOrphans = async (text = heavyProgress('huge')) => {
  const tasks = parseProgress(text).flatMap(project => project.tasks.filter(task => task.auto === null).map(task => ({ project: project.name, task })))
  const keyOf = (project, title) => `${project}\n${title}`
  const hand = new Set(tasks.map(one => keyOf(one.project, one.task.title)))
  const trailered = new Set(tasks.filter(one => one.task.writer !== undefined).map(one => keyOf(one.project, one.task.title)))
  const world = makeWorld()
  try {
    writeFileSync(world.path, text)
    const result = await runProcess(process.execPath, [world.script, '--json'], { env: world.env, cwd: world.root })
    if (result.status !== 0) throw new Error(`agent-board --json exited ${result.status}: ${result.stderr}`)
    const board = JSON.parse(result.stdout)
    const items = LISTS.flatMap(list => (board[list] ?? []).map(item => ({ ...item, key: keyOf(item.project, item.task ?? item.title) })))
    const handKept = items.filter(item => hand.has(item.key))
    return {
      orphans: handKept.filter(item => item.agent === '' && trailered.has(item.key)).length,
      trailered: handKept.filter(item => trailered.has(item.key)).length,
      untrailered: handKept.filter(item => item.agent === '' && !trailered.has(item.key)).length,
    }
  } finally {
    await world.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  countOrphans().then(({ orphans, trailered, untrailered }) => {
    process.stdout.write(`orphans=${orphans} trailered=${trailered} untrailered=${untrailered}\n`)
    if (orphans !== 0) process.exitCode = 1
  }, error => {
    process.stderr.write(`FAIL orphans: ${error.message}\n`)
    process.exitCode = 1
  })
}
