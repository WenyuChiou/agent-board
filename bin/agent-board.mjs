#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundleFromDir } from '../scripts/bundle-text.mjs'
import { findProgram, startedIn, startOwn } from '../scripts/child-start.mjs'
import { planUpdate, renderCommand, showPath, updateEnv } from '../scripts/install-place.mjs'
import { isNewer, retiredAgents, setupAgents } from '../scripts/setup-discovery.mjs'

const pkg = fileURLToPath(new URL('..', import.meta.url))
const { name, version: v } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
// The package as the person typed it after npx (`@wenyuchiou/agent-board@next`), so a command printed for them runs the version
// they previewed (#2563). npx records the words it was given in its cache folder's package.json (`_npx.packages`), beside
// `node_modules` where this package sits. A record that is not this package with a plain tag or version, or no npx folder at
// all, gives no answer (an older npm writes no record: the folder's name then stands in for it): then only a pre-release adds its own version, and a stable version is never written into a command.
const npxSpec = () => {
  try {
    const parts = name.split('/').length
    let root = resolve(pkg)
    for (let i = 0; i <= parts; i++) root = dirname(root)
    if (basename(dirname(root)) !== '_npx') return undefined
    const typed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))?._npx?.packages
    // npm before 11.2.0 does not write `_npx`. Its folder name is still the first 16 hex digits of a sha512 of the words typed
    // (libnpmexec), so the words are the one of a few likely ones whose hash is this folder's name; no match gives no answer.
    if (!Array.isArray(typed)) return [`${name}@next`, `${name}@latest`, `${name}@${v}`, name].find(one => createHash('sha512').update(one).digest('hex').slice(0, 16) === basename(root))
    return Array.isArray(typed) ? typed.find(one => typeof one === 'string' && (one === name || (one.startsWith(`${name}@`) && /^[A-Za-z0-9][\w.-]*$/.test(one.slice(name.length + 1))))) : undefined
  } catch { return undefined }
}
const typedSpec = npxSpec()
const spec = typedSpec ?? (v.includes('-') ? `${name}@${v}` : name)
const args = process.argv.slice(2)
// A command typed after options (`--lang zh-CN doctor`, `--agent codex setup`) runs as it does typed first (#2306, #2464).
// It moves only across the options listed here, read with the board's own grammar (scripts/board-cli.ts), so an option's
// value, such as `--data-dir doctor` or `--agent setup`, is never taken for the command. tests/setup-command-launcher-context.test.mjs
// keeps VALUE_OPTIONS and PLAIN_OPTIONS in step with scripts/board-cli.ts. Any other word stops the search and the line runs as
// before: `--` keeps its meaning, and an action such as `--apply` never moves a command. A line with --help or --version
// anywhere runs as before too, since the launcher reads those two wherever they stand.
const COMMANDS = new Set(['setup', 'remove', 'doctor', 'stop', 'help'])
const VALUE_OPTIONS = new Set([
  '--lang', '--theme', '--data-dir', '--progress-file', '--home', '--port', '--idle-minutes',
  '--agent', '--codex-bin', '--codex-dir', '--deepseek-dir', '--grok-dir', '--hermes-dir', '--openclaw-dir', '--opencode-dir',
])
const PLAIN_OPTIONS = new Set(['--json', '--plain', '--no-color'])
const commandAt = list => {
  if (list.some(word => word === '--help' || word === '-h' || word === '--version' || word === '-v')) return -1
  for (let i = 0; i < list.length; i++) {
    const word = list[i]
    if (!word.startsWith('-')) return COMMANDS.has(word) ? i : -1
    const next = list[i + 1]
    if (VALUE_OPTIONS.has(word)) {
      if (next === '--') return -1
      // As the board reads it, a value option followed by another long option has no value; a word with one
      // leading dash, such as a folder named -work, is the value, since the board has no single-dash value flag.
      if (next !== undefined && !next.startsWith('--')) i++
    } else if (word === '--lan') {
      // --lan takes the next word only when it is an address, as in the board.
      if (next !== undefined && /^[\d.]+$/.test(next)) i++
    } else if (!PLAIN_OPTIONS.has(word)) return -1
  }
  return -1
}
const commandIndex = commandAt(args)
if (commandIndex > 0) args.unshift(...args.splice(commandIndex, 1))
if (args[0] === 'doctor') args[0] = '--doctor'
const isDoctor = args.includes('--doctor')
const DOCTOR_SINCE = '0.26.0'
const flag = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
const langOf = value => {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (text === '') return null
  const exact = ['en', 'zh-TW', 'zh-CN'].find(one => one.toLowerCase() === text)
  if (exact !== undefined) return exact
  if (/(zh[-_]?(tw|hk|mo|hant))|繁|traditional|taiwan|台灣|臺灣|香港/.test(text)) return 'zh-TW'
  if (/(zh[-_]?(cn|sg|hans))|简|simplified|chinese|中文|^zh\b/.test(text)) return 'zh-CN'
  if (/^en(?:\b|_)|english|英文|英語|英语/.test(text)) return 'en'
  return null
}
// The options that open the board, against the board's own grammar in scripts/board-cli.ts
// (BOOL_FLAGS, VALUE_FLAGS); tests/npm-package.test.mjs keeps the two in step. Every other option,
// which picks a board, reads data, presses keys or manages something, is not one (#1783; #1789).
const boardViews = new Set(['--print', '--watch', '--html', '--serve', '--all', '--plain', '--no-color', '--no-open', '--quiet-board', '--lan'])
const boardValueViews = new Set(['--port', '--idle-minutes', '--lang', '--theme'])
const isPort = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
const isIdleMinutes = value => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) <= 525600
// Read in the original argument order with --data-dir <folder> taken where it stands, checking each value
// the way scripts/board-cli.ts checks it: a line the board rejects keeps the notice (#1789).
const isBoardView = list => {
  for (let i = 0; i < list.length; i++) {
    const word = list[i]
    if (word === '--data-dir') {
      const value = list[++i]
      if (!value || value.startsWith('--')) return false
      continue
    }
    if (word === '--lan') {
      const next = list[i + 1]
      if (next !== undefined && /^[\d.]+$/.test(next)) i++
      continue
    }
    if (boardViews.has(word)) continue
    if (boardValueViews.has(word)) {
      const value = list[++i]
      if (word === '--port') { if (!isPort(value)) return false }
      else if (word === '--idle-minutes') { if (!isIdleMinutes(value)) return false }
      else if (typeof value !== 'string' || value === '' || value.startsWith('-')) return false
      continue
    }
    return false
  }
  return true
}
// Windows usually has no LANG, so independent commands also check the system locale.
const systemLang = env => {
  const language = langOf(env)
  if (language !== null) return language
  try { return langOf(Intl.DateTimeFormat().resolvedOptions().locale) } catch { return null }
}
const home = homedir()
const beside = path => join(dirname(resolve(path)), 'agent-board.mjs')
const connectorProgress = (() => {
  try {
    const record = JSON.parse(readFileSync(join(home, '.agent-board', 'legacy-connect.json'), 'utf8'))
    return record.version === 1 && record.disabled === false && typeof record.connectedProgress === 'string' && isAbsolute(record.connectedProgress) ? record.connectedProgress : undefined
  } catch { return undefined }
})()
const candidatesFor = dataDir => [
  ...(dataDir ? [join(resolve(dataDir), 'agent-board.mjs')] : [
    ...(flag('--progress-file') ? [beside(flag('--progress-file'))] : []),
    ...(process.env.CLAUDE_PROGRESS_FILE ? [beside(process.env.CLAUDE_PROGRESS_FILE)] : []),
    ...(connectorProgress ? [beside(connectorProgress)] : []),
    join(home, '.agent-board', 'agent-board.mjs'),
    join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'agent-board.mjs'),
  ]),
]
const isFileAt = list => list.find(path => { try { return statSync(path).isFile() } catch { return false } })
const isSetupCommand = args[0] === 'setup' || args[0] === 'remove'
// A language the person chose stays until they choose another (#1245), in the board's own order
// (hooks/board-settings.ts boardLanguage): --lang (auto included), then the page's saved choice beside
// the progress.md the board reads (localProgressPath in scripts/codex-local.ts), then the language the
// installed board script was set up in. Automatic follows the system.
const chosenLang = head => {
  let saved = null
  // A board command with --data-dir runs that board without CLAUDE_PROGRESS_FILE (below), so its words do not read it either.
  const envProgress = isSetupCommand || !flag('--data-dir') ? process.env.CLAUDE_PROGRESS_FILE : undefined
  const progress = flag('--progress-file') ?? (envProgress || (typeof head?.path === 'string' ? head.path : undefined))
  if (progress !== undefined) {
    try {
      const lang = JSON.parse(readFileSync(`${resolve(progress).replace(/\.md$/i, '')}-settings.json`, 'utf8'))?.lang
      saved = lang === 'auto' ? 'auto' : langOf(lang)
    } catch {}
  }
  const picked = (flag('--lang') === 'auto' ? 'auto' : langOf(flag('--lang'))) ?? saved ?? langOf(head?.lang)
  return (picked === 'auto' ? null : picked) ?? systemLang(process.env.LANG) ?? 'en'
}
let doctorScript
const headOf = path => {
  try {
    const text = readFileSync(path, 'utf8')
    if (isDoctor) doctorScript = { path, text }
    return JSON.parse(text.split('\n', 1)[0].replace(/^globalThis\.AGENT_BOARD = /, '')) ?? {}
  } catch { return {} }
}
// Help and setup's own messages come before the board script is found, so they look for it here.
// Setup and remove look where setup-agent.mjs does: --data-dir, else the .agent-board of --home.
const early = isSetupCommand && (flag('--data-dir') || flag('--home'))
  ? join(resolve(flag('--data-dir') || join(flag('--home'), '.agent-board')), 'agent-board.mjs')
  : isFileAt(candidatesFor(flag('--data-dir')))
