import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { redact } from '../hooks/redact'
import { sharedLock } from '../hooks/history'
import { isSharedLockStuck, LOCAL_LOCK_STALE_MS } from '../hooks/lock-state'
import { withLocalLock, withRightToGate } from './local-lock'
import { questionFilesLockPath } from './question-prune'
import { isQuestionProof, questionProofJson, questionProofOf } from '../hooks/questions'
import { diagnose, doctorOutput, lockState } from './doctor'
import type { Context, RepairTarget } from './doctor'

type Stage = 'planned' | 'before-move' | 'move' | 'probe' | 'probe-write' | 'owner'
export type DoctorTest = (stage: Stage, value: string) => unknown
type Result = 'moved' | 'gone' | 'inUse' | 'fresh' | 'failed' | 'unavailable'
type Outcome = { status: Result; aside?: string; cause?: string }
type Probe = { status: 'notRun' | 'passed' | 'inUse' | 'stuck' | 'failed' | 'unavailable'; code?: 'PROBE_FAILED'; cause?: string }
export type LockRepairContext = Pick<Context, 'progress' | 'now' | 'words' | 'fs' | 'owner'>
export type LockRepair = { status: 'repaired' | 'busy' | 'failed'; note: string }
const errorCode = (error: unknown): string => (error as { code?: string } | null)?.code ?? ''

const repairState = (c: LockRepairContext, { code, file }: RepairTarget): Result | null => {
  try {
    if (code === 'TEMP_LEFTOVER') {
      const stamp = c.fs.mtime(file)
      if (stamp === null) return 'gone'
      const name = basename(file)
      const pid = Number((/\.(\d+)(?:[.-][a-z0-9-]+\.tmp|\.[a-z0-9]+\.board-tmp|\.tmp)$/i.exec(name)
        ?? /^[a-z][a-z0-9]*-(?:prompt|turn|end|unknown)-\d+-(\d+)(?:\.json)?\.tmp$/.exec(name))?.[1])
      if (pid > 0 && pid <= 2 ** 31 - 1) {
        const owner = c.owner(pid)
        if (owner === 'alive') return 'inUse'
        if (owner === 'unknown') return 'unavailable'
      }
      return Date.now() - stamp < LOCAL_LOCK_STALE_MS ? 'fresh' : null
    }
    if (code === 'QUESTION_PROOF_TORN') {
      // Read again where the move happens: a board may have written a whole proof since doctor looked (#2625).
      const proof = questionProofOf(c.progress, basename(file))
      // A folder, link or other non-regular entry is not read: mtime refuses it.
      if (c.fs.mtime(file) === null) return 'gone'
      const text = c.fs.read(file)
      if (text === null || proof === null || isQuestionProof(text, proof.kind, proof.hash)) return 'gone'
      return null
    }
    const state = lockState({ ...c, now: Date.now() }, file, code === 'SETTINGS_LOCK_STALE')
    if (!state.exists) return 'gone'
    if (state.owner === 'alive') return 'inUse'
    if (state.owner === 'unknown') return 'unavailable'
    if (code === 'RECOVERY_GATE_STUCK' && state.owner === 'dead') return null
    return isSharedLockStuck(state.owner, state.ageMs) ? null : 'fresh'
  } catch { return 'unavailable' }
}

