import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isNote, isRoute, ROUTE_LINES, routeLine, routeRecord, SURFACE_IDS } from '../hooks/messaging.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const start = '<!-- messaging-matrix:start -->'
const end = '<!-- messaging-matrix:end -->'
export const matrixFiles = ['docs/MESSAGING.md']

// These are coverage targets, not receiver claims. A matching receiver record replaces
// the fallback automatically; adding a receiver never changes another receiver's file.
const targets = [
  ['Claude Code', ['CLI', 'Desktop Code']],
  ['Claude Desktop', ['Chat']],
  ['Codex', ['CLI', 'Daemon', 'Desktop App']],
  ['Antigravity', ['2.0 Desktop App', 'IDE', 'agy TUI']],
  ['OpenCode', ['CLI TUI', 'Desktop App', 'Web UI']],
  ['Cursor', ['IDE (Composer)', 'cursor-agent CLI']],
  ['Grok Build', ['CLI']],
  ['Muse Code', ['CLI']],
  ['Hermes Agent', ['CLI', 'Chat Gateway']],
  ['OpenClaw', ['Gateway', 'WebChat', 'Desktop Control UI']],
  ['DeepSeek Harness', ['Cordis CLI', 'TUI', 'Desktop', 'Web']],
  ['Gemini', ['Web']],
  ['dot / Web Chats', ['dot', 'Claude.ai', 'ChatGPT', 'DeepSeek Web', 'Grok Web']],
]

// The first table is for the person who uses the agents: one row for each thing they open, named as they would name it (#852).
// `closed` names the surfaces that answer after the window is gone; `isAfterQuit` is a program that takes an answer only once it is quit.
// `failed` is the issue of a release's live run that a sent answer did not pass while the program was open: a cell promises nothing
// there, whatever an older note showed. It goes when a live run of a later release passes, together with the README's words.
// `isAtTurnEnd`: its hook at the end of a turn mostly hands over what was sent during the turn, before any next message.
// `live`: a live run that no receiver names as its surface's evidence.
const people = [
  { opens: 'Claude Code in a terminal', host: 'Claude Code', surfaces: ['CLI'] },
  { opens: 'Claude desktop app, Code tab', host: 'Claude Code', surfaces: ['Desktop Code'], failed: { release: '0.26.0', issue: 1842 } },
  { opens: 'Claude desktop app, a chat', host: 'Claude Desktop', surfaces: ['Chat'] },
  { opens: 'Codex in a terminal', host: 'Codex', surfaces: ['Daemon', 'CLI'], closed: ['CLI, window closed'], note: 'after a short wait when Codex\'s background service runs the session (seconds with a Codex window open, up to 10 minutes without), and with your next message when it does not. After you closed the window or left with `/exit`, only a session that this service ran takes an answer.' },
  { opens: 'Codex desktop app', host: 'Codex', surfaces: ['Desktop App'], isAfterQuit: true, failed: { release: '0.26.0', issue: 1840 }, note: 'its card can say that your answer waits, for up to 30 minutes, until you quit the app. That is what failed in 0.26.0, so copy the answer. Closing the app\'s window does not quit it. After you quit it, a conversation that the board shows as ended takes no answer. After 0.26.0, on Windows, the question can wait for your answer while its card shows on the board page ([how](#codex-app-same-turn-answers)).' },
  { opens: 'Antigravity desktop app', host: 'Antigravity', surfaces: ['2.0 Desktop App', 'IDE'], note: 'its "Antigravity IDE" entry is not a second program: on the Windows computer [checked on 2026-11-03](validation/2026-11-03-parity-0.24.2.md) both Start-menu entries open the same app.', failed: { release: '0.26.0', issue: 1838 } },
  { opens: 'Antigravity in a terminal (`agy`)', host: 'Antigravity', surfaces: ['agy TUI'], isAtTurnEnd: true, live: ['docs/validation/2026-12-02-antigravity-agy-working-mailbox-live.md'], note: 'at once while `agy` keeps the turn that asked open: up to four hours while the board runs, until you send a message of your own there. After that, with your next message. An answer sent while it works goes in as that turn ends, or with your next message when the turn did not end by itself, for example because you stopped it.' },
  { opens: 'OpenCode in a terminal', host: 'OpenCode', surfaces: ['CLI TUI'] },
  { opens: 'OpenCode desktop app or web page', host: 'OpenCode', surfaces: ['Desktop App', 'Web UI'], note: 'its plugin reports it as the terminal, so the board treats it the same.' },
  { opens: 'Cursor', host: 'Cursor', surfaces: ['IDE (Composer)'] },
  { opens: 'Cursor in a terminal (`cursor-agent`)', host: 'Cursor', surfaces: ['cursor-agent CLI'] },
  { opens: 'Grok Build in a terminal', host: 'Grok Build', surfaces: ['CLI'] },
  { opens: 'Muse Code in a terminal', host: 'Muse Code', surfaces: ['CLI'] },
  { opens: 'Hermes Agent in a terminal or a chat app', host: 'Hermes Agent', surfaces: ['CLI', 'Chat Gateway'] },
  { opens: 'OpenClaw in a terminal', host: 'OpenClaw', surfaces: ['CLI'] },
  { opens: 'OpenClaw\'s web pages and desktop app', host: 'OpenClaw', surfaces: ['Gateway', 'WebChat', 'Desktop Control UI'] },
  { opens: 'DeepSeek Harness web page', host: 'DeepSeek Harness', surfaces: ['Web'] },
  { opens: 'DeepSeek Harness in a terminal or its desktop app', host: 'DeepSeek Harness', surfaces: ['TUI', 'Cordis CLI', 'Desktop'] },
  { opens: 'Gemini in a browser', host: 'Gemini', surfaces: ['Web'] },
  { opens: 'dot, Claude.ai, ChatGPT, DeepSeek or Grok in a browser', host: 'dot / Web Chats', surfaces: ['dot', 'Claude.ai', 'ChatGPT', 'DeepSeek Web', 'Grok Web'] },
]
// Ways of delivering in which a program starts and owns the agent. Nobody opens them, so the first table only names them.
const programs = [['Antigravity', 'Exclusive-owner Stream CLI (stdin)'], ['Codex', 'Exclusive-owner app-server'], ['Codex', 'Existing-owner proxy (active turn only)']]
const arrives = {
  now: 'At once', afterWait: 'After a short wait', stepEnd: 'When the step it is on ends', nextTurn: 'With your next message to it',
  chatOpen: 'When you open that chat again', reopen: 'The board continues the conversation in the background', none: 'Copy it yourself',
}