const earlyHead = early ? headOf(early) : {}
let language = chosenLang(earlyHead)
const at = ['en', 'zh-TW', 'zh-CN'].indexOf(language)
const usage = [
  `agent-board ${v}: a local board for coding agents.

Set up, once per computer:
  agent-board setup            preview setup; in a terminal, confirm once to apply
  agent-board setup --apply    make those changes
  agent-board doctor [--fix] [--json]  check Agent Board and optionally move stale files aside
  setup options: --agent <name>[,<name>] or all, --home <folder>, --data-dir <folder>

The board:
  agent-board                  open the terminal board over SSH or without a display; open the page otherwise
  agent-board stop             stop the board's page
  agent-board --json           read the board as JSON for an agent (--days N for finished)

All options: agent-board --help all (--watch, --print, --tidy, ...)

The board runs the board script that setup installed (~/.agent-board/agent-board.mjs, or the
Claude Code plugin's, beside its progress.md). Other options are passed to it unchanged.
Guide: https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
Without installing: npx ${spec} <the same options>`,
  `agent-board ${v}：給程式 agent 用的本機看板。

設定（每台電腦一次）：
  agent-board setup            預覽設定；在終端機確認一次即可套用
  agent-board setup --apply    套用這些變更
  agent-board doctor [--fix] [--json]  檢查 Agent Board，可選擇移開過期檔案
  setup 選項：--agent <名稱>[,<名稱>] 或 all、--home <資料夾>、--data-dir <資料夾>

看板：
  agent-board                  SSH 或無顯示器的終端機開終端看板，其他情況開網頁
  agent-board stop             停止看板網頁
  agent-board --json           供 agent 以 JSON 讀取看板（--days N 包含已完成工作）

所有選項：agent-board --help all（--watch、--print、--tidy...）

看板執行的是 setup 安裝的看板程式（~/.agent-board/agent-board.mjs，或 Claude Code
外掛放在 progress.md 旁的那份）。其他選項原樣交給它。
說明：https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
不安裝也能用：npx ${spec} <同樣的選項>`,
  `agent-board ${v}：给编程 agent 用的本机看板。

设置（每台电脑一次）：
  agent-board setup            预览设置；在终端确认一次即可应用
  agent-board setup --apply    应用这些更改
  agent-board doctor [--fix] [--json]  检查 Agent Board，可选择移开过期文件
  setup 选项：--agent <名称>[,<名称>] 或 all、--home <文件夹>、--data-dir <文件夹>

看板：
  agent-board                  SSH 或无显示器的终端打开终端看板，其他情况打开网页
  agent-board stop             停止看板网页
  agent-board --json           供 agent 以 JSON 读取看板（--days N 包含已完成工作）

所有选项：agent-board --help all（--watch、--print、--tidy...）

看板运行的是 setup 安装的看板程序（~/.agent-board/agent-board.mjs，或 Claude Code
插件放在 progress.md 旁的那份）。其他选项原样交给它。
说明：https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
不安装也能用：npx ${spec} <同样的选项>`,
][at]
const usageAll = [
  `agent-board ${v}: a local board for coding agents.

Set up, once per computer:
  agent-board setup            preview setup; in a terminal, confirm once to apply
  agent-board setup --apply    make those changes
  agent-board doctor [--fix] [--json]  check Agent Board and optionally move stale files aside
  setup options: --agent <name>[,<name>] or all, --home <folder>, --data-dir <folder>

The board:
  agent-board                  open the board where you are
  agent-board stop             stop the board's page
  agent-board --print          print the board as text
  agent-board --json           read the board as JSON for an agent (--days N [--project name])
  agent-board --status         one line for a status bar: needs you and working
  agent-board --watch          the board in this terminal, with keys
  agent-board --serve          old; the same as no option: the board's page in your browser
  agent-board --tidy           archive eligible completed tasks
  agent-board --no-open        start the server without opening a browser
  agent-board --lan            open the board to devices on your local network
  agent-board --port <port>    use this port for the page
  agent-board --lang <lang>    interface language (en, zh-TW, zh-CN)
  agent-board --idle-minutes <n> close the page after idle minutes
  agent-board --all            list idle and stopped tasks

The board runs the board script that setup installed (~/.agent-board/agent-board.mjs, or the
Claude Code plugin's, beside its progress.md). Other options are passed to it unchanged.
Guide: https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
Without installing: npx ${spec} <the same options>`,
  `agent-board ${v}：給程式 agent 用的本機看板。

設定（每台電腦一次）：
  agent-board setup            預覽設定；在終端機確認一次即可套用
  agent-board setup --apply    套用這些變更
  agent-board doctor [--fix] [--json]  檢查 Agent Board，可選擇移開過期檔案
  setup 選項：--agent <名稱>[,<名稱>] 或 all、--home <資料夾>、--data-dir <資料夾>

看板：
  agent-board                  在所在位置打開看板
  agent-board stop             停止看板網頁
  agent-board --print          印出純文字看板
  agent-board --json           供 agent 以 JSON 讀取看板（--days N [--project 名稱]）
  agent-board --status         狀態列的一行摘要：等你與進行中項目
  agent-board --watch          在這個終端機開看板，可用按鍵操作
  agent-board --serve          舊用法，同不加選項：在瀏覽器開看板網頁
  agent-board --tidy           封存符合條件的已完成工作
  agent-board --no-open        啟動伺服器但不打開瀏覽器
  agent-board --lan            開放區域網路連線
  agent-board --port <埠號>    指定看板網頁的連接埠
  agent-board --lang <語言>    介面語言（en、zh-TW、zh-CN）
  agent-board --idle-minutes <分> 閒置指定分鐘後自動關閉
  agent-board --all            列出閒置和已停止項目

看板執行的是 setup 安裝的看板程式（~/.agent-board/agent-board.mjs，或 Claude Code
外掛放在 progress.md 旁的那份）。其他選項原樣交給它。
說明：https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
不安裝也能用：npx ${spec} <同樣的選項>`,
  `agent-board ${v}：给编程 agent 用的本机看板。

设置（每台电脑一次）：
  agent-board setup            预览设置；在终端确认一次即可应用
  agent-board setup --apply    应用这些更改
  agent-board doctor [--fix] [--json]  检查 Agent Board，可选择移开过期文件
  setup 选项：--agent <名称>[,<名称>] 或 all、--home <文件夹>、--data-dir <文件夹>

看板：
  agent-board                  在所在位置打开看板
  agent-board stop             停止看板网页
  agent-board --print          打印纯文本看板
  agent-board --json           供 agent 以 JSON 读取看板（--days N [--project 名称]）
  agent-board --status         状态栏的一行摘要：等你与进行中项目
  agent-board --watch          在这个终端打开看板，可用按键操作
  agent-board --serve          旧用法，同不加选项：在浏览器打开看板网页
  agent-board --tidy           归档符合条件的已完成工作
  agent-board --no-open        启动服务器但不打开浏览器
  agent-board --lan            开放局域网连接
  agent-board --port <端口>    指定看板网页的端口
  agent-board --lang <语言>    界面语言（en、zh-TW、zh-CN）
  agent-board --idle-minutes <分> 闲置指定分钟后自动关闭
  agent-board --all            列出闲置和已停止项目

看板运行的是 setup 安装的看板程序（~/.agent-board/agent-board.mjs，或 Claude Code
插件放在 progress.md 旁的那份）。其他选项原样交给它。
说明：https://github.com/WenyuChiou/agent-board/blob/main/docs/SETUP.md
不安装也能用：npx ${spec} <同样的选项>`,
][at]
const message = (en, tw, cn) => [en, tw, cn][['en', 'zh-TW', 'zh-CN'].indexOf(language)]
const isChat = args.includes('--chat')
// Management commands return their own JSON (doctor, removal, setup, trust, recovery):
// the older-script guard ends JSON board reads only, as scripts/board-cli.ts isJsonBoard does (#1304). A report is left out
// here: beside --json an older script answers with the board and drops the report, so the guard must stop it there.
const managing = ['--doctor', '--recover-hooks', '--codex-setup', '--codex-doctor', '--codex-remove', '--remove', '--codex-trust', '--hermes-trust']
const isJsonBoard = args.includes('--json') && !args.some(arg => managing.includes(arg))
// A path in any message: with --chat only one under this home, by its exact bytes, as ~...; anything else is not shown (#1790).
// This is the only function that turns a path into message text.
const place = path => showPath(path, { platform: process.platform, isChat, home }) ?? message('a folder outside this home', '此家目錄之外的資料夾', '此主目录之外的文件夹')
const isFolder = path => { try { return statSync(path).isDirectory() } catch { return false } }
// Setup's records that are folders (#2540): setup cannot read one, so the setup command that reads it stops on it, and the
// step that helps is to move it away. Each agent's setup reads every agent's record and a retired agent's (install-gemini.json);
// only Antigravity's setup reads the sidecar's record. So what is named follows the agents the paired command runs: none, and
// nothing is read. Another record that cannot be read is named by setup itself.
const recordNames = [...setupAgents, ...retiredAgents].map(agent => `install-${agent}.json`)
const sidecarRecord = 'install-antigravity-sidecar.json'
const folderRecords = (root, agents) => agents.length === 0 ? []
  : [...recordNames, ...(agents.includes('antigravity') ? [sidecarRecord] : [])].sort().map(name => join(root, name)).filter(isFolder)