const statIfPresent = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const moveAside = (c: LockRepairContext, target: RepairTarget, time: string, test?: DoctorTest): Outcome => {
  const { file, code } = target
  const shared = code === 'LOCK_STUCK'
  // The board's reclaimer uses the same gate, and an abandoned gate moves under the same right a writer clears it with
  // (#2256). Other doctor moves take a per-file lock so a second doctor cannot rename a replacement acquired after the
  // first move.
  // A proof moves under the question files lock, which the command line writers and pruners of those files hold; the pane
  // does not, and may write the same whole proof meanwhile, which loses nothing (#2625).
  const isProof = code === 'QUESTION_PROOF_TORN'
  const guard = shared ? `${file}.recover` : isProof ? questionFilesLockPath(c.progress) : join(dirname(file), `.${basename(file)}.doctor-lock`)
  let moved: string | undefined
  const check = () => repairState(c, target)
  try {
    test?.('before-move', file)
    const state = check()
    if (state !== null) return { status: state }
    const move = (isSame = () => true): Outcome => {
      // A writer may have cleared the gate and left another one since: the one doctor found is gone then.
      const look = () => check() ?? (isSame() ? null : 'gone')
      for (let suffix = 1; ; suffix += 1) {
        const aside = `${file}.doctor-${time}${suffix === 1 ? '' : `-${suffix}`}.aside`
        const state = look()
        if (state !== null) return { status: state }
        // Reserve the name exclusively. renameSync may replace a destination;
        // it must only replace the empty file created by this attempt.
        if (statIfPresent(aside) !== undefined) continue
        let fd: number
        try { fd = openSync(aside, 'wx', 0o600) } catch (error) {
          if (errorCode(error) === 'EEXIST' || statIfPresent(aside) !== undefined) continue
          throw error
        }
        try {
          closeSync(fd)
          test?.('move', file)
          const latest = look()
          if (latest !== null) return { status: latest }
          if (isProof) {
            // The name says what the proof proves, so the damaged copy is kept beside it and the proof is written whole:
            // a retired question must not come back as waiting, nor an answered key migrate again (#2625).
            const proof = questionProofOf(c.progress, basename(file))
            const temp = join(dirname(file), `${basename(c.progress).replace(/\.md$/i, '')}-questions-proof.${process.pid}-${randomUUID()}.tmp`)
            try {
              copyFileSync(file, aside)
              writeFileSync(temp, questionProofJson(proof?.kind ?? 'retired', proof?.hash ?? ''), { flag: 'wx', mode: 0o600 })
              renameSync(temp, file)
            } catch (error) {
              try { unlinkSync(temp) } catch {}
              throw error
            }
          } else {
            try { renameSync(file, aside) } catch (error) {
              if (errorCode(error) === 'ENOENT' && statIfPresent(file) === undefined) return { status: 'gone' }
              throw error
            }
          }
          moved = aside
          return { status: 'moved', aside }
        } finally {
          if (moved === undefined) unlinkSync(aside)
        }
      }
    }
    if (code === 'RECOVERY_GATE_STUCK') return withRightToGate<Outcome>(file, move)
    return withLocalLock<Outcome>(guard, () => move(), isProof ? { waitMs: 1000, reclaimGone: true } : { isRecoveryDisabled: shared })
  } catch (error) {
    const state = moved === undefined ? check() : null
    if (errorCode(error) === 'ENOENT' && state === 'gone' || error instanceof Error && error.message === 'LOCK_BUSY' && state !== null) return { status: state }
    return { status: 'failed', aside: moved, cause: causeOf(c, error) }
  }
}

const causeOf = ({ words: { doctor: { repair: r } } }: LockRepairContext, error: unknown): string => {
  const code = errorCode(error)
  if (code === 'EACCES' || code === 'EPERM' || error instanceof Error && error.message === 'LOCK_DENIED') return r.denied
  if (code === 'ENOSPC' || code === 'EDQUOT') return r.full
  if (code === 'EBUSY' || error instanceof Error && error.message === 'LOCK_BUSY') return r.busy
  return r.io
}

const writeProbe = (c: LockRepairContext, isLockMoveFailed: boolean, test?: DoctorTest): Probe => {
  const lock = sharedLock(c.progress)
  for (let attempt = 1; ; attempt += 1) {
    try {
      test?.('probe', lock)
      withLocalLock(lock, () => {
        const file = `${c.progress}.${randomUUID()}.board-tmp`
        const fd = openSync(file, 'wx', 0o600)
        try {
          try {
            test?.('probe-write', file)
            writeFileSync(fd, 'Agent Board\n')
          } finally { closeSync(fd) }
        } finally { unlinkSync(file) }
      }, { waitMs: 0, isRecoveryDisabled: true })
      return { status: 'passed' }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'LOCK_BUSY') return { status: 'failed', code: 'PROBE_FAILED', cause: causeOf(c, error) }
      try {
        const state = lockState(c, lock)
        if (state.exists && state.owner === 'unknown') return { status: 'unavailable' }
        if (state.exists && state.owner === 'dead') return { status: 'failed', code: 'PROBE_FAILED', cause: causeOf(c, error) }
        if (state.exists && state.owner === 'unreadable' && isLockMoveFailed && state.ageMs >= LOCAL_LOCK_STALE_MS) return { status: 'stuck' }
        if (state.exists || attempt === 3) return { status: 'inUse' }
      } catch { return { status: 'unavailable' } }
    }
  }
}

