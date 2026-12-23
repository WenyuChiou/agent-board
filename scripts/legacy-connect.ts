import { CODEX_RECORD_LIMIT, reporterPs1, reporterSh, agentHooks, codexWorkerCommands, setupOwnership, setupBoardUpdate, setupRecordUpdate, boardLangOf, boardScriptFor, connectDataRoots, connectPath, COLLISION, DELETE, generatedFile, hasAntigravityHook, hasInstallerAntigravityHook, hasOurHook, HOOK_WORKER, isInstallerSkill, isNodeSupported, isReleased, isReleasedBoard, NODE_MIN, OPENCLAW_MIN, openclawSavedBy, openclawTooOld, setupAgents, setupLines, setupProblemText, SETUP_HOOK_WORKER, setupRecordHome, setupUpdateCommand, setupWorkerPaths, worseHook } from '../hooks/connect-pure'
import type { AgentSetup, ConnectContext, HookState, SetupNotice, SetupProblem, SetupState } from '../hooks/connect-pure'
import { langOf, STRINGS } from '../hooks/strings'
import type { ConnectTransaction, LegacyConnectRequest } from './connect-transaction'
import { codexApproval } from './codex-approval'
import type { CodexCheck, CodexFound } from './codex-approval'
import { codexFallbackCommand, managedFallback } from '../hooks/codex-fallback'
import { hermesHome as defaultHermesHome } from '../hooks/hermes-home'
import { sha256 } from '../hooks/sha256'
import { hookWorker } from '../hooks/hook-safety'
import { encodedCommandText, localAgents } from '../hooks/local-agents'
import { boardPromptHelper, boardRequestWords, deliveryRequestWords } from '../hooks/board-commands'

const stringsIn = (value: unknown, into = new Set<string>()): Set<string> => {
  if (typeof value === 'string') into.add(value)
  else if (Array.isArray(value)) for (const one of value) stringsIn(one, into)
  else if (value !== null && typeof value === 'object') for (const one of Object.values(value)) stringsIn(one, into)
  return into
}
// Which of these commands a hooks file still holds; null when the file does not read as JSON, so nothing is known of it.
const stillHeld = (text: string | null, commands: readonly string[]): string[] | null => {
  if (text === null) return null
  try { const held = stringsIn(JSON.parse(text)); return commands.filter(one => held.has(one)) } catch { return null }
}

const skillFolder = (file: string): string | null => /[\\/]SKILL\.md$/.test(file) ? file.replace(/[\\/][^\\/]*$/, '') : null

