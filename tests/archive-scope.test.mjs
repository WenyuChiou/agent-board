import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const { scanBlocks, takeManualDone, linesOf } = await import('../hooks/blocks.ts')

const NOW = Date.parse('2026-12-10T12:00:00Z')
const REGION = [
  '## demo',
  '<!-- auto session=aaaa0001 agent=antigravity state=waiting updated=2026-12-10T11:55:00Z -->',
  '### Task A (open)',
  '- [x] one',
  '- [ ] two',
  '### Task B (done)',
  '- [x] one',
  '### Task C (done)',
  '- [x] one',
  '### Own task of the block (done)',
  '- [x] one',
  '<!-- /auto session=aaaa0001 -->',
  '',
].join('\n')

// A marker line is never moved alone: every `auto` open line that stays still has its close line.
const isBalanced = text => {
  const lines = linesOf(text)
  const opens = lines.filter(line => /^<!--\s*auto\s/.test(line)).length
  const closes = lines.filter(line => /^<!--\s*\/auto\b/.test(line)).length
  return opens === closes
}

test('#2500: archiving finished hand-kept tasks never moves a closing auto line without its opening line', () => {
  const out = takeManualDone(REGION, NOW, () => undefined, undefined, true)
  assert.ok(isBalanced(out.text), `markers split: ${JSON.stringify(out.text)}`)
  assert.ok(out.entries.every(entry => !/<!--\s*\/?auto\b/.test(entry)), 'an archive entry holds a marker line')
  assert.equal(scanBlocks(linesOf(out.text)).every(span => span.isClosed), true)
})