const words = {
  en: {
    headers: ['Host', 'Surface', 'Tier', 'Primitive', 'Status', 'Live run', 'Receiver', 'Idle', 'Working', 'Ended'],
    intro: 'Generated from receiver records by `node scripts/messaging-matrix.mjs --write`. Progress reporting is separate. Verified requires a `<date>-<host>-live.md` file for that surface; synthetic tests only establish Implemented. Unconnected targets use Tier 4 / [P5] Copy fallback, not a native receiver. Unknown means the roadmap names no primitive for this surface. Idle, Working and Ended give the route for a session in that state: `now`, `afterWait` (after a wait of about 10 minutes), `stepEnd` (when its step ends), `nextTurn`, `chatOpen` (when the chat opens again), `reopen` or `none`, with the live note that showed it; the board offers Send only on a route with a note.',
    notTested: 'Not tested',
    earlier: 'Earlier run, not counted:',
    unknown: 'Unknown',
    none: 'None',
    noRecord: 'no live note',
    statuses: { Verified: 'Verified', Implemented: 'Implemented', Proposed: 'Proposed' },
  },
  'zh-CN': {
    headers: ['宿主', '运行界面', '层级', '原语', '状态', '现场运行', '接收器', '空闲', '工作中', '已结束'],
    intro: '由接收器记录生成：`node scripts/messaging-matrix.mjs --write`。进度报告与消息接收分别验证。Verified 需要该运行界面的 `<date>-<host>-live.md` 文件；合成测试只能证明 Implemented。未连接的目标使用 Tier 4 / [P5] 复制回退，不代表已有原生接收器。“未知”表示路线图没有为该运行界面指定原语。空闲、工作中、已结束列出接收器在该状态下的路线：`now`、`afterWait`（等待约 10 分钟后）、`stepEnd`（这一步结束时）、`nextTurn`、`chatOpen`（会话再次打开时）、`reopen` 或 `none`，并附上证明它的现场记录；看板只在有记录的路线上提供发送。',
    notTested: '未测试',
    earlier: '早期运行（不计入）：',
    unknown: '未知',
    none: '无',
    noRecord: '无现场记录',
    statuses: { Verified: 'Verified（已验证）', Implemented: 'Implemented（已实现）', Proposed: 'Proposed（规划中）' },
  },
  'zh-TW': {
    headers: ['宿主', '執行介面', '層級', '原語', '狀態', '現場執行', '接收器', '閒置', '工作中', '已結束'],
    intro: '由接收器紀錄產生：`node scripts/messaging-matrix.mjs --write`。進度回報與訊息接收分別驗證。Verified 需要該執行介面的 `<date>-<host>-live.md` 檔案；合成測試只能證明 Implemented。未連線的目標使用 Tier 4 / [P5] 複製備援，不代表已有原生接收器。「未知」表示路線圖沒有為該執行介面指定原語。閒置、工作中、已結束列出接收器在該狀態下的路線：`now`、`afterWait`（等待約 10 分鐘後）、`stepEnd`（這一步結束時）、`nextTurn`、`chatOpen`（對話再次開啟時）、`reopen` 或 `none`，並附上證明它的現場紀錄；看板只在有紀錄的路線上提供傳送。',
    notTested: '未測試',
    earlier: '早期執行（不計入）：',
    unknown: '未知',
    none: '無',
    noRecord: '無現場紀錄',
    statuses: { Verified: 'Verified（已驗證）', Implemented: 'Implemented（已實作）', Proposed: 'Proposed（規劃中）' },
  },
}