export const connectLegacy = (transaction: ConnectTransaction, request: LegacyConnectRequest, bundle: string, isWin: boolean, observation: CodexCheck | undefined, found: CodexFound, nodePath?: string, antigravityNode?: string): { text: string; lines: string[]; done: string[]; problems: SetupProblem[] } => {
  const mode = request.mode
  const remove = mode === 'remove'
  const isAuto = mode === 'auto'
  const s = STRINGS[request.lang]
  const readLocal = (file: string): string => transaction.read(file)
  const readMaybe = (file: string): string | null => transaction.maybe(file)
  const path = request.progress
  const home = request.home
  const existsSync = (file: string): boolean => transaction.exists(file)
  const sep = isWin ? '\\' : '/'
  const codexHome = request.dirs?.codex ?? [home, '.codex'].join(sep)
  const codexSource = [codexHome, 'hooks.json'].join(sep)
  // The connect record's key for a hooks.json (#1838): the Codex home's real path, written as connectPath does, so a link
  // to the home, or another capitalisation of it on Windows, reaches the entry the home already has.
  const codexKey = (file: string): string => {
    const cut = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
    return connectPath(transaction.real(file.slice(0, cut)) + sep + file.slice(cut + 1), isWin)
  }
  const sourceKey = codexKey(codexSource)
  // Every entry that names this hooks.json under any spelling (a record from an older build holds the literal path). A
  // lookup reads them all; a save writes the one normal key and deletes the rest.
  const aliasKeys = (): string[] => Object.keys(transaction.state.codexCommands ?? {}).filter(key => connectPath(key, isWin) === sourceKey)
  const recordedCommands = (): string[] | undefined => {
    const keys = aliasKeys()
    return keys.length === 0 ? undefined : [...new Set(keys.flatMap(key => transaction.state.codexCommands![key]!))]
  }
  const setRecord = (commands: string[] | null): void => {
    for (const key of aliasKeys()) delete transaction.state.codexCommands![key]
    if (commands !== null) (transaction.state.codexCommands ??= {})[sourceKey] = commands
  }
  // A missing hooks.json has no hash, so the 0.23 upgrade path cannot remember an empty one.
  const codexBefore = existsSync(codexSource) ? readMaybe(codexSource) : null
  const beforeHash = codexBefore === null ? null : sha256(codexBefore)
  const codexConfig = [codexHome, 'config.toml'].join(sep)
  // Read through the transaction, because the plugin's tests load this file and allow it no
  // node: imports. Null when there is no config.toml, undefined when it cannot be read.
  const configHashViaTransaction = (): string | null | undefined => {
    if (!existsSync(codexConfig)) return null
    try { return sha256(readLocal(codexConfig)) } catch { return undefined }
  }
  const grokHome = request.dirs?.grok ?? [home, '.grok'].join(sep)
  const hermesHome = request.dirs?.hermes ?? defaultHermesHome(home, sep, process.env, isWin ? 'win32' : 'posix')
  const openclawHome = request.dirs?.openclaw ?? [home, '.openclaw'].join(sep)
  const opencodeHome = request.dirs?.opencode ?? [home, '.config', 'opencode'].join(sep)
  const folder = path.replace(/[\\/][^\\/]*$/, '')
  const script = folder + sep + 'progress-report.' + (isWin ? 'ps1' : 'sh')
  const board = folder + sep + 'agent-board.mjs'
  const reporter = isWin ? reporterPs1() : reporterSh(folder + sep + 'progress-inbox')
  const fileLang = transaction.state.boardLang ?? langOf(boardLangOf(readMaybe(board) ?? '')) ?? request.lang
  const boardCode = boardScriptFor(path, fileLang, bundle)
  const inboxPath = (_: string): string => folder + sep + 'progress-inbox'
  const boardScript = (path: string, lang: string): string => boardScriptFor(path, lang, bundle)
  const done: string[] = []
  let hasMovedData = false
  // What needs the person, each under a key of its own (its kind and path), so a session start
  // tells of it once, whatever the language.
  const problems: SetupProblem[] = []
  const warn = (key: string, notice: SetupNotice): void => {
    if (!problems.some(one => one.key === key)) problems.push({ key, ...notice })
  }
  // How the hook of each agent found here came out, and which board files are in place.
  const hookStates = new Map<string, Omit<AgentSetup, 'board'>>()
  const boardFiles: Partial<Record<string, 'ok' | 'failed'>> = {}
  const mark = (hook: { agent: string; label: string }, state: HookState): void => {
    if (remove) return
    if (hook.label === '') {
      if (boardFiles[hook.agent] !== 'failed') boardFiles[hook.agent] = state === 'configured' ? 'ok' : 'failed'
      return
    }
    const was = hookStates.get(hook.label)
    hookStates.set(hook.label, { agent: hook.agent, label: hook.label, hook: was?.hook === undefined || was.hook === null ? state : worseHook(was.hook, state) })
  }
  const failedLabels = new Set<string>()
  // Whether this run left Hermes' config (not its skill) as it should be: with this folder's hooks,
  // or none on removal.
  let hasHermesLanded = false
  let canRemoveBoard = true
  const previousOutput = (file: string): string | undefined => transaction.previous(file)
  const removeFile = (file: string): void => transaction.change(file, null)
  const writeFile = (file: string, content: string, generated = false): void => transaction.change(file, content, generated)
  const preserve = (file: string): void => warn(`preserved:${file}`, { message: 'connectPreserved', args: [file] })
  const sharedFile = (file: string, content: string, legacy: readonly string[] | ((text: string) => boolean) = [], failed: 'connectBoardFailed' | 'connectReporterFailed' = 'connectBoardFailed'): boolean => {
    let isReading = true
    try {
      const exists = existsSync(file)
      const before = readLocal(file)
      isReading = false
      const after = generatedFile(content, legacy)(before, remove, previousOutput(file))
      if ((exists && before === '') || after === COLLISION) {
        preserve(file)
        return false
      }
      if (after === DELETE) removeFile(file)
      else if (typeof after === 'string') {
        if (after !== before) writeFile(file, after, true)
        else transaction.own(file, after)
      }
      return true
    } catch (error) {
      if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
      if (isReading) warn(`unreadable:${file}`, { message: 'connectBoardReadFailed', args: [file] })
      else if (remove) warn(`removeFailed:${file}`, { message: 'connectRemoveFailed', args: [file] })
      else warn(`writeFailed:${file}`, { message: failed, args: [file] })
      return false
    }
  }
  // A foreign script must never become the command installed in another agent's hook.
  // The reporter is retained on removal for queued/in-flight hooks; only owned board
  // scripts with no remaining command files are removed below.
  // A file a release wrote before the plugin kept a record of its output is ours too, by its
  // exact bytes (hooks/released.ts), so an upgrade from any of them goes through silently.
  const hasReporter = remove || (sharedFile(script, reporter, text => isReleased(isWin ? 'reporterPs1' : 'reporterSh', text, { inbox: inboxPath(path) }), 'connectReporterFailed'))
  // This bundle in another language is ours too, as is any released one. Ownership still
  // compares the whole file: an edited bundle, old or new, is preserved.
  const knownBoards = (text: string): boolean => Object.values(STRINGS).some(words => text === boardScript(path, words.lang)) || isReleasedBoard(text, path)
  const hasBoard = remove || (sharedFile(board, boardCode, knownBoards))
  // Antigravity's, Hermes' and Codex's commands run the board through this worker, which queues a late event under
  // the data folder the board's Codex reports already use (#285). Written once, when needed.
  const worker = folder + sep + HOOK_WORKER
  const promptHelper = boardPromptHelper(boardRequestWords(Object.values(STRINGS)), deliveryRequestWords(Object.values(STRINGS)))
  const workerCode = hookWorker(home, board, promptHelper, [home, '.agent-board'].join(sep))
  let workerState: boolean | undefined
  const hasWorker = (): boolean => (workerState ??= hasBoard && sharedFile(worker, workerCode))
  const savedBy = remove ? null : openclawSavedBy(readMaybe([openclawHome, 'openclaw.json'].join(sep)) ?? '')
  // A config no OpenClaw has saved yet (installed, never run) says nothing of its version,
  // so OpenClaw is asked, as it is when the config names one too old.
  const hasOpenclaw = !remove && (existsSync(openclawHome))
  const openclawOld =
    !hasOpenclaw || (savedBy !== null && openclawTooOld(savedBy) === null) ? null : openclawTooOld(request.openclawVersion ?? savedBy ?? '')
  // Agents with a hook file that could not be written. OpenClaw's config entry loads its
  // plugin file, so when the plugin file fails, the entry is not written either.
  const failed = new Set<string>()
  // A skill is a folder of ours; an agent may complain of one left without its SKILL.md. Only
  // an empty folder goes, so anything the person added stays. One that stays empty is named, the
  // board script still goes (nothing runs it), and the next remove looks at the folder again.
  const tidyFolder = (folder: string | null, label: string): void => {
    if (folder === null || (transaction.tidy(folder))) return
    warn(`removeFailed:${folder}`, { message: 'connectRemoveFailed', args: [folder] })
    failedLabels.add(label)
  }
  // Only Hermes reads the old folder, to tell its hooks from a person's: the folder its config names.
  const hermesFolder = transaction.state.hermesProgress ?? transaction.state.connectedProgress
  // Codex's worker commands are ours by this connector's record of what it wrote, not by their text (#1838). The record
  // holds every Codex home's commands, so a connect reads only the entry of the hooks.json it works on and never edits another's.
  const hookContext: ConnectContext = { home, sep, isWindows: isWin, script, inbox: inboxPath(path), codexHome, grokHome, hermesHome, openclawHome, opencodeHome, board, node: nodePath, antigravityNode, progress: path, previousProgress: hermesFolder, codexCommands: recordedCommands(), s: STRINGS[fileLang] }
  // Recorded before the hooks.json is written, so a connect stopped half way still knows which worker commands are its own,
  // and again after it (#2118), each save through this one limit step. Nothing still installed is ever dropped to make room
  // (#1838): this file's entry keeps only the commands it still holds (a failed connect's are gone with the next run), and a
  // new file's entry first clears the ones whose file is known to be gone, never one that cannot be read (#2119), or that
  // hold none of theirs. When the record is still full, false: Codex is left out instead of losing track of a worker.
  const saveRecord = (commands: string[]): boolean => {
    const map = transaction.state.codexCommands ?? {}
    if (recordedCommands() === undefined) {
      for (const [key, list] of Object.entries(map)) if (transaction.gone(key) || stillHeld(readMaybe(key), list)?.length === 0) delete map[key]
      if (Object.keys(map).length >= CODEX_RECORD_LIMIT) return false
    }
    if (commands.length > CODEX_RECORD_LIMIT) return false
    setRecord(commands)
    return true
  }
  // Every recorded command the text still holds, on any event (a person may copy one under another, #2120), with today's.
  const keptWith = (text: string | null, earlier: string[] | undefined): string[] => [...new Set([...(stillHeld(text, earlier ?? []) ?? earlier ?? []), ...codexWorkerCommands(hookContext)])]
  const recordCodex = (text: string): boolean => saveRecord(keptWith(text, recordedCommands()))
  // Whether a hooks file names the worker's file, in its text, in a decoded -EncodedCommand payload, or in the parsed
  // JSON's strings: valid JSON can spell the name with escapes (progress-hook\u002emjs, #2120).
  const namesWorker = (text: string): boolean => {
    let parsed: string[] = []
    try { parsed = [...stringsIn(JSON.parse(text))] } catch {}
    const texts = [text, ...parsed].flatMap(one => [one, ...[...one.matchAll(/-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})/g)].flatMap(match => { try { return [encodedCommandText(match[1]!)] } catch { return [] } })])
    return texts.some(one => (isWin ? one.toLowerCase() : one).includes(HOOK_WORKER))
  }
  // The hooks files wired while the record was full (#2118): one goes once it is known to be gone or reads without the
  // worker's name; a file that cannot be read stays.
  const unrecorded = (): string[] => (transaction.state.codexUnrecorded ?? []).filter(file => {
    if (transaction.gone(file)) return false
    const text = readMaybe(file)
    return text === null || namesWorker(text)
  })
  const setUnrecorded = (files: string[]): void => {
    if (files.length === 0) delete transaction.state.codexUnrecorded
    else transaction.state.codexUnrecorded = files
  }
  const hooks = agentHooks(hookContext)
  let hasCodexLanded = false
  const { managed: setupManaged, skillOnly: setupSkillOnly, held: setupHeld, boards: setupBoards, unreadable: setupUnreadable } = setupOwnership(hooks, home, sep, existsSync, readMaybe)
  // Setup's skill and hooks run setup's own board script, not this one (#2432), so after the plugin updates they would start
  // an older board on a page of its own. A copy a release wrote as it is takes this build, in the form setup writes it, and is
  // never recorded as ours: a remove leaves it to setup. One the person edited, or a newer one, stays and is named.
  // Setup's removal takes only the bytes its record names, so each of setup's records that names the bytes read here takes
  // the new bytes first; a run stopped between the two finds those records already moved and writes the script. When a
  // write fails, the records already moved get their own bytes back, so setup's removal still takes the old script.
  // A setup record that cannot be read may be the only one naming setup's script, which then stays on its older build.
  if (!remove) for (const file of setupUnreadable) warn(`unreadable:${file}`, { message: 'connectBoardReadFailed', args: [file] })
  // Setup's hook worker beside that script (#2488): setup's hooks run the script through it, and only a worker of this build
  // takes a message's acceptance after its own write to the agent (#1886). Beside this build's script an older one leaves the
  // acceptance to the script, so the board can read Delivered for a message the agent never got. Once the script runs this
  // build, the worker takes this build's text too, as setup writes it for this home and script, when a record of setup's
  // names its bytes and its text names this home and this script, in the worker's own spelling of each (Windows paths
  // ignore letter case). Any other worker stays and is named, with the command that updates setup's files in that folder
  // for the home setup ran for: the worker's spelling of it when setup's records name files under that spelling (setup run
  // with --home as a link to the home), else this home. One that is this build's text for this script and for the home
  // setup's records show, as setup's update writes it, stays unnamed, and so does one beside a script that is not on this
  // build, as the script is named. The
  // worker is written first, then every record of setup's that names it takes its new hash, so setup's removal still takes
  // it. A connect stopped or failed in between leaves the worker on this build, and the next connect finds it already
  // written and moves the records left.
  const updateSetupWorker = (script: string): void => {
    const folder = script.slice(0, script.lastIndexOf(sep))
    const worker = [folder, SETUP_HOOK_WORKER].join(sep)
    let current = worker
    let before: string, after: string, setupHome: string, isSetups: boolean, isOwn: boolean, records: { record: string; names: boolean; update: string | null | undefined }[]
    try {
      const text = readMaybe(script)
      if (text === null || setupBoardUpdate(text, folder, bundle, isWin) !== text || !existsSync(worker)) return
      before = readLocal(worker)
      const named = setupWorkerPaths(before)
      isSetups = named !== null && connectPath(named.home, isWin) === connectPath(home, isWin) && connectPath(named.script, isWin) === connectPath(script, isWin)
      const own = named === null ? null : hookWorker(named.home, named.script, promptHelper)
      after = isSetups && own !== null ? own : hookWorker(home, script, promptHelper)
      const texts: string[] = []
      records = localAgents.map(agent => [folder, `install-${agent}.json`].join(sep)).filter(record => existsSync(record)).map(record => {
        current = record
        const saved = transaction.readStrict(record)
        texts.push(saved)
        return { record, names: typeof setupRecordUpdate(saved, worker, sha256(before), sha256(after), isWin) === 'string', update: setupRecordUpdate(saved, worker, null, sha256(after), isWin) }
      })
      const recorded = setupRecordHome(texts, folder, named === null ? [home] : [named.home, home], isWin)
      setupHome = recorded ?? home
      isOwn = named !== null && before === own && recorded !== null && connectPath(recorded, isWin) === connectPath(named.home, isWin) && connectPath(named.script, isWin) === connectPath(script, isWin)
    } catch (error) {
      if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
      warn(`unreadable:${current}`, { message: 'connectBoardReadFailed', args: [current] })
      return
    }
    if (before !== after) {
      if (!isSetups || !records.some(one => one.names) || records.some(one => one.update === null)) {
        if (isOwn) return
        warn(`setupWorkerKept:${worker}`, { message: 'connectSetupWorkerKept', args: [worker, setupUpdateCommand(folder, home, sep, setupHome)] })
        return
      }
      try { writeFile(worker, after) } catch (error) {
        if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
        warn(`writeFailed:${worker}`, { message: 'connectBoardFailed', args: [worker] })
        // A write that landed before the error (saving the connect state after it failed) still moves the records.
        if (readMaybe(worker) !== after) return
      }
    }
    for (const { record, update } of records) {
      if (typeof update !== 'string') continue
      try { writeFile(record, update) } catch (error) {
        if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
        warn(`writeFailed:${record}`, { message: 'connectBoardFailed', args: [record] })
      }
    }
  }
  // The plugin's own board can be setup's script: with the progress file in setup's data folder both are one file (#2538).
  // It takes the same update; the plugin never records it as its own, since a write here is not a generated one.
  if (!remove) for (const file of setupBoards) {
    if (!existsSync(file)) continue
    let isReading = true
    let current = file
    const moved: [string, string][] = []
    // The record being written: one whose rename landed before the error (the connect state failed to save right after)
    // already names the new bytes, so it is moved too and gets its own bytes back with the others (#2538).
    let writing: readonly [string, string, string] | null = null
    let landing: string | null = null
    try {
      const before = readLocal(file)
      const folder = file.slice(0, file.lastIndexOf(sep))
      const after = setupBoardUpdate(before, folder, bundle, isWin)
      const records = after === null || after === before ? [] : localAgents.map(agent => [folder, `install-${agent}.json`].join(sep)).filter(record => existsSync(record)).map(record => {
        current = record
        // Read as bytes that must be valid UTF-8: a byte that is not would come back as U+FFFD and be written into the record (#2554).
        const text = transaction.readStrict(record)
        return [record, text, setupRecordUpdate(text, file, sha256(before), sha256(after), isWin)] as const
      })
      isReading = false
      if (after === null || records.some(([, , update]) => update === null)) warn(`setupBoardKept:${file}`, { message: 'connectSetupBoardKept', args: [file] })
      else if (after !== before) {
        for (const [record, text, update] of records) if (update !== undefined) {
          current = record
          writing = [record, text, update]
          writeFile(record, update)
          writing = null
          moved.push([record, text])
        }
        current = file
        landing = after
        writeFile(file, after)
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
      if (isReading) warn(`unreadable:${current}`, { message: 'connectBoardReadFailed', args: [current] })
      else warn(`writeFailed:${current}`, { message: 'connectBoardFailed', args: [current] })
      if (writing !== null && readMaybe(writing[0]) === writing[2]) moved.push([writing[0], writing[1]])
      // A script write that landed before the error (saving the connect state after it failed) keeps the records on its
      // bytes; a script that cannot be read is taken as not landed (#2442).
      if (landing === null || readMaybe(file) !== landing) for (const [record, text] of moved.reverse()) try { writeFile(record, text) } catch (undo) {
        if (undo instanceof Error && undo.message === 'RECOVERY_CONFLICT') throw undo
        warn(`writeFailed:${record}`, { message: 'connectBoardFailed', args: [record] })
      }
    }
    updateSetupWorker(file)
  }
  // A file with none of ours is left as it is: taking nothing out could still reformat it.
  // OpenClaw's config names our plugin, not the reporter, and its edit checks for that itself;
  // Antigravity's hook runs the worker, and is looked for as text so a config that can't be
  // parsed is still named.
  const retireHook = (hook: (typeof hooks)[number]): void => {
    for (const file of [hook.file, ...(hook.old === undefined ? [] : [hook.old])]) {
      let isReading = true
      try {
        if (!existsSync(file)) continue
        const before = readLocal(file)
        isReading = false
        if (before === '' || (!hook.generated && hook.agent !== 'openclaw' && hook.agent !== 'hermes' && !(hook.agent === 'antigravity' ? before.includes('"agent-board"') : hook.has?.(before) ?? hasOurHook(before)))) continue
        const after = hook.edit(before, true, previousOutput(file))
        if (after === COLLISION) preserve(file)
        else if (after === null) warn(`removeFailed:${file}`, { message: 'connectRemoveFailed', args: [file] })
        else if (after !== before) {
          if (after === DELETE) removeFile(file)
          else writeFile(file, after, hook.generated)
          if (remove && !done.includes(hook.label)) done.push(hook.label)
          continue
        }
        if (after === COLLISION || after === null) failedLabels.add(hook.label)
      } catch (error) {
        if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
        failedLabels.add(hook.label)
        if (isReading) warn(`unreadable:${file}`, { message: 'connectReadFailed', args: [hook.label, file] })
        else warn(`removeFailed:${file}`, { message: 'connectRemoveFailed', args: [file] })
      }
    }
  }
  // A board command our connect wrote still runs our board script, which remove then deletes.
  // One naming setup's data folder is setup's and stays; one still naming ours but edited keeps the script.
  const retireCommand = (hook: (typeof hooks)[number]): void => {
    try {
      if (!existsSync(hook.file)) return
      const before = readLocal(hook.file)
      if (hook.edit(before, true, previousOutput(hook.file)) === DELETE) removeFile(hook.file)
      else if (connectDataRoots(before, true).some(root => connectPath(root, isWin) === connectPath(folder, isWin))) canRemoveBoard = false
    } catch (error) {
      if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
      canRemoveBoard = false
      warn(`removeFailed:${hook.file}`, { message: 'connectRemoveFailed', args: [hook.file] })
    }
  }
  for (const hook of hooks) {
    let isInstalled = false
    for (const dir of hook.dirs ?? [hook.dir]) isInstalled = isInstalled || (existsSync(dir))
    // Taking the hooks out goes by our own files, so one an earlier connect left where the
    // agent is not (or is no longer) found comes out too, and so does a skill folder an earlier
    // remove could not take away.
    const skillDir = skillFolder(hook.file)
    if (remove) for (const file of [hook.file, ...(hook.old === undefined ? [] : [hook.old]), ...(skillDir === null ? [] : [skillDir])]) isInstalled = isInstalled || (existsSync(file))
    if (!isInstalled) continue
    // Setup owns this agent's hooks, commands and fallback instructions. A probe must
    // not install a second reporter, even when this connector already serves others, and a
    // reporter an earlier probe added beside setup's comes out.
    if (setupManaged.has(hook.agent)) {
      if (hook.label !== '') {
        mark(hook, 'setup')
        retireHook(hook)
      } else if (remove) retireCommand(hook)
      continue
    }
    if (hook.label === '' && setupSkillOnly.has(hook.agent)) {
      if (remove) retireCommand(hook)
      continue
    }
    const heldBy = setupHeld.get(hook.agent)
    if (heldBy !== undefined) {
      if (hook.label !== '') {
        failedLabels.add(hook.label)
        warn(`setupRecord:${heldBy}`, { message: 'connectReadFailed', args: [hook.label, heldBy] })
      } else if (remove) retireCommand(hook)
      continue
    }
    // Found, but its reporter or the board script is not ours to run: the problem with that
    // file is named above, and the agent is named as not set up.
    // Antigravity needs the worker, while Hermes and Codex need both the turn reporter and the worker.
    if (!remove && hook.label !== '' && (failed.has(hook.agent) || (hook.agent === 'antigravity' ? !hasInstallerAntigravityHook(readMaybe(hook.file) ?? '') && !hasWorker() : !hasReporter || (hook.agent === 'hermes' || hook.agent === 'codex') && !hasWorker()))) {
      mark(hook, 'failed')
      continue
    }
    if (!remove && hook.label === '' && (failed.has(hook.agent) || !hasBoard)) {
      if (!hasBoard) mark(hook, 'failed')
      continue
    }
    // One agent whose file cannot be written (a folder missing, a read-only file) is named and
    // passed over, so the agents after it are still hooked in.
    let activeFile = hook.file
    let isReading = true
    try {
      // Left under the plugin's earlier name, it would report every turn a second time.
      const hadOld = hook.old !== undefined && (existsSync(hook.old))
      if (hadOld && hook.old !== undefined) {
        activeFile = hook.old
        const old = readLocal(hook.old)
        isReading = false
        if (hook.edit(old, true, previousOutput(hook.old)) !== DELETE) {
          preserve(hook.old)
          failedLabels.add(hook.label)
          if (!remove) { failed.add(hook.agent); mark(hook, 'failed'); continue }
        } else removeFile(hook.old)
      }
      activeFile = hook.file
      isReading = true
      const exists = existsSync(hook.file)
      const before = readMaybe(hook.file)
      isReading = false
      if (before === null) {
        if (remove) {
          warn(`removeFailed:${hook.file}`, { message: 'connectRemoveFailed', args: [hook.file] })
          failedLabels.add(hook.label)
          if (hook.label === '') canRemoveBoard = false
        } else {
          // A session start says so too, once: an agent left out without a word looks set up.
          // Its status line points below, where the read failure is named.
          mark(hook, 'failed')
          warn(`unreadable:${hook.file}`, hook.label === '' ? { message: 'connectBoardReadFailed', args: [hook.file] } : { message: 'connectReadFailed', args: [hook.label, hook.file] })
        }
        continue
      }
      let previous = previousOutput(hook.file)
      const otherRoots = connectDataRoots(before, true).filter(root => connectPath(root, isWin) !== connectPath(folder, isWin))
      if (!remove && otherRoots.length > 0) {
        // Only exact generated templates from the old path qualify for takeover;
        // an edited skill or plugin still follows the ordinary preservation rule.
        if (hook.generated && previous === undefined) for (const root of otherRoots) for (const words of Object.values(STRINGS)) {
          const oldHook = agentHooks({
            home, sep, isWindows: isWin,
            script: root + sep + 'progress-report.' + (isWin ? 'ps1' : 'sh'),
            inbox: root + sep + 'progress-inbox', board: root + sep + 'agent-board.mjs',
            codexHome, grokHome, hermesHome, openclawHome, opencodeHome, s: words,
          }).find(one => one.file === hook.file)
          if (oldHook?.edit(before, true) === DELETE) previous = before
        }
      }
      const after = hook.edit(before, remove || (hook.agent === 'openclaw' && openclawOld !== null), previous)
      if (!remove && hook.agent === 'codex' && hook.label !== '' && typeof after === 'string' && after !== before && !recordCodex(before)) {
        mark(hook, 'failed')
        failedLabels.add(hook.label)
        failed.add(hook.agent)
        warn(`writeFailed:${hook.file}`, { message: 'connectFailed', args: [hook.label, hook.file] })
        continue
      }
      if ((hook.generated && exists && before === '') || after === COLLISION) {
        preserve(hook.file)
        mark(hook, 'failed')
        failedLabels.add(hook.label)
        if (hook.label === '') canRemoveBoard = false
        if (!remove && hook.label !== '') failed.add(hook.agent)
        continue
      }
      // An OpenClaw too old for our entry would not start with it in its config, so it is not
      // hooked in, and what an earlier connect put there comes back out.
      if (hook.agent === 'openclaw' && openclawOld !== null) {
        if (after === DELETE) removeFile(hook.file)
        else if (typeof after === 'string' && after !== before) writeFile(hook.file, after, hook.generated)
        mark(hook, 'tooOld')
        warn('tooOld:openclaw', { message: 'connectTooOld', args: [hook.label, openclawOld, OPENCLAW_MIN] })
        continue
      }
      if (remove && before.trim() === '') {
        if (hadOld) done.push(hook.label)
        if (!exists) tidyFolder(skillDir, hook.label)
        continue
      }
      if (after === null) {
        if (remove && before.trim() !== '') {
          warn(`removeFailed:${hook.file}`, { message: 'connectRemoveFailed', args: [hook.file] })
          failedLabels.add(hook.label)
        } else if (!remove && hook.label !== '') {
          mark(hook, 'unreadable')
          warn(`unreadable:${hook.file}`, { message: 'connectSkipped', args: [hook.label, hook.file] })
        }
        continue
      }
      if (after === DELETE) {
        removeFile(hook.file)
        tidyFolder(skillDir, hook.label)
      } else if (after !== before) {
        writeFile(hook.file, after, hook.generated)
      } else if (!remove && hook.generated && !isInstallerSkill(after)) {
        // setup-agent's skill, left as it is, is never recorded as ours: a later connect or
        // remove would take it for its own output.
        transaction.own(hook.file, after)
      }
      const hasMovedHook = !remove && typeof after === 'string' && after !== before
        && (hook.generated || hook.agent === 'antigravity' || /progress-report\.(?:ps1|sh)/.test(before))
        && otherRoots.some(root =>
          !connectDataRoots(after, true).some(one => connectPath(one, isWin) === connectPath(root, isWin)),
        )
      if (hasMovedHook) hasMovedData = true
      mark(hook, 'configured')
      if (hook.agent === 'codex' && hook.label !== '') hasCodexLanded = true
      if (hook.agent === 'hermes' && hook.label !== '') hasHermesLanded = true
      if ((remove || isAuto) && after === before && !hadOld) continue
      // A session that only brings our own hook up to date (a new timeout, say) does not
      // announce the agent as newly connected.
      // Taking our hooks out also drops empty lists, so whether that changes the text says
      // nothing; the reporter's name in the file does.
      // Codex and Hermes ask the person to approve a changed hook again, so those still say so.
      // A file of ours from an earlier version, by its record, is not news either.
      if (isAuto && !hasMovedHook && hook.agent !== 'codex' && hook.agent !== 'hermes' && (hook.edit(before, true, previous) === DELETE || hasOurHook(before) || hook.agent === 'antigravity' && hasAntigravityHook(before))) continue
      // OpenClaw takes two files, a plugin and the config entry that loads it.
      if (hook.label === '' || done.includes(hook.label)) continue
      done.push(hook.label)
      // The old instructions section is only tidied away; the hook is in either way.
      if (!remove && hook.agent !== 'codex') transaction.dropSection(hook.agent, home, codexHome, opencodeHome, sep)
    } catch (error) {
      if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
      // A board command (no label of its own) that fails leaves the agent's hook
      // as it is: the board is an extra, the hook is what reports.
      if (hook.label !== '') failed.add(hook.agent)
      mark(hook, 'failed')
      failedLabels.add(hook.label)
      if (hook.label === '') canRemoveBoard = false
      if (isReading) warn(`unreadable:${activeFile}`, hook.label === '' ? { message: 'connectBoardReadFailed', args: [activeFile] } : { message: 'connectReadFailed', args: [hook.label, activeFile] })
      else if (remove) warn(`removeFailed:${activeFile}`, { message: 'connectRemoveFailed', args: [activeFile] })
      else warn(`writeFailed:${activeFile}`, hook.label === '' ? { message: 'connectBoardFailed', args: [activeFile] } : { message: 'connectFailed', args: [hook.label, activeFile] })
    }
  }
  // What this connect left in this Codex home's hooks.json: the worker commands it would write now, and any recorded one
  // the file still holds on another event (#2120). Another home's entry is never touched. An entry goes only once the file is
  // gone or reads as JSON with none of its commands in it: a file that could not be read or changed keeps it, so a
  // later connect or removal still knows which workers are ours.
  const written = codexWorkerCommands(hookContext)
  const recorded = recordedCommands()
  if (!remove && hasCodexLanded && written.length > 0) {
    if (saveRecord(keptWith(readMaybe(codexSource), recorded))) setUnrecorded((transaction.state.codexUnrecorded ?? []).filter(file => connectPath(file, isWin) !== sourceKey))
    else {
      // Wired, but the record has no room for this home: Codex is named as not connected, as before the write, and the
      // home is marked, so a removal keeps the files its hooks run (#2118). A full mark keeps them too.
      const marked = unrecorded().filter(file => connectPath(file, isWin) !== sourceKey)
      if (marked.length < CODEX_RECORD_LIMIT) setUnrecorded([...marked, sourceKey])
      else {
        setUnrecorded(marked)
        transaction.state.codexUnrecordedLost = true
      }
      const codexHook = hooks.find(one => one.agent === 'codex' && one.label !== '')!
      mark(codexHook, 'failed')
      failedLabels.add(codexHook.label)
      warn(`writeFailed:${codexHook.file}`, { message: 'connectFailed', args: [codexHook.label, codexHook.file] })
    }
  } else if (recorded !== undefined) {
    // Only a file known to be gone clears its entry; one behind a folder that denies access keeps it (#2119).
    const isGone = transaction.gone(codexSource)
    let text: string | null = null
    if (!isGone) try { text = readLocal(codexSource) } catch {}
    const held = isGone ? [] : stillHeld(text, [...new Set([...recorded, ...written])])
    if (held?.length === 0) setRecord(null)
  }
  if (transaction.state.codexCommands !== undefined && Object.keys(transaction.state.codexCommands).length === 0) delete transaction.state.codexCommands
  const codexCurrent = existsSync(codexSource) ? readMaybe(codexSource) : null
  const decision = codexApproval(observation, codexSource, codexCurrent === null ? null : sha256(codexCurrent), configHashViaTransaction(), transaction.state.codexApproval, transaction.state.setup?.codexTrusted === true && !found.isSeedStale, beforeHash, found.binary)
  let codexTrusted = decision.trusted
  if (remove || decision.approval === undefined) delete transaction.state.codexApproval
  else transaction.state.codexApproval = decision.approval
  const setupOwnsCodex = !remove && setupManaged.has('codex')
  if (existsSync(codexHome) && (remove || !setupHeld.has('codex'))) {
    const instructions = [[codexHome, 'AGENTS.md'].join(sep), [codexHome, 'AGENTS.override.md'].join(sep)]
    const effective = existsSync(instructions[1]!) && readMaybe(instructions[1]!)?.trim() !== '' ? instructions[1]! : instructions[0]!
    if (!remove && !setupOwnsCodex && !codexTrusted) warn('codex:approval', { message: 'setupCodexApproval', args: [] })
    for (const file of instructions) {
      try {
        const before = readLocal(file)
        // Instruction reads can yield to an external editor. Recheck source and
        // owned executables at each retirement, not only when the lock was taken.
        if (!setupOwnsCodex && codexTrusted && (decision.approval?.sourceHash !== sha256(readLocal(codexSource)) || decision.approval?.configHash !== configHashViaTransaction())) {
          codexTrusted = false
          warn('codex:approval', { message: 'setupCodexApproval', args: [] })
        }
        const ownsBoard = !remove && transaction.previous(board) !== undefined
        const canRetireFallback = codexTrusted && hasReporter && hasBoard && ownsBoard && transaction.previous(script) !== undefined
        const canRestore = !remove && !canRetireFallback && file === effective && ownsBoard
        // Setup reports for Codex now, and these words would keep sending it to the connector's board.
        const after = managedFallback(before, remove || setupOwnsCodex || canRetireFallback ? null : canRestore ? s.codexFallbackInstructions(codexFallbackCommand(board, path)) : '')
        if (after === null) { preserve(file); continue }
        // An empty content sentinel retains existing text without creating instructions
        // when the board is foreign or this is the overridden file.
        if (after !== before && (remove || setupOwnsCodex || canRetireFallback || canRestore)) writeFile(file, after)
      } catch (error) {
        if (error instanceof Error && error.message === 'RECOVERY_CONFLICT') throw error
        warn(`fallback:${file}`, { message: remove ? 'connectRemoveFailed' : 'connectBoardFailed', args: [file] })
      }
    }
  }
  if (remove) {
    // Keep both files while a hook that runs the worker could not be taken out.
    // So do both while a Codex hooks.json still holds a worker: one another Codex home keeps in its record, or any file
    // that is unreadable or names the worker file, as a person's own hook does, or one written with a Node path the
    // record lost. Only the worker's file name is looked for, in the text and in a decoded -EncodedCommand payload, so a
    // path quoted any way still shows. The check only keeps files; it never makes a command ours. A home wired while the
    // record was full counts while it still names the worker, and every home does while that mark is full or a home went
    // past it (#2118).
    const marked = unrecorded()
    setUnrecorded(marked)
    const isCodexLeft = transaction.state.codexUnrecordedLost === true || marked.length >= CODEX_RECORD_LIMIT || Object.keys(transaction.state.codexCommands ?? {}).length > 0 || [...marked, codexSource, ...Object.keys(transaction.state.codexCommands ?? {})].some(file => {
      if (transaction.gone(file)) return false
      const text = readMaybe(file)
      return text === null || namesWorker(text)
    })
    if (failedLabels.has('Hermes Agent') || failedLabels.has('Codex') || isCodexLeft) canRemoveBoard = false
    if (!failedLabels.has('Antigravity') && !failedLabels.has('Hermes Agent') && !failedLabels.has('Codex') && !isCodexLeft && existsSync(worker)) sharedFile(worker, workerCode)
    if (canRemoveBoard) sharedFile(board, boardCode, knownBoards)
    else if (existsSync(board)) warn(`boardRetained:${board}`, { message: 'connectBoardRetained', args: [board] })
  }
  // A written hook says nothing of the board: its commands run Node.js, which a native Codex
  // install, say, does not bring.
  const hasBoardCommand = !remove && Object.values(boardFiles).includes('ok')
  const node = hasBoardCommand ? request.node : null
  const isNodeReady = node !== null && isNodeSupported(node)
  if (hasBoardCommand && node === null) warn('node:missing', { message: 'setupNodeMissing', args: [NODE_MIN] })
  else if (hasBoardCommand && node !== null && !isNodeReady) warn(`node:old:${node}`, { message: 'setupNodeOld', args: [node, NODE_MIN] })
  const state: SetupState = { agents: setupAgents([...hookStates.values()], boardFiles, isNodeReady), problems, node, codexTrusted }
  if (request.mode === 'connect') transaction.state.connectedProgress = path
  // Hermes' config can fail to change while the other hosts move on. Until a connect or remove
  // lands there, the folder it still names stays recorded, so the next run counts that folder's
  // hooks as ours instead of adding a second set beside them (#1664). A session start's own
  // connect that writes Hermes' config records the folder it wrote too, since it records no
  // connected folder (#1664). Otherwise it never clears it: it can leave a host that reports to
  // another folder alone.
  if (request.mode === 'connect' || remove || isAuto && hasHermesLanded) {
    const hermesConfig = hooks.find(one => one.agent === 'hermes' && one.label !== '')?.file
    const named = hasHermesLanded ? remove ? undefined : path : hermesConfig === undefined || !existsSync(hermesConfig) ? undefined : hermesFolder
    if (named === undefined || named === transaction.state.connectedProgress) delete transaction.state.hermesProgress
    else transaction.state.hermesProgress = named
  }
  // Kept for `/progress connect status`; taking the hooks out leaves nothing to show, unless
  // the removal could not finish, whose problems stay to be shown.
  if (remove) {
    transaction.state.notified = []
    if (problems.length === 0) delete transaction.state.setup
    else transaction.state.setup = { agents: [], problems, node: null }
  } else transaction.state.setup = state
  const completed = done.filter(label => !failedLabels.has(label))
  const trust = [...(completed.includes('Codex') && !codexTrusted ? [s.connectCodexTrust] : []), ...(completed.includes('Hermes Agent') ? [s.connectHermesTrust] : [])]
  // An agent found but left out is named below it, so "none found" would contradict that.
  const none = problems.length === 0 ? [s.connectNone] : []
  const lines = remove
    ? [...(problems.length > 0 ? [s.connectRemoveIncomplete] : []), ...(completed.length > 0 ? [s.connectRemoved(completed.join(s.listSep))] : problems.length === 0 ? [s.connectNothingRemoved] : [])]
    : isAuto
      ? [...(completed.length > 0 ? [s.autoConnected(completed.join(s.listSep))] : []), ...trust, ...(hasBoard ? [s.boardEverywhere(board)] : []), s.autoConnectUndo]
      : completed.length === 0
        ? [...none, ...(hasBoard ? [s.boardEverywhere(board)] : [])]
        : [s.connectDone(completed.join(s.listSep)), ...(hasBoard ? [s.boardEverywhere(board)] : [])]
  if (hasMovedData && completed.length > 0) {
    if (isAuto) lines.splice(lines.length - 1, 0, s.connectRepairedData)
    else lines.push(s.connectMovedData)
  }

  // Connecting by hand also shows where each agent stands, with the problems below it.
  const status = mode === 'connect' && state.agents.length > 0 ? setupLines(state, s, true, true) : [
    ...state.agents.filter(one => one.hook === 'setup').map(one => s.setupAgent(one.label, [s.setupManaged])),
    ...problems.map(one => setupProblemText(one, s)),
  ]

  return { text: [...lines, ...status].join('\n'), lines, done: completed, problems }
}
