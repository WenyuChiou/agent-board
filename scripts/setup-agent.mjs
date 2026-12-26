// Preview every selected target before applying any of them. Each target keeps its own
// ownership record while sharing one script, skill and local progress file.
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { isatty } from 'node:tty'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findProgram, permitStarts, selectCodex, startOwn, startProgramSync, useDataFolder } from './child-start.mjs'
import { discoverSetupAgents, hasBoardPlugin as hasPlugin, isBoardPluginDisabled as isPluginDisabled, isNewer, newestUse, newUses, retiredAgents, setupAgents as targets, setupRecordChanges, setupRecords } from './setup-discovery.mjs'
import { installCommand, installContext, stopCommand } from './setup-command.mjs'

const args = process.argv.slice(2)
// A Codex named with --codex-bin is resolved once, here, before the question: the question shows this real file, and the
// trust read, every start and every command printed use it too, so a link repointed after the question changes nothing.
{
  const at = args.indexOf('--codex-bin')
  if (at >= 0 && args[at + 1]) args[at + 1] = findProgram('codex', { named: args[at + 1] })
}
// The Codex setup finds by itself or the person names with --codex-bin (#2195): a file check, never a start; see scripts/child-start.mjs.
// Without --codex-bin, the one an earlier yes asked comes before PATH (#2212): the install record names it once the plans are read.
// The same scan says whether it found only a Codex inside the project, which it refused, so the missing-Codex line can say why (#2310).
let recordedCodex
let isCodexOnlyInProject = false
const codexOnPath = () => {
  let isRefusedSeen = false
  const found = selectCodex({ named: args.includes('--codex-bin') ? args[args.indexOf('--codex-bin') + 1] : undefined, recorded: recordedCodex, onRefused: () => { isRefusedSeen = true } })
  isCodexOnlyInProject = found === undefined && isRefusedSeen
  return found
}
const isRemove = args.includes('--remove')
// In a terminal the preview names one line per AI; --verbose brings back each file (#2146). No child sees the flag.
const isVerbose = args.includes('--verbose')
// setup --update (#1314): update what setup installed, with one question only when the person must decide.
const isUpdate = !isRemove && args.includes('--update')
// Passed only by the launcher's update call (#1802); stripped before forwarding to any child process.
const isFromLauncher = isUpdate && args.includes('--from-launcher')
// The npm launcher supplies its package name for the setup command in guidance.
const command = process.env.AGENT_BOARD_SETUP_COMMAND || ''
const isJson = args.includes('--json')
// isatty, not process.stdin: opening process.stdin on a POSIX terminal leaves fd 0 non-blocking.
// Only a test (AGENT_BOARD_TEST_PID) may use the seam that exercises consent with piped input.
const isTerminal = !isJson && ((isatty(0) && isatty(1)) || (process.env.AGENT_BOARD_SETUP_TTY === '1' && !!process.env.AGENT_BOARD_TEST_PID))
// --apply keeps its old meaning in a terminal too: files only. Approving hooks and installing the
// plugin need a yes typed at the question, so an agent's shell tool cannot approve for the person.
const isAsking = !isRemove && isTerminal && !args.includes('--apply')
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
// Windows usually has no LANG, so independent commands also check the system locale.
const systemLang = env => {
  const language = langOf(env)
  if (language !== null) return language
  try { return langOf(Intl.DateTimeFormat().resolvedOptions().locale) } catch { return null }
}
// A language the person chose stays until they choose another (#1245), in the board's own order
// (hooks/board-settings.ts boardLanguage): --lang (auto included), then the page's saved choice beside
// the progress.md the board reads (localProgressPath in scripts/codex-local.ts), then the language the
// installed board script was set up in. Automatic follows the system.
const valueOf = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
const chosenLang = script => {
  let baked = null
  let saved = null
  try {
    const head = JSON.parse(readFileSync(script, 'utf8').split('\n', 1)[0].replace(/^globalThis\.AGENT_BOARD = /, ''))
    baked = langOf(head?.lang)
    const progress = valueOf('--progress-file') ?? (process.env.CLAUDE_PROGRESS_FILE || (typeof head?.path === 'string' ? head.path : undefined))
    if (progress !== undefined) {
      try {
        const lang = JSON.parse(readFileSync(`${resolve(progress).replace(/\.md$/i, '')}-settings.json`, 'utf8'))?.lang
        saved = lang === 'auto' ? 'auto' : langOf(lang)
      } catch {}
    }
  } catch {}
  return saved ?? baked
}
const langFlag = valueOf('--lang') === 'auto' ? 'auto' : langOf(valueOf('--lang'))
const pickedLang = langFlag ?? chosenLang(join(valueOf('--data-dir') || join(valueOf('--home') || homedir(), '.agent-board'), 'agent-board.mjs'))
const language = (pickedLang === 'auto' ? null : pickedLang) ?? systemLang(process.env.LANG) ?? 'en'
const message = (en, tw, cn) => [en, tw, cn][['en', 'zh-TW', 'zh-CN'].indexOf(language)]
// Bootstrap runs on Node 18 and the npm package has no TypeScript string tables.
// Keep this copy identical to setupSummary in all three tables.
const summaries = [
  {
    "previewCreate": "would create {count} setup files",
    "previewCreateOne": "would create {count} setup file",
    "preview": "would update {count} setup files",
    "previewOne": "would update {count} setup file",
    "previewRemove": "would remove {count} setup files",
    "previewRemoveOne": "would remove {count} setup file",
    "appliedCreate": "created {count} setup files",
    "appliedCreateOne": "created {count} setup file",
    "applied": "updated {count} setup files",
    "appliedOne": "updated {count} setup file",
    "current": "{count} already current",
    "shared": "Shared",
    "retire": "{file} (the old /board command; setup removes it)",
    "keptEdited": "{file} (your edited old /board command; setup leaves it; the command is now /agent-board)",
    "keptText": "{file} (you edited it, so setup leaves your copy as it is; the new version goes in {beside})",
    "keptCode": "{file} (you edited it and the agent runs it, so setup kept your copy and did not install the new version; to get the new one, move your copy aside and run setup again)",
    "keptHeld": "{file} (not updated: it works with your edited {by}, which setup kept; to update both, move that file aside and run setup again)",
    "heldMissing": "{file} (missing: setup cannot put back the old version while your edited {by} stays; restore or move your {by}, then run setup again)",
    "ready": "already set up",
    "skipped": "skipped: setup cannot safely update {files}. Fix or move the conflicting files, then retry.",
    "retry": "Retry after fixing the conflicting files: {command}",
    "skillOnly": "board skill only; automatic reporting is unavailable",
    "claude": "connects through its plugin",
    "connector": "managed by the Claude Code plugin connector; keeps its board at {progress}",
    "next": "Next steps:",
    "apply": "Apply these changes: {command}",
    "codex": "Codex: approve the board's hooks for the Codex app and CLI: preview with {command}, then run it again with --apply (in the Codex CLI, /hooks also works).",
    "codexTrustHeld": "Codex: the board's hooks are still trusted.",
    "codexOld": "version {version}, older than the {least} that messages from the board need: update Codex to {least} or newer",
    "codexUnnamed": "names no version, so the board reads it as older than the {least} that messages from the board need: update Codex to {least} or newer",
    "codexCurrent": "version {version}, {least} or newer as messages from the board need",
    "codexCurrentUnread": "version {version}, {least} or newer as messages from the board need; the running Codex service could not be read: if it started before Codex was updated, restart it",
    "codexPathTooLong": "version {version}, {least} or newer as messages from the board need; the path of Codex's socket under CODEX_HOME is longer than the system allows, so the board cannot reach a Codex service through it: set CODEX_HOME to a shorter folder",
    "codexRestart": "the running Codex service is {daemon}, older than the {least} that messages from the board need, though Codex itself is {version}: restart Codex's background service so it runs {version}",
    "codexTrustNeeded": "Codex: the board's hooks for {events} are not trusted. Approve them: preview with {command}, then run it again with --apply (in the Codex CLI, /hooks also works).",
    "codexMissing": "Codex's program was not found. Install Codex, then run the same setup command again.",
    "codexProjectOnly": "The only Codex found is inside this project, and it is not used unless you name it with --codex-bin. Install Codex, then run the same setup command again.",
    "codexPath": "<full path to codex>",
    "applyStartOne": "Setting up 1 AI…",
    "applyStart": "Setting up {count} AIs…",
    "applyAgentDone": "{host}: done",
    "hermes": "Hermes Agent: Hermes asks once whether to trust the board's hooks; answer y. In a chat that cannot ask, preview {command}, then run it again with --apply.",
    "opencode": "OpenCode: restart OpenCode to load its generated agent-board plugin.",
    "openclaw": "OpenClaw: restart OpenClaw to load its generated agent-board plugin.",
    "deepseek": "DeepSeek: close and reopen DeepSeek Harness (dsh) so it loads the agent-board plugin setup wrote.",
    "cursorWindows": "Cursor: on Windows, start cursor-agent from PowerShell or Command Prompt. Started from Git Bash, Cursor runs none of the board's hooks, so the board gets nothing from it.",
    "start": "Then start a new session in each of: {agents}.",
    "startOne": "Then start a new session in {agents}.",
    "skill": "{host}: open the board with its agent-board skill; automatic reporting is unavailable.",
    "plugin": "Claude Code: run claude plugin marketplace add WenyuChiou/agent-board, then claude plugin install agent-board@agent-board.",
    "board": "Open the board: {command}",
    "thisWill": "This will:",
    "question": "Set these up? [Y/n] ",
    "sidecarTerms": "Antigravity sidecar: Google's terms may not cover it. Setup only writes its files; you switch it on yourself, in Antigravity's Automations page.",
    "sidecarQuestion": "Also write the Antigravity sidecar, so the board can start a turn in an idle conversation? Google's terms may not cover it, and you switch it on yourself in Automations. [y/N] ",
    "filesPart": "{host} files",
    "sidecarPart": "Antigravity sidecar files",
    "sidecarOptional": "Antigravity sidecar (optional, asked next): {status}",
    "trustPart": "Approve the board's hooks in {host}",
    "trustPartAt": "Ask {host} at {codex} whether it still trusts the board's hooks, and approve them if not",
    "installPlugin": "Install the Claude Code plugin",
    "enablePlugin": "Claude Code: the plugin is installed but turned off in your user settings. Run {command} to turn it back on.",
    "marketplacePart": "Claude Code marketplace",
    "pluginPart": "Claude Code plugin",
    "partDone": "{part}: done.",
    "partFailed": "{part}: failed. Run: {command}",
    "thenBoard": "Then type /agent-board in any of them.",
    "open": "Open a new session in each of: {agents}.",
    "openOne": "Open a new session in {agents}.",
    "thenBoardOne": "Then type /agent-board there.",
    "thenBoardIn": "Then type /agent-board in {agents}.",
    "thenBoardOld": "In {agents}, type /board. /agent-board comes once you move your edited agent-board.mjs aside and run setup again.",
    "thenBoardCodex": "In Codex, type $agent-board.",
    "thenBoardHermes": "In Hermes Agent, ask it to run the Agent Board skill.",
    "appliedRemove": "removed {count} setup files",
    "appliedRemoveOne": "removed {count} setup file",
    "noInstalled": "no installed Agent Board setups to remove",
    "keptData": "Keeps your data and history beside {progress} (answers, questions, journal, archive, sessions):",
    "keptBoard": "Also keeps the board's session records and queued messages:",
    "folderIfEmpty": "{folder} (the folder too, if it is left empty)",
    "applyRemove": "Apply this removal: {command}",
    "restartRemove": "Restart each of: {agents} to unload their removed reporting hooks.",
    "restartRemoveOne": "Restart {agents} to unload its removed reporting hooks.",
    "directRemoved": "The direct node command stops working; use {command} instead.",
    "updateAsk": "Agent Board {version} is ready. Before it updates, it needs your yes for:",
    "updateHook": "{host}: the {event} hook runs another command.\n    Now: {before}\n    New: {after}",
    "updateLoaded": "Code your agents run changes: {files}",
    "updateUse": "New: {use} Off switch: {off}",
    "updateUses": "New: {uses} Off switch: Settings.",
    "updateDetails": "Details: {file}",
    "updateDetailsFailed": "Details could not be saved to {file}.",
    "updateKept": "Setup kept files you edited. Details: {file}",
    "updateDone": "Agent Board {version} was updated. What was done:",
    "updateHookDone": "{host}: the {event} hook command was replaced by the {version} one.",
    "updateLoadedDone": "Files your agents run were changed: {files}",
    "keptTextDone": "{file} (you edited it, so setup kept your copy; the new version was written to {beside})",
    "setUpDone": "Set up: {parts}.",
    "removeWill": "Removes the board's setup files from: {agents}.",
    "removeKeeps": "Stops the board if it is running. Your progress.md and its history stay: {progress}",
    "removeAsk": "Remove now? [y/N] ",
    "removeDone": "Removed from: {agents}. {progress} and its history stay.",
    "removeAsides": "Lock files that doctor moved aside stay too: {files}",
    "removeDoneAsides": "Removed from: {agents}. {progress}, its history and the lock files doctor moved aside ({files}) stay.",
    "removeCloses": "If the board page is open, this removal closes it first.",
    "removeStopFailed": "The board could not be stopped, so nothing was removed. Stop it with {command}, then run remove again.",
    "updateQuestion": "Update now? Type y to update. [y/N] ",
    "updated": "Agent Board updated to {version}.",
    "updatedFiles": "Updated the board's files for {agents}.",
    "updateCurrent": "Agent Board is up to date ({version}).",
    "updateRevoked": "{host}: the board's hooks are not approved now, so the update left them unapproved. To approve them, preview {command}, then run it again with --apply.",
    "updateTrustUnread": "{host}: the update could not read whether the board's hooks are approved, so it changed no approval. To check, preview {command}; to approve them, run it again with --apply.",
    "updateLater": "Nothing changed. To update, run this in a terminal and answer y: {command}",
    "updatePlugin": "This board comes from the Claude Code plugin, so setup leaves it alone. Update the plugin with claude plugin update agent-board@agent-board, then start a new Claude Code session.",
    "updateNone": "Agent Board is not set up here, so there is nothing to update. Set it up: {command}",
    "useVersionCheck": "The board checks npm daily for updates.",
    "useVersionCheckOff": "\"Check for new versions\" in the board's Settings."
  },
  {
    "previewCreate": "將建立 {count} 個設定檔案",
    "previewCreateOne": "將建立 {count} 個設定檔案",
    "preview": "將更新 {count} 個設定檔案",
    "previewOne": "將更新 {count} 個設定檔案",
    "previewRemove": "將移除 {count} 個設定檔案",
    "previewRemoveOne": "將移除 {count} 個設定檔案",
    "appliedCreate": "已建立 {count} 個設定檔案",
    "appliedCreateOne": "已建立 {count} 個設定檔案",
    "applied": "已更新 {count} 個設定檔案",
    "appliedOne": "已更新 {count} 個設定檔案",
    "current": "{count} 個已是最新",
    "shared": "共用",
    "retire": "{file}（舊的 /board 命令；setup 會移除）",
    "keptEdited": "{file}（你改過的舊 /board 命令；setup 不動它；命令已改成 /agent-board）",
    "keptText": "{file}（你改過這個檔案，所以 setup 不動它，新版放在 {beside}）",
    "keptCode": "{file}（你改過這個檔案，而且 agent 會直接執行它，所以 setup 保留你的版本，沒有裝新版；想換成新版，請先把你的版本移開，再執行一次 setup）",
    "keptHeld": "{file}（沒有更新：它要配合你改過的 {by}，而 setup 保留了你的版本；要一起更新，請先把該檔案移開，再執行一次 setup）",
    "heldMissing": "{file}（找不到：你改過的 {by} 還在，setup 無法補回舊版；請還原或移開你的 {by}，再執行一次 setup）",
    "ready": "已設定完成",
    "skipped": "已略過：無法安全更新 {files}。請修正或移開衝突的檔案後重試。",
    "retry": "修正衝突的檔案後重試：{command}",
    "skillOnly": "僅提供看板技能；尚無自動回報功能",
    "claude": "透過外掛接上看板",
    "connector": "由 Claude Code 外掛的連接器管理；保留看板 {progress}",
    "next": "接下來：",
    "apply": "套用這些變更：{command}",
    "codex": "Codex：為 Codex 應用程式和 CLI 核准看板的 hooks：先執行 {command} 預覽，再加上 --apply 重新執行同一命令（在 Codex CLI 中也可以使用 /hooks）。",
    "codexTrustHeld": "Codex：看板的 hooks 仍然受信任。",
    "codexOld": "版本 {version}，比看板訊息需要的 {least} 舊：請把 Codex 更新到 {least} 以上",
    "codexUnnamed": "沒有寫出版本，看板當它比訊息需要的 {least} 舊：請把 Codex 更新到 {least} 以上",
    "codexCurrent": "版本 {version}，已是看板訊息需要的 {least} 以上",
    "codexCurrentUnread": "版本 {version}，已是看板訊息需要的 {least} 以上；讀不到執行中的 Codex 服務：如果它是在 Codex 更新前啟動的，請重新啟動它",
    "codexPathTooLong": "版本 {version}，已是看板訊息需要的 {least} 以上；CODEX_HOME 底下 Codex 的 socket 路徑比系統允許的長，看板沒辦法透過它連到 Codex 服務：請把 CODEX_HOME 改成較短的資料夾",
    "codexRestart": "執行中的 Codex 服務是 {daemon}，比看板訊息需要的 {least} 舊，雖然 Codex 本身已是 {version}：請重新啟動 Codex 的背景服務，讓它跑 {version}",
    "codexTrustNeeded": "Codex：看板在 {events} 的 hooks 尚未受信任。請核准它們：先執行 {command} 預覽，再加上 --apply 重新執行同一命令（在 Codex CLI 中也可以使用 /hooks）。",
    "codexMissing": "找不到 Codex 的程式。請先安裝 Codex，再執行一次同一個 setup 指令。",
    "codexProjectOnly": "只在這個專案裡找到 Codex，除非用 --codex-bin 指定，否則不會使用。請先安裝 Codex，再執行一次同一個 setup 指令。",
    "codexPath": "<Codex 的完整路徑>",
    "applyStartOne": "正在設定 1 個 AI…",
    "applyStart": "正在設定 {count} 個 AI…",
    "applyAgentDone": "{host}：完成",
    "hermes": "Hermes Agent：Hermes 會問一次是否信任看板的 hooks，請回答 y。在無法詢問的聊天通道中，先執行 {command} 預覽，再加上 --apply 重新執行同一命令。",
    "opencode": "OpenCode：重新啟動 OpenCode，載入 setup 產生的 agent-board 外掛。",
    "openclaw": "OpenClaw：重新啟動 OpenClaw，載入 setup 產生的 agent-board 外掛。",
    "deepseek": "DeepSeek：關掉 DeepSeek Harness（dsh）再重新打開，讓它載入 setup 產生的 agent-board 外掛。",
    "cursorWindows": "Cursor：在 Windows 上，請從 PowerShell 或命令提示字元啟動 cursor-agent。從 Git Bash 啟動時，Cursor 不會執行看板的 hooks，看板就收不到它的任何進度。",
    "start": "最後在 {agents} 各開一個新的工作階段。",
    "startOne": "最後在 {agents} 開一個新的工作階段。",
    "skill": "{host}：使用 agent-board 技能開啟看板；尚無自動回報功能。",
    "plugin": "Claude Code：執行 claude plugin marketplace add WenyuChiou/agent-board，再執行 claude plugin install agent-board@agent-board。",
    "board": "開啟看板：{command}",
    "thisWill": "會做這幾件事：",
    "question": "要設定這些嗎？[Y/n] ",
    "sidecarTerms": "Antigravity sidecar：Google 的條款可能不涵蓋它。setup 只寫入它的檔案，要由你自己在 Antigravity 的 Automations 頁面開啟。",
    "sidecarQuestion": "要一併寫入 Antigravity sidecar，讓看板能在閒置的對話裡開始一輪嗎？Google 的條款可能不涵蓋它，而且要由你自己在 Automations 開啟。[y/N] ",
    "filesPart": "{host} 設定檔案",
    "sidecarPart": "Antigravity sidecar 檔案",
    "sidecarOptional": "Antigravity sidecar（選用，接著會詢問）：{status}",
    "trustPart": "在 {host} 核准看板的 hooks",
    "trustPartAt": "向位於 {codex} 的 {host} 詢問它是否信任看板的 hooks，不信任就核准它們",
    "installPlugin": "安裝 Claude Code 外掛",
    "enablePlugin": "Claude Code：外掛已安裝，但在使用者設定裡被停用了。請執行 {command} 重新啟用。",
    "marketplacePart": "Claude Code 外掛市集",
    "pluginPart": "Claude Code 外掛",
    "partDone": "{part}：已完成。",
    "partFailed": "{part}：失敗。請執行：{command}",
    "thenBoard": "接著在其中任一個輸入 /agent-board。",
    "open": "在 {agents} 各開一個新的工作階段。",
    "openOne": "在 {agents} 開一個新的工作階段。",
    "thenBoardOne": "接著在那裡輸入 /agent-board。",
    "thenBoardIn": "接著在 {agents} 輸入 /agent-board。",
    "thenBoardOld": "在 {agents} 請輸入 /board。把你改過的 agent-board.mjs 移開、再執行一次 setup 後，就會有 /agent-board。",
    "thenBoardCodex": "在 Codex 請輸入 $agent-board。",
    "thenBoardHermes": "在 Hermes Agent 請它執行 Agent Board skill。",
    "appliedRemove": "已移除 {count} 個設定檔案",
    "appliedRemoveOne": "已移除 {count} 個設定檔案",
    "noInstalled": "沒有已安裝的 Agent Board 設定可供移除",
    "keptData": "保留 {progress} 旁邊的資料與歷史紀錄（回答、提問、日誌、歸檔、工作階段）：",
    "keptBoard": "也保留看板的工作階段紀錄與排隊中的訊息：",
    "folderIfEmpty": "{folder}（資料夾若已清空也一併移除）",
    "applyRemove": "套用此移除變更：{command}",
    "restartRemove": "重新啟動 {agents}，卸載已移除的看板回報 hooks。",
    "restartRemoveOne": "重新啟動 {agents}，卸載已移除的看板回報 hooks。",
    "directRemoved": "直接執行的 node 指令已無法使用；請改用 {command}。",
    "updateAsk": "Agent Board {version} 已準備好。更新前，需要你同意這幾件事：",
    "updateHook": "{host}：{event} hook 會改跑另一個命令。\n    現在：{before}\n    更新後：{after}",
    "updateLoaded": "agent 會執行的程式碼有變更：{files}",
    "updateUse": "新功能：{use}關閉方式：{off}",
    "updateUses": "新功能：{uses}可在設定關閉。",
    "updateDetails": "詳細資料：{file}",
    "updateDetailsFailed": "詳細資料無法存到 {file}。",
    "updateKept": "setup 保留了你改過的檔案。詳細資料：{file}",
    "updateDone": "Agent Board {version} 已更新。做了這些事：",
    "updateHookDone": "{host}：{event} hook 的命令已換成 {version} 的版本。",
    "updateLoadedDone": "agent 會執行的檔案已更新：{files}",
    "keptTextDone": "{file}（你改過這個檔案，所以 setup 保留了你的版本，新版已寫在 {beside}）",
    "setUpDone": "已設定：{parts}。",
    "removeWill": "從這些 AI 移除看板的設定檔：{agents}。",
    "removeKeeps": "看板若在執行會先停止。你的 progress.md 與歷史紀錄會保留：{progress}",
    "removeAsk": "現在移除嗎？[y/N] ",
    "removeDone": "已從這些 AI 移除：{agents}。{progress} 與歷史紀錄都保留。",
    "removeAsides": "doctor 移開的鎖檔也會保留：{files}",
    "removeDoneAsides": "已從這些 AI 移除：{agents}。{progress}、歷史紀錄與 doctor 移開的鎖檔（{files}）都保留。",
    "removeCloses": "看板網頁若開著，這次移除會先關閉它。",
    "removeStopFailed": "無法停止看板，所以沒有移除任何檔案。請先執行 {command} 停止看板，再重新移除。",
    "updateQuestion": "現在更新嗎？輸入 y 更新。[y/N] ",
    "updated": "Agent Board 已更新到 {version}。",
    "updatedFiles": "已更新 {agents} 的看板檔案。",
    "updateCurrent": "Agent Board 已是最新版（{version}）。",
    "updateRevoked": "{host}：看板的 hooks 現在沒有被批准，這次更新也沒有替你批准。要批准它們：先執行 {command} 預覽，再加上 --apply 重新執行同一命令。",
    "updateTrustUnread": "{host}：這次更新讀不到看板的 hooks 是否已被批准，所以沒有更動任何批准。要確認，先執行 {command} 預覽；要批准它們，再加上 --apply 重新執行同一命令。",
    "updateLater": "沒有任何變更。要更新，請在終端機執行這個命令並回答 y：{command}",
    "updatePlugin": "這個看板來自 Claude Code 外掛，setup 不會動它。請用 claude plugin update agent-board@agent-board 更新外掛，再開一個新的 Claude Code 工作階段。",
    "updateNone": "這裡還沒設定 Agent Board，所以沒有可更新的東西。設定它：{command}",
    "useVersionCheck": "每天向 npm 查新版。",
    "useVersionCheckOff": "看板設定裡的「檢查新版本」。"
  },
  {
    "previewCreate": "将创建 {count} 个设置文件",
    "previewCreateOne": "将创建 {count} 个设置文件",
    "preview": "将更新 {count} 个设置文件",
    "previewOne": "将更新 {count} 个设置文件",
    "previewRemove": "将移除 {count} 个设置文件",
    "previewRemoveOne": "将移除 {count} 个设置文件",
    "appliedCreate": "已创建 {count} 个设置文件",
    "appliedCreateOne": "已创建 {count} 个设置文件",
    "applied": "已更新 {count} 个设置文件",
    "appliedOne": "已更新 {count} 个设置文件",
    "current": "{count} 个已是最新",
    "shared": "共用",
    "retire": "{file}（旧的 /board 命令；setup 会移除）",
    "keptEdited": "{file}（你改过的旧 /board 命令；setup 不动它；命令已改成 /agent-board）",
    "keptText": "{file}（你改过这个文件，所以 setup 不动它，新版放在 {beside}）",
    "keptCode": "{file}（你改过这个文件，而且 agent 会直接运行它，所以 setup 保留了你的版本，没有装新版；想换成新版，请先把你的版本移走，再运行一次 setup）",
    "keptHeld": "{file}（没有更新：它要配合你改过的 {by}，而 setup 保留了你的版本；要一起更新，请先把该文件移走，再运行一次 setup）",
    "heldMissing": "{file}（找不到：你改过的 {by} 还在，setup 无法补回旧版；请还原或移走你的 {by}，再运行一次 setup）",
    "ready": "已设置完成",
    "skipped": "已跳过：无法安全更新 {files}。请修复或移走冲突的文件后重试。",
    "retry": "修复冲突的文件后重试：{command}",
    "skillOnly": "仅提供看板技能；暂无自动报告功能",
    "claude": "通过插件接上看板",
    "connector": "由 Claude Code 插件的连接器管理；保留看板 {progress}",
    "next": "接下来：",
    "apply": "应用这些更改：{command}",
    "codex": "Codex：为 Codex 应用程序和 CLI 批准看板的 hooks：先运行 {command} 预览，再加上 --apply 重新运行同一命令（在 Codex CLI 中也可以使用 /hooks）。",
    "codexTrustHeld": "Codex：看板的 hooks 仍然受信任。",
    "codexOld": "版本 {version}，比看板消息需要的 {least} 旧：请把 Codex 更新到 {least} 以上",
    "codexUnnamed": "没有写出版本，看板当它比消息需要的 {least} 旧：请把 Codex 更新到 {least} 以上",
    "codexCurrent": "版本 {version}，已是看板消息需要的 {least} 以上",
    "codexCurrentUnread": "版本 {version}，已是看板消息需要的 {least} 以上；读不到运行中的 Codex 服务：如果它是在 Codex 更新前启动的，请重新启动它",
    "codexPathTooLong": "版本 {version}，已是看板消息需要的 {least} 以上；CODEX_HOME 底下 Codex 的 socket 路径比系统允许的长，看板没办法通过它连到 Codex 服务：请把 CODEX_HOME 改成较短的文件夹",
    "codexRestart": "运行中的 Codex 服务是 {daemon}，比看板消息需要的 {least} 旧，虽然 Codex 本身已是 {version}：请重新启动 Codex 的后台服务，让它跑 {version}",
    "codexTrustNeeded": "Codex：看板在 {events} 的 hooks 尚未受信任。请批准它们：先运行 {command} 预览，再加上 --apply 重新运行同一命令（在 Codex CLI 中也可以使用 /hooks）。",
    "codexMissing": "找不到 Codex 的程序。请先安装 Codex，再运行一次同一个 setup 命令。",
    "codexProjectOnly": "只在这个项目里找到 Codex，除非用 --codex-bin 指定，否则不会使用。请先安装 Codex，再运行一次同一个 setup 命令。",
    "codexPath": "<Codex 的完整路径>",
    "applyStartOne": "正在设置 1 个 AI…",
    "applyStart": "正在设置 {count} 个 AI…",
    "applyAgentDone": "{host}：完成",
    "hermes": "Hermes Agent：Hermes 会问一次是否信任看板的 hooks，请回答 y。在无法询问的聊天渠道中，先运行 {command} 预览，再加上 --apply 重新运行同一命令。",
    "opencode": "OpenCode：重新启动 OpenCode，加载 setup 生成的 agent-board 插件。",
    "openclaw": "OpenClaw：重新启动 OpenClaw，加载 setup 生成的 agent-board 插件。",
    "deepseek": "DeepSeek：关掉 DeepSeek Harness（dsh）再重新打开，让它加载 setup 生成的 agent-board 插件。",
    "cursorWindows": "Cursor：在 Windows 上，请从 PowerShell 或命令提示符启动 cursor-agent。从 Git Bash 启动时，Cursor 不会运行看板的 hooks，看板就收不到它的任何进度。",
    "start": "最后在 {agents} 各开一个新的会话。",
    "startOne": "最后在 {agents} 开一个新的会话。",
    "skill": "{host}：使用 agent-board 技能打开看板；暂无自动报告功能。",
    "plugin": "Claude Code：运行 claude plugin marketplace add WenyuChiou/agent-board，再运行 claude plugin install agent-board@agent-board。",
    "board": "打开看板：{command}",
    "thisWill": "会做这几件事：",
    "question": "要设置这些吗？[Y/n] ",
    "sidecarTerms": "Antigravity sidecar：Google 的条款可能不涵盖它。setup 只写入它的文件，要由你自己在 Antigravity 的 Automations 页面开启。",
    "sidecarQuestion": "要一并写入 Antigravity sidecar，让看板能在空闲的对话里开始一轮吗？Google 的条款可能不涵盖它，而且要由你自己在 Automations 开启。[y/N] ",
    "filesPart": "{host} 设置文件",
    "sidecarPart": "Antigravity sidecar 文件",
    "sidecarOptional": "Antigravity sidecar（可选，接着会询问）：{status}",
    "trustPart": "在 {host} 批准看板的 hooks",
    "trustPartAt": "向位于 {codex} 的 {host} 询问它是否信任看板的 hooks，不信任就批准它们",
    "installPlugin": "安装 Claude Code 插件",
    "enablePlugin": "Claude Code：插件已安装，但在用户设置里被禁用了。请运行 {command} 重新启用。",
    "marketplacePart": "Claude Code 插件市场",
    "pluginPart": "Claude Code 插件",
    "partDone": "{part}：已完成。",
    "partFailed": "{part}：失败。请运行：{command}",
    "thenBoard": "接着在其中任一个输入 /agent-board。",
    "open": "在 {agents} 各开一个新的会话。",
    "openOne": "在 {agents} 开一个新的会话。",
    "thenBoardOne": "接着在那里输入 /agent-board。",
    "thenBoardIn": "接着在 {agents} 输入 /agent-board。",
    "thenBoardOld": "在 {agents} 请输入 /board。把你改过的 agent-board.mjs 移走、再运行一次 setup 后，就会有 /agent-board。",
    "thenBoardCodex": "在 Codex 请输入 $agent-board。",
    "thenBoardHermes": "在 Hermes Agent 请让它执行 Agent Board skill。",
    "appliedRemove": "已移除 {count} 个设置文件",
    "appliedRemoveOne": "已移除 {count} 个设置文件",
    "noInstalled": "没有已安装的 Agent Board 设置可供移除",
    "keptData": "保留 {progress} 旁的数据与历史记录（回答、提问、日志、归档、会话）：",
    "keptBoard": "也保留看板的会话记录与排队中的消息：",
    "folderIfEmpty": "{folder}（文件夹若已清空也一并移除）",
    "applyRemove": "应用此移除更改：{command}",
    "restartRemove": "重新启动 {agents}，卸载已移除的看板报告 hooks。",
    "restartRemoveOne": "重新启动 {agents}，卸载已移除的看板报告 hooks。",
    "directRemoved": "直接运行的 node 命令已无法使用；请改用 {command}。",
    "updateAsk": "Agent Board {version} 已准备好。更新前，需要你同意这几件事：",
    "updateHook": "{host}：{event} hook 会改为运行另一个命令。\n    现在：{before}\n    更新后：{after}",
    "updateLoaded": "agent 会运行的代码有变更：{files}",
    "updateUse": "新功能：{use}关闭方式：{off}",
    "updateUses": "新功能：{uses}可在设置里关闭。",
    "updateDetails": "详细信息：{file}",
    "updateDetailsFailed": "详细信息无法保存到 {file}。",
    "updateKept": "setup 保留了你改过的文件。详细信息：{file}",
    "updateDone": "Agent Board {version} 已更新。做了这些事：",
    "updateHookDone": "{host}：{event} hook 的命令已换成 {version} 的版本。",
    "updateLoadedDone": "agent 会运行的文件已更新：{files}",
    "keptTextDone": "{file}（你改过这个文件，所以 setup 保留了你的版本，新版已写在 {beside}）",
    "setUpDone": "已设置：{parts}。",
    "removeWill": "从这些 AI 移除看板的设置文件：{agents}。",
    "removeKeeps": "看板若在运行会先停止。你的 progress.md 与历史记录会保留：{progress}",
    "removeAsk": "现在移除吗？[y/N] ",
    "removeDone": "已从这些 AI 移除：{agents}。{progress} 与历史记录都保留。",
    "removeAsides": "doctor 移开的锁文件也会保留：{files}",
    "removeDoneAsides": "已从这些 AI 移除：{agents}。{progress}、历史记录与 doctor 移开的锁文件（{files}）都保留。",
    "removeCloses": "看板网页若开着，这次移除会先关闭它。",
    "removeStopFailed": "无法停止看板，所以没有移除任何文件。请先运行 {command} 停止看板，再重新移除。",
    "updateQuestion": "现在更新吗？输入 y 更新。[y/N] ",
    "updated": "Agent Board 已更新到 {version}。",
    "updatedFiles": "已更新 {agents} 的看板文件。",
    "updateCurrent": "Agent Board 已是最新版（{version}）。",
    "updateRevoked": "{host}：看板的 hooks 现在没有被批准，这次更新也没有替你批准。要批准它们：先运行 {command} 预览，再加上 --apply 重新运行同一命令。",
    "updateTrustUnread": "{host}：这次更新读不到看板的 hooks 是否已被批准，所以没有更改任何批准。要确认，先运行 {command} 预览；要批准它们，再加上 --apply 重新运行同一命令。",
    "updateLater": "没有任何更改。要更新，请在终端运行这个命令并回答 y：{command}",
    "updatePlugin": "这个看板来自 Claude Code 插件，setup 不会动它。请用 claude plugin update agent-board@agent-board 更新插件，再开一个新的 Claude Code 会话。",
    "updateNone": "这里还没设置 Agent Board，所以没有可更新的东西。设置它：{command}",
    "useVersionCheck": "每天向 npm 查新版。",
    "useVersionCheckOff": "看板设置里的「检查新版本」。"
  }
]
const summary = summaries[['en', 'zh-TW', 'zh-CN'].indexOf(language)]
const words = (key, values = {}) => summary[key].replace(/\{(\w+)\}/g, (text, name) => String(values[name] ?? text))
let packageVersion = '0.0.0'
try { packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version } catch {}
// The version an update names. A tree whose package.json still names the last release names the newest use's version.
// The install record keeps the newest use's version (newestUse), whatever the package says.
const setupVersion = isNewer(newestUse, packageVersion) ? newestUse : packageVersion
// Keep this copy identical to setupNoAgent in all three tables.
const noAgentWords = [
  {
    "anywhere": "Setup found no agent on this computer. It looked for their folders in {home}, their commands on the PATH and their apps. Install an agent and run setup again, or name one: {next} (or cursor, opencode, grok, muse, hermes, openclaw, antigravity, deepseek, all).",
    "home": "Setup found no agent on this computer. It looked for their folders in {home}. Install an agent and run setup again, or name one: {next} (or cursor, opencode, grok, muse, hermes, openclaw, antigravity, deepseek, all).",
    "unknown": "agent-board: --agent named an agent setup does not know. Name one: {next} (or cursor, opencode, grok, muse, hermes, openclaw, antigravity, deepseek, all).",
    "retired": "agent-board: Gemini CLI is retired, so setup no longer sets it up. Google's CLI is Antigravity CLI now: run setup with --agent antigravity.",
    "claude": "Claude Code connects through its plugin. Run claude plugin marketplace add WenyuChiou/agent-board, then claude plugin install agent-board@agent-board."
  },
  {
    "anywhere": "setup 在這台電腦沒有找到 agent。它找過 {home} 裡的資料夾、PATH 上的命令和已安裝的應用程式。請安裝一個 agent 再執行一次 setup，或指定一個：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "home": "setup 在這台電腦沒有找到 agent。它找過 {home} 裡的資料夾。請安裝一個 agent 再執行一次 setup，或指定一個：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "unknown": "agent-board：--agent 寫了 setup 不認得的 agent 名稱。指定一個：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "retired": "agent-board：Gemini CLI 已退役，setup 不再設定它。Google 現在的 CLI 是 Antigravity CLI：請用 --agent antigravity 執行 setup。",
    "claude": "Claude Code 透過外掛接上看板。執行 claude plugin marketplace add WenyuChiou/agent-board，再執行 claude plugin install agent-board@agent-board。"
  },
  {
    "anywhere": "setup 在这台电脑没有找到 agent。它找过 {home} 里的文件夹、PATH 上的命令和已安装的应用程序。请安装一个 agent 再运行一次 setup，或指定一个：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "home": "setup 在这台电脑没有找到 agent。它找过 {home} 里的文件夹。请安装一个 agent 再运行一次 setup，或指定一个：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "unknown": "agent-board：--agent 写了 setup 不认识的 agent 名称。指定一个：{next}（或 cursor、opencode、grok、muse、hermes、openclaw、antigravity、deepseek、all）。",
    "retired": "agent-board：Gemini CLI 已退役，setup 不再设置它。Google 现在的 CLI 是 Antigravity CLI：请用 --agent antigravity 运行 setup。",
    "claude": "Claude Code 通过插件接上看板。运行 claude plugin marketplace add WenyuChiou/agent-board，再运行 claude plugin install agent-board@agent-board。"
  }
]
const noAgentText = (key, values) => message(...noAgentWords.map(table => table[key].replace(/\{(\w+)\}/g, (text, name) => String(values[name] ?? text))))
const names = { codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', gemini: 'Gemini CLI', grok: 'Grok Build', muse: 'Muse Code', hermes: 'Hermes Agent', openclaw: 'OpenClaw', antigravity: 'Antigravity', deepseek: 'DeepSeek' }
const missingValue = message(
  'agent-board: a setup option is missing its value. Options such as --agent, --home and --data-dir each take one; add it after the option and run setup again.',
  'agent-board：setup 有個選項後面沒有接值。--agent、--home、--data-dir 這類選項都要接一個值；請在選項後面補上，再執行一次 setup。',
  'agent-board：setup 有个选项后面没有接值。--agent、--home、--data-dir 这类选项都要接一个值；请在选项后面补上，再运行一次 setup。',
)
const noTarget = noAgentText('unknown', { next: `${command ? `${command} ` : ''}--agent codex` })
const retiredTarget = noAgentText('retired', {})
const childFailed = host => message(
  `agent-board: setup stopped while working on ${host}. Run it again with --json to see the reason.`,
  `agent-board：setup 處理 ${host} 時中止了。加上 --json 再執行一次，就能看到原因。`,
  `agent-board：setup 处理 ${host} 时中止了。加上 --json 再运行一次，就能看到原因。`,
)
const unknownFailed = message(
  'agent-board: setup stopped before it finished. Run it again with --json to see the reason.',
  'agent-board：setup 在完成前中止了。加上 --json 再執行一次，就能看到原因。',
  'agent-board：setup 在完成前中止了。加上 --json 再运行一次，就能看到原因。',
)
const systemFailures = {
  EINVAL: message('agent-board: the operating system rejected a setup argument; check the supplied paths and run the command again.', 'agent-board：作業系統拒絕了 setup 參數；請檢查輸入的路徑並重新執行命令。', 'agent-board：操作系统拒绝了 setup 参数；请检查输入的路径并重新运行命令。'),
  ENOENT: message('agent-board: a file or program needed by setup was not found; check the supplied paths and run the command again.', 'agent-board：找不到 setup 需要的檔案或程式；請檢查輸入的路徑並重新執行命令。', 'agent-board：找不到 setup 需要的文件或程序；请检查输入的路径并重新运行命令。'),
  EISDIR: message('agent-board: setup expected a file but found a folder; move the folder out of the setup data path and run the command again.', 'agent-board：setup 需要檔案，卻找到了資料夾；請移開設定資料路徑中的資料夾並重新執行命令。', 'agent-board：setup 需要文件，却找到了文件夹；请移走设置数据路径中的文件夹并重新运行命令。'),
  ENOTDIR: message('agent-board: a setup path contains a file where a folder is needed; choose another folder and run the command again.', 'agent-board：setup 路徑中需要資料夾的地方是檔案；請選擇其他資料夾並重新執行命令。', 'agent-board：setup 路径中需要文件夹的地方是文件；请选择其他文件夹并重新运行命令。'),
  EACCES: message('agent-board: setup was denied access to a file or folder; correct its permissions and run the command again.', 'agent-board：setup 無權存取檔案或資料夾；請修正權限並重新執行命令。', 'agent-board：setup 无权访问文件或文件夹；请修正权限并重新运行命令。'),
  EPERM: message('agent-board: the operating system refused a setup file operation; correct the file permissions and run the command again.', 'agent-board：作業系統拒絕 setup 的檔案操作；請修正檔案權限並重新執行命令。', 'agent-board：操作系统拒绝 setup 的文件操作；请修正文件权限并重新运行命令。'),
  ENOSPC: message('agent-board: the disk has no space for setup; free disk space and run the command again.', 'agent-board：磁碟沒有空間供 setup 使用；請釋放磁碟空間並重新執行命令。', 'agent-board：磁盘没有空间供 setup 使用；请释放磁盘空间并重新运行命令。'),
  EROFS: message('agent-board: setup cannot write to a read-only filesystem; choose a writable data folder and run the command again.', 'agent-board：setup 無法寫入唯讀檔案系統；請選擇可寫入的資料夾並重新執行命令。', 'agent-board：setup 无法写入只读文件系统；请选择可写入的文件夹并重新运行命令。'),
  EEXIST: message('agent-board: a file appeared where setup needed to create one; inspect that file and run the command again.', 'agent-board：setup 要建立檔案的位置已有檔案；請檢查該檔案並重新執行命令。', 'agent-board：setup 要创建文件的位置已有文件；请检查该文件并重新运行命令。'),
  EBUSY: message('agent-board: a setup file is in use; close the program using it and run the command again.', 'agent-board：setup 的檔案正在使用中；請關閉使用它的程式並重新執行命令。', 'agent-board：setup 的文件正在使用中；请关闭使用它的程序并重新运行命令。'),
  EAGAIN: message('agent-board: a setup resource is temporarily unavailable; wait for the other operation to finish and run the command again.', 'agent-board：setup 需要的資源暫時無法使用；請等其他操作完成後重新執行命令。', 'agent-board：setup 需要的资源暂时不可用；请等其他操作完成后重新运行命令。'),
  EIO: message('agent-board: the operating system reported an input or output error during setup; check the disk and run the command again.', 'agent-board：setup 期間作業系統回報輸入或輸出錯誤；請檢查磁碟並重新執行命令。', 'agent-board：setup 期间操作系统报告输入或输出错误；请检查磁盘并重新运行命令。'),
  ENAMETOOLONG: message('agent-board: a setup path is too long; choose a shorter data folder and run the command again.', 'agent-board：setup 路徑太長；請選擇較短的資料夾並重新執行命令。', 'agent-board：setup 路径太长；请选择较短的文件夹并重新运行命令。'),
}
const systemFailed = code => systemFailures[code] ?? message(
  `agent-board: setup encountered ${code}; check the reported system error and run the command again.`,
  `agent-board：setup 發生 ${code} 系統錯誤；請檢查該錯誤並重新執行命令。`,
  `agent-board：setup 发生 ${code} 系统错误；请检查该错误并重新运行命令。`,
)
const isCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
class SetupFailure extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.code = code
    Object.assign(this, extra)
  }
}
const fail = (code, message, extra = {}) => { throw new SetupFailure(code, message, extra) }

