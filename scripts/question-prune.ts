import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { captureCovers, captureHashOf, capturePath, isQuestionProof, isTornLedger, ledgerLeftovers, parseCapture, parseQuestions, prunableProofs, QUESTION_FILES_KEPT, questionProofOf, questionProofPath, questionsPath } from '../hooks/questions'
import type { HeldCapture, HeldProof, QuestionProofs } from '../hooks/questions'
import { answeredPath, parseAnswered } from '../hooks/view'
import { withLocalLock } from './local-lock'

// Cap removals per sweep so large cleanup passes finish promptly without starving other work.
export const PRUNED_PER_SWEEP = 200
export const questionFilesLockPath = (path: string): string => `${questionsPath(path)}.agent-board-lock`

export type PruneQuestionFilesOptions = {
  path: string
  now: number
  lockWaitMs?: number
  hasPending?: () => boolean
  beforeSweepCommit?: () => void
  beforeUnlink?: (file: string) => void
  onInvalidCapture?: (name: string) => void
  onInvalidProof?: (name: string) => void
  onRemoved?: (names: readonly string[]) => void
}

export type PruneQuestionFilesResult = {
  removed: number
  leftoversRemoved: number
  capturesRemoved: number
  proofsRemoved: number
  abortedReason?: string
}

type ReadFileResult = { ok: true; text: string } | { ok: false }
type AnsweredSnapshot = { exists: boolean; text: string; answered: string[] }

const errorCode = (error: unknown): string | undefined =>
  error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined

const readRegularText = (file: string): ReadFileResult => {
  try {
    if (!lstatSync(file).isFile()) return { ok: false }
    return { ok: true, text: readFileSync(file, 'utf8') }
  } catch {
    return { ok: false }
  }
}

const readAnsweredSnapshot = (file: string): AnsweredSnapshot | null => {
  try {
    if (!lstatSync(file).isFile()) return null
    const text = readFileSync(file, 'utf8')
    const parsed = parseAnswered(text)
    return parsed === null ? null : { exists: true, text, answered: parsed }
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? { exists: false, text: '', answered: [] } : null
  }
}

const unlinkVerifiedFile = (file: string, options: PruneQuestionFilesOptions): 'removed' | 'enoent' | 'error' => {
  try {
    if (!lstatSync(file).isFile()) return 'error'
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'enoent' : 'error'
  }
  options.beforeUnlink?.(file)
  try {
    unlinkSync(file)
    return 'removed'
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'enoent' : 'error'
  }
}

const resultOf = (leftoversRemoved: number, capturesRemoved: number, proofsRemoved: number, abortedReason?: string): PruneQuestionFilesResult => ({
  removed: leftoversRemoved + capturesRemoved + proofsRemoved,
  leftoversRemoved,
  capturesRemoved,
  proofsRemoved,
  ...(abortedReason === undefined ? {} : { abortedReason }),
})

const abortPrune = (options: PruneQuestionFilesOptions, removedNames: readonly string[], leftoversRemoved: number, reason: string, capturesRemoved = 0, proofsRemoved = 0): PruneQuestionFilesResult => {
  if (removedNames.length > 0) options.onRemoved?.(removedNames)
  return resultOf(leftoversRemoved, capturesRemoved, proofsRemoved, reason)
}

const isLeftoverName = (ledgerBase: string, name: string): boolean =>
  name.startsWith(`${ledgerBase}.torn-`) || name.startsWith(`${ledgerBase}.tmp-`) || (name.startsWith(`${ledgerBase}.`) && name.endsWith('.board-tmp'))

const sweepLeftovers = (dir: string, leftoverNames: readonly string[], options: PruneQuestionFilesOptions, removedNames: string[]): { removed: number; aborted: boolean } => {
  const entries: { name: string; mtimeMs: number }[] = []
  for (const name of leftoverNames) {
    try {
      const stat = lstatSync(join(dir, name))
      if (stat.isFile()) entries.push({ name, mtimeMs: stat.mtimeMs })
    } catch {}
  }
  const leftovers = ledgerLeftovers(options.path, entries, options.now)
  const torn = leftovers.torn.slice(0, PRUNED_PER_SWEEP)
  let temps = leftovers.temps.slice(0, Math.max(0, PRUNED_PER_SWEEP - torn.length))
  if (temps.length > 0) {
    const ledger = readRegularText(questionsPath(options.path))
    if (!ledger.ok || parseQuestions(ledger.text, false) === null) temps = []
  }
  const verified: string[] = []
  for (const name of torn) {
    const body = readRegularText(join(dir, name))
    if (body.ok && isTornLedger(body.text)) verified.push(name)
  }
  verified.push(...temps)
  let removed = 0
  for (const name of verified) {
    const outcome = unlinkVerifiedFile(join(dir, name), options)
    if (outcome === 'removed') {
      removed += 1
      removedNames.push(name)
    } else if (outcome === 'error') {
      return { removed, aborted: true }
    }
  }
  return { removed, aborted: false }
}