const sourceFiles = directory => {
  let entries
  try { entries = readdirSync(directory, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name, 'en')).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.isFile() && /\.(?:mjs|tsx?)$/.test(entry.name) ? [path] : []
  })
}

export const hasReceiverRecord = text => /^export\s+const\s+messagingReceiver\b|^export\s*\{[^}]*\bmessagingReceiver\b/m.test(text)

const states = ['idle', 'working', 'ended']
// Each route is checked by the board's own isRoute; what only a record can show (known surface ids, each route
// surface listed by the record) is checked below.
const isRoutes = record => record.routes === undefined || isNote(record.agent) && ['live', 'mailbox', 'turn'].includes(record.kind) && record.routes !== null && typeof record.routes === 'object' && states.every(state => isRoute(record.routes[state]))
const surfaceIds = new Set(Object.values(SURFACE_IDS))

export const readReceiverRecords = async (directory = root) => {
  const records = []
  for (const path of [...sourceFiles(join(directory, 'scripts')), ...sourceFiles(join(directory, 'hooks'))]) {
    if (!hasReceiverRecord(readFileSync(path, 'utf8'))) continue
    // Record modules must be safe to import: no host startup or model calls at load time.
    const { messagingReceiver: record } = await import(pathToFileURL(path).href)
    if (!record || !isNote(record.host) || ![1, 2, 3, 4].includes(record.tier) || !/^(?:\[P[1-5]\]|unknown)$/.test(record.primitive) || typeof record.isImplemented !== 'boolean' || !Array.isArray(record.surfaces) || !record.surfaces.length || record.surfaces.some(surface => !isNote(surface?.name) || surface.evidence !== null && !isNote(surface.evidence) || surface.earlier !== undefined && !isNote(surface.earlier) || record.routes !== undefined && !surfaceIds.has(surface.id)) || !isRoutes(record)) {
      throw new Error('Invalid messaging receiver record: ' + relative(directory, path))
    }
    if (record.routes !== undefined && states.some(state => record.routes[state].surfaces.some(id => !record.surfaces.some(surface => surface.id === id)))) {
      throw new Error('A route names a surface its record does not list: ' + relative(directory, path))
    }
    records.push({ ...record, source: relative(directory, path).split('\\').join('/') })
  }
  return records
}

