import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { codexChildOptions, isUnderWorkingFolder } from './setup-discovery.mjs'

type Json = Record<string, unknown>
// The version a Codex names in its answer to `initialize` (`codex_cli_rs/0.169.0 (…)`), or null when it names none, read as
// daemonVersionOf in scripts/codex-receiver.mjs reads it (#2038). Kept here so this module does not pull the receiver in.
const codexVersionOf = (answer: Json): string | null => /\/(\d+\.\d+\.\d+)/.exec(String(answer.userAgent ?? ''))?.[1] ?? null
// A trust read that fails after Codex answered `initialize` (a hook turned off, a shape this code does not know) carries the
// version Codex named on its error, so the doctor and setup can still tell an older Codex to update. Undefined: no answer came.
export const codexVersionOfError = (error: unknown): string | null | undefined => {
  const version = (error as { codexVersion?: unknown } | null | undefined)?.codexVersion
  return version === null || typeof version === 'string' ? version : undefined
}
type Hook = { key: string; currentHash: string; sourcePath: string; eventName: string; command: string; enabled: boolean; trustStatus: string }
export type CodexHookIdentity = { event: string; command: string }
export type CodexTrustObservation = { source: string; sourceHash: string; trusted: boolean; hooks: { event: string; key: string; hash: string; trust: string }[] }
export type CodexBinary = { path: string; size: number; mtime: number }

// The codex executable found for the check, as it is on disk: null when there is none,
// undefined when it is there but cannot be read (then no approval is confirmed without
// asking Codex).
export const codexBinaryOf = (executable: string | undefined): CodexBinary | null | undefined => {
  if (executable === undefined) return null
  try {
    // The native form gives one spelling of the path whatever the case PATH used on Windows.
    const path = realpathSync.native(executable)
    const { size, mtimeMs } = statSync(path)
    return { path, size, mtime: mtimeMs }
  } catch (error) {
    return (error as { code?: string }).code === 'ENOENT' ? null : undefined
  }
}

// The sha of Codex's config.toml, which untrusting or turning hooks off in /hooks changes:
// null when there is none, undefined when it exists but cannot be read (then no approval
// is confirmed or remembered). It hashes the UTF-8 text, as legacy-connect does through its
// transaction, so the two agree on any file that holds still while connect runs.
export const codexConfigHash = (codexHome: string): string | null | undefined => {
  try { return createHash('sha256').update(readFileSync(join(codexHome, 'config.toml'), 'utf8')).digest('hex') } catch (error) {
    return (error as { code?: string }).code === 'ENOENT' ? null : undefined
  }
}

// npm installs on Windows put only shims on PATH; run the package's own native
// binary directly and never a .cmd through a shell.
export const findCodexExecutable = (pathValue: string, platform: string, arch: string): string | undefined => {
  for (const entry of pathValue.split(platform === 'win32' ? ';' : ':')) {
    // Windows allows a PATH entry in quotes.
    const directory = platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry
    if (!isAbsolute(directory)) continue
    try {
      const file = realpathSync(join(directory, platform === 'win32' ? 'codex.exe' : 'codex'))
      const stat = statSync(file)
      if (stat.isFile() && (platform === 'win32' ? /\.exe$/i.test(file) : (stat.mode & 0o111) !== 0) && !isUnderWorkingFolder(file)) return file
    } catch {}
    if (platform !== 'win32') continue
    try {
      const fd = openSync(join(directory, 'codex.cmd'), 'r')
      let text: string
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.size > 64 * 1024) continue
        const buffer = Buffer.alloc(64 * 1024)
        text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8')
      } finally { closeSync(fd) }
      // npm probes for a sibling node.exe before its one package launcher target.
      const launcher = text.replace(/^\s*IF EXIST "%dp0%\\node\.exe" \(\s*$/gim, '')
      const targets = [...launcher.matchAll(/"%dp0%\\([^"\r\n]*)"/gi)]
      if (targets.length !== 1 || !/^node_modules\\@openai\\codex\\bin\\codex\.js$/i.test(targets[0]![1]!)) continue
      const root = realpathSync(join(directory, 'node_modules', '@openai', 'codex'))
      if ((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Json).name !== '@openai/codex') continue
      const inside = (file: string): string | undefined => {
        const real = realpathSync(file), path = relative(root, real)
        return path !== '' && !path.startsWith('..') && !isAbsolute(path) && statSync(real).isFile() ? real : undefined
      }
      if (inside(join(root, 'bin', 'codex.js')) === undefined) continue
      const triple = arch === 'x64' ? 'x86_64-pc-windows-msvc' : arch === 'arm64' ? 'aarch64-pc-windows-msvc' : undefined
      if (triple === undefined) continue
      for (const base of [join(root, 'node_modules', '@openai', `codex-win32-${arch}`), root]) {
        try {
          const file = inside(join(base, 'vendor', triple, 'bin', 'codex.exe'))
          if (file !== undefined && !isUnderWorkingFolder(file)) return file
        } catch {}
      }
    } catch {}
  }
  return undefined
}

