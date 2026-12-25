import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recentInboxFiles } from '../scripts/inbox-files.ts'
import { immutableQuestionFiles } from '../scripts/question-files.ts'
import { watchBoard } from '../scripts/board-watch.ts'

const kinds = [
  { name: 'inbox', create: options => recentInboxFiles(options), value: result => result[0]?.body },
  { name: 'question', create: options => immutableQuestionFiles({ ...options, parse: text => text }), value: result => result?.[0] },
]

const until = async (check, label) => {
  for (const end = Date.now() + 2000; Date.now() < end; await new Promise(done => setTimeout(done, 20))) if (check()) return
  assert.fail(label)
}

for (const kind of kinds) {
  test(`the ${kind.name} watcher stops watching its folder when it is removed and watches it again when it returns`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-removed-watch-'))
    const directory = join(root, 'files')
    const watchers = []
    mkdirSync(directory)
    writeFileSync(join(directory, 'one.json'), 'before')
    const reader = kind.create({
      directory, isPersistent: true, accepts: name => name.endsWith('.json'),
      watchFiles: (folder, listener) => {
        const current = watch(folder, listener)
        current.on('close', () => { current.isClosed = true })
        watchers.push(current)
        return current
      },
    })
    try {
      assert.equal(kind.value(reader.read(false)), 'before')
      assert.equal(watchers.length, 1)
      assert.notEqual(watchers[0].isClosed, true)
      rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
      await until(() => watchers[0].isClosed === true, 'the watcher of the removed folder was closed')
      mkdirSync(directory)
      writeFileSync(join(directory, 'one.json'), 'after')
      assert.equal(kind.value(reader.read(false)), 'after')
      assert.equal(watchers.length, 2)
      assert.notEqual(watchers[1].isClosed, true)
    } finally {
      reader.close()
      for (const current of watchers) current.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  test(`the ${kind.name} watcher of a folder that was removed and made again at once is closed on its next event, and the new folder is watched (#2694)`, () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-remade-watch-'))
    const directory = join(root, 'files')
    const watchers = []
    mkdirSync(directory)
    writeFileSync(join(directory, 'one.json'), 'before')
    const reader = kind.create({
      directory, isPersistent: true, accepts: name => name.endsWith('.json'),
      watchFiles: (_folder, listener) => {
        const current = Object.assign(new EventEmitter(), { listener, isClosed: false, close() { this.isClosed = true; this.emit('close') }, unref() {} })
        watchers.push(current)
        return current
      },
    })
    try {
      assert.equal(kind.value(reader.read(false)), 'before')
      // An event of the folder that is still the same one leaves its watch open.
      watchers[0].listener('rename', null)
      assert.equal(watchers[0].isClosed, false)
      renameSync(directory, join(root, 'old'))
      mkdirSync(directory)
      writeFileSync(join(directory, 'one.json'), 'after')
      watchers[0].listener('rename', null)
      assert.equal(watchers[0].isClosed, true)
      assert.equal(kind.value(reader.read(false)), 'after')
      assert.equal(watchers.length, 2)
      assert.equal(watchers[1].isClosed, false)
    } finally {
      reader.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test(`an old ${kind.name} watcher cannot close its replacement`, () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-old-watch-'))
    const directory = join(root, 'files')
    const watchers = []
    mkdirSync(directory)
    writeFileSync(join(directory, 'one.json'), 'before')
    const reader = kind.create({
      directory, isPersistent: true, accepts: name => name.endsWith('.json'),
      watchFiles: (_folder, listener) => {
        const current = new EventEmitter()
        current.close = () => { current.isClosed = true; current.emit('close') }
        current.unref = () => {}
        current.changed = name => listener('rename', name)
        watchers.push(current)
        return current
      },
    })
    try {
      assert.equal(kind.value(reader.read(false)), 'before')
      renameSync(directory, join(root, 'old'))
      mkdirSync(directory)
      writeFileSync(join(directory, 'one.json'), 'after')
      assert.equal(kind.value(reader.read(false)), 'after')
      assert.equal(watchers.length, 2)
      rmSync(directory, { recursive: true, force: true })
      watchers[0].changed('files')
      watchers[0].emit('error', new Error('late old watcher error'))
      assert.notEqual(watchers[1].isClosed, true)
    } finally {
      reader.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test(`the ${kind.name} reader reads a replaced folder again when its file number differs only past 2^53 (#1498)`, () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-file-number-'))
    const directory = join(root, 'files')
    mkdirSync(directory)
    writeFileSync(join(directory, 'one.json'), 'before')
    // Windows gives folders 64-bit file numbers. These two are one Number, so only the exact
    // number tells the new folder from the old one; both are made in the same clock tick.
    let number = 2n ** 60n
    const realStat = fs.statSync
    fs.statSync = (path, options) => {
      const found = realStat(path, options)
      if (path !== directory) return found
      const same = options?.bigint === true
        ? { ino: number, birthtimeMs: 1000n, birthtimeNs: 1000000000n }
        : { ino: Number(number), birthtimeMs: 1000 }
      return Object.assign(Object.create(Object.getPrototypeOf(found)), found, same)
    }
    syncBuiltinESMExports()
    const reader = kind.create({
      directory, isPersistent: true, accepts: name => name.endsWith('.json'),
      watchFiles: () => {
        const current = new EventEmitter()
        current.close = () => current.emit('close')
        current.unref = () => {}
        return current
      },
    })
    try {
      assert.equal(kind.value(reader.read(false)), 'before')
      renameSync(directory, join(root, 'old'))
      mkdirSync(directory)
      writeFileSync(join(directory, 'one.json'), 'after')
      number += 1n
      assert.equal(kind.value(reader.read(false)), 'after')
    } finally {
      reader.close()
      fs.statSync = realStat
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('board watch marked deaf is armed again with doubling delay and resets after a good stretch (#2153)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-watch-rearm-'))
  const progress = join(root, 'progress.md')
  const inbox = join(root, 'progress-inbox')
  writeFileSync(progress, '# Project\n')
  const watchers = []
  let throwNext = false
  let fails = 0
  let rearms = 0
  const boardWatch = watchBoard({
    progress,
    inbox,
    deafMs: 25,
    rearmMinMs: 50,
    rearmMaxMs: 200,
    rearmResetMs: 140,
    onChange: () => {},
    onFail: () => { fails += 1 },
    onRearm: () => { rearms += 1 },
    watch: directory => {
      if (!existsSync(directory)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      if (throwNext) {
        throwNext = false
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      const current = Object.assign(new EventEmitter(), { isClosed: false, close() { this.isClosed = true }, unref() {} })
      watchers.push(current)
      return current
    },
  })
  try {
    assert.equal(boardWatch.isWatching(), true)
    assert.equal(watchers.length, 1)
    // Stamp changes with no watch event -> fails after deafMs, then schedules first re-arm (will throw once and double).
    throwNext = true
    writeFileSync(progress, '# Project\nChanged\n')
    boardWatch.probe()
    await until(() => fails === 1 && !boardWatch.isWatching(), 'watch marked deaf after silence')
    // Failed first re-arm keeps onFail count at 1 and doubles delay before second re-arm succeeds.
    await until(() => rearms === 1 && boardWatch.isWatching(), 'watch armed again on doubled backoff')
    assert.equal(fails, 1)
    assert.equal(watchers.length, 2)
    // Stay healthy past rearmResetMs, probe to record the good stretch, then fail again and confirm re-arm.
    await new Promise(done => setTimeout(done, 170))
    boardWatch.probe()
    watchers[1].emit('error', new Error('ENOSPC'))
    assert.equal(fails, 2)
    assert.equal(boardWatch.isWatching(), false)
    await until(() => rearms === 2 && boardWatch.isWatching(), 'watch armed again after good stretch reset')
    boardWatch.close()
    assert.equal(boardWatch.isWatching(), false)
  } finally {
    boardWatch.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the board watch closes the watch of a removed folder on its next event and watches again after the wait (#2675)', async () => {
  // An event names no file, or a file of its folder, removed with it.
  for (const isNamed of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-watch-gone-'))
    const folder = join(root, 'home')
    const progress = join(folder, 'progress.md')
    const inbox = join(folder, 'progress-inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(progress, '# Project\n')
    const watchers = []
    const boardWatch = watchBoard({
      progress, inbox, deafMs: 25, rearmMinMs: 50, rearmMaxMs: 200, rearmResetMs: 140,
      onChange: () => {}, onFail: () => {}, onRearm: () => {},
      watch: (directory, listener) => {
        if (!existsSync(directory)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        const current = Object.assign(new EventEmitter(), { directory, listener, isClosed: false, close() { this.isClosed = true }, unref() {} })
        watchers.push(current)
        return current
      },
    })
    try {
      assert.equal(watchers.length, 2)
      const [home, inboxWatch] = watchers
      // The inbox folder alone removed: only its watch closes.
      rmSync(inbox, { recursive: true, force: true })
      inboxWatch.listener('rename', isNamed ? 'codex-turn-1.json' : null)
      assert.equal(inboxWatch.isClosed, true)
      assert.equal(home.isClosed, false)
      // The whole folder removed: both watches close.
      rmSync(folder, { recursive: true, force: true })
      home.listener('rename', isNamed ? 'progress.md' : null)
      assert.equal(home.isClosed, true)
      assert.equal(boardWatch.isWatching(), false)
      mkdirSync(inbox, { recursive: true })
      writeFileSync(progress, '# Project\n')
      await until(() => boardWatch.isWatching(), 'the returned folder was watched again')
      assert.equal(watchers.at(-1).isClosed, false)
    } finally {
      boardWatch.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('the board watch closes the watch of a folder that was removed and made again at once, and watches the new folder (#2694)', async () => {
  for (const isNamed of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-watch-remade-'))
    const folder = join(root, 'home')
    const progress = join(folder, 'progress.md')
    const inbox = join(folder, 'progress-inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(progress, '# Project\n')
    const watchers = []
    let changes = 0
    const boardWatch = watchBoard({
      progress, inbox, deafMs: 25, rearmMinMs: 50, rearmMaxMs: 200, rearmResetMs: 140,
      onChange: () => { changes += 1 }, onFail: () => {}, onRearm: () => {},
      watch: (directory, listener) => {
        if (!existsSync(directory)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        const current = Object.assign(new EventEmitter(), { directory, listener, isClosed: false, close() { this.isClosed = true }, unref() {} })
        watchers.push(current)
        return current
      },
    })
    const opened = directory => watchers.filter(one => one.directory === directory && !one.isClosed)
    try {
      const [home, inboxWatch] = watchers
      const inboxName = isNamed ? 'codex-turn-1.json' : null
      // Events of folders that are still the same ones leave both watches open.
      home.listener('rename', isNamed ? 'progress.md' : null)
      inboxWatch.listener('rename', inboxName)
      assert.deepEqual([home.isClosed, inboxWatch.isClosed, watchers.length], [false, false, 2])
      // The inbox folder made again: its new folder is watched at once, and what is in it is read.
      renameSync(inbox, join(root, 'old-inbox'))
      mkdirSync(inbox)
      changes = 0
      inboxWatch.listener('rename', inboxName)
      assert.equal(inboxWatch.isClosed, true)
      assert.deepEqual([opened(inbox).length, opened(folder).length, boardWatch.isWatching()], [1, 1, true])
      assert.equal(changes, 1)
      opened(inbox)[0].listener('rename', inboxName)
      assert.equal(changes, 2)
      // The whole folder made again: both watches close, and both new folders are watched after the wait.
      renameSync(folder, join(root, 'old-home'))
      mkdirSync(inbox, { recursive: true })
      writeFileSync(progress, '# Project\n')
      home.listener('rename', isNamed ? 'progress.md' : null)
      assert.deepEqual([opened(inbox).length, opened(folder).length, boardWatch.isWatching()], [0, 0, false])
      await until(() => boardWatch.isWatching(), 'the new folder was watched')
      assert.deepEqual([opened(inbox).length, opened(folder).length], [1, 1])
    } finally {
      boardWatch.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
})