// The agents whose record is there, a folder too: setup's preview finds each of these (scripts/setup-discovery.mjs).
const recordAgents = root => setupAgents.filter(agent => existsSync(join(root, `install-${agent}.json`)))
// The agents `setup --update` runs: those, and Antigravity when the sidecar's record is there (scripts/setup-agent.mjs).
const updateAgents = root => setupAgents.filter(agent => recordAgents(root).includes(agent) || agent === 'antigravity' && existsSync(join(root, sidecarRecord)))
// What names them: a sentence for the notice (`isFix` false), or the start of the doctor's fix, which goes before its command.
const folderStep = (folders, isFix) => {
  const list = folders.map(place).join(', ')
  const one = folders.length === 1
  return isFix
    ? message(`Move ${list} out of the data folder, then run`, `先把 ${list} 移到別處，再執行`, `先把 ${list} 移到别处，再运行`)
    : message(one ? `Setup cannot read its record ${list}, because a folder has that name. Move it out of the data folder first.` : `Setup cannot read its records ${list}, because folders have those names. Move them out of the data folder first.`, `setup 讀不了安裝紀錄 ${list}，因為同名的是資料夾。請先把${one ? '它' : '它們'}移到別處。`, `setup 读不了安装记录 ${list}，因为同名的是文件夹。请先把${one ? '它' : '它们'}移到别处。`)
}
const code = error => error?.code ?? error?.name ?? 'UNKNOWN'
const run = (path, passed, { isSetup = false, isRemove = false, env = process.env } = {}) => {
  const setupCmd = isRemove ? `npx ${spec} remove` : `npx ${spec} setup`
  const result = startOwn(path, passed, { stdio: isSetup ? ['inherit', 'inherit', 'pipe'] : 'inherit', encoding: 'utf8', env: isSetup ? { ...env, AGENT_BOARD_SETUP_COMMAND: setupCmd } : env, windowsHide: true })
  if (result.error) {
    console.error(message(`agent-board: could not start ${place(path)} (${code(result.error)}).`, `agent-board：無法啟動 ${place(path)}（${code(result.error)}）。`, `agent-board：无法启动 ${place(path)}（${code(result.error)}）。`))
    process.exit(1)
  }
  if (isSetup && result.stderr) {
    process.stderr.write(result.status === 0 ? result.stderr : result.stderr.replaceAll(resolve(pkg), '<agent-board package>').replaceAll(resolve(pkg).replaceAll('\\', '/'), '<agent-board package>'))
  }
  if (result.signal) {
    process.kill(process.pid, result.signal)
    process.exit(1)
  }
  process.exit(result.status ?? 1)
}
const unknown = word => {
  const shown = isChat && isAbsolute(word) ? place(resolve(word)) : word
  console.error(message(`agent-board: unknown command "${shown}". The board takes options such as --print or --json; run agent-board --help.`, `agent-board：不認得的指令「${shown}」。看板用的是 --print、--json 這類選項；請執行 agent-board --help。`, `agent-board：不认识的命令「${shown}」。看板用的是 --print、--json 这类选项；请运行 agent-board --help。`))
  process.exit(2)
}
const isHelp = args.includes('--help') || args.includes('-h')
const showHelp = () => {
  const isAll = args.includes('all')
  console.log(isAll ? usageAll : usage)
  process.exit(0)
}
if (args[0] === 'setup' || args[0] === 'remove') {
  if (isHelp) showHelp()
  const isRemove = args[0] === 'remove'
  const forwarded = isRemove ? ['--remove', ...args.slice(1)] : args.slice(1)
  run(join(pkg, 'scripts/setup-agent.mjs'), forwarded, { isSetup: true, isRemove })
}
if (args.includes('--version') || args.includes('-v')) { console.log(`agent-board ${v}`); process.exit(0) }
if (args[0] === 'help' || isHelp) showHelp()
if (args[0] && !args[0].startsWith('-') && args[0] !== 'stop') unknown(args[0])