export const repairSharedLock = (c: LockRepairContext): LockRepair => {
  const file = sharedLock(c.progress)
  const lock = { code: 'LOCK_STUCK', file } as const
  const gate = { code: 'RECOVERY_GATE_STUCK', file: `${file}.recover` } as const
  const time = new Date().toISOString().replace(/[-:.]/g, '')
  const failed: LockRepair = { status: 'failed', note: c.words.sharedLockRepairFailed }
  const busy: LockRepair = { status: 'busy', note: c.words.sharedLockBusy }
  const repaired: LockRepair = { status: 'repaired', note: c.words.sharedLockRepaired }
  const current = repairState(c, lock)
  // A live or fresh lock needs no recovery, even if a gate was left by an earlier owner.
  if (current === 'inUse' || current === 'fresh') return busy
  if (current === 'unavailable') return failed
  const gateMove = moveAside(c, gate, time)
  if (gateMove.status === 'inUse' || gateMove.status === 'fresh') return busy
  if (gateMove.status !== 'moved' && gateMove.status !== 'gone') return failed
  const lockMove = moveAside(c, lock, time)
  if (lockMove.status === 'inUse' || lockMove.status === 'fresh') return busy
  if (lockMove.status !== 'moved' && lockMove.status !== 'gone') return failed
  if (gateMove.status === 'gone' && lockMove.status === 'gone') return repaired
  const probe = writeProbe(c, false)
  if (probe.status === 'inUse') return busy
  return probe.status === 'passed' ? repaired : failed
}

const repairCodes = new Set<string>(['LOCK_STUCK', 'RECOVERY_GATE_STUCK', 'SETTINGS_LOCK_STALE', 'TEMP_LEFTOVER', 'QUESTION_PROOF_TORN'])
export const fixDoctor = async (c: Context, isJson: boolean, write: (text: string) => void, test?: DoctorTest): Promise<number> => {
  const r = c.words.doctor.repair
  const safeName = (file: string): string => {
    const name = basename(file)
    const stamp = /\.doctor-\d{8}T\d{9}Z(?:-\d+)?\.aside$/.exec(name)
    const safe = redact(name.slice(0, stamp?.index ?? name.length), c.home, process.platform === 'win32')
    return safe.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8,}/gi, '•••') + (stamp?.[0] ?? '')
  }
  const targets: RepairTarget[] = []
  let checks = await diagnose(c, targets)
  const order = [...repairCodes]
  targets.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code))
  const planned = targets.map(({ code, file }) => ({ code, file: safeName(file) }))
  if (!isJson) for (const item of planned) write(`${r.plan(item.file)} (${item.code})\n`)
  const time = new Date().toISOString().replace(/[-:.]/g, '')
  if (targets.length > 0) await test?.('planned', time)
  const results: (Outcome & { code: string; file: string })[] = []
  // A stale recovery gate may be blocking the shared-lock move itself.
  for (const target of [...targets.filter(target => target.code === 'RECOVERY_GATE_STUCK'), ...targets.filter(target => target.code !== 'RECOVERY_GATE_STUCK')]) {
    const outcome = moveAside(c, target, time, test)
    const file = safeName(target.file)
    const aside = outcome.aside === undefined ? undefined : safeName(outcome.aside)
    results.push({ ...outcome, code: target.code, file, aside })
    if (!isJson) write(`${r.outcome[outcome.status]} — ${file}${aside === undefined ? '' : ` → ${aside}`}${outcome.cause === undefined ? '' : ` — ${outcome.cause}`}\n`)
  }
  const isMoved = results.some(result => result.aside !== undefined)
  const probe: Probe = isMoved ? writeProbe(c, results.some(result => result.code === 'LOCK_STUCK' && result.status === 'failed'), test) : { status: 'notRun' }
  if (isMoved && !isJson) write(`${probe.code === undefined ? '' : `${probe.code} — `}${r.probe[probe.status]}${probe.cause === undefined ? '' : ` — ${probe.cause}`}\n`)
  if (targets.length > 0) {
    const remaining: RepairTarget[] = []
    checks = await diagnose({ ...c, now: Date.now() }, remaining)
    const temps = remaining.filter(target => target.code === 'TEMP_LEFTOVER')
    if (temps.length > 0 && temps.every(target => repairState(c, target) === 'inUse')) {
      checks = checks.filter(check => check.code !== 'TEMP_LEFTOVER')
    }
  }
  const notRepaired = checks.filter(check => check.status === 'finding' && !repairCodes.has(check.code ?? ''))
    .map(({ code, detail, fix }) => ({ code, detail, fix }))
  if (!isJson) for (const item of notRepaired) write(`${r.notRepaired} — ${item.code} ${item.detail ?? ''} — ${item.fix}\n`)
  const output = doctorOutput(checks, c.words, false)
  write(isJson ? `${JSON.stringify({ checks, repairs: { planned, results, notRepaired }, probe })}\n` : output.text)
  if (probe.status === 'unavailable' || results.some(result => result.status === 'unavailable') || output.status === 2) return 2
  return probe.status === 'failed' || results.some(result => result.status === 'failed') ? 1 : output.status
}
