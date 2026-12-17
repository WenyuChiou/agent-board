import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { lastQuestion, lastQuestionInProse } = await import('../hooks/digest.ts')
loader.deregister()

// #2562: a real OpenCode turn ended on `Want me to read progress.md next?` and the card showed `md next?`. The
// closing question is cut at the last dot that ends a sentence, and the dot inside a file name does not.
test('a question that names a file is kept whole (#2562)', () => {
  assert.equal(lastQuestion('Want me to read progress.md next?'), 'Want me to read progress.md next?')
  assert.equal(lastQuestion('Want me to read progress.md next?', true), 'Want me to read progress.md next?')
  assert.equal(lastQuestionInProse('Want me to read progress.md next?', true), 'Want me to read progress.md next?')
  assert.equal(lastQuestion('Should I update README.zh-TW.md too?'), 'Should I update README.zh-TW.md too?')
  assert.equal(lastQuestion('Want me to edit .gitignore?'), 'Want me to edit .gitignore?')
  assert.equal(lastQuestion('Should I open ./scripts/build.mjs or ../docs/a.md?'), 'Should I open ./scripts/build.mjs or ../docs/a.md?')
  assert.equal(lastQuestion('Should I read C:\\Users\\me\\progress.md?'), 'Should I read C:\\Users\\me\\progress.md?')
  // A file name inside code marks is shown without the marks, as before.
  assert.equal(lastQuestion('Want me to read `progress.md` next?'), 'Want me to read progress.md next?')
  // A Chinese question keeps the name too.
  assert.equal(lastQuestion('要我接著讀 progress.md 嗎？'), '要我接著讀 progress.md 嗎？')
  // A name that ends the sentence before the question is still dropped with that sentence.
  assert.equal(lastQuestion('I updated progress.md. Want me to read it?'), 'Want me to read it?')
  assert.equal(lastQuestion('Updated README.md.\n\nWant me to read progress.md next?'), 'Want me to read progress.md next?')
})

test('a version, an address and a number keep their dots in the question (#2562)', () => {
  assert.equal(lastQuestion('Should I tag v1.2.3 now?'), 'Should I tag v1.2.3 now?')
  assert.equal(lastQuestion('Tests pass. Should I ship 1.19.3 or 2.0.0-rc.1?'), 'Should I ship 1.19.3 or 2.0.0-rc.1?')
  assert.equal(lastQuestion('Is the budget $1.50 per run?'), 'Is the budget $1.50 per run?')
  assert.equal(lastQuestion('Should I open example.com/docs/a.html?'), 'Should I open example.com/docs/a.html?')
  assert.equal(lastQuestion('Done. Can you open https://example.com/a.b/c.html next?'), 'Can you open https://example.com/a.b/c.html next?')
  assert.equal(lastQuestion('Done.\n\nShould I use http://127.0.0.1:5173/index.html?'), 'Should I use http://127.0.0.1:5173/index.html?')
})

test('a common abbreviation does not end the sentence before the question (#2562)', () => {
  assert.equal(lastQuestion('Should I add one more file, e.g. progress.md?'), 'Should I add one more file, e.g. progress.md?')
  assert.equal(lastQuestion('Should I use a hook (e.g., a Stop hook) here?'), 'Should I use a hook (e.g., a Stop hook) here?')
  assert.equal(lastQuestion('Should I stop the old one, i.e. the second run?'), 'Should I stop the old one, i.e. the second run?')
  assert.equal(lastQuestion('Should I keep A vs. B?'), 'Should I keep A vs. B?')
  assert.equal(lastQuestion('Should I follow cf. the spec?'), 'Should I follow cf. the spec?')
  assert.equal(lastQuestion('Should I ask Dr. Yang or Mr. Lee?'), 'Should I ask Dr. Yang or Mr. Lee?')
})

test('a sentence that ends before the question is still dropped (#2562)', () => {
  assert.equal(lastQuestion('Done. Should I also bump the version? Or leave it?'), 'Or leave it?')
  assert.equal(lastQuestion('I read the notes. Want me to read progress.md next?'), 'Want me to read progress.md next?')
  assert.equal(lastQuestion('It took 20 ms. Should I keep going?'), 'Should I keep going?')
  assert.equal(lastQuestion('I fixed v1.2.3. Ship it?'), 'Ship it?')
  assert.equal(lastQuestion('改好了。要我讀 progress.md 嗎？'), '要我讀 progress.md 嗎？')
  assert.equal(lastQuestion('Hmm... Want me to read progress.md next?'), 'Want me to read progress.md next?')
  // Nothing asked: a file name ending a statement is not a question.
  assert.equal(lastQuestion('I read progress.md next.'), null)
  assert.equal(lastQuestion('Want me to read it?\n\nI read progress.md.'), null)
})