// Auto-discovers the installed Codex binary: checks PATH, and on Windows
// %LOCALAPPDATA%\OpenAI\Codex\bin (picking the newest version subdirectory by mtime).
export const discoverCodexBinary = (env: Record<string, string | undefined> = process.env, platform = process.platform, arch = process.arch): string | undefined => {
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path')
  const pathValue = (pathKey ? env[pathKey] : undefined) ?? env.PATH ?? env.Path ?? ''
  const fromPath = findCodexExecutable(pathValue, platform, arch)
  if (fromPath) return fromPath
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const base = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
    try {
      let newest: { file: string; mtime: number } | undefined
      const direct = join(base, 'codex.exe')
      try {
        const s = statSync(direct)
        if (s.isFile()) newest = { file: realpathSync(direct), mtime: s.mtimeMs }
      } catch {}
      const entries = readdirSync(base, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const candidate = join(base, entry.name, 'codex.exe')
          try {
            const s = statSync(candidate)
            if (s.isFile() && (newest === undefined || s.mtimeMs > newest.mtime)) {
              newest = { file: realpathSync(candidate), mtime: s.mtimeMs }
            }
          } catch {}
        }
      }
      if (newest) return newest.file
    } catch {}
  }
  return undefined
}

// Inspects config.toml when Codex cannot be queried directly.
// Returns false when config.toml is missing or has no trusted_hash entries;
// otherwise returns 'unknown' because exact hook approval requires verification through Codex.
export const inspectCodexConfigToml = (configToml: string): boolean | 'unknown' => {
  try {
    const tomlText = readFileSync(configToml, 'utf8')
    const hasTrustedHash = /^\s*trusted_hash\s*=\s*['"][^'"]+['"]/m.test(tomlText)
    return hasTrustedHash ? 'unknown' : false
  } catch {
    return false
  }
}

// Our hooks as Codex lists them. Not listed, or turned off in /hooks, is a no.
const ownedHooks = (response: Json, config: string, expected: readonly CodexHookIdentity[]): Hook[] => {
  const data = response.data
  if (!Array.isArray(data) || data.length === 0 || data.some(entry => entry === null || typeof entry !== 'object' || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || entry.errors.length > 0)) throw new Error('HOOK_DISCOVERY_FAILED')
  const hooks = data.flatMap(entry => entry.hooks as unknown[]).filter((value): value is Hook => {
    if (value === null || typeof value !== 'object') return false
    const hook = value as Partial<Hook>
    return typeof hook.sourcePath === 'string' && resolve(hook.sourcePath) === resolve(config) && expected.some(one => one.event === hook.eventName && one.command === hook.command)
  })
  if (hooks.length !== expected.length || expected.some(one => hooks.filter(hook => hook.eventName === one.event && hook.command === one.command).length !== 1)) throw new Error('OWNED_HOOKS_NOT_FOUND')
  if (hooks.some(hook => hook.enabled === false)) throw new Error('HOOK_DISABLED')
  return hooks
}

