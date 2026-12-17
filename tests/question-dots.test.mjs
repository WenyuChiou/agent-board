import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { lastQuestion, lastQuestionInProse } = await import('../hooks/digest.ts')
loader.deregister()

// #2562: a closing question that named a file showed only the part after the file's dot. The
// question is cut at the last dot that ends a sentence, and the dot inside a file name does not.
test('a question that names a file is kept whole (#2562)', () => {
  assert.equal(lastQuestion('Should I check sample.md again?'), 'Should I check sample.md again?')
  assert.equal(lastQuestion('Should I check sample.md again?', true), 'Should I check sample.md again?')
  assert.equal(lastQuestionInProse('Should I check sample.md again?', true), 'Should I check sample.md again?')
  assert.equal(lastQuestion('Should I update README.zh-TW.md too?'), 'Should I update README.zh-TW.md too?')
  assert.equal(lastQuestion('Want me to edit .gitignore?'), 'Want me to edit .gitignore?')
  assert.equal(lastQuestion('Should I open ./scripts/build.mjs or ../docs/a.md?'), 'Should I open ./scripts/build.mjs or ../docs/a.md?')
  assert.equal(lastQuestion('Should I read C:\\Users\\me\\sample.md?'), 'Should I read C:\\Users\\me\\sample.md?')
  // A file name inside code marks is shown without the marks, as before.
  assert.equal(lastQuestion('Should I check `sample.md` again?'), 'Should I check sample.md again?')
  // A Chinese question keeps the name too.
  assert.equal(lastQuestion('要我接著讀 sample.md 嗎？'), '要我接著讀 sample.md 嗎？')
  // A name that ends the sentence before the question is still dropped with that sentence.
  assert.equal(lastQuestion('I updated sample.md. Want me to read it?'), 'Want me to read it?')
  assert.equal(lastQuestion('Updated README.md.\n\nShould I check sample.md again?'), 'Should I check sample.md again?')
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
  assert.equal(lastQuestion('Should I add one more file, e.g. sample.md?'), 'Should I add one more file, e.g. sample.md?')
  assert.equal(lastQuestion('Should I use a hook (e.g., a Stop hook) here?'), 'Should I use a hook (e.g., a Stop hook) here?')
  assert.equal(lastQuestion('Should I stop the old one, i.e. the second run?'), 'Should I stop the old one, i.e. the second run?')
  assert.equal(lastQuestion('Should I keep A vs. B?'), 'Should I keep A vs. B?')
  assert.equal(lastQuestion('Should I follow cf. the spec?'), 'Should I follow cf. the spec?')
  assert.equal(lastQuestion('Should I ask Dr. Yang or Mr. Lee?'), 'Should I ask Dr. Yang or Mr. Lee?')
})

test('a sentence that ends before the question is still dropped (#2562)', () => {
  assert.equal(lastQuestion('Done. Should I also bump the version? Or leave it?'), 'Or leave it?')
  assert.equal(lastQuestion('I read the notes. Should I check sample.md again?'), 'Should I check sample.md again?')
  assert.equal(lastQuestion('It took 20 ms. Should I keep going?'), 'Should I keep going?')
  assert.equal(lastQuestion('I fixed v1.2.3. Ship it?'), 'Ship it?')
  assert.equal(lastQuestion('改好了。要我讀 sample.md 嗎？'), '要我讀 sample.md 嗎？')
  assert.equal(lastQuestion('Hmm... Should I check sample.md again?'), 'Should I check sample.md again?')
  // Nothing asked: a file name ending a statement is not a question.
  assert.equal(lastQuestion('I read sample.md next.'), null)
  assert.equal(lastQuestion('Want me to read it?\n\nI read sample.md.'), null)
})