// Detect installed commands without starting them during setup. A bare name on Windows is left
// out: cmd and PowerShell cannot start one, and npm's bare shim always has a .cmd beside it.
// The folder Hermes Agent reads, chosen as Hermes does (keep in step with hooks/hermes-home.ts): HERMES_HOME,
// else %LOCALAPPDATA%\hermes on Windows for the running account, else ~/.hermes.
const hermesHome = home => {
  const named = process.env.HERMES_HOME?.trim()
  if (named) return named
  if (process.platform !== 'win32') return join(home, '.hermes')
  const clean = path => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const local = process.env.LOCALAPPDATA?.trim()
  const own = process.env.USERPROFILE ?? process.env.HOME
  return local && own !== undefined && clean(own) === clean(home) ? join(local, 'hermes') : join(home, 'AppData', 'Local', 'hermes')
}

// On a POSIX terminal the answer is read from /dev/tty. fd 0 can be non-blocking (code in this process
// opened process.stdin, or a parent shared a non-blocking pipe); a read before the answer is typed then
// fails with EAGAIN, so setup waits and reads again.
// `isDefaultYes` false: only an explicit yes counts, so an empty answer or a closed input is a no.
const askYes = (key = 'question', isDefaultYes = true) => {
  process.stdout.write(words(key))
  let fd = 0
  let isOwn = false
  if (process.platform !== 'win32' && isatty(0)) {
    try { fd = openSync('/dev/tty', 'r'); isOwn = true } catch {}
  }
  const chunks = []
  let size = 0
  try {
    // One byte at a time, so the answer ends at its own line break and a later question reads the next line.
    const bytes = Buffer.alloc(1)
    while (size < 4096) {
      let count
      try { count = readSync(fd, bytes, 0, bytes.length, null) } catch (error) {
        if (error?.code !== 'EAGAIN') return false
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        continue
      }
      if (count === 0) break
      const chunk = Buffer.from(bytes.subarray(0, count))
      chunks.push(chunk)
      size += count
      if (chunk.includes(10)) break
    }
  } finally {
    if (isOwn) try { closeSync(fd) } catch {}
  }
  const isYes = size > 0 && (isDefaultYes ? /^\s*(y|yes|是|好|對|对)?\s*$/i : /^\s*(y|yes|是|好|對|对)\s*$/i).test(Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0])
  // Only the person's yes lets setup start a program that is not its own script (scripts/child-start.mjs).
  if (isYes) permitStarts()
  return isYes
}