const passArgs = []
let dataDir
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--data-dir') { passArgs.push(args[i]); continue }
  const value = args[++i]
  if (!value || value.startsWith('--')) {
    console.error(message('agent-board: --data-dir needs a folder.', 'agent-board：--data-dir 後面要接資料夾。', 'agent-board：--data-dir 后面要接文件夹。'))
    process.exit(2)
  }
  dataDir = value
}
const candidates = candidatesFor(dataDir)
let installed = isFileAt(candidates)
// Setup owns the preview and the single consent question for both entry points.
if (!installed && args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
  const setup = join(pkg, 'scripts/setup-agent.mjs')
  const setupEnv = { ...process.env, AGENT_BOARD_SETUP_COMMAND: `npx ${spec} setup` }
  const result = startOwn(setup, [], { stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8', env: setupEnv, windowsHide: true })
  process.stderr.write(result.stderr ?? (result.error ? `${result.error.message}\n` : ''))
  if (result.status !== 0) process.exit(result.status ?? 1)
  installed = isFileAt(candidates)
  // A plugin-only setup opens its board in the next Claude session; a declined preview also ends here.
  if (!installed) process.exit(0)
}
const unavailableDoctor = (detail, fix) => {
  const breaks = message('Doctor cannot run', '無法執行診斷', '无法运行诊断')
  const checks = [{ check: 'script', status: 'unavailable', code: 'CHECK_UNAVAILABLE', detail, breaks, fix }]
  const repair = args.includes('--fix') ? { repairs: { planned: [], results: [], notRepaired: [] }, probe: { status: 'notRun' } } : {}
  console.log(args.includes('--json') ? JSON.stringify({ checks, ...repair }) : [detail, breaks, fix].join(' — '))
  process.exit(2)
}
if (!installed && isDoctor) unavailableDoctor(message('Board script unavailable', '找不到看板程式', '找不到看板程序'), 'agent-board setup')
if (!installed) {
  const list = candidates.map(path => `  ${place(path)}`).join('\n')
  console.error(message(`Agent Board is not set up for this account yet. No board script at:\n${list}\nSee what setup would change: npx ${spec} setup\nThen apply it:               npx ${spec} setup --apply`, `這個帳號還沒設定 Agent Board。以下位置都沒有看板程式：\n${list}\n先看設定會改什麼：npx ${spec} setup\n再套用：          npx ${spec} setup --apply`, `这个账号还没设置 Agent Board。以下位置都没有看板程序：\n${list}\n先看设置会改什么：npx ${spec} setup\n再应用：          npx ${spec} setup --apply`))
  process.exit(1)
}
const prelude = doctorScript?.path === installed ? earlyHead : headOf(installed)
if (prelude !== earlyHead) language = chosenLang(prelude)
// A computer that stops hard can leave the installed program empty or full of zero bytes. Node then ends with a stack about an
// invalid token, or does nothing and calls it a success, so the launcher says what is wrong and names the repair (#2771).
const isDamaged = path => { try { return readFileSync(path).every(byte => byte === 0) } catch { return false } }
if (Object.keys(prelude).length === 0 && isDamaged(installed)) {
  const folder = dirname(installed)
  // The first line, which names the board's path and language, is lost: look for the choice saved beside the program.
  language = chosenLang({ path: join(folder, 'progress.md') })
  const damaged = message(`The board program ${place(installed)} is damaged, as a computer crash can leave it`, `看板程式 ${place(installed)} 壞了，電腦突然當機可能會這樣`, `看板程序 ${place(installed)} 坏了，电脑突然死机可能会这样`)
  // Setup and the plugin can leave a damaged file as the person's own, and write one that is gone: so it is moved away first.
  // The launcher cannot see the choices that the installation was made with, so it names the way back that is right for each.
  const command = `npx ${typedSpec ?? `${name}@${v}`} setup`
  const repair = message(`Move that file to another folder, then set Agent Board up again the way you did before, with the same options (and CLAUDE_PROGRESS_FILE set only if it was set then): ${command}, or /progress connect in Claude Code.`, `請把這個檔案移到別的資料夾，再照你原本的方式重新設定 Agent Board，選項要和當時一樣（CLAUDE_PROGRESS_FILE 也是，當時有設定才設定）：執行 ${command}，或在 Claude Code 執行 /progress connect。`, `请把这个文件移到别的文件夹，再照你原来的方式重新设置 Agent Board，选项要和当时一样（CLAUDE_PROGRESS_FILE 也是，当时有设置才设置）：运行 ${command}，或在 Claude Code 运行 /progress connect。`)
  if (isDoctor) unavailableDoctor(damaged, repair)
  console.error(`agent-board: ${damaged}${message('.', '。', '。')}\n${repair}`)
  process.exit(1)
}
// Set below when the installed board is not this package's build: it is then handed a checked Codex and a PATH that starts
// with Node's folder (#2195).
let isOlderBoard = false
// The first line holds account settings, so it must not affect build comparisons.
const hash = text => createHash('sha256').update(text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '').digest('hex')
const releasedVersion = digest => {
  const releases = readFileSync(join(pkg, 'hooks/released.ts'), 'utf8')
  let version
  for (const match of releases.matchAll(/version:\s*'([^']+)'\s*,\s*board:\s*\[([^\]]*)\]/g)) {
    if ([...match[2].matchAll(/'([a-f0-9]{64})'/g)].some(one => one[1] === digest)) version = match[1]
  }
  return version
}
if (doctorScript?.path === installed) {
  let version
  try { version = releasedVersion(hash(doctorScript.text)) } catch {}
  if (version && isNewer(DOCTOR_SINCE, version)) {
    // The update stops on a record that is a folder, so the one step is to move it (#2540). The records sit where the notice below looks.
    const named = typeof prelude.codexRoot === 'string' ? resolve(prelude.codexRoot) : undefined
    const root = named === undefined ? undefined : isFolder(named) ? named : dirname(installed)
    const folders = root === undefined ? [] : folderRecords(root, updateAgents(root))
    unavailableDoctor(message('The installed board script is older than this package', '安裝的看板程式比這個套件舊', '安装的看板程序比这个包旧'), `${folders.length ? `${folderStep(folders, true)} ` : ''}agent-board setup --update`)
  }
}
// --chat and --status read the board through the installed script, so on their own they skip
// this comparison. With --json they read it as data, and the older-script guard covers them
// too: a mixed --json --chat or --json --status through an older script must fail the same
// way plain --json does (#1304).
if (!isDoctor && ((!isChat && !args.includes('--status')) || args.includes('--json'))) {
  try {
    // The bundle is kept in hooks/board-script.ts and its parts; the shared reader joins them.
    const bundled = bundleFromDir(pkg)
    const digest = hash(readFileSync(installed, 'utf8'))
    // Setup prepends account settings to the raw bundle; align that header here.
    if (digest !== hash(`\n${bundled}`)) {
      isOlderBoard = true
      let old = releasedVersion(digest)
      // Same version number, different bytes: a build from untagged source, not an older release.
      if (old === v) old = undefined
      const path = place(installed)
      if (old && typeof prelude.codexRoot === 'string') {
        let root = resolve(prelude.codexRoot)
        // The agents setup installs: another install-*.json (a backup copy, or a retired agent's record, which setup
        // refuses by name) is not one (#1783).
        const listed = folder => { try { return readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile() && /^install-.+\.json$/.test(entry.name)).map(entry => entry.name.slice(8, -5)).filter(agent => setupAgents.includes(agent)).sort() } catch { return undefined } }
        let agents = listed(root)
        // A moved data folder: the board script's own folder is where the board is now.
        if (!agents) { root = dirname(installed); agents = listed(root) ?? [] }
        // A record that is a folder is no agent here: the update would stop on it, so the notice names the step that helps and
        // the update is not started (#2540). With no agent listed the command is a preview: it runs at least the agents whose
        // record is there, and one it finds on this computer otherwise names a record it cannot read itself.
        const folders = folderRecords(root, agents.length ? agents : recordAgents(root))
        // One plan for what the update starts and what the notice prints: scripts/install-place.mjs (#1790).
        const record = agent => { try { return JSON.parse(readFileSync(join(root, `install-${agent}.json`), 'utf8')) } catch { return undefined } }
        const plan = planUpdate(agents.map(agent => ({ agent, record: record(agent) })), root, { home, platform: process.platform, exists: isFolder })
        const chat = { platform: process.platform, isChat, home }
        const lines = plan.commands.map(one => renderCommand(one.argv, { ...chat, profile: process.env.USERPROFILE }))
        // With --chat no command holds a path outside this account's home: the notice then asks for a terminal on that computer.
        const prefix = `npx ${typedSpec ?? `${name}@${v}`} `
        const shownLines = lines.map(line => `${prefix}${line}`).join('\n  ')
        const gone = plan.missing.map(one => showPath(one, chat)).filter(Boolean).join(', ')
        // The update asks for the person's yes before it changes a host's approval, and only a terminal can take it (#1314): with
        // none here, the command is named as one for a terminal, which is what setup says again if it is run without one (#2542).
        const isTerminal = process.stdin.isTTY && process.stdout.isTTY
        const tail = lines.includes(null) ? message(' To update it, open the board in a terminal on that computer.', '更新請在那台電腦的終端機裡打開看板。', '更新请在那台电脑的终端里打开看板。')
          : !agents.length ? message(` To update it, preview: ${shownLines}, then add --apply.`, `更新前先預覽：${shownLines}，再加上 --apply。`, `更新前先预览：${shownLines}，再加上 --apply。`)
            : lines.length === 1 ? isTerminal ? message(` To update it, run: ${shownLines}`, `更新請執行：${shownLines}`, `更新请运行：${shownLines}`)
              : message(` To update it, run this in a terminal and answer y if it asks: ${shownLines}`, `更新請在終端機執行這個命令，如果它詢問，請回答 y：${shownLines}`, `更新请在终端运行这个命令，如果它询问，请回答 y：${shownLines}`)
              : isTerminal ? message(` Its records name more than one home. To update it, run each of these:\n  ${shownLines}`, `安裝紀錄指向不只一個家目錄。更新請逐一執行：\n  ${shownLines}`, `安装记录指向不止一个家目录。更新请逐个运行：\n  ${shownLines}`)
                : message(` Its records name more than one home. To update it, run each of these in a terminal and answer y if it asks:\n  ${shownLines}`, `安裝紀錄指向不只一個家目錄。更新請在終端機逐一執行，如果它詢問，請回答 y：\n  ${shownLines}`, `安装记录指向不止一个家目录。更新请在终端逐个运行，如果它询问，请回答 y：\n  ${shownLines}`)
        const notice = message(`agent-board ${v}: the board script at ${path} is from ${old}.`, `agent-board ${v}：${path} 的看板程式是 ${old} 版。`, `agent-board ${v}：${path} 的看板程序是 ${old} 版。`) + (folders.length ? `${language === 'en' ? ' ' : ''}${folderStep(folders, false)}` : '') + tail
          + (gone ? `\n${message(`A recorded folder is gone: ${gone}.`, `安裝紀錄裡的資料夾不在了：${gone}。`, `安装记录里的文件夹不在了：${gone}。`)}` : '')
        // A person opening the board in a terminal gets the update itself, with setup's one question, in the install root
        // the script names (#1314). Declined or failed, the board still opens on the script that is there. Only opening
        // the board does this: stop, reports, hook events and management commands run as they are, with the notice (#1783).
        // The whole list must read as a board view (boardViews) (#1783), and the plan must have no reason against it (#1790).
        if (process.stdin.isTTY && process.stdout.isTTY && isBoardView(args) && plan.verdict === 'update' && !folders.length) {
          // Setup plans before it prints, which can take seconds on a busy computer: the person hears at once (#2146).
          console.log(message('Checking update...', '正在檢查更新...', '正在检查更新...'))
          // The board is chosen already, so a progress file the environment names may be another board's: setup keeps
          // the one the install's own record names (#1783).
          const update = startOwn(join(pkg, 'scripts/setup-agent.mjs'), [...plan.commands[0].argv.slice(1), '--from-launcher'], { stdio: 'inherit', env: updateEnv(process.env, `npx ${typedSpec ?? `${name}@${v}`} setup`), windowsHide: true })
          if (update.signal) { process.kill(process.pid, update.signal); process.exit(1) }
          // A setup that could not start printed nothing, and one that did not finish (a conflict, an install it does
          // not find from here) may leave the older script as it was: then the notice names the command too (#1783).
          // When the person just declined setup's question, setup already printed how to run --update later (#1802).
          const stillOld = () => { try { return hash(readFileSync(installed, 'utf8')) === digest } catch { return true } }
          if (update.error || (update.status !== 4 && stillOld())) console.error(notice)
        } else console.error(notice)
      } else if (old) {
        console.error(message(`agent-board ${v}: the board script at ${path} is from ${old}; the Claude Code plugin wrote it. To update it, update the agent-board plugin in Claude Code, then run /progress connect.`, `agent-board ${v}：${path} 的看板程式是 ${old} 版，由 Claude Code 外掛寫入。更新：先在 Claude Code 更新 agent-board 外掛，再執行 /progress connect。`, `agent-board ${v}：${path} 的看板程序是 ${old} 版，由 Claude Code 插件写入。更新：先在 Claude Code 更新 agent-board 插件，再运行 /progress connect。`))
      }
      // A board from no release, or this version's number with other bytes (a newer build, or an edited copy), runs as it
      // is with no line about it (#2146).
      // --json through an older script must not hand its text board to an agent that expects JSON:
      // the notice above is the whole answer, and the run ends here (#1304). Management
      // commands return their own JSON, so they still run: only a JSON board read ends here.
      if (old !== undefined && isJsonBoard) process.exit(1)
    }
  } catch (error) {
    console.error(message(`agent-board ${v}: could not compare the board script at ${place(installed)} with this package (${code(error)}). It runs as it is.`, `agent-board ${v}：無法比對 ${place(installed)} 的看板程式與這個套件（${code(error)}），照原樣執行。`, `agent-board ${v}：无法比对 ${place(installed)} 的看板程序与这个包（${code(error)}），照原样运行。`))
  }
}
// A separate process preserves argv[1], which the installed page server identifies.
const env = dataDir ? { ...process.env } : process.env
if (dataDir) delete env.CLAUDE_PROGRESS_FILE
// An explicit install root selects both the program and its records; progress may belong to another board.
// The older script looks for Codex itself, on the PATH of the folder it was opened from: it gets the one found here, by the same
// check as setup's (or none, which turns Codex off), and Node's folder first, so a Codex that starts `env node` finds the real Node.
const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
const older = isOlderBoard && env.AGENT_BOARD_CODEX_BIN === undefined ? { AGENT_BOARD_CODEX_BIN: findProgram('codex') ?? '', [pathKey]: [dirname(process.execPath), env[pathKey]].filter(Boolean).join(delimiter) } : {}
const forwarded = [...passArgs, ...(dataDir ? ['--data-dir', dataDir] : [])]
if (isDoctor) {
  // Doctor can share the launcher's process while keeping the installed entry in argv.
  if (dataDir) delete process.env.CLAUDE_PROGRESS_FILE
  process.env.AGENT_BOARD_STARTED_IN = startedIn
  process.env.AGENT_BOARD_PACKAGE_VERSION = v
  process.argv.splice(1, process.argv.length - 1, installed, ...forwarded)
  await import(pathToFileURL(installed).href)
} else run(installed, forwarded, { env: { ...env, ...older, AGENT_BOARD_PACKAGE_VERSION: v } })
