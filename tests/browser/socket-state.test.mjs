import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MEMORY, SOCKET_LIMIT, parseDynamicPorts, parseExcludedPorts, parseMemory, recordSocketState, summarizeNetstat } from './socket-state.mjs'

// Synthetic netstat rows only.
const netstat = `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900
  TCP    127.0.0.1:51105        0.0.0.0:0              LISTENING       4100
  TCP    127.0.0.1:51106        127.0.0.1:51105        TIME_WAIT       0
  TCP    127.0.0.1:51107        127.0.0.1:51105        TIME_WAIT       0
  TCP    127.0.0.1:51108        127.0.0.1:51105        ESTABLISHED     4200
  TCP    10.1.0.4:50000         203.0.113.7:443        ESTABLISHED     4300
  TCP    [::]:135               [::]:0                 LISTENING       900
`

test('a socket-limit failure is told from other navigation failures (#1810)', () => {
  assert.ok(SOCKET_LIMIT.test('page.goto: net::ERR_NO_BUFFER_SPACE at http://127.0.0.1:51105/?t=synthetic'))
  assert.ok(SOCKET_LIMIT.test('page.goto: net::ERR_ADDRESS_IN_USE at http://127.0.0.1:1/'))
  assert.ok(!SOCKET_LIMIT.test('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/'))
  assert.ok(!SOCKET_LIMIT.test('Timeout 30000ms exceeded.'))
})

test('the netstat summary counts loopback sockets by state and owner (#1810)', () => {
  assert.deepEqual(summarizeNetstat(netstat), {
    total: 7,
    byState: { LISTENING: 3, TIME_WAIT: 2, ESTABLISHED: 2 },
    loopback: { TIME_WAIT: 2, ESTABLISHED: 1 },
    topOwners: [{ pid: 0, sockets: 2 }, { pid: 4200, sockets: 1 }],
  })
  assert.deepEqual(parseDynamicPorts('Protocol tcp Dynamic Port Range\n---------------------------------\nStart Port      : 49152\nNumber of Ports : 16384\n'), { start: 49152, count: 16384 })
  assert.equal(parseDynamicPorts('nothing here'), null)
})

test('the dynamic port range is read whatever language Windows prints it in (#2448)', () => {
  assert.deepEqual(parseDynamicPorts('\r\n通訊協定 tcp 動態連接埠範圍\r\n---------------------------------\r\n啟始連接埠         : 49152\r\n連接埠數目        : 16384\r\n\r\n'), { start: 49152, count: 16384 })
  assert.equal(parseDynamicPorts('啟始連接埠         : 49152\r\n'), null)
})

test('the port ranges Windows keeps for itself are read whatever language it prints them in (#1810)', () => {
  assert.deepEqual(parseExcludedPorts('\r\nProtocol tcp Port Exclusion Ranges\r\n\r\nStart Port    End Port      \r\n----------    --------      \r\n      5357        5357      \r\n     50000       50059     *\r\n\r\n* - Administered port exclusions.\r\n'), [[5357, 5357], [50000, 50059]])
  assert.deepEqual(parseExcludedPorts('\r\n通訊協定 tcp 連接埠排除範圍\r\n\r\n開始連接埠    結束連接埠      \r\n----------    ----------      \r\n     54888       54987      \r\n'), [[54888, 54987]])
  assert.deepEqual(parseExcludedPorts('nothing here'), [])
  assert.equal(parseMemory('not json'), null)
})

test('a memory query that fails is a failure and no memory of 0 (#1810)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const failed = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', MEMORY.replace('Win32_PerfFormattedData_PerfOS_Memory', 'Win32_NoSuchClass')], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
  assert.equal(failed.status, 1, failed.error?.message ?? failed.stderr)
  assert.equal(parseMemory(failed.stdout), null)
})

test('socket state is recorded only for a socket-limit failure on Windows (#1810)', () => {
  const evidence = mkdtempSync(join(tmpdir(), 'agent-board-socket-state-'))
  try {
    const lines = []
    const print = line => lines.push(line)
    assert.equal(recordSocketState(new Error('Timeout 30000ms exceeded.'), evidence, print), null)
    assert.deepEqual(lines, [])
    const record = recordSocketState(new Error('page.goto: net::ERR_NO_BUFFER_SPACE at http://127.0.0.1:1/'), evidence, print)
    if (process.platform !== 'win32') {
      assert.equal(record, null)
      assert.deepEqual(lines, [])
      assert.deepEqual(readdirSync(evidence), [])
      return
    }
    assert.equal(record.error, 'net::ERR_NO_BUFFER_SPACE')
    // A cold runner can take over 10 s to start netsh or netstat (#2448). What that program would have said is then missing, and
    // the record has to name it and the timeout; any other gap fails.
    const isTimedOut = program => record.errors.some(one => one.includes(program) && one.includes('ETIMEDOUT'))
    assert.ok(record.sockets?.total > 0 || isTimedOut('netstat.exe'), JSON.stringify(record))
    assert.ok(record.dynamicPorts?.count > 0 || isTimedOut('netsh.exe'), JSON.stringify(record))
    assert.ok(Array.isArray(record.excludedPorts) || isTimedOut('netsh.exe'), JSON.stringify(record))
    const memory = record.memoryMb
    assert.ok(memory?.available > 0 && memory.committed > 0 && memory.commitLimit >= memory.committed && memory.nonpagedPool > 0 || isTimedOut('powershell.exe'), JSON.stringify(record))
    assert.deepEqual(readdirSync(evidence), ['socket-state.json'])
    assert.deepEqual(lines, [`socket state (#1810): ${JSON.stringify(record)}`])
  } finally {
    rmSync(evidence, { recursive: true, force: true })
  }
})