// A shape this code does not know (a new hash format, a missing key, an enabled flag that is
// not a boolean) says nothing about approval.
const shapeProblem = (hooks: Hook[], count: number): string | undefined => {
  if (hooks.some(hook => typeof hook.key !== 'string' || hook.key === '')) return 'HOOK_FORMAT_UNSUPPORTED'
  if (new Set(hooks.map(hook => hook.key)).size !== count) return 'OWNED_HOOKS_NOT_FOUND'
  if (hooks.some(hook => hook.enabled !== true || !/^sha256:[a-f0-9]{64}$/.test(hook.currentHash) || typeof hook.trustStatus !== 'string')) return 'HOOK_FORMAT_UNSUPPORTED'
  return undefined
}

const matchingHooks = (response: Json, config: string, expected: readonly CodexHookIdentity[]): Hook[] => {
  const hooks = ownedHooks(response, config, expected)
  const problem = shapeProblem(hooks, expected.length)
  if (problem !== undefined) throw new Error(problem)
  return hooks
}

// On Windows, killing codex.exe leaves the processes it started running; taskkill /T ends the
// tree. Only a child that has not exited: its pid could already belong to someone else.
const killTree = (child: ChildProcess): void => {
  if (process.platform === 'win32' && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    try {
      spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill()).on('exit', code => { if (code !== 0) child.kill() })
      return
    } catch {}
  }
  child.kill()
}

// Never interpret a shim as a shell command. Accept npm's Codex shim only when
// its fixed package launcher is present inside the named package.
const codexShimTarget = (executable: string): string => {
  try {
    if (!/^codex\.(cmd|ps1)$/i.test(basename(executable))) throw new Error()
    const stat = statSync(executable)
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error()
    const text = readFileSync(executable, 'utf8').replace(/\\/g, '/')
    const prefix = /\.cmd$/i.test(executable) ? '%dp0%' : '\\$(?:basedir|\\{basedir\\})'
    if (!new RegExp(`${prefix}/node_modules/@openai/codex/bin/codex\\.js`, 'i').test(text)) throw new Error()
    const root = realpathSync(join(dirname(executable), 'node_modules', '@openai', 'codex'))
    if ((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Json).name !== '@openai/codex') throw new Error()
    const target = realpathSync(join(root, 'bin', 'codex.js'))
    const within = relative(root, target)
    if (!within || within.startsWith('..') || isAbsolute(within) || !statSync(target).isFile()) throw new Error()
    return target
  } catch {
    throw new Error('CODEX_SHIM_UNSUPPORTED')
  }
}

// The program to start for a Codex path: npm's codex.cmd or codex.ps1 on Windows is its checked launcher, never a shell.
export const codexLaunchTarget = (executable: string): string => process.platform === 'win32' && /\.(cmd|ps1)$/i.test(executable) ? codexShimTarget(executable) : executable