// Whether a plan writes either of the Antigravity sidecar's files (#1396): the person asked for them by the flag or the
// question, or an earlier setup's copy of one is being brought up to date.
const hasSidecar = plans => plans.some(plan => !plan.conflicts.length && plan.changes.some(change => change.action !== 'remove' && /sidecars[\\/]agent-board[\\/]sidecar\.(?:json|mjs)$/.test(change.file)))

// The lock file that doctor --fix moved aside, by the name scripts/doctor-fix.ts gives it (<progress>.agent-board-lock.doctor-<time>[-n].aside);
// a hand-named .aside is not doctor's and is never named (#2311).
const doctorAsides = progress => {
  const pattern = new RegExp(`^${basename(progress).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.agent-board-lock\\.doctor-\\d{8}T\\d{9}Z(?:-\\d+)?\\.aside$`)
  try { return readdirSync(dirname(progress)).filter(name => pattern.test(name)).sort().map(name => join(dirname(progress), name)) } catch { return [] }
}
const main = () => {
  const at = args.indexOf('--agent')
  const selector = at < 0 ? 'auto' : args[at + 1]
  if (at >= 0) args.splice(at, 2)
  const homeAt = args.indexOf('--home')
  const home = homeAt < 0 ? homedir() : args[homeAt + 1]
  if (!home || home.startsWith('--') || !selector || selector.startsWith('--')) fail('MISSING_ARGUMENT', missingValue)
  const flag = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
  // An update changes what setup installed, where it installed it: a host folder an earlier setup was given (--codex-dir,
  // --opencode-dir and the like) comes back from that host's install record, unless this call names one, so the update
  // does not plan the host's default folder and stop on a conflict (#1314, #1785). The record's `hostDir` comes first
  // (setup writes it since #1785); a record from before it gives the folder of its recorded config when that is absolute
  // (Codex's hooks.json, Grok's hooks/agent-board-local.json, Hermes's config.yaml); only a record with neither falls back
  // to matching the paths of the host's own file (#1784). Only the agents this update covers get a flag, so another host's
  // folder never shows up in their commands. A skill the person already had in that folder is recorded as the `.new` copy
  // setup wrote beside it, which names the folder as well. Only what setup writes counts: it writes a `.new` copy only
  // beside a text file (`isTextFile` in scripts/codex-local.ts), and Windows paths compare without case, as its file
  // system does. The path match adds a flag only when the record's entries name exactly one folder: a look-alike (the
  // shared skill under another spelling of the home, as a junction or a short name gives) leaves the update to stop as it
  // did before rather than print a wrong folder.
  if (isUpdate) {
    const same = (one, other) => process.platform === 'win32' ? one.toLowerCase() === other.toLowerCase() : one === other
    const covered = selector === 'auto' || selector === 'all' ? undefined : selector.split(',')
    const recordRoot = flag('--data-dir') || join(home, '.agent-board')
    const shared = resolve(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
    const skillFile = ['skills', 'agent-board', 'SKILL.md']
    // Each host: the tail of its own file the path match reads (none for Codex and Grok), its usual folder, and the
    // folder its recorded config sits in (none for the hosts whose record names no config).
    const recorded = {
      codex: [undefined, process.env.CODEX_HOME || join(home, '.codex'), config => dirname(config)],
      grok: [undefined, process.env.GROK_HOME || join(home, '.grok'), config => dirname(dirname(config))],
      opencode: [['plugins', 'agent-board-local.js'], process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')],
      openclaw: [skillFile, process.env.OPENCLAW_STATE_DIR || join(home, '.openclaw')],
      deepseek: [skillFile, process.env.DSH_HOME || join(home, '.dsh')],
      hermes: [skillFile, hermesHome(home), config => dirname(config)],
    }
    const matched = (record, tail) => {
      const folders = Object.keys(record.files ?? {}).map(one => resolve(one).replace(/(\.(?:toml|md))\.new$/, '$1'))
        .filter(one => !same(one, shared) && same(one.split(/[\\/]/).slice(-tail.length).join('/'), tail.join('/')))
        .map(one => resolve(one, ...tail.map(() => '..')))
      return folders.find(one => folders.every(other => same(one, other)))
    }
    for (const [agent, [tail, usual, configFolder]] of Object.entries(recorded)) {
      if (flag(`--${agent}-dir`) !== undefined || covered && !covered.includes(agent)) continue
      let record
      try { record = JSON.parse(readFileSync(join(recordRoot, `install-${agent}.json`), 'utf8')) } catch { continue }
      if (record === null || typeof record !== 'object') continue
      const isPath = value => typeof value === 'string' && isAbsolute(value)
      const folder = isPath(record.hostDir) ? resolve(record.hostDir)
        : configFolder && isPath(record.config) ? configFolder(resolve(record.config))
        : tail ? matched(record, tail) : undefined
      // The usual folder needs no flag, so the commands setup prints stay as they were for it.
      if (folder && !same(folder, resolve(usual))) args.push(`--${agent}-dir`, folder)
    }
  }
  const hostDirs = {
    codex: flag('--codex-dir') || process.env.CODEX_HOME,
    grok: flag('--grok-dir') || process.env.GROK_HOME,
    hermes: flag('--hermes-dir') || hermesHome(home),
    opencode: flag('--opencode-dir') || process.env.OPENCODE_CONFIG_DIR || (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'opencode') : undefined),
    openclaw: flag('--openclaw-dir') || process.env.OPENCLAW_STATE_DIR,
    deepseek: flag('--deepseek-dir') || process.env.DSH_HOME,
  }
  const data = flag('--data-dir') || join(home, '.agent-board')
  // Every program setup starts runs here, never in the project's folder (#2209).
  useDataFolder(data)
  // A retired agent is offered nowhere and refused by name, but a remove still takes away what an earlier setup wrote for it (#1327).
  if (!isRemove && selector.split(',').some(agent => retiredAgents.includes(agent))) fail('RETIRED_AGENT', retiredTarget)
  const removable = [...targets, ...retiredAgents]
  // An Antigravity the connector manages can hold only the sidecar's files, under a record of their own (#1396).
  const touched = removable.filter(agent => existsSync(join(data, `install-${agent}.json`)) || agent === 'antigravity' && existsSync(join(data, 'install-antigravity-sidecar.json')))
  // --home can name another account's home; PATH and apps belong to the running account.
  const selected = isRemove
    ? (selector === 'all' ? [...removable] : selector === 'auto' ? touched : selector.split(','))
    // An update changes only agents setup installed: one the person removed stays removed.
    // An Antigravity the connector manages counts too when it holds the sidecar's own record: its files are kept current (#2146).
    : isUpdate ? (selector === 'auto' || selector === 'all' ? targets : selector.split(',')).filter(agent => targets.includes(agent) && (existsSync(join(data, `install-${agent}.json`)) || agent === 'antigravity' && existsSync(join(data, 'install-antigravity-sidecar.json'))))
    : (selector === 'all' ? [...targets] : selector === 'auto' ? discoverSetupAgents(home, data, hostDirs, homeAt < 0) : selector.split(','))
  const claudeDirectory = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const claude = homeAt < 0 || resolve(home) === resolve(homedir()) ? findProgram('claude', { extensions: ['.exe', '.cmd'] }) : undefined
  const hasClaude = existsSync(claudeDirectory) || (homeAt < 0 && !!claude)
  const isPluginInstalled = hasClaude && hasPlugin(claudeDirectory)
  const hasDisabledPlugin = isPluginInstalled && isPluginDisabled(claudeDirectory)
  const isPluginNeeded = isAsking && !!claude && !isPluginInstalled
  const common = args.filter(arg => arg !== '--apply' && arg !== '--json' && arg !== '--from-launcher' && arg !== '--verbose')
  // PowerShell ends a single-quoted string at the curly single quotes too, so each is doubled like ' (#1303).
  // The curly double quotes (U+201C, U+201D) are literal inside single quotes, so doubling them would change the path.
  const quote = value => /^[\w./:@=,-]+$/.test(value) ? value : process.platform === 'win32'
    ? `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'` : `'${value.replaceAll("'", "'\\''")}'`
  const nodeCommand = script => `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(script)}`
  const context = installContext(args)
  const setupCommand = extra => {
    const at = extra.indexOf('--agent')
    return installCommand({ ...context, program: command || nodeCommand(fileURLToPath(import.meta.url)) }, {
      // `npx … remove` already names the removal, so its copied command takes no second --remove (#1244).
      target: 'setup', mode: extra.includes('--remove') ? (/\sremove$/.test(command) ? undefined : '--remove') : extra.includes('--update') ? '--update' : undefined,
      agent: at < 0 ? undefined : extra[at + 1], apply: extra.includes('--apply'),
      extra: [...(args.includes('--antigravity-sidecar') ? ['--antigravity-sidecar'] : []), ...extra],
      // The Codex the person named stays the one the copied command uses (#1356).
      codexBin: flag('--codex-bin'),
    }, quote).text
  }
  const enablePluginStep = () => words('enablePlugin', { command: 'claude plugin enable agent-board@agent-board --scope user' })
  if (isUpdate && !selected.length) {
    // A board the Claude Code plugin wrote is the plugin's to update; setup writes nothing for it.
    const isPluginBoard = [process.env.CLAUDE_PROGRESS_FILE ? join(dirname(resolve(process.env.CLAUDE_PROGRESS_FILE)), 'agent-board.mjs') : '', join(claudeDirectory, 'agent-board.mjs')].some(file => file && existsSync(file))
    process.stdout.write(`${isJson ? JSON.stringify({ mode: 'update', targets: [], plans: [], applied: false }, null, 2) : words(isPluginBoard ? 'updatePlugin' : 'updateNone', { command: setupCommand([]) })}
`)
    return
  }
  if (isRemove && selector === 'auto' && !selected.length) {
    process.stdout.write(`${isJson ? JSON.stringify({ targets: [], plans: [], applied: false }, null, 2) : words('noInstalled')}\n`)
    return
  }
  if (!isRemove && selector === 'auto' && !selected.length && !isPluginNeeded) {
    const next = setupCommand(['--agent', 'codex'])
    const noAgent = noAgentText(homeAt < 0 ? 'anywhere' : 'home', { home, next })
    const claudeNext = !isPluginInstalled ? [words('plugin')] : hasDisabledPlugin ? [enablePluginStep()] : [words('openOne', { agents: 'Claude Code' }), words('thenBoardOne')]
    process.stdout.write(`${isJson ? JSON.stringify({ targets: [], plans: [], applied: false }, null, 2) : hasClaude ? `Claude Code: ${words('claude')}\n\n${words('next')}\n${claudeNext.map((step, i) => `${i + 1}. ${step}`).join('\n')}` : noAgent}\n`)
    return
  }
  if (!isRemove && selected.some(agent => agent === 'claude' || agent === 'claude-code')) fail('INVALID_TARGETS', noAgentText('claude', {}))
  if ((!selected.length && selector !== 'auto') || selected.some(agent => !(isRemove ? removable : targets).includes(agent)) || new Set(selected).size !== selected.length) fail('INVALID_TARGETS', noTarget)
  // --apply is no yes for --update: an update writes only after the person's yes, or with nothing to ask (#1314).
  const apply = args.includes('--apply') && !isUpdate
  if (apply) permitStarts()
  const isShowingApplied = apply
  // Only inside a test run (as AGENT_BOARD_SETUP_TTY), a stand-in helper can report what a real one cannot on cue.
  const script = process.env.AGENT_BOARD_TEST_PID && process.env.AGENT_BOARD_SETUP_HELPER ? process.env.AGENT_BOARD_SETUP_HELPER : fileURLToPath(new URL('./setup-codex.mjs', import.meta.url))
  let removing = selected
  // Before the yes setup starts no program but its own Node scripts, so no preview asks Codex for its trust: it is known only
  // from what an earlier yes recorded (#2212). Otherwise the question says its yes also asks Codex, and the yes then reads it.
  // An update's read after the yes passes --read-trust.
  const run = (agent, isApplying, extra = []) => {
    const runArgs = isRemove ? ['--codex-remove', '--removing', removing.join(','), ...common.filter(arg => arg !== '--remove')]
      : [...common, '--setup-version', newestUse]
    // A preview taken for an apply checks a conflict again under the install lock, so a copy another setup run is
    // writing stops this command as busy instead of being shown as a file to fix or move (#1694).
    const result = startOwn(script, [...runArgs, ...extra, '--json', '--agent', agent, ...(isApplying ? ['--apply'] : apply ? ['--check-conflicts'] : [])], { encoding: 'utf8', windowsHide: true })
    const fallback = () => {
      const cause = isCode(result.error?.code) ? result.error.code : 'UNKNOWN'
      const reason = result.error?.message || (result.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop() || 'The setup helper did not return a result.'
      fail('SETUP_FAILED', cause === 'UNKNOWN' ? childFailed(names[agent]) : systemFailed(cause), { agent, cause, ...(cause === 'UNKNOWN' ? { reason } : {}) })
    }
    if (result.error) fallback()
    if (result.status !== 0) {
      for (const line of (result.stderr ?? '').trim().split(/\r?\n/).reverse()) {
        let error
        try { error = JSON.parse(line)?.error } catch {}
        if (error !== null && typeof error === 'object' && typeof error.code === 'string' && typeof error.message === 'string') {
          if (error.code === 'INVALID_CONNECT_RECORD') fail(error.code, error.message, { agent })
          fail('SETUP_FAILED', error.message, { agent, cause: error.code, ...(typeof error.reason === 'string' ? { reason: error.reason } : {}) })
        }
      }
      fallback()
    }
    try { return JSON.parse(result.stdout) } catch { fallback() }
  }
  // A plain --apply says it has started before its first helper runs, and each agent's line as that agent finishes (#2314): the
  // helpers take seconds, and a person watching sees nothing until the whole result otherwise. Written straight to the
  // stream, as a blocking child start would hold back a queued write.
  const isProgressing = apply && !isJson && !isRemove
  // A pipe full for a moment takes the line through the stream; a reader that has gone drops it, and the apply goes on.
  const say = text => { try { writeSync(1, text + '\n') } catch (error) { if (error?.code === 'EAGAIN') process.stdout.write(text + '\n') } }
  if (isProgressing) say(words(selected.length === 1 ? 'applyStartOne' : 'applyStart', { count: selected.length }))
  const plans = selected.map(agent => run(agent, false))
  recordedCodex = plans[selected.indexOf('codex')]?.codexRecorded
  // The Codex an update would ask about trust: the one the person named, else the one an earlier yes asked, else the one setup
  // found. Nothing starts it before the person's yes (#2195); the yes starts only this one, from the data folder.
  const updateCodex = isUpdate ? codexOnPath() : undefined
  let available = selected.filter((agent, i) => !plans[i].conflicts.length)
  // Preview again with only the agents whose removal goes ahead, until none of them newly conflicts, so the list
  // every removal is told matches what is applied.
  while (isRemove && available.length < removing.length) {
    removing = available
    for (const [i, agent] of selected.entries()) if (removing.includes(agent)) plans[i] = run(agent, false)
    available = selected.filter((agent, i) => !plans[i].conflicts.length)
  }
  if (selected.length && !available.length) process.exitCode = 1
  const results = [...plans]
  const applyPlan = i => {
    const plan = plans[i]
    if (!isShowingApplied || plan.conflicts.length) return
    // An unchanged install still rewrites its manifest; keep a second run read-only.
    if (!plan.changes.length) { results[i] = { ...plan, applied: true }; return }
    results[i] = run(selected[i], true)
    if (isProgressing) say(words('applyAgentDone', { host: names[selected[i]] }))
  }
  // A removal that can close the board's page goes first: a page that stays stops it, and then no other agent has lost a file.
  // One that keeps files other agents share can come to close it as well, when another remove has taken those agents since.
  const isFirst = i => plans[i].closesPage === true || plans[i].keptShared?.length > 0
  const order = plans.map((_, i) => i)
  for (const i of [...order.filter(isFirst), ...order.filter(i => !isFirst(i))]) applyPlan(i)
  if (isJson && !isUpdate) {
    // Structured output carries the terms line too, whenever a plan writes the sidecar's files.
    process.stdout.write(`${JSON.stringify({ targets: selected, plans: results, applied: apply && available.length > 0, ...(!isRemove && hasSidecar(results) ? { sidecarNotice: words('sidecarTerms') } : {}) }, null, 2)}\n`)
    return
  }
  // After an apply that rewrote Codex hooks, ask Codex itself whether the board's hooks are
  // still trusted (#1303): the upgrade kept them when only the runner changed, and lost them
  // when a hook definition changed. The read-back is the trust preview without --apply, so it
  // writes nothing. A first install has only creates, so it keeps the trust step as before.
  // This plain --apply reads back here; the asking flow reads back after its yes, for a Codex whose approval it did not
  // list because the read before the question found the trust kept (#1806).
  // The events whose hooks Codex does not trust, or undefined when Codex gave no answer.
  const trustReadBack = (plan, codex) => {
    const script = plan.script ?? join(plan.data, 'agent-board.mjs')
    const read = startOwn(script, [...common, '--agent', 'codex', '--codex-trust', '--json', '--codex-bin', codex], { encoding: 'utf8', windowsHide: true })
    try {
      const observation = JSON.parse(read.stdout)
      if (read.status === 0 && Array.isArray(observation.hooks)) return observation.hooks.filter(hook => hook.trust !== 'trusted').map(hook => hook.event)
    } catch {}
    return undefined
  }
  // What the Codex this setup reached names itself (#2038): the running daemon's version when it was reached, since messages
  // from the board go through it, else the program's. An older daemon in front of a current program is told to restart it.
  const codexVersionWords = (plan, isQuietWhenCurrent = false) => {
    const least = plan?.codexLeast
    if (typeof least !== 'string') return ''
    const isCurrent = version => typeof version === 'string' && !isNewer(least, version)
    // After a yes, a running Codex service as new as the board needs is part of the one line that says what was set up (#2146).
    if (isQuietWhenCurrent && plan.daemonVersion !== undefined && isCurrent(plan.daemonVersion)) return ''
    // With no Codex service running, an updated Codex starts on its own version: nothing is said about restarting one (#2541).
    if (isQuietWhenCurrent && plan.daemonAbsent === true && isCurrent(plan.codexVersion)) return ''
    const one = version => version === null ? words('codexUnnamed', { least }) : isCurrent(version) ? words('codexCurrent', { version, least }) : words('codexOld', { version, least })
    const { daemonVersion: daemon, codexVersion: version } = plan
    if (daemon !== undefined) return typeof daemon === 'string' && !isCurrent(daemon) && isCurrent(version) ? words('codexRestart', { daemon, version, least }) : one(daemon)
    if (version === undefined || (version !== null && typeof version !== 'string')) return ''
    // A socket path too long to reach any service is said even after a yes: the board cannot send to Codex until it is shorter (#2577).
    if (isCurrent(version) && plan.daemonPathTooLong === true) return words('codexPathTooLong', { version, least })
    // No service running: the program's own version is the plain answer. A service that runs and could not be read is not vouched
    // for by a current program: it may have started before the update (#2541).
    return isCurrent(version) && plan.daemonAbsent !== true ? words('codexCurrentUnread', { version, least }) : one(version)
  }
  // After an apply that read Codex back, or the asking flow's yes, the version line is read again, read-only (--codex-version
  // lists no hook, so a hook turned off cannot hide it), through the Codex the person named or the one on PATH (#2038).
  const versionReadBack = (plan, codex, isQuietWhenCurrent = false) => {
    const script = plan.script ?? join(plan.data, 'agent-board.mjs')
    const read = startOwn(script, [...common, '--agent', 'codex', '--codex-version', '--codex-bin', codex], { encoding: 'utf8', windowsHide: true })
    try { return read.status === 0 ? codexVersionWords(JSON.parse(read.stdout), isQuietWhenCurrent) : '' } catch { return '' }
  }
  const trustAfterApply = new Map(), trustRead = new Set()
  if (apply && !isAsking && !isRemove) {
    for (const [i, agent] of selected.entries()) {
      if (agent !== 'codex' || results[i].conflicts.length) continue
      if (!results[i].changes.some(change => change.action === 'update')) continue
      const codex = codexOnPath()
      if (!codex) continue
      trustRead.add(agent)
      const untrusted = trustReadBack(results[i], codex)
      if (untrusted !== undefined) trustAfterApply.set(agent, untrusted)
    }
  }
  // A plain --apply starts no Codex for its version: it reads it only once the trust read-back above has started Codex. A first
  // setup reaches no host here, so the trust step it prints names the version (#2038).
  const versionAfterApply = []
  if (apply && !isAsking && !isRemove) {
    const codex = codexOnPath()
    for (const [i, agent] of selected.entries()) {
      if (!trustRead.has(agent)) continue
      const said = versionReadBack(results[i], codex)
      if (said) versionAfterApply.push(`${names[agent]}: ${said}`)
    }
  }
  const shortPath = file => {
    const path = relative(resolve(home), file)
    return path === '' ? '~' : path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path) ? join('~', path) : file
  }
  // Applying also rewrites the record of an installed agent that is not being set up, unselected or
  // skipped for a conflict, when it holds a shared file that changes, so the preview names it too.
  const filesByAgent = plans.map(plan => plan.conflicts.length ? [] : [
    ...plan.changes.map(change => change.file),
    ...(!isShowingApplied ? setupRecordChanges(plan, available) : []),
  ])
  const owners = new Map()
  for (const [i, files] of filesByAgent.entries()) for (const file of files) {
    if (!owners.has(file)) owners.set(file, new Set())
    owners.get(file).add(i)
  }
  const shared = new Set([...owners].filter(([, agents]) => agents.size > 1).map(([file]) => file))
  const changesFor = (plan, isShared) => plan.changes.filter(change => shared.has(change.file) === isShared)
  const describe = changes => {
    if (isShowingApplied) {
      // A folder is named beside its files, not counted as one, so the preview's count is the apply's (#1244).
      const files = changes.filter(change => !change.folder)
      if (isRemove) return files.length ? words(files.length === 1 ? 'appliedRemoveOne' : 'appliedRemove', { count: files.length }) : ''
      return [['create', 'appliedCreate'], ['update', 'applied'], ['remove', 'appliedRemove']]
        .flatMap(([action, key]) => {
          const count = changes.filter(change => change.action === action).length
          return count ? [words(count === 1 ? `${key}One` : key, { count })] : []
        }).join('; ')
    }
    return [['create', 'previewCreate'], ['update', 'preview'], ['remove', 'previewRemove']]
      .flatMap(([action, key]) => {
        const count = changes.filter(change => change.action === action && !change.folder).length
        return count ? [words(count === 1 ? `${key}One` : key, { count })] : []
      }).join('; ')
  }
  const fileLine = (file, changes) => {
    const change = changes.find(one => one.file === file)
    if (change?.folder) return `  ${words('folderIfEmpty', { folder: shortPath(file) })}`
    return `  ${change?.action === 'remove' && !isRemove && !file.endsWith('.new') ? words('retire', { file: shortPath(file) }) : shortPath(file)}`
  }
  const sharedChanges = [...new Map(results.flatMap(plan => plan.conflicts.length ? [] : changesFor(plan, true)).map(change => [change.file, change])).values()]
  const sharedFiles = [...new Set(filesByAgent.flat().filter(file => shared.has(file)))]
  const lines = []
  let sharedLine = ''
  if (sharedFiles.length) {
    const status = describe(sharedChanges)
    sharedLine = `${words('shared')}:${status ? ` ${status}` : ''}`
    lines.push(sharedLine)
    if (!isShowingApplied) lines.push(...sharedFiles.map(file => fileLine(file, sharedChanges)))
  }
  const agentLines = selected.map((agent, i) => {
    const plan = results[i]
    const ownChanges = changesFor(plan, false)
    const changed = new Set(ownChanges.map(change => change.file))
    const alreadyCurrent = isShowingApplied && !plan.conflicts.length && plan.managedBy !== 'connector'
      ? changesFor(plans[i], false).filter(change => !changed.has(change.file)).length : 0
    const current = alreadyCurrent > 0 ? `; ${words('current', { count: alreadyCurrent })}` : ''
    const status = plan.managedBy === 'connector' ? words('connector', { progress: plan.progress }) : plan.conflicts.length ? words('skipped', { files: plan.conflicts.map(shortPath).join(', ') })
      : describe(ownChanges) || (isRemove ? words('noInstalled') : words('ready'))
    const capability = !isRemove && plan.managedBy !== 'connector' && !plan.conflicts.length && plan.capabilities.lifecycle === 'adapter-pending' ? `; ${words('skillOnly')}` : ''
    // The version the Codex this preview reached names, against the one messages from the board need (#2038).
    const versionWords = isRemove || agent !== 'codex' ? '' : codexVersionWords(plan)
    const codexVersion = versionWords ? `; ${versionWords}` : ''
    // An install plan removes a file only to retire the old /board command (#868), so the preview says so.
    const files = !isShowingApplied && !plan.conflicts.length ? filesByAgent[i].filter(file => !shared.has(file)).map(file => fileLine(file, ownChanges)) : []
    // An old /board file the person edited stays; say so in the preview and after applying.
    const missing = (plan.missingHeld ?? []).map(one => `  ${words('heldMissing', { file: shortPath(one.file), by: one.by })}`)
    const kept = plan.conflicts.length ? missing : (plan.keptEdited ?? []).map(file => `  ${words('keptEdited', { file: shortPath(file) })}`)
    return [`${names[agent]}: ${status}${current}${capability}${codexVersion}`, ...files, ...kept].join('\n')
  })
  lines.push(...agentLines)
  // A file the person edited is named once, even when several agents share it (#1302).
  const keptLines = (list, isDone = false) => [...new Set(list.filter(plan => !plan.conflicts.length).flatMap(plan => [
    ...(plan.keptText ?? []).map(one => `  ${words(isDone ? 'keptTextDone' : 'keptText', { file: shortPath(one.file), beside: shortPath(one.beside) })}`),
    ...(plan.keptCode ?? []).map(file => `  ${words('keptCode', { file: shortPath(file) })}`),
    ...(plan.keptHeld ?? []).map(one => `  ${words('keptHeld', { file: shortPath(one.file), by: one.by })}`),
  ]))]
  lines.push(...keptLines(results))
  // The sidecar's files are in this run's plan, by the flag or the question: say what they are and who switches them on.
  if (!isRemove && hasSidecar(results)) lines.push(words('sidecarTerms'))
  if (hasClaude && !isRemove) lines.push(`Claude Code: ${words('claude')}`)
  // The upgrade kept Codex's trust, as the read-back above just confirmed: say so once, so the
  // person does not run the trust command for nothing.
  for (const untrusted of trustAfterApply.values()) if (untrusted.length === 0) lines.push(words('codexTrustHeld'))
  lines.push(...versionAfterApply)
  if (isRemove && !apply && results.some(plan => plan.closesPage && !plan.conflicts.length)) lines.push(words('removeCloses'))
  if (isRemove && results.length) {
    const progress = results[0]?.progress || join(data, 'progress.md')
    const progressDir = dirname(progress)
    // What this run removes is not kept; after an apply it is gone, so only what is still there is named.
    const removed = new Set(results.filter(plan => !plan.conflicts.length).flatMap(plan => plan.changes).filter(change => change.action === 'remove').map(change => resolve(change.file)))
    const isKept = file => !removed.has(resolve(file)) && existsSync(file)
    const filesIn = (folder, depth = 1) => {
      try {
        return readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? depth > 0 ? filesIn(join(folder, entry.name), depth - 1) : [] : entry.isFile() ? [join(folder, entry.name)] : [])
      } catch { return [] }
    }
    // The board's files beside progress.md: most keep the fixed progress- name (progress-inbox, progress-page-state.json),
    // and the run cursor takes the progress file's own name (<name>-run-cursor.txt) (#1244).
    // Nothing else there is named, as that folder can be the home folder.
    const stem = basename(progress).replace(/\.md$/i, '')
    const keptDataFiles = filesIn(progressDir, 0).filter(file => {
      const name = basename(file)
      // A lock file that doctor --fix moved aside (<progress>.agent-board-lock.doctor-<time>.aside) is named too (#2311): remove
      // keeps it, since deleting a file its plan never listed is not its call, and naming it says what is left in the folder.
      // The board's own copy, and what was left of a damaged or cut-off board, hold the tasks too (#2771).
      const beside = name.startsWith(`${basename(progress)}.`) ? name.slice(basename(progress).length) : ''
      return name === basename(progress) || /^\.(?:last-good|torn-[0-9a-f]{16}(?:-\d+)?)$/.test(beside) || ([...new Set(['progress', stem])].some(prefix => name.startsWith(`${prefix}-`)) && /\.(?:json|md|log|txt)$/.test(name)) || doctorAsides(progress).some(aside => basename(aside) === name)
    })
    try { if (statSync(join(progressDir, 'progress-inbox')).isDirectory()) keptDataFiles.push(join(progressDir, 'progress-inbox')) } catch {}
    const keptFiles = keptDataFiles.filter(isKept)
    if (keptFiles.length) {
      keptFiles.sort((a, b) => {
        if (basename(a) === basename(progress)) return -1
        if (basename(b) === basename(progress)) return 1
        return a.localeCompare(b)
      })
      lines.push(words('keptData', { progress: shortPath(progress) }))
      for (const file of keptFiles) lines.push(`  ${shortPath(file)}`)
    }
    // The session records in the board's folder and the queued messages in its runtime folders stay too (#1244).
    const runtime = process.env.XDG_RUNTIME_DIR
    const runtimeFolders = [join(home, '.cache', 'agent-board'), ...(runtime ? [join(runtime, 'agent-board')] : [])]
    if (runtime) try { for (const name of readdirSync(runtime)) if (/^agent-board-.*-messages$/.test(name)) runtimeFolders.push(join(runtime, name)) } catch {}
    const boardFiles = [...new Set([
      ...[...new Set(results.map(plan => plan.data).filter(Boolean))].flatMap(folder => filesIn(join(folder, 'sessions'), 0).filter(file => file.endsWith('.json'))),
      ...runtimeFolders.flatMap(folder => filesIn(folder)),
    ])].filter(isKept).sort((a, b) => a.localeCompare(b))
    if (boardFiles.length) {
      lines.push(words('keptBoard'))
      for (const file of boardFiles) lines.push(`  ${shortPath(file)}`)
    }
  }
  const steps = []
  // An update keeps the board its install recorded over CLAUDE_PROGRESS_FILE (#1785), and so does the trust step it runs
  // or prints: the board script reads the variable first, so the step names the record's board when the two differ.
  const boardFlags = plan => isUpdate && flag('--progress-file') === undefined && process.env.CLAUDE_PROGRESS_FILE && typeof plan.progress === 'string' && resolve(process.env.CLAUDE_PROGRESS_FILE) !== resolve(plan.progress)
    ? [...context.flags, '--progress-file', plan.progress] : context.flags
  const boardStep = (plan, agent, extra, codexBin) => installCommand({
    ...context, flags: boardFlags(plan),
    program: command ? command.replace(/\s+(?:setup|remove)\s*$/, '') : nodeCommand(plan.script ?? join(plan.data, 'agent-board.mjs')),
    dataDir: dirname(resolve(plan.script ?? join(plan.data, 'agent-board.mjs'))) !== resolve(homedir(), '.agent-board') ? dirname(resolve(plan.script ?? join(plan.data, 'agent-board.mjs'))) : undefined,
  }, {
    target: 'board', mode: extra.find(arg => /^--(?:codex|hermes)-(?:trust|doctor)$/.test(arg)),
    agent, apply: extra.includes('--apply'), extra,
    codexBin: codexBin ?? flag('--codex-bin') ?? (extra.includes('--codex-bin') ? extra[extra.indexOf('--codex-bin') + 1] : undefined),
  }, quote)
  const boardRun = (plan, agent, extra) => {
    const built = boardStep(plan, agent, extra)
    if (!built.isRunnable) throw new Error('NON_RUNNABLE_INSTALL_COMMAND')
    return startOwn(plan.script ?? join(plan.data, 'agent-board.mjs'), built.argv, { encoding: 'utf8', windowsHide: true })
  }
  // Whether Codex trusts the hooks as this plan leaves them, read from files only: what an earlier yes recorded (#2212).
  const isKept = (plan, agent) => agent === 'codex' && plan.previewTrust === 'kept'
  // Whether the host trusts the hooks, read before any yes: only Hermes's, which is a file. Codex's is asked after the yes (#2195).
  // Before the yes this setup's own plan reads that file. The installed board may be an older release, which starts the Node it
  // recorded to check it (#2215), so it is asked only after an --apply, which is the yes.
  const isTrusted = (plan, agent) => {
    if (agent !== 'hermes') return false
    if (!apply) return plan.previewTrust === 'kept'
    const doctor = boardRun(plan, agent, ['--codex-doctor', '--json'])
    try { return doctor.status === 0 && JSON.parse(doctor.stdout).hooksTrusted === true } catch { return false }
  }
  const boardPlan = available.length ? results[selected.indexOf(available[0])] : null
  const boardCommand = boardPlan ? boardStep(boardPlan, undefined, []).text : ''
  // With no Codex program, setup says so once and in one short line (#2310): the person installs Codex and runs setup again, with no
  // path to fill in. The long form with --codex-bin stays with --codex-trust itself, where the person asked for the approval by name.
  // It names no command: the person's own command already holds their folders, language and mode, and a copy of it with
  // paths would not fit one short line.
  // A Codex that only the project's folders hold is refused before the yes (#2195): the line says why it is not used, as the
  // person may know it is there. It reads the lookup that found no Codex, never a scan of its own.
  const codexMissingText = () => words(isCodexOnlyInProject ? 'codexProjectOnly' : 'codexMissing', {})
  let isCodexMissingSaid = false
  const changedAgents = available.filter(agent => plans[selected.indexOf(agent)].changes.length > 0)
  const hasChanges = changedAgents.length > 0
  const isRepair = hasChanges && changedAgents.every(agent => touched.includes(agent))
  const isPluginInstallNeeded = isPluginNeeded && !isRepair
  // Claude Code is here and its plugin is not, but setup cannot install it itself (no claude program it may start, or another
  // home): the two plugin commands are named, before the question and after the yes, so "connects through its plugin" is not
  // read as done (#2561). A bare `claude` command in the person's shell sets up their own Claude Code: it is named only when that is
  // the one setup looked at (its own home, or the folder CLAUDE_CONFIG_DIR names), never for another account's --home.
  const isOwnClaude = !!process.env.CLAUDE_CONFIG_DIR || homeAt < 0 || resolve(home) === resolve(homedir())
  const isPluginNamed = isOwnClaude && hasClaude && !isPluginInstalled && !isPluginInstallNeeded && !isRepair
  if (isUpdate) {
    // One plan, then the writes: every file is written only after the yes, or with nothing to ask, so a no, a closed input
    // or no terminal leaves the install as it was (#1314).
    // Where the connector manages Antigravity, setup owns only the sidecar's files, and its plan holds only those (#2146). An
    // Antigravity with only the sidecar's record whose connector is off plans a whole install: the update leaves it alone.
    const isSidecarOnly = agent => agent === 'antigravity' && !existsSync(join(data, 'install-antigravity.json'))
    const own = available.filter(agent => isSidecarOnly(agent) ? plans[selected.indexOf(agent)].managedBy === 'connector' : plans[selected.indexOf(agent)].managedBy !== 'connector')
    const planOf = agent => plans[selected.indexOf(agent)]
    const facts = agent => planOf(agent).update ?? { hooks: [], loaded: [] }
    // A host that trusts the hooks now is asked again only for hook commands that change. One whose trust cannot be read, or
    // is gone, is asked only when this board never approved the hooks; an approval revoked since is never given back.
    // With no Codex program found, the update cannot read or give Codex's approval: it asks for none and says the approval
    // needs the program's path (#1801).
    const missing = own.filter(agent => agent === 'codex' && !updateCodex && facts(agent).trust === 'unknown')
    // Codex's trust is not known before the yes (#2195): with a Codex setup may start, the question lists asking it, and the yes
    // reads the trust before any file changes. Trust that cannot be read then, after this board approved the hooks, writes no
    // approval, and none is claimed gone.
    let waiting = own.filter(agent => agent === 'codex' && updateCodex && facts(agent).trust === 'unknown')
    const decide = () => ({
      approvals: own.filter(agent => waiting.includes(agent) || !missing.includes(agent) && (facts(agent).trust === true ? facts(agent).hooks.length > 0 : facts(agent).trust !== undefined && facts(agent).approved === false)),
      revoked: own.filter(agent => facts(agent).trust === false && facts(agent).approved !== false),
      unread: own.filter(agent => !waiting.includes(agent) && facts(agent).trust === 'unknown' && facts(agent).approved !== false),
    })
    let { approvals, revoked, unread } = decide()
    // A sidecar the connector manages has no install version to compare, so it is never a reason to ask about a new use (#1819).
    const uses = newUses.filter(one => own.some(agent => !isSidecarOnly(agent) && (typeof facts(agent).version !== 'string' || isNewer(one.version, facts(agent).version))))
    const hooks = own.flatMap(agent => facts(agent).hooks.map(hook => ({ agent, ...hook })))
    const files = [...new Set(own.flatMap(agent => facts(agent).loaded))]
    // The release's own files, a hook's command among them, are the release's to change: only a host's approval and a new use
    // are the person's to decide (#2146). The question says only those, in a few lines; the commands, the files and the
    // files the person edited go to a file it names. That file is the one thing written before the yes.
    const asks = [
      // Every approval of Codex asks the one Codex named here, so the question names it (#2195, #2212).
      ...approvals.map(agent => agent === 'codex' && updateCodex ? words('trustPartAt', { host: names[agent], codex: shortPath(updateCodex) }) : words('trustPart', { host: names[agent] })),
      ...(uses.length ? [words('updateUses', { uses: uses.map(one => words(one.use)).join(' ') })] : []),
    ]
    const kept = keptLines(own.map(planOf))
    // The file an update that asked nothing leaves says what was done, in the past tense: a replaced hook command is one
    // short line, never the command itself (#2455).
    const doneDetails = [
      ...hooks.map(hook => words('updateHookDone', { host: names[hook.agent], event: hook.event, version: setupVersion })),
      ...(files.length ? [words('updateLoadedDone', { files: files.map(shortPath).join(', ') })] : []),
      ...keptLines(own.map(planOf), true),
    ]
    const details = [
      ...hooks.map(hook => words('updateHook', { host: names[hook.agent], event: hook.event, before: hook.before.join(' ; ') || '-', after: hook.after.join(' ; ') || '-' })),
      ...(files.length ? [words('updateLoaded', { files: files.map(shortPath).join(', ') })] : []),
      ...uses.map(one => words('updateUse', { use: words(one.use), off: words(one.off) })),
      ...kept,
    ]
    const detailsFile = join(data, 'update-details.txt')
    // Only a file setup wrote there is replaced: one that is no regular file (a link, a folder) or does not start as setup's
    // does is kept, and the details are not saved. The new text goes in beside it, the old file is read again, and only
    // when it is unchanged is the new one renamed over it and read back.
    const saveDetails = key => {
      const text = `${(key === 'updateKept' ? [words('updateDone', { version: setupVersion }), ...doneDetails] : [words('updateAsk', { version: setupVersion }), ...details]).join('\n')}\n`
      const temporary = `${detailsFile}.${process.pid}.tmp`
      try {
        const current = () => {
          let stat
          try { stat = lstatSync(detailsFile) } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
          if (!stat.isFile()) throw new Error('NOT_SETUPS')
          const old = readFileSync(detailsFile, 'utf8')
          if (!old.startsWith('Agent Board ')) throw new Error('NOT_SETUPS')
          return old
        }
        const before = current()
        writeFileSync(temporary, text, { flag: 'wx' })
        // Read again just before the rename: a file another writer put there meanwhile is kept.
        if (current() !== before) throw new Error('CHANGED')
        renameSync(temporary, detailsFile)
        if (readFileSync(detailsFile, 'utf8') !== text) throw new Error('NOT_SAVED')
        return words(key, { file: shortPath(detailsFile) })
      } catch {
        try { unlinkSync(temporary) } catch {}
        return words('updateDetailsFailed', { file: shortPath(detailsFile) })
      }
    }
    const skipped = selected.filter((agent, i) => plans[i].conflicts.length)
    const again = setupCommand([...(selector === 'auto' ? [] : ['--agent', selected.join(',')]), '--update'])
    const question = asks.length ? [words('updateAsk', { version: setupVersion }), ...asks.map(line => `- ${line}`), saveDetails('updateDetails')] : []
    const out = []
    const failed = new Set()
    const part = (agent, name, isDone, next) => {
      if (!isDone) failed.add(agent)
      out.push(words(isDone ? 'partDone' : 'partFailed', { part: name, command: next }))
    }
    if (asks.length && !isTerminal) {
      // No terminal to answer in: print the question and the command that asks it, and write nothing. The board's page
      // confirm (#1315) reads this JSON.
      process.exitCode = 3
      const json = { mode: 'update', version: setupVersion, targets: selected, applied: false, question: { hooks, files, uses: uses.map(one => ({ id: one.id, version: one.version, use: words(one.use), off: words(one.off) })), trust: approvals, text: question, command: again }, revoked, unread, plans }
      process.stdout.write(`${isJson ? JSON.stringify(json, null, 2) : [...question, words('updateLater', { command: again })].join('\n')}\n`)
      return
    }
    if (asks.length) {
      process.stdout.write(`${question.join('\n')}\n`)
      // Only a typed yes counts: Enter, a no, a closed input or Ctrl-C leaves every file as it was.
      const isYes = askYes('updateQuestion', false)
      process.stdout.write('\n')
      if (!isYes) {
        // Direct `setup --update` keeps exit code 1 on a decline; the launcher passes `--from-launcher` so it knows
        // setup already printed `updateLater` and skips the duplicate older-script notice (#1802).
        process.exitCode = isFromLauncher ? 4 : 1
        process.stdout.write(`${words('updateLater', { command: again })}\n`)
        return
      }
    }
    // The yes asks Codex first, through the one Codex the question named, before any file changes (#2195).
    for (const agent of waiting) plans[selected.indexOf(agent)] = run(agent, false, ['--read-trust', ...(flag('--codex-bin') ? [] : ['--codex-bin', updateCodex])])
    waiting = []
    ;({ approvals, revoked, unread } = decide())
    const changed = own.filter(agent => planOf(agent).changes.length)
    const written = [], wrote = new Set()
    // Who uses which file, before anything is written: what the plan of each AI changes, and what its install record names (#2363).
    const users = [...changed.map(agent => ({ agent, files: planOf(agent).changes.map(change => change.file) })), ...(changed.length ? setupRecords(planOf(changed[0]).data) : [])]
    for (const agent of changed) {
      let isDone = false
      try {
        const applied = run(agent, true, facts(agent).trust === true ? ['--hooks-approved'] : [])
        isDone = applied.applied === true && !applied.conflicts.length
        // By what the apply wrote, not by the preview: the person can edit a file, or another setup can finish, while the question waits.
        if (isDone && applied.changes.length) {
          written.push(agent)
          for (const change of applied.changes) wrote.add(change.file)
        }
      } catch {}
      if (!isDone) part(agent, words('filesPart', { host: names[agent] }), false, setupCommand(['--agent', agent, '--update']))
    }
    for (const agent of approvals) {
      const extra = [`--${agent}-trust`, ...(agent === 'codex' && updateCodex ? ['--codex-bin', updateCodex] : []), '--apply', '--json']
      const retry = boardStep(planOf(agent), agent, extra.filter(word => word !== '--json'), agent === 'codex' ? updateCodex || { placeholder: words('codexPath') } : undefined)
      // Trust follows only the files it is for: a failed file update leaves the trust step failed too.
      const result = retry.isRunnable && !failed.has(agent) ? boardRun(planOf(agent), agent, extra) : undefined
      part(agent, words('trustPart', { host: names[agent] }), result !== undefined && !result.error && result.status === 0, retry.text)
    }
    const revokedLines = [
      ...[...revoked, ...unread.filter(agent => !missing.includes(agent))].map(agent => words(unread.includes(agent) ? 'updateTrustUnread' : 'updateRevoked', { host: names[agent], command: boardStep(planOf(agent), agent, [`--${agent}-trust`], agent === 'codex' ? updateCodex || { placeholder: words('codexPath') } : undefined).text })),
      ...missing.map(() => codexMissingText()),
    ]
    // A trust step that ran wrote too, so only an update that wrote nothing says it is up to date.
    // One line naming the AIs whose files this update wrote, and none when it wrote none (#2317): the update still asks nothing.
    // It stands beside a part that failed too (#2368), and an AI that uses a shared file this update wrote counts as well (#2363),
    // unless its own line below says it failed or was skipped.
    const changedNames = [...new Set([...written, ...users.filter(one => one.files.some(file => wrote.has(file))).map(one => one.agent)])].filter(agent => written.includes(agent) || !failed.has(agent) && !skipped.includes(agent)).map(agent => names[agent])
    const changedList = changedNames.length > 1 ? changedNames.slice(0, -1).join(message(', ', '、', '、')) + message(' and ', ' 和 ', ' 和 ') + changedNames.at(-1) : changedNames.join('')
    const lines = [...(failed.size || !own.length ? [] : [words(changed.length || approvals.length ? 'updated' : 'updateCurrent', { version: setupVersion })]), ...(changedNames.length ? [words('updatedFiles', { agents: changedList })] : []), ...out, ...revokedLines, ...(asks.length || !kept.length || failed.size ? [] : [saveDetails('updateKept')]), ...skipped.map(agent => agentLines[selected.indexOf(agent)])]
    if (skipped.length) lines.push(words('retry', { command: setupCommand(['--agent', skipped.join(','), '--update']) }))
    // Only an Antigravity left alone above: there is nothing of setup's here to update.
    if (!own.length && !skipped.length) lines.push(words('updateNone', { command: setupCommand([]) }))
    if (failed.size || skipped.length) process.exitCode = 1
    process.stdout.write(`${isJson ? JSON.stringify({ mode: 'update', version: setupVersion, targets: selected, applied: own.length > 0 && !failed.size, failed: [...failed], revoked, unread, plans }, null, 2) : lines.join('\n')}\n`)
    return
  }
  // A remove in a terminal (#2146): what goes in a line or two, one question that defaults to no, and two lines after. A yes stops
  // the board this data folder runs, when the removal takes its script, so no page stays on a dead address; then the removal runs
  // as `--remove --apply --json` would. --verbose shows each file first. Without a terminal, the preview and its command stay.
  if (isRemove && isTerminal && !apply && available.some(agent => plans[selected.indexOf(agent)].changes.length)) {
    const list = agents => agents.map(agent => names[agent]).join(message(', ', '、', '、'))
    const going = available.filter(agent => plans[selected.indexOf(agent)].changes.length)
    const first = plans[selected.indexOf(going[0])]
    const progress = shortPath(first.progress ?? join(first.data, 'progress.md'))
    const skippedAgents = selected.filter((agent, i) => plans[i].conflicts.length)
    const skippedLines = skippedAgents.map(agent => agentLines[selected.indexOf(agent)].split('\n')[0])
    process.stdout.write(`${[...(isVerbose ? lines : skippedLines), words('removeWill', { agents: list(going) }), words('removeKeeps', { progress })].join('\n')}\n`)
    const isYes = askYes('removeAsk', false)
    process.stdout.write('\n')
    if (!isYes) return
    // Planned again after the answer, for the agents the question named only, narrowed as the apply narrows: a file the
    // person edited meanwhile keeps its agent, and the board script that agent, or one another setup added while the
    // question waited, still uses keeps the board running.
    removing = going
    const now = going.map(agent => run(agent, false))
    let left = going.filter((agent, i) => !now[i].conflicts.length)
    while (left.length < removing.length) {
      removing = left
      for (const [i, agent] of going.entries()) if (removing.includes(agent)) now[i] = run(agent, false)
      left = going.filter((agent, i) => !now[i].conflicts.length)
    }
    const isBoardGoing = now.filter(plan => !plan.conflicts.length).flatMap(plan => plan.changes).some(change => change.action === 'remove' && change.file.endsWith('agent-board.mjs'))
    const launcher = command ? command.replace(/\s+(?:setup|remove)\s*$/, '') : 'npx @wenyuchiou/agent-board'
    // The board is the one the install recorded, not one CLAUDE_PROGRESS_FILE names, both for the stop and for the lock
    // files named at the end (#2311). Read before the removal, which takes the record.
    let recorded
    try { recorded = JSON.parse(readFileSync(join(first.data, `install-${going[0]}.json`), 'utf8'))?.progress } catch {}
    const boardProgress = typeof recorded === 'string' && recorded !== '' ? recorded : first.progress ?? join(first.data, 'progress.md')
    if (isBoardGoing) {
      // Stopped by setup's own request, never by a file from the data folder (#2146): one that another account could have
      // written then sends at most an empty request to a port on this computer. A record that cannot say which board runs
      // counts as not stopped.
      const closing = startOwn(fileURLToPath(new URL('./setup-stop.mjs', import.meta.url)), [boardProgress], { encoding: 'utf8', windowsHide: true })
      let board
      try { board = JSON.parse(closing.stdout).board } catch {}
      // A board left running keeps its script, so the stop command named here can still run it.
      if (closing.error || (board !== 'none' && board !== 'stopped')) {
        process.exitCode = 1
        process.stdout.write(`${words('removeStopFailed', { command: stopCommand(launcher, first.data, boardProgress, quote) })}\n`)
        return
      }
    }
    // Only the agents the question named: main took --agent out of the arguments, and an agent another setup added while
    // the question waited was not part of the yes.
    const removal = startOwn(fileURLToPath(import.meta.url), [...common, '--agent', going.join(','), '--apply', '--json'], { encoding: 'utf8', windowsHide: true })
    let outcome = null
    try { outcome = JSON.parse(removal.stdout) } catch {}
    // A removal whose every agent gained an edited file exits 1 with its plans: those name the files, like any skip.
    if (removal.error || !Array.isArray(outcome?.plans) || !Array.isArray(outcome?.targets)) {
      process.exitCode = 1
      let said = ''
      try { said = JSON.parse((removal.stderr ?? '').trim().split(/\r?\n/).pop())?.error?.message ?? '' } catch {}
      process.stdout.write(`${typeof said === 'string' && said ? said : unknownFailed}\n`)
      return
    }
    const removed = outcome.targets.filter((agent, i) => !outcome.plans[i].conflicts.length && outcome.plans[i].changes.length)
    const kept = outcome.targets.filter((agent, i) => outcome.plans[i].conflicts.length)
    if (kept.length || removal.status !== 0) process.exitCode = 1
    const asides = doctorAsides(boardProgress)
    process.stdout.write(`${[
      // Something removed and asides to name: one line says both, so the closing text stays within two lines (#2359).
      ...(removed.length ? [asides.length ? words('removeDoneAsides', { agents: list(removed), progress, files: asides.map(shortPath).join(', ') }) : words('removeDone', { agents: list(removed), progress })] : []),
      // The sentence the --apply path ends with, in a terminal too (#2311): said only when this removal took the board script.
      ...(outcome.plans.filter(plan => !plan.conflicts.length).flatMap(plan => plan.changes).some(change => change.action === 'remove' && !change.folder && basename(change.file) === 'agent-board.mjs') ? [words('directRemoved', { command: launcher })] : []),
      // The lock files doctor moved aside stay, so the folder is not left with files nothing said were there (#2311).
      ...(asides.length && !removed.length ? [words('removeAsides', { files: asides.map(shortPath).join(', ') })] : []),
      ...kept.map(agent => `${names[agent]}: ${words('skipped', { files: outcome.plans[outcome.targets.indexOf(agent)].conflicts.map(shortPath).join(', ') })}`),
      ...(kept.length ? [words('retry', { command: setupCommand(['--remove', '--agent', kept.join(','), '--apply']) })] : []),
    ].join('\n')}\n`)
    return
  }
  if (isAsking) {
    const codex = codexOnPath()
    // Codex's trust is read only from files before the yes (#2195, #2212): the hashes an earlier yes recorded, still in
    // config.toml, for a hooks.json and a Codex program as they were then, and a plan that leaves hooks.json as it is. Then
    // nothing is asked. Anything else is unknown: the yes asks Codex, and approves only what it does not trust.
    const needsApproval = available.filter(agent => ['codex', 'hermes'].includes(agent)).filter(agent => {
      const plan = plans[selected.indexOf(agent)]
      if (isRepair && !changedAgents.includes(agent)) return false
      if (plan.managedBy === 'connector' || isKept(plan, agent)) return false
      return plan.changes.length || agent === 'codex' || !isTrusted(plan, agent)
    })
    // With no Codex program found, setup cannot approve Codex's hooks: it promises no approval and names the command
    // the approval needs, with the program's path left to fill in (#1801).
    const approvals = needsApproval.filter(agent => agent !== 'codex' || codex)
    const codexMissing = needsApproval.includes('codex') && !codex
      ? codexMissingText() : ''
    // Keep file work and explicit host approvals separate: current files can still need trust.
    const will = [
      ...(sharedChanges.length ? [sharedLine] : []),
      ...agentLines.filter((line, i) => !plans[i].conflicts.length && changesFor(plans[i], false).length).map(line => line.split('\n')[0]),
      ...approvals.map(agent => agent === 'codex' ? words('trustPartAt', { host: names[agent], codex }) : words('trustPart', { host: names[agent] })),
      ...(isPluginInstallNeeded ? [words('installPlugin')] : []),
    ]
    // A part that failed keeps its line and command; the parts that succeeded are named together on one line after (#2146).
    const done = []
    const report = (part, isDone, next, name) => {
      if (!isDone) process.stdout.write(`${words('partFailed', { part, command: next })}\n`)
      else if (name) done.push(name)
    }
    // The Antigravity sidecar is never asked about (#2146): only --antigravity-sidecar writes it, as part of the plan above.
    // With nothing to do there is nothing to ask; the plain preview below says so.
    let hasConsent = false
    if (will.length) {
      // One line per AI and per approval (#2146): the files sit behind --verbose, and the edited file a skipped AI holds is on
      // its own line already.
      const brief = isVerbose ? lines : lines.flatMap(line => line.split('\n')).filter(line => !line.startsWith('  '))
      const asks = [...approvals.map(agent => agent === 'codex' ? words('trustPartAt', { host: names[agent], codex }) : words('trustPart', { host: names[agent] })), ...(isPluginInstallNeeded ? [words('installPlugin')] : [])]
      process.stdout.write(`${[...brief, ...asks, ...(codexMissing ? [codexMissing] : []), ...(isPluginNamed ? [words('plugin')] : [])].join('\n')}\n`)
      isCodexMissingSaid = codexMissing !== ''
      hasConsent = askYes()
      process.stdout.write('\n')
    }
    if (hasConsent) {
      // A folder or a link to nothing is not a file a way can rest on; a link to a file is (#1698).
      const isFile = file => { try { return statSync(file).isFile() } catch { return false } }
      const completed = []
      // What each apply did. The files can change while setup waits for the answer, and the apply plans again (#1698).
      const appliedPlans = {}
      // Every apply runs before any agent is called done: a later agent's apply can write back the board script an
      // earlier agent with nothing to apply shares (#1698).
      for (const [i, agent] of selected.entries()) {
        if (plans[i].conflicts.length || !plans[i].changes.length) continue
        try {
          const applied = run(agent, true)
          if (applied.applied === true && !applied.conflicts.length) appliedPlans[agent] = applied
        } catch {}
      }
      for (const [i, agent] of selected.entries()) {
        const plan = plans[i]
        // A skipped agent's preview line already names its files and the command to apply it.
        if (plan.conflicts.length) continue
        // A repair reports only the agents it repairs; any other run reports every agent, as #1698 needs.
        if (isRepair && !changedAgents.includes(agent) && !approvals.includes(agent)) continue
        // With nothing to apply, an agent setup writes for is done only while the board script every way runs is there
        // after the applies; else the line says to run setup for it again, which writes the script back. An agent the
        // connector manages has no file of setup's to look at (#1698).
        const isDone = plan.changes.length ? appliedPlans[agent] !== undefined : plan.managedBy === 'connector' || isFile(join(plan.data, 'agent-board.mjs'))
        if (isDone) completed.push(agent)
        else process.exitCode = 1
        report(words('filesPart', { host: names[agent] }), isDone, setupCommand(['--agent', agent, '--apply']), names[agent])
      }
      for (const agent of approvals) {
        const extra = [`--${agent}-trust`, ...(agent === 'codex' && codex ? ['--codex-bin', codex] : []), '--apply', '--json']
        const retry = boardStep(plans[selected.indexOf(agent)], agent, extra.filter(word => word !== '--json'), agent === 'codex' ? codex || { placeholder: words('codexPath') } : undefined)
        const next = retry.text
        // A failed file apply cannot proceed to trust; keep that promised part visible as failed.
        if (!completed.includes(agent) || !retry.isRunnable) {
          report(words('trustPart', { host: names[agent] }), false, next)
          continue
        }
        // The host says what the approval did (#1806): written, nothing left to write because it already trusts the
        // hooks as they are after the applies, or no answer.
        const result = boardRun(plans[selected.indexOf(agent)], agent, extra)
        let outcome = {}
        try { outcome = !result.error && result.status === 0 ? JSON.parse(result.stdout) : {} } catch {}
        // Codex keeping its trust is a success like any other, so it has no line of its own (#2146).
        if (!(!result.error && result.status === 0 && agent === 'codex' && outcome.applied === false && outcome.changes === 0)) report(words('trustPart', { host: names[agent] }), !result.error && result.status === 0, next)
      }
      // The version line a first setup could not show before the yes (#2038).
      // A preview that already named it is not repeated.
      if (codex && completed.includes('codex') && plans[selected.indexOf('codex')].codexLeast === undefined) {
        const said = versionReadBack(appliedPlans.codex ?? plans[selected.indexOf('codex')], codex, true)
        if (said) process.stdout.write(`${names.codex}: ${said}\n`)
      }
      let hasInstalledPlugin = hasPlugin(claudeDirectory)
      let isPluginReady = !!claude && hasInstalledPlugin && !isPluginDisabled(claudeDirectory)
      if (isPluginInstallNeeded) {
        let known = null
        try { known = JSON.parse(readFileSync(join(claudeDirectory, 'plugins', 'known_marketplaces.json'), 'utf8').replace(/^\uFEFF/, '')) } catch {}
        // A marketplace Claude Code already knows would make "marketplace add" fail; only the install is left.
        const isKnown = known !== null && typeof known === 'object' && Object.hasOwn(known, 'agent-board')
        for (const [part, argv] of [
          ...(isKnown ? [] : [['marketplacePart', ['plugin', 'marketplace', 'add', 'WenyuChiou/agent-board']]]),
          ['pluginPart', ['plugin', 'install', 'agent-board@agent-board']],
        ]) {
          // A plugin install fetches from GitHub, so a stuck one ends after three minutes and counts as failed.
          const result = startProgramSync(claude, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, tools: ['git'] })
          // An install counts once Claude Code lists the plugin, not on its exit status alone.
          const isDone = !result.error && result.status === 0 && (part !== 'pluginPart' || hasPlugin(claudeDirectory))
          report(words(part), isDone, ['claude', ...argv].join(' '), part === 'pluginPart' ? words('pluginPart') : undefined)
          if (part === 'pluginPart') {
            hasInstalledPlugin = isDone
            isPluginReady = isDone && !isPluginDisabled(claudeDirectory)
          }
        }
      }
      // The line before the question already said it (#2310).
      const next = []
      const sessions = []
      // How each agent opens the board (docs/SETUP.md, After setup): /agent-board, $agent-board in Codex, the skill in
      // Hermes Agent, and /board where /agent-board waits with an edited older board script. The plan names the way and
      // the file it rests on; a way is named only while that file is there now. An agent with no way left, and Cursor,
      // which has no command, is named in no "then" line: a terminal command for them waits for #1714 (#1698).
      const ways = new Map()
      for (const agent of completed) {
        const plan = appliedPlans[agent] ?? plans[selected.indexOf(agent)]
        if (plan.managedBy === 'connector') continue
        if (plan.capabilities.lifecycle === 'adapter-pending') next.push(words('skill', { host: names[agent] }))
        else {
          if (['opencode', 'openclaw', 'deepseek'].includes(agent)) next.push(words(agent))
          // Started from Git Bash, cursor-agent hands its PowerShell hook commands to bash and none runs (#1159).
          if (agent === 'cursor' && process.platform === 'win32') next.push(words('cursorWindows'))
          sessions.push(names[agent])
          const opens = plan.opens
          const isThere = opens !== undefined && isFile(opens.file)
          ways.set(names[agent], !isThere ? 'none' : opens.way === '/board' ? 'old' : opens.way === 'skill' && ['codex', 'hermes'].includes(agent) ? agent : 'slash')
        }
      }
      // One retry command for every agent that was skipped, here as in the run without a terminal.
      const skippedAgents = selected.filter((agent, i) => plans[i].conflicts.length)
      if (skippedAgents.length) next.push(words('retry', { command: setupCommand(['--agent', skippedAgents.join(','), '--apply']) }))
      if (!isRepair && hasInstalledPlugin && isPluginDisabled(claudeDirectory)) next.push(enablePluginStep())
      if (isPluginNamed) next.push(words('plugin'))
      if (!isRepair && isPluginReady) {
        sessions.push('Claude Code')
        ways.set('Claude Code', 'slash')
      }
      if (sessions.length) {
        next.push(words(sessions.length === 1 ? 'openOne' : 'open', { agents: sessions.join(message(', ', '、', '、')) }))
        // Agents are named only when they do not all open the board the same way; the ways share one line (#2146).
        const named = way => sessions.filter(one => ways.get(one) === way).join(message(', ', '、', '、'))
        if (sessions.every(one => ways.get(one) === 'slash')) next.push(words(sessions.length === 1 ? 'thenBoardOne' : 'thenBoard'))
        else {
          next.push([
            ...(named('slash') ? [words('thenBoardIn', { agents: named('slash') })] : []),
            ...(named('codex') ? [words('thenBoardCodex')] : []),
            ...(named('hermes') ? [words('thenBoardHermes')] : []),
            ...(named('old') ? [words('thenBoardOld', { agents: named('old') })] : []),
          ].join(message(' ', '', '')))
        }
      }
      // What was set up, on one line, then the next steps with no heading or numbers (#2146).
      const after = [...(done.length ? [words('setUpDone', { parts: done.join(message(', ', '、', '、')) })] : []), ...next.filter(Boolean)]
      if (after.length) process.stdout.write(`${after.join('\n')}\n`)
      return
    }
    // A no: the preview is already on screen, so only the next steps follow.
    if (will.length) lines.length = 0
  }
  if (isRemove) {
    if (!apply && available.some(agent => plans[selected.indexOf(agent)].changes.length)) {
      const agentFlag = selector !== 'auto' ? ['--agent', available.join(',')] : []
      steps.push(words('applyRemove', { command: setupCommand(['--remove', ...agentFlag, '--apply']) }))
    } else if (apply && available.length) {
      const sessionAgents = available.map(agent => names[agent])
      steps.push(words(sessionAgents.length === 1 ? 'restartRemoveOne' : 'restartRemove', { agents: sessionAgents.join(message(', ', '、', '、')) }))
      // A plan skipped for a conflict removed nothing, so its listed removal of the board script does not count (#1291).
      const removedBoard = results.filter(plan => !plan.conflicts.length).flatMap(plan => plan.changes).some(change => change.action === 'remove' && change.file.endsWith('agent-board.mjs'))
      if (removedBoard) {
        const launcherCommand = command ? command.replace(/\s+(?:setup|remove)\s*$/, '') : 'npx @wenyuchiou/agent-board'
        steps.push(words('directRemoved', { command: launcherCommand }))
      }
    }
    // One retry command, still a removal, for every agent that was skipped.
    const skippedAgents = selected.filter((agent, i) => plans[i].conflicts.length)
    if (skippedAgents.length) steps.push(words('retry', { command: setupCommand(['--remove', '--agent', skippedAgents.join(','), '--apply']) }))
  } else {
    if (!apply && hasChanges) steps.push(words('apply', { command: setupCommand(['--agent', changedAgents.join(','), '--apply']) }))
    const sessionAgents = []
    for (const agent of available) {
      const plan = results[selected.indexOf(agent)]
      if (plan.managedBy === 'connector') continue
      const hasAgentChanges = changedAgents.includes(agent)
      if (isRepair && !hasAgentChanges) continue
      // Narrower than detection: this path goes to --codex-bin, which cannot start a .bat or .com.
      const codex = agent === 'codex' ? codexOnPath() : undefined
      // A repeat run of an unchanged install asks Hermes whether the board's hooks are trusted, and leaves out the trust step only
      // on its yes (#808). Codex is asked only after a yes (#2195), so a preview keeps its trust step unless the files show the
      // trust an earlier yes recorded, for hooks this plan leaves as they are (#2212).
      const hasTrustedHooks = isKept(plans[selected.indexOf(agent)], agent) || agent === 'hermes' && (!hasAgentChanges || isRepair) && isTrusted(plan, agent)
      if (!hasAgentChanges && hasTrustedHooks) continue
      if (agent === 'codex' && !codex) {
        if (!hasTrustedHooks && !isCodexMissingSaid) steps.push(codexMissingText())
        continue
      }
      if (agent !== 'codex' && plan.capabilities.lifecycle === 'adapter-pending') {
        steps.push(words('skill', { host: names[agent] }))
        continue
      }
      if (agent === 'codex') {
        const untrusted = trustAfterApply.get(agent)
        if (untrusted !== undefined && untrusted.length === 0) {
          // The upgrade kept the trust the read-back just confirmed: no trust step.
        } else if (untrusted !== undefined && untrusted.length > 0) {
          steps.push(words('codexTrustNeeded', { command: boardStep(plan, agent, ['--codex-trust'], codex).text, events: untrusted.map(event => event[0].toUpperCase() + event.slice(1)).join(', ') }))
        } else if (!hasTrustedHooks) {
          // Without a read-back, fall back to the confirmed-trust check: no trust step when the hooks are already trusted.
          steps.push(words('codex', { command: boardStep(plan, agent, ['--codex-trust'], codex).text }))
        }
      }
      if (agent === 'hermes' && !hasTrustedHooks) {
        steps.push(words('hermes', { command: boardStep(plan, agent, ['--hermes-trust']).text }))
      }
      if (hasAgentChanges) {
        if (['opencode', 'openclaw', 'deepseek'].includes(agent)) {
          steps.push(words(agent, { command: boardCommand, codex: codex ? quote(codex) : '' }))
        }
        if (agent === 'cursor' && process.platform === 'win32') steps.push(words('cursorWindows'))
        sessionAgents.push(names[agent])
      }
    }
    if (!isRepair && isPluginInstalled && !hasDisabledPlugin && hasChanges) sessionAgents.push('Claude Code')
    if (sessionAgents.length) steps.push(words(sessionAgents.length === 1 ? 'startOne' : 'start', { agents: sessionAgents.join(message(', ', '、', '、')) }))
    // One retry command for every agent that was skipped.
    const skippedAgents = selected.filter((agent, i) => plans[i].conflicts.length)
    if (skippedAgents.length) steps.push(words('retry', { command: setupCommand(['--agent', skippedAgents.join(','), '--apply']) }))
    if (!isRepair && hasDisabledPlugin) steps.push(enablePluginStep())
    else if (!isRepair && hasClaude && !isPluginInstalled) steps.push(words('plugin'))
    if (available.length && hasChanges) {
      steps.push(words('board', { command: boardCommand }))
    }
  }
  if (steps.length) lines.push('', words('next'), ...steps.map((step, i) => `${i + 1}. ${step}`))
  process.stdout.write(`${lines.join('\n')}\n`)
}

try { main() } catch (error) {
  process.exitCode = 1
  let failure
  if (error instanceof SetupFailure) {
    const { code, message, ...extra } = error
    failure = { code, message, ...extra }
  } else {
    const code = isCode(error?.code) ? error.code : 'UNKNOWN'
    const reason = typeof error?.message === 'string' && error.message.trim() ? error.message : 'Unknown error'
    failure = code === 'UNKNOWN' ? { code, message: unknownFailed, reason } : { code: 'UNKNOWN', cause: code, message: systemFailed(code) }
  }
  process.stderr.write(`${isJson ? JSON.stringify({ error: failure }) : failure.message}\n`)
}
