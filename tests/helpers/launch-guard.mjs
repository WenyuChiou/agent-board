// Given to a program with NODE_OPTIONS=--import by tests/helpers/launch-kit.mjs, so it runs before any other code of that
// program and of every Node program that one starts, the page server included.
//
// It lets a test start the board without AGENT_BOARD_TEST_PID, which also turns the version check off (#2619):
// - The program holds a connection to each test process in LAUNCH_GUARD. The system closes it when that process ends, however
//   it ends, and the program then ends itself. No second program watches, and no process id is looked up.
// - The registry has to be on this computer. A connection to any other computer is refused, and the test process ends the
//   program (#2620).
// Without all of that nothing starts: a value that is missing or wrong never means "no guard".
import { writeSync } from 'node:fs'
import { connect, Socket } from 'node:net'
import { isMainThread } from 'node:worker_threads'

const LOCAL = new Set(['127.0.0.1', '::1', 'localhost'])
const end = () => process.kill(process.pid, 'SIGKILL')
const refuse = reason => { writeSync(2, `launch-guard: ${reason}\n`); process.exit(97) }

const holders = (process.env.LAUNCH_GUARD ?? '').split(',').map(text => /^(\d+):([0-9a-f]{32}):([0-9a-f]{32})$/.exec(text))
if (holders.includes(null)) refuse('LAUNCH_GUARD names no test process')
// Whole and as written: the version check asks npm itself when it finds no address it can use.
const registry = process.env.npm_config_registry ?? ''
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(registry) || !URL.canParse(registry)) refuse('npm_config_registry is not on this computer')

// The program says the key and the test process the answer, so each knows the other. Gives back what tells the test process
// something. allowHalfOpen: a test process that ends its side asks this program to end, and sees the connection close only
// once it has.
const hold = ([, port, key, answer]) => new Promise(done => {
  const socket = connect({ host: '127.0.0.1', port: Number(port), allowHalfOpen: true })
  const tell = said => socket.write(`${key}${JSON.stringify(said)}\n`)
  // Another program has the port now and says nothing. Longer than a test may take, so no test passes because of it.
  const limit = setTimeout(end, 120_000)
  let heard = ''
  for (const event of ['error', 'end', 'close']) socket.on(event, end)
  socket.setEncoding('utf8').on('data', text => {
    heard += text
    if (!answer.startsWith(heard)) end() // another program has the port now
    if (heard !== answer) return
    clearTimeout(limit)
    socket.unref()
    done(tell)
  })
  tell({ pid: process.pid, args: process.argv.slice(1) })
})
const held = isMainThread ? await Promise.all(holders.map(hold)) : []

const { connect: open } = Socket.prototype
Socket.prototype.connect = function (...args) {
  // net.connect hands its arguments on as one list: [options, callback].
  const [first, second] = Array.isArray(args[0]) ? args[0] : args
  const host = typeof first === 'object' && first !== null ? first.host : typeof second === 'string' ? second : undefined
  if (host === undefined || LOCAL.has(host)) return open.apply(this, args)
  for (const tell of held) tell({ outside: host })
  throw new Error(`launch-guard: no connection to ${host}`)
}