test('a sentence that a marker followed keeps its boundary, and a name with a capital part stays whole (#2562)', () => {
  assert.equal(lastQuestion('Done.**Should I read the notes?**'), 'Should I read the notes?')
  assert.equal(lastQuestion('Hmm...**Should I check sample.md again?**'), 'Should I check sample.md again?')
  assert.equal(lastQuestion('Ran the job.**Which database first?**\n\n- SQLite\n- PostgreSQL'), 'Which database first?')
  assert.equal(lastQuestion('Should I open Foo.Bar?'), 'Should I open Foo.Bar?')
  assert.equal(lastQuestion('Should I update Config.Json?'), 'Should I update Config.Json?')
  assert.equal(lastQuestion('Should I open Foo.Bar.ts or README.MD?'), 'Should I open Foo.Bar.ts or README.MD?')
  assert.equal(lastQuestion('Should I open v0.26.0 or ./run.sh?'), 'Should I open v0.26.0 or ./run.sh?')
  // A dot before an underscore is a name, not a marker: the question is not cut there.
  assert.match(lastQuestion('Should I clear self._cache?') ?? '', /^Should I clear self\./)
  assert.match(lastQuestion('Should I edit pkg.__init__?') ?? '', /^Should I edit pkg\./)
  // A dot before one star is a glob, not a marker.
  assert.match(lastQuestion('Should I delete a.*b?') ?? '', /^Should I delete a\./)
  assert.match(lastQuestion('Should I check build.*test?') ?? '', /^Should I check build\./)
})

