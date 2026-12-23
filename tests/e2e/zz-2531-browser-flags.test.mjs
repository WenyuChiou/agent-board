// Not for main: compares browser flags on a page with no board, to find what the browser waits for (#2531).
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { readBarePage, warmBrowser } from '../kit/page-measure.mjs'

const QUIET = ['--disable-background-networking', '--disable-component-update', '--disable-sync']
const VARIANTS = { now: [], noProxy: ['--no-proxy-server'], quiet: QUIET, both: ['--no-proxy-server', ...QUIET] }
const BUDGET_MS = Number(process.env.AB_2531_MS) || 200_000

test('which browser flags change how long a page with no board takes (#2531)', { skip: process.platform !== 'win32' }, async t => {
  const settings = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  for (const args of [['query', settings, '/v', 'AutoDetect'], ['query', settings, '/v', 'ProxyEnable'], ['query', settings + '\\Connections', '/v', 'DefaultConnectionSettings']]) {
    try { t.diagnostic(execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true }).trim().split('\n').pop().trim()) } catch { t.diagnostic('no ' + args[3]) }
  }
  await warmBrowser()
  const names = Object.keys(VARIANTS), rows = Object.fromEntries(names.map(name => [name, []]))
  const until = Date.now() + BUDGET_MS
  for (let round = 0; Date.now() < until; round++) {
    for (let i = 0; i < names.length; i++) {
      const name = names[(i + round) % names.length]
      const read = await readBarePage({ limitMs: 60_000, pollMs: 40, extraArgs: VARIANTS[name] })
      const at = key => Math.round(read.raw.origin + read.raw[key])
      const row = { start: Math.round(read.startMs), origin: Math.round(read.raw.origin), fetch: at('fetchStart'), connect: at('connectStart'), asked: at('asked'), answered: at('answered'), data: at('dataAsked'), drawn: Math.round(read.firstDrawnMs) }
      rows[name].push(row)
      if (row.drawn > 4000) t.diagnostic(`slow, round ${round}, ${name}: ${JSON.stringify(row)}`)
    }
  }
  const middle = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  for (const name of names) {
    const keys = Object.keys(rows[name][0])
    t.diagnostic(`${name}: ${rows[name].length} reads; median ` + keys.map(key => key + ' ' + middle(rows[name].map(row => row[key]))).join(', ') + '; largest drawn ' + Math.max(...rows[name].map(row => row.drawn)))
  }
})