const readHeldCaptures = (dir: string, path: string, captureNames: readonly string[], onInvalid?: (name: string) => void): HeldCapture[] | null => {
  const held: HeldCapture[] = []
  for (const name of captureNames) {
    const hash = captureHashOf(path, name)
    if (hash === null) continue
    try {
      const stat = lstatSync(join(dir, name))
      const capture = stat.isFile() ? parseCapture(readFileSync(join(dir, name), 'utf8'), hash) : null
      if (capture === null) {
        onInvalid?.(name)
        return null
      }
      held.push({ hash, mtimeMs: stat.mtimeMs, capture })
    } catch {
      onInvalid?.(name)
      return null
    }
  }
  return held
}

const readHeldProofs = (dir: string, path: string, proofNames: readonly string[], onInvalid?: (name: string) => void): HeldProof[] | null => {
  const held: HeldProof[] = []
  for (const name of proofNames) {
    const proof = questionProofOf(path, name)
    if (proof === null) continue
    try {
      const stat = lstatSync(join(dir, name))
      if (!stat.isFile() || !isQuestionProof(readFileSync(join(dir, name), 'utf8'), proof.kind, proof.hash)) {
        onInvalid?.(name)
        return null
      }
      held.push({ ...proof, mtimeMs: stat.mtimeMs })
    } catch {
      onInvalid?.(name)
      return null
    }
  }
  return held
}