// A control-only app-server process: no thread/read, resume, model call or transcript access.
// A deadline is on the performance.now() clock, which a change of the wall clock cannot move.
const client = (executable: string, timeoutMs = 5000, deadline?: number, initializeMs = timeoutMs, codexHome?: string) => {
  if (!isAbsolute(executable)) throw new Error('ABSOLUTE_CODEX_BINARY_REQUIRED')
  const target = codexLaunchTarget(executable)
  // The app-server reads its home from CODEX_HOME: an explicit --codex-dir names another
  // directory, so the child must see that home or it answers for the inherited one (#1303).
  // It runs in the data folder with a PATH built for it, never the project's folder or PATH (#2195).
  const built = codexChildOptions(executable)
  const options = { windowsHide: true, cwd: built.cwd, env: codexHome === undefined ? built.env : { ...built.env, CODEX_HOME: codexHome } }
  const child = /\.m?js$/i.test(target) ? spawn(process.execPath, [target, 'app-server', '--stdio'], options) : spawn(target, ['app-server', '--stdio'], options)
  let next = 0, buffer = ''
  const pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const fail = (): void => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('CODEX_CONTROL_UNAVAILABLE')) }
    pending.clear()
  }
  child.on('error', fail); child.on('exit', fail)
  child.stderr.on('data', () => undefined)
  child.stdin.on('error', fail)
  child.stdout.on('data', chunk => {
    buffer += String(chunk)
    if (buffer.length > 2 * 1024 * 1024) { fail(); child.kill(); return }
    for (;;) {
      const end = buffer.indexOf('\n')
      if (end < 0) break
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      let value: { id?: number; result?: Json; error?: unknown }
      try { value = JSON.parse(line) as typeof value } catch { continue }
      const item = value.id === undefined ? undefined : pending.get(value.id)
      if (!item) continue
      pending.delete(value.id!); clearTimeout(item.timer)
      if (value.error) item.reject(new Error('CODEX_CONTROL_REJECTED'))
      else item.resolve(value.result ?? {})
    }
  })
  const request = (method: string, params: Json, limitMs = timeoutMs): Promise<Json> => new Promise((done, reject) => {
    const remaining = deadline === undefined ? limitMs : Math.min(limitMs, deadline - performance.now())
    if (remaining <= 0) { reject(new Error('CODEX_CONTROL_TIMEOUT')); return }
    const id = ++next
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CODEX_CONTROL_TIMEOUT')) }, remaining)
    pending.set(id, { resolve: done, reject, timer })
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  })
  return {
    request,
    // Codex's answer names its version in userAgent, which the doctor and setup report (#2038).
    // A read of the version alone sends no `initialized`: it closes on the answer, so nothing it sent is still being handled.
    initialize: async (isFollowed = true): Promise<Json> => {
      const answer = await request('initialize', { clientInfo: { name: 'agent-board-hook-trust', version: '1' }, capabilities: { experimentalApi: true } }, initializeMs)
      if (isFollowed) child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`)
      return answer
    },
    // A grandchild holding the pipes must not keep the connect worker alive after it answered.
    close: () => { killTree(child); fail(); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy() },
  }
}

// A read-only observation for legacy three-event hooks as well as independent
// installations. Only Codex can report its current hashes/trust; never reproduce
// its hash algorithm or infer approval from a written hooks.json. The caller must
// recheck sourceHash before retiring its managed fallback instructions.
export const inspectCodexHooks = async (executable: string, config: string, expected: readonly CodexHookIdentity[], timeoutMs = 5000, deadline?: number, initializeMs = timeoutMs): Promise<CodexTrustObservation> => {
  if (expected.length === 0 || expected.length > 16 || expected.some(one => !/^[a-z][A-Za-z]+$/.test(one.event) || typeof one.command !== 'string' || one.command.trim() === '') || new Set(expected.map(one => JSON.stringify(one))).size !== expected.length) throw new Error('OWNED_HOOK_IDENTITIES_REQUIRED')
  const before = readFileSync(config)
  if ([timeoutMs, initializeMs].some(limit => !Number.isSafeInteger(limit) || limit < 1 || limit > 5000)) throw new Error('INVALID_CONTROL_TIMEOUT')
  const control = client(executable, timeoutMs, deadline, initializeMs, dirname(resolve(config)))
  try {
    await control.initialize()
    const owned = ownedHooks(await control.request('hooks/list', { cwds: [codexChildOptions(executable).cwd] }), config, expected)
    const problem = shapeProblem(owned, expected.length)
    // Codex calling one of our hooks anything but trusted is a no even in a shape this code does
    // not know: a new hash format untrusts the hooks without touching config.toml. A wrong no
    // costs a double report, not a lost one.
    const isNo = owned.some(hook => typeof hook.trustStatus === 'string' && hook.trustStatus !== 'trusted')
    if (problem !== undefined && !isNo) throw new Error(problem)
    if (!before.equals(readFileSync(config))) throw new Error('HOOK_DEFINITION_CHANGED')
    const hooks = problem === undefined ? owned : []
    return { source: resolve(config), sourceHash: createHash('sha256').update(before).digest('hex'), trusted: !isNo, hooks: hooks.map(hook => ({ event: hook.eventName, key: hook.key, hash: hook.currentHash, trust: hook.trustStatus })) }
  } finally { control.close() }
}

// Only the version the Codex program names in its answer to `initialize`, or null when it names none; undefined when it does not
// answer. No hook is listed, so a hook turned off or a shape this code does not know cannot hide it (#2038).
export const readCodexVersion = async (executable: string, codexHome?: string): Promise<string | null | undefined> => {
  let control: ReturnType<typeof client> | undefined
  try {
    control = client(executable, 5000, undefined, 5000, codexHome)
    return codexVersionOf(await control.initialize(false))
  } catch { return undefined } finally { control?.close() }
}

export const trustCodex = async (executable: string, config: string, groups: Record<string, unknown>, apply: boolean) => {
  const before = readFileSync(config, 'utf8')
  const expected = Object.entries(groups).map(([event, group]) => ({ event: event[0]!.toLowerCase() + event.slice(1), command: (group as { hooks: { command: string }[] }).hooks[0]!.command }))
  // Trust is written only for all seven; a read may cover fewer, the groups an update finds still installed (#1314).
  if (apply ? expected.length !== 7 : expected.length === 0 || expected.length > 7) throw new Error('SEVEN_OWNED_HOOKS_REQUIRED')
  const control = client(executable, undefined, undefined, undefined, dirname(resolve(config)))
  // The version this Codex names, or null: the receiver delivers only from MIN_DAEMON_VERSION on (#2038). Undefined until it answers.
  let codexVersion: string | null | undefined
  try {
    codexVersion = codexVersionOf(await control.initialize())
    const list = async (): Promise<Hook[]> => {
      const response = await control.request('hooks/list', { cwds: [codexChildOptions(executable).cwd] })
      return matchingHooks(response, config, expected)
    }
    const hooks = await list()
    const values = Object.fromEntries(hooks.map(hook => [hook.key, { trusted_hash: hook.currentHash }]))
    // Hook state is a user preference even when the definitions are project-local.
    // Codex ignores project-level trust state, so never write it next to that source.
    // The trust file sits beside the hooks.json this call was asked about, not the
    // inherited home: an explicit --codex-dir names another directory (#1303).
    const plan = { file: join(dirname(resolve(config)), 'config.toml'), hooks: hooks.map(hook => ({ event: hook.eventName, key: hook.key, hash: hook.currentHash, trust: hook.trustStatus })), changes: hooks.filter(hook => hook.trustStatus !== 'trusted').length }
    if (!apply || plan.changes === 0) return { ...plan, applied: false, codexVersion }
    if (readFileSync(config, 'utf8') !== before || JSON.stringify((await list()).map(hook => [hook.key, hook.currentHash])) !== JSON.stringify(hooks.map(hook => [hook.key, hook.currentHash]))) throw new Error('HOOK_DEFINITION_CHANGED')
    // Codex performs the TOML merge. Only the reviewed declarations receive trust;
    // enabled flags, foreign hooks, comments and unrelated settings stay under its editor.
    await control.request('config/batchWrite', { filePath: plan.file, edits: [{ keyPath: 'hooks.state', value: values, mergeStrategy: 'upsert' }], reloadUserConfig: true })
    const checked = await list()
    if (checked.some(hook => hook.trustStatus !== 'trusted')) throw new Error('TRUST_NOT_CONFIRMED')
    return { ...plan, applied: true, trusted: checked.length, codexVersion }
  } catch (error) {
    if (codexVersion !== undefined && error !== null && typeof error === 'object') Object.assign(error, { codexVersion })
    throw error
  } finally { control.close() }
}