test('a name with a dot keeps its underscores and stars, and only markers around it are dropped (#2562)', () => {
  assert.equal(lastQuestion('Should I edit pkg.__init__?'), 'Should I edit pkg.__init__?')
  assert.equal(lastQuestion('Should I remove archive._draft.md?'), 'Should I remove archive._draft.md?')
  assert.equal(lastQuestion('Should I clear self._cache?'), 'Should I clear self._cache?')
  assert.equal(lastQuestion('Should I delete `a.*b`?'), 'Should I delete a.*b?')
  assert.equal(lastQuestion('Should I check build.*test?'), 'Should I check build.*test?')
  assert.equal(lastQuestion('Should I delete every *.md file?'), 'Should I delete every *.md file?')
  assert.equal(lastQuestion('Should I edit __init__.py?'), 'Should I edit __init__.py?')
  assert.equal(lastQuestion('Would you prefer a.*b or a.*c?\n\n- a.*b\n- a.*c'), 'Would you prefer a.*b or a.*c?')
  assert.equal(lastQuestion('Should I delete logs.*?'), 'Should I delete logs.*?')
  assert.equal(lastQuestion('**I updated progress.md.** Should I push it?'), 'Should I push it?')
  assert.equal(lastQuestion('Should I use **foo.bar**/**bar.baz**?'), 'Should I use foo.bar/bar.baz?')
  assert.equal(lastQuestion('Should I delete src/**/*.log?'), 'Should I delete src/**/*.log?')
  assert.equal(lastQuestion('Should I delete src/**foo.log?'), 'Should I delete src/**foo.log?')
  assert.equal(lastQuestion('Should I check **/x.md?'), 'Should I check **/x.md?')
  assert.equal(lastQuestion('Should I use **build.*test**/results.json?'), 'Should I use build.*test/results.json?')
  assert.equal(lastQuestion('Should I edit __init__.py or pkg.__init__?'), 'Should I edit __init__.py or pkg.__init__?')
  assert.equal(lastQuestion('**Should I push this?'), 'Should I push this?')
  assert.equal(lastQuestion('Should I open foo**bar.log or baz**qux.log?'), 'Should I open foo**bar.log or baz**qux.log?')
  assert.equal(lastQuestion('Should I keep **A**or**B**?'), 'Should I keep AorB?')
  assert.equal(lastQuestion('Should I rename _private_name_ or wait?'), 'Should I rename _private_name_ or wait?')
  assert.equal(lastQuestion('Should I match *test*unit* or wait?'), 'Should I match *test*unit* or wait?')
  assert.equal(lastQuestion('Should I mark it *Done.* or wait?'), 'Should I mark it *Done.* or wait?')
  assert.equal(lastQuestion('Should I ignore **/test**?'), 'Should I ignore **/test**?')
  assert.equal(lastQuestion('Should I skip **/node_modules**?'), 'Should I skip **/node_modules**?')
  assert.equal(lastQuestion('**Done.**Should I push?'), 'Should I push?')
  assert.equal(lastQuestion('Done.**Should I push?**'), 'Should I push?')
  assert.equal(lastQuestion('Done. _Config.py exists?'), '_Config.py exists?')
  assert.equal(lastQuestion('Done. *Test.py exists?'), '*Test.py exists?')
  assert.equal(lastQuestion('Done. **test.log exists?'), '**test.log exists?')
  assert.equal(lastQuestion('Done...Should I push it?'), 'Should I push it?')
  assert.equal(lastQuestion('Hmm...Should I check sample.md again?'), 'Should I check sample.md again?')
  assert.equal(lastQuestion('Should I open ../notes.md?'), 'Should I open ../notes.md?')
  assert.equal(lastQuestion('Should I open foo..json or foo.._bar?'), 'Should I open foo..json or foo.._bar?')
  assert.equal(lastQuestion('Should I open foo.é or résumé.pdf?'), 'Should I open foo.é or résumé.pdf?')
  assert.equal(lastQuestion('Would you prefer automatic or manual mode?\n\n- *Automatic mode is already enabled.*\n- *Manual mode is unavailable.*'), null)
  assert.equal(lastQuestion('Which one should I delete?\n\n- *Postgres*\n- *SQLite*'), 'Which one should I delete?')
  assert.equal(lastQuestion('Which pattern should I delete?\n\n- logs.*\n- tmp.*'), 'Which pattern should I delete?')
  // Italics around a whole item make it a note when its words end a sentence, whatever its first letter, as on main.
  assert.equal(lastQuestion('Which platform should I build for?\n\n- *macOS is already selected.*\n- *iOS is unavailable.*'), null)
  assert.equal(lastQuestion('Which platform should I build for?\n\n1. *macOS is already selected.*\n2. *iOS is unavailable.*'), null)
  assert.equal(lastQuestion('Which pattern should I delete?\n\n- *error logs.*\n- tmp.*'), null)
  // Bold left after a sentence's dot with no partner still ends that sentence.
  assert.equal(lastQuestion('Done.**test.log exists?'), '**test.log exists?')
  assert.equal(lastQuestion('Done.**Should I push?'), '**Should I push?')
  assert.equal(lastQuestion('Should I use foo.*Test* or wait?'), 'Should I use foo.*Test* or wait?')
  assert.equal(lastQuestion('Should I rename `_file_name_` to `file_name`?'), 'Should I rename _file_name_ to file_name?')
  assert.equal(lastQuestion('Should I edit `__init__`?'), 'Should I edit __init__?')
  assert.equal(lastQuestion('**Should I edit `pkg.__init__`?**'), 'Should I edit pkg.__init__?')
  assert.equal(lastQuestion('Should I run the tests matching .*Test?'), 'Should I run the tests matching .*Test?')
  assert.equal(lastQuestion('Should I use .*Test.* or wait?'), 'Should I use .*Test.* or wait?')
  assert.equal(lastQuestion('Should I use foo.*Test.* or wait?'), 'Should I use foo.*Test.* or wait?')
  assert.equal(lastQuestion('Should I pass *args or rename _private?'), 'Should I pass *args or rename _private?')
  // Markers around the name, or around the whole question, are still emphasis.
  assert.equal(lastQuestion('Should I delete **old.log**?'), 'Should I delete old.log?')
  assert.equal(lastQuestion('**Should I delete old.log**?'), 'Should I delete old.log?')
  assert.equal(lastQuestion('**Should I delete old.log?**'), 'Should I delete old.log?')
  assert.equal(lastQuestion('Should I open _notes.md_?'), 'Should I open notes.md?')
  assert.equal(lastQuestion('_Should I open notes.md?_'), 'Should I open notes.md?')
})