// Prunes redundant question captures, proofs, and stale ledger leftovers for `options.path`
// without removing unresolved question evidence or racing in-flight ledger updates.
export const pruneQuestionFiles = (options: PruneQuestionFilesOptions): PruneQuestionFilesResult => {
  if (options.hasPending?.()) return resultOf(0, 0, 0, 'pending')

  const dir = dirname(options.path)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return resultOf(0, 0, 0, 'list-failed')
  }

  const ledgerFile = questionsPath(options.path)
  const ledgerBase = basename(ledgerFile)
  const leftoverNames: string[] = []
  const captureNames: string[] = []
  const retiredProofNames: string[] = []
  const consumedProofNames: string[] = []
  for (const name of names) {
    if (isLeftoverName(ledgerBase, name)) leftoverNames.push(name)
    else if (captureHashOf(options.path, name) !== null) captureNames.push(name)
    else {
      const proof = questionProofOf(options.path, name)
      if (proof?.kind === 'retired') retiredProofNames.push(name)
      else if (proof?.kind === 'consumed') consumedProofNames.push(name)
    }
  }

  const initialCaptureSet = new Set(captureNames)
  const removedNames: string[] = []
  const leftoverPass = leftoverNames.length === 0 ? { removed: 0, aborted: false } : sweepLeftovers(dir, leftoverNames, options, removedNames)
  if (leftoverPass.aborted) return abortPrune(options, removedNames, leftoverPass.removed, 'leftover-error')
  if (leftoverPass.removed >= PRUNED_PER_SWEEP || (captureNames.length <= QUESTION_FILES_KEPT && retiredProofNames.length <= QUESTION_FILES_KEPT && consumedProofNames.length <= QUESTION_FILES_KEPT)) {
    if (removedNames.length > 0) options.onRemoved?.(removedNames)
    return resultOf(leftoverPass.removed, 0, 0)
  }
  const allowance = PRUNED_PER_SWEEP - leftoverPass.removed

  const heldCaptures = readHeldCaptures(dir, options.path, captureNames, options.onInvalidCapture)
  if (heldCaptures === null) return abortPrune(options, removedNames, leftoverPass.removed, 'invalid-capture')
  const heldProofs = readHeldProofs(dir, options.path, [...retiredProofNames, ...consumedProofNames], options.onInvalidProof)
  if (heldProofs === null) return abortPrune(options, removedNames, leftoverPass.removed, 'invalid-proof')

  const ledgerRead = readRegularText(ledgerFile)
  const ledger = ledgerRead.ok ? parseQuestions(ledgerRead.text, false) : null
  if (!ledgerRead.ok || ledger === null) return abortPrune(options, removedNames, leftoverPass.removed, 'ledger-unreadable')

  const answeredFile = answeredPath(options.path)
  const answeredState = readAnsweredSnapshot(answeredFile)
  if (answeredState === null) return abortPrune(options, removedNames, leftoverPass.removed, 'answered-unreadable')

  const retiredHashes = heldProofs.filter(one => one.kind === 'retired').map(one => one.hash)
  const covers = captureCovers(ledger, heldCaptures, retiredHashes)
  const doomedProofs = prunableProofs(ledger, heldCaptures.map(one => one.capture), answeredState.answered, heldProofs)
  const plannedCaptures = covers.slice(0, allowance)
  const plannedProofs = doomedProofs.slice(0, Math.max(0, allowance - plannedCaptures.length))
  if (plannedCaptures.length === 0 && plannedProofs.length === 0) {
    if (removedNames.length > 0) options.onRemoved?.(removedNames)
    return resultOf(leftoverPass.removed, 0, 0)
  }

  const checks = new Map<string, { name: string; hash: string; kind: keyof QuestionProofs | null }>()
  for (const one of plannedCaptures) {
    const targetFile = capturePath(options.path, one.hash)
    checks.set(targetFile, { name: basename(targetFile), hash: one.hash, kind: null })
    if (one.cover !== null) {
      const coverFile = capturePath(options.path, one.cover)
      checks.set(coverFile, { name: basename(coverFile), hash: one.cover, kind: null })
    }
    if (one.retired !== null) {
      const retiredFile = questionProofPath(options.path, 'retired', one.retired)
      checks.set(retiredFile, { name: basename(retiredFile), hash: one.retired, kind: 'retired' })
    }
  }
  for (const proof of plannedProofs) {
    const proofFile = questionProofPath(options.path, proof.kind, proof.hash)
    checks.set(proofFile, { name: basename(proofFile), hash: proof.hash, kind: proof.kind })
  }

  options.beforeSweepCommit?.()

  type CommitOutcome = {
    aborted?: string
    capturesRemoved: number
    proofsRemoved: number
  }
  let commit: CommitOutcome
  try {
    commit = withLocalLock(questionFilesLockPath(options.path), (): CommitOutcome => {
      if (options.hasPending?.()) return { aborted: 'pending', capturesRemoved: 0, proofsRemoved: 0 }

      let latestNames: string[]
      try {
        latestNames = readdirSync(dir)
      } catch {
        return { aborted: 'list-failed', capturesRemoved: 0, proofsRemoved: 0 }
      }
      for (const name of latestNames) {
        if (captureHashOf(options.path, name) !== null && !initialCaptureSet.has(name)) {
          return { aborted: 'changed', capturesRemoved: 0, proofsRemoved: 0 }
        }
      }

      for (const [checked, check] of checks) {
        const body = readRegularText(checked)
        const isValid = body.ok && (check.kind === null ? parseCapture(body.text, check.hash) !== null : isQuestionProof(body.text, check.kind, check.hash))
        if (!isValid) {
          if (check.kind === null) options.onInvalidCapture?.(check.name)
          else options.onInvalidProof?.(check.name)
          return { aborted: 'recheck-failed', capturesRemoved: 0, proofsRemoved: 0 }
        }
      }

      const latestLedger = readRegularText(ledgerFile)
      if (!latestLedger.ok || latestLedger.text !== ledgerRead.text) return { aborted: 'changed', capturesRemoved: 0, proofsRemoved: 0 }
      const latestAnswered = readAnsweredSnapshot(answeredFile)
      if (latestAnswered === null || latestAnswered.exists !== answeredState.exists || latestAnswered.text !== answeredState.text) {
        return { aborted: 'changed', capturesRemoved: 0, proofsRemoved: 0 }
      }

      let capturesRemoved = 0
      for (const one of plannedCaptures) {
        const file = capturePath(options.path, one.hash)
        const outcome = unlinkVerifiedFile(file, options)
        if (outcome === 'removed') {
          capturesRemoved += 1
          removedNames.push(basename(file))
        } else if (outcome === 'error') {
          return { aborted: 'unlink-error', capturesRemoved, proofsRemoved: 0 }
        }
      }

      let proofsRemoved = 0
      for (const proof of plannedProofs) {
        const file = questionProofPath(options.path, proof.kind, proof.hash)
        const outcome = unlinkVerifiedFile(file, options)
        if (outcome === 'removed') {
          proofsRemoved += 1
          removedNames.push(basename(file))
        } else if (outcome === 'error') {
          return { aborted: 'unlink-error', capturesRemoved, proofsRemoved }
        }
      }

      return { capturesRemoved, proofsRemoved }
    }, { waitMs: options.lockWaitMs ?? 50, reclaimGone: true })
  } catch {
    return abortPrune(options, removedNames, leftoverPass.removed, 'locked')
  }

  if (commit.aborted !== undefined) {
    return abortPrune(options, removedNames, leftoverPass.removed, commit.aborted, commit.capturesRemoved, commit.proofsRemoved)
  }

  if (removedNames.length > 0) options.onRemoved?.(removedNames)
  return resultOf(leftoverPass.removed, commit.capturesRemoved, commit.proofsRemoved)
}