const isFile = (directory, path) => {
  try { return lstatSync(join(directory, path)).isFile() } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

const isRealDate = date => {
  const parsed = new Date(date + 'T00:00:00Z')
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

// Roadmap section 8: docs/validation/<date>-<host>-live.md (or <date>-send-to-<agent>-live.md). A surface may follow the host in the name.
const slugOf = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const hasLiveRun = (directory, evidence, host, agent) => {
  const match = typeof evidence === 'string' ? /^docs\/validation\/(\d{4}-\d{2}-\d{2})-([a-z0-9-]+)-live\.md$/.exec(evidence) : null
  if (!match || !isRealDate(match[1])) return false
  const slug = slugOf(host)
  const agentSlug = typeof agent === 'string' ? slugOf(agent) : ''
  const isHostNote = (match[2] + '-').startsWith(slug + '-')
  const isSendToNote = agentSlug !== '' && match[2] === `send-to-${agentSlug}`
  return (isHostNote || isSendToNote) && isFile(directory, evidence)
}

const hasEarlierRun = (directory, earlier) => typeof earlier === 'string' && /^docs\/validation\/\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/.test(earlier) && isFile(directory, earlier)

export const receiverRows = (records, directory = root) => records.flatMap(record => record.surfaces.map(surface => {
  // Copy needs no receiver, so a tier 4 surface can be run with nothing implemented.
  const isVerified = (record.isImplemented || record.tier === 4) && hasLiveRun(directory, surface.evidence, record.host, record.agent)
  return {
    host: record.host, surface: surface.name, surfaceId: surface.id, tier: record.tier, primitive: record.primitive,
    status: isVerified ? 'Verified' : record.isImplemented ? 'Implemented' : 'Proposed',
    routes: record.routes ?? null,
    evidence: isVerified ? surface.evidence : null, earlier: !isVerified && hasEarlierRun(directory, surface.earlier) ? surface.earlier : null, source: record.source,
  }
}))

const cell = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '&#124;').replaceAll('[', '&#91;').replaceAll(']', '&#93;')
const link = (path, file, text = cell(path)) => `[${text}](${file.startsWith('docs/') ? '../' : ''}${path.split('/').map(encodeURIComponent).join('/')})`

// A route's line, and the note that showed it live when the file is there.
// A route recorded for some surfaces only shows its note on those rows, and a surface's own note on that route
// (routeRecord, the note the send gate reads) where it names one, and a surface's own line (routeLine) the same way.
const routeCell = (route, file, directory, s, surface) => {
  if (!route) return s.none
  const note = routeRecord(route, surface), line = routeLine(route, surface)
  if (note === null || !route.surfaces.includes(surface)) return `${line} · ${s.noRecord}`
  return `${line} · ${hasEarlierRun(directory, note) ? link(note, file) : s.noRecord}`
}

// When an answer reaches a person's row in one state: only the routes that the board offers, those with a live note.
const arrival = (rows, state, isAtTurnEnd = false) => {
  const lines = new Set(rows.flatMap(row => {
    const route = row.routes?.[state]
    return route && route.surfaces.includes(row.surfaceId) && isNote(routeRecord(route, row.surfaceId)) ? [routeLine(route, row.surfaceId)] : []
  }))
  const said = ROUTE_LINES.filter(line => line !== 'none' && lines.has(line)).map(line => state === 'idle' && line === 'stepEnd' ? 'As it ends the reply that asked you' : arrives[line])
  if (isAtTurnEnd && said.length) said.unshift('As its turn ends')
  return said.length ? said.map((one, at) => at ? one[0].toLowerCase() + one.slice(1) : one).join(', or ') : arrives.none
}

const peopleTable = (rows, file) => {
  const isNamed = row => [...people.flatMap(one => [...one.surfaces, ...one.closed ?? []].map(surface => [one.host, surface])), ...programs].some(([host, surface]) => host === row.host && surface === row.surface)
  // A surface that no entry names still gets a row, so a new receiver is never missing here.
  const others = rows.filter(row => !isNamed(row)).map(row => ({ opens: cell(`${row.host}: ${row.surface}`), host: row.host, surfaces: [row.surface] }))
  const shown = [...people, ...others.filter((one, at) => others.findIndex(other => other.opens === one.opens) === at)]
  const of = (host, surfaces) => rows.filter(row => row.host === host && surfaces.includes(row.surface))
  return [
    'When an answer that you give on the board reaches the agent, for each thing you open. "Copy it yourself" means: copy your answer from the card and paste it there. Where a live run of the current release failed, the card can still offer **Send**: copy the answer all the same. The [README](../README.md#supported-agents) says how to open the board in the main agents.', '',
    '| You open | It waits for your answer | It is working | You closed it | Tried live |',
    '| --- | --- | --- | --- | --- |',
    ...shown.map(one => {
      const open = of(one.host, one.surfaces), closed = of(one.host, one.closed ?? [])
      const live = [...new Set([...[...open, ...closed].flatMap(row => row.evidence ?? []), ...one.live ?? []])].sort()
      const failed = one.failed && `${arrives.none}: [it failed in ${one.failed.release}](https://github.com/WenyuChiou/agent-board/issues/${one.failed.issue})`
      return '| ' + [
        one.opens, failed ?? (one.isAfterQuit ? 'After you quit it' : arrival(open, 'idle')), failed ?? arrival(open, 'working', one.isAtTurnEnd),
        arrival(one.isAfterQuit ? open : [...open, ...closed], one.isAfterQuit ? 'idle' : 'ended'),
        live.map(path => link(path, file, /\d{4}-\d{2}-\d{2}/.exec(path)[0])).join(', ') || 'Not yet',
      ].join(' | ') + ' |'
    }), '',
    ...people.flatMap(one => one.note ? [`- **${one.opens}**: ${one.note}`] : []),
    '- A program can also start Codex or `agy` itself and pass messages to it. Nobody opens such a session, so it has no row here; the next table lists it.', '',
    '### Every receiver, for contributors', '',
  ]
}

export const renderMatrix = (records, file, directory = root) => {
  const s = words[file.includes('.zh-CN.') ? 'zh-CN' : file.includes('.zh-TW.') ? 'zh-TW' : 'en']
  const rows = receiverRows(records, directory)
  for (const [host, surfaces] of targets) for (const surface of surfaces) {
    if (!rows.some(row => row.host === host && row.surface === surface)) rows.push({ host, surface, tier: 4, primitive: '[P5]', status: 'Proposed', evidence: null, routes: null, source: null })
  }
  rows.sort((a, b) => a.host.localeCompare(b.host, 'en') || a.surface.localeCompare(b.surface, 'en') || String(a.source).localeCompare(String(b.source), 'en'))
  return [
    start, '', ...s === words.en ? peopleTable(rows, file) : [], s.intro, '',
    '| ' + s.headers.join(' | ') + ' |',
    '| ' + s.headers.map(() => '---').join(' | ') + ' |',
    ...rows.map(row => '| ' + [
      cell(row.host), cell(row.surface), row.tier, row.primitive === 'unknown' ? s.unknown : cell(row.primitive), s.statuses[row.status],
      row.evidence ? link(row.evidence, file) : row.earlier ? s.earlier + ' ' + link(row.earlier, file) : s.notTested,
      row.source ? link(row.source, file) : s.none,
      ...states.map(state => routeCell(row.routes?.[state], file, directory, s, row.surfaceId)),
    ].join(' | ') + ' |'),
    '', end,
  ].join('\n')
}

export const updateMatrix = (text, table, file) => {
  const first = text.indexOf(start), last = text.indexOf(end)
  if (first < 0 || last < first || text.indexOf(start, first + start.length) !== -1 || text.indexOf(end, last + end.length) !== -1) throw new Error('Missing or duplicate messaging matrix markers: ' + file)
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  return text.slice(0, first) + table.replaceAll('\n', newline) + text.slice(last + end.length)
}

export const main = async (argv = process.argv.slice(2)) => {
  if (argv.length !== 1 || !['--write', '--check'].includes(argv[0])) throw new Error('Use --write or --check')
  const records = await readReceiverRecords()
  // Validate every destination before writing any of them.
  const changes = matrixFiles.map(file => {
    const path = join(root, file), before = readFileSync(path, 'utf8')
    return { file, path, before, after: updateMatrix(before, renderMatrix(records, file), file) }
  }).filter(change => change.before !== change.after)
  if (argv[0] === '--check') {
    if (changes.length) {
      console.error('Messaging matrix is stale: ' + changes.map(change => change.file).join(', ') + '. Run node scripts/messaging-matrix.mjs --write')
      return 1
    }
    console.log('Messaging matrix is up to date.')
    return 0
  }
  for (const change of changes) writeFileSync(change.path, change.after, 'utf8')
  console.log('Updated ' + changes.length + ' messaging matrix file(s).')
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(code => { process.exitCode = code }).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
