import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const makePe = ({ characteristics = 0x0022, rsrcText = '', exportNames = [], importDll = '' } = {}) => {
  const buf = Buffer.alloc(4096)
  buf[0] = 0x4d
  buf[1] = 0x5a
  const peOff = 0x80
  buf.writeUInt32LE(peOff, 0x3c)
  buf.write('PE\0\0', peOff, 'latin1')
  buf.writeUInt16LE(0x8664, peOff + 4)
  buf.writeUInt16LE(2, peOff + 6)
  buf.writeUInt16LE(240, peOff + 20)
  buf.writeUInt16LE(characteristics, peOff + 22)
  const optOff = peOff + 24
  buf.writeUInt16LE(0x020b, optOff)
  buf.writeUInt32LE(16, optOff + 108)
  const secOff = optOff + 240
  buf.write('.rdata\0\0', secOff, 'latin1')
  buf.writeUInt32LE(0x400, secOff + 8)
  buf.writeUInt32LE(0x1000, secOff + 12)
  buf.writeUInt32LE(0x400, secOff + 16)
  buf.writeUInt32LE(0x400, secOff + 20)
  buf.write('.rsrc\0\0\0', secOff + 40, 'latin1')
  buf.writeUInt32LE(0x800, secOff + 48)
  buf.writeUInt32LE(0x2000, secOff + 52)
  buf.writeUInt32LE(0x800, secOff + 56)
  buf.writeUInt32LE(0x800, secOff + 60)
  if (rsrcText) Buffer.from(rsrcText, 'utf16le').copy(buf, 0x800)
  let rdataCursor = 0x400
  if (exportNames.length > 0) {
    const expRaw = rdataCursor
    const namesPtrRaw = expRaw + 40
    let strRaw = namesPtrRaw + exportNames.length * 4
    buf.writeUInt32LE(exportNames.length, expRaw + 24)
    buf.writeUInt32LE(0x1000 + (namesPtrRaw - 0x400), expRaw + 32)
    for (let i = 0; i < exportNames.length; i += 1) {
      buf.writeUInt32LE(0x1000 + (strRaw - 0x400), namesPtrRaw + i * 4)
      const strBytes = Buffer.from(`${exportNames[i]}\0`, 'utf8')
      strBytes.copy(buf, strRaw)
      strRaw += strBytes.length
    }
    buf.writeUInt32LE(0x1000 + (expRaw - 0x400), optOff + 112)
    buf.writeUInt32LE(strRaw - expRaw, optOff + 116)
    rdataCursor = (strRaw + 15) & ~15
  }
  if (importDll) {
    const impRaw = rdataCursor
    const nameRaw = impRaw + 40
    buf.writeUInt32LE(0x1000 + (nameRaw - 0x400), impRaw + 12)
    Buffer.from(`${importDll}\0`, 'utf8').copy(buf, nameRaw)
    buf.writeUInt32LE(0x1000 + (impRaw - 0x400), optOff + 120)
    buf.writeUInt32LE(40, optOff + 124)
  }
  return buf
}

const makeElf64 = ({ type = 3, entry = 0x1000n, stripped = false, dynstr = '\0' } = {}) => {
  const buf = Buffer.alloc(4096)
  buf.write('\x7fELF', 0, 'latin1')
  buf[4] = 2
  buf[5] = 1
  buf[6] = 1
  buf.writeUInt16LE(type, 16)
  buf.writeUInt16LE(0x3e, 18)
  buf.writeUInt32LE(1, 20)
  buf.writeBigUInt64LE(entry, 24)
  buf.writeUInt16LE(64, 52)
  buf.writeUInt16LE(56, 54)
  buf.writeUInt16LE(64, 58)
  const strRaw = 0x400
  const strBytes = Buffer.from(dynstr, 'utf8')
  strBytes.copy(buf, strRaw)
  if (stripped) {
    const phoff = 64
    buf.writeBigUInt64LE(BigInt(phoff), 32)
    buf.writeUInt16LE(2, 56)
    buf.writeUInt32LE(1, phoff)
    buf.writeBigUInt64LE(0n, phoff + 8)
    buf.writeBigUInt64LE(0x400000n, phoff + 16)
    buf.writeBigUInt64LE(0x1000n, phoff + 32)
    buf.writeBigUInt64LE(0x1000n, phoff + 40)
    const dynRaw = 0x200
    buf.writeUInt32LE(2, phoff + 56)
    buf.writeBigUInt64LE(BigInt(dynRaw), phoff + 56 + 8)
    buf.writeBigUInt64LE(BigInt(0x400000 + dynRaw), phoff + 56 + 16)
    buf.writeBigUInt64LE(48n, phoff + 56 + 32)
    buf.writeBigUInt64LE(48n, phoff + 56 + 40)
    buf.writeBigInt64LE(5n, dynRaw)
    buf.writeBigUInt64LE(BigInt(0x400000 + strRaw), dynRaw + 8)
    buf.writeBigInt64LE(10n, dynRaw + 16)
    buf.writeBigUInt64LE(BigInt(strBytes.length), dynRaw + 24)
    buf.writeBigInt64LE(0n, dynRaw + 32)
    buf.writeBigUInt64LE(0n, dynRaw + 40)
  } else {
    const shoff = 0x800
    buf.writeBigUInt64LE(BigInt(shoff), 40)
    buf.writeUInt16LE(3, 60)
    const sh1 = shoff + 64
    buf.writeUInt32LE(11, sh1 + 4)
    buf.writeBigUInt64LE(0x300n, sh1 + 24)
    buf.writeBigUInt64LE(24n, sh1 + 32)
    buf.writeUInt32LE(2, sh1 + 40)
    const sh2 = shoff + 128
    buf.writeUInt32LE(3, sh2 + 4)
    buf.writeBigUInt64LE(BigInt(strRaw), sh2 + 24)
    buf.writeBigUInt64LE(BigInt(strBytes.length), sh2 + 32)
  }
  return buf
}

const makeMachO64 = ({ filetype = 2, symstr = '\0', dylib = '' } = {}) => {
  const buf = Buffer.alloc(4096)
  buf.writeUInt32LE(0xfeedfacf, 0)
  buf.writeUInt32LE(0x01000007, 4)
  buf.writeUInt32LE(3, 8)
  buf.writeUInt32LE(filetype, 12)
  let cmdOff = 32
  let ncmds = 0
  const strOff = 0x400
  const strBytes = Buffer.from(symstr, 'utf8')
  strBytes.copy(buf, strOff)
  buf.writeUInt32LE(0x2, cmdOff)
  buf.writeUInt32LE(24, cmdOff + 4)
  buf.writeUInt32LE(0x300, cmdOff + 8)
  buf.writeUInt32LE(1, cmdOff + 12)
  buf.writeUInt32LE(strOff, cmdOff + 16)
  buf.writeUInt32LE(strBytes.length, cmdOff + 20)
  cmdOff += 24
  ncmds += 1
  if (dylib) {
    const nameBytes = Buffer.from(`${dylib}\0`, 'utf8')
    const cmdSize = (24 + nameBytes.length + 7) & ~7
    buf.writeUInt32LE(0xc, cmdOff)
    buf.writeUInt32LE(cmdSize, cmdOff + 4)
    buf.writeUInt32LE(24, cmdOff + 8)
    nameBytes.copy(buf, cmdOff + 24)
    cmdOff += cmdSize
    ncmds += 1
  }
  buf.writeUInt32LE(ncmds, 16)
  buf.writeUInt32LE(cmdOff - 32, 20)
  return buf
}

const makeFatMachO = slices => {
  const headerSize = (8 + slices.length * 20 + 0xfff) & ~0xfff
  let total = headerSize
  for (const slice of slices) total += slice.length
  const buf = Buffer.alloc(total)
  buf.writeUInt32BE(0xcafebabe, 0)
  buf.writeUInt32BE(slices.length, 4)
  let offset = headerSize
  for (let i = 0; i < slices.length; i += 1) {
    const entry = 8 + i * 20
    buf.writeUInt32BE(0x01000007, entry)
    buf.writeUInt32BE(offset, entry + 8)
    buf.writeUInt32BE(slices[i].length, entry + 12)
    slices[i].copy(buf, offset)
    offset += slices[i].length
  }
  return buf
}

test('isNodeExecutable identifies Node binaries across PE, ELF, and Mach-O formats without starting them (#2215)', () => {
  return import('../scripts/node-executable.ts').then(({ isNodeExecutable }) => {
    const dir = mkdtempSync(join(tmpdir(), 'node-exec-check-'))
    try {
      assert.equal(isNodeExecutable(process.execPath), true, 'running Node executable is accepted')
      const renamed = join(dir, process.platform === 'win32' ? 'node22.exe' : 'node22')
      copyFileSync(process.execPath, renamed)
      if (process.platform !== 'win32') chmodSync(renamed, 0o755)
      assert.equal(isNodeExecutable(renamed), true, 'copied and renamed Node executable is accepted')

      try {
        const linked = join(dir, process.platform === 'win32' ? 'node-link.exe' : 'node-link')
        symlinkSync(process.execPath, linked)
        assert.equal(isNodeExecutable(linked), true, 'symlink to Node executable is accepted')
      } catch (error) {
        if (error?.code !== 'EPERM' && error?.code !== 'ENOTSUP') throw error
      }

      if (process.platform !== 'win32') {
        const nonExec = join(dir, 'node-nonexec')
        copyFileSync(process.execPath, nonExec)
        chmodSync(nonExec, 0o644)
        assert.equal(isNodeExecutable(nonExec), false, 'non-executable copy on POSIX is rejected')
      }

      const systemShell = process.platform === 'win32'
        ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
        : '/bin/sh'
      assert.equal(isNodeExecutable(systemShell), false, 'system shell is rejected')

      const scriptSh = join(dir, 'fake-node.sh')
      writeFileSync(scriptSh, '#!/bin/sh\necho node\n')
      if (process.platform !== 'win32') chmodSync(scriptSh, 0o755)
      assert.equal(isNodeExecutable(scriptSh), false, 'shell script is rejected')

      const scriptCmd = join(dir, 'fake-node.cmd')
      writeFileSync(scriptCmd, '@echo off\r\necho node\r\n')
      assert.equal(isNodeExecutable(scriptCmd), false, 'cmd script is rejected')

      const truncated = join(dir, 'truncated')
      writeFileSync(truncated, Buffer.alloc(64))
      assert.equal(isNodeExecutable(truncated), false, 'small file is rejected')
      assert.equal(isNodeExecutable(dir), false, 'directory is rejected')
      assert.equal(isNodeExecutable(join(dir, 'missing')), false, 'missing path is rejected')

      const writeTmp = (name, buf) => {
        const file = join(dir, name)
        writeFileSync(file, buf)
        return file
      }

      // Synthetic Windows PE cases
      assert.equal(isNodeExecutable(writeTmp('pe-rsrc.exe', makePe({ rsrcText: 'Node.js JavaScript Runtime' })), { platform: 'win32' }), true)
      assert.equal(isNodeExecutable(writeTmp('pe-exp.exe', makePe({ exportNames: ['node_module_register', '?Start@node@@YAHHPEAPEAD@Z'] })), { platform: 'win32' }), true)
      assert.equal(isNodeExecutable(writeTmp('pe-imp.exe', makePe({ importDll: 'libnode.dll' })), { platform: 'win32' }), true)
      assert.equal(isNodeExecutable(writeTmp('pe-dll.dll', makePe({ characteristics: 0x2022, rsrcText: 'Node.js JavaScript Runtime' })), { platform: 'win32' }), false)
      assert.equal(isNodeExecutable(writeTmp('pe-other.exe', makePe({ exportNames: ['napi_module_register'] })), { platform: 'win32' }), false)
      const corruptPe = Buffer.alloc(4096)
      corruptPe.write('MZ', 0, 'latin1')
      corruptPe.writeUInt32LE(0xffffff00, 0x3c)
      assert.equal(isNodeExecutable(writeTmp('pe-corrupt.exe', corruptPe), { platform: 'win32' }), false)

      // Synthetic Linux ELF cases
      assert.equal(isNodeExecutable(writeTmp('elf-pie', makeElf64({ type: 3, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
      assert.equal(isNodeExecutable(writeTmp('elf-libnode', makeElf64({ type: 2, dynstr: '\0libnode.so.115\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
      assert.equal(isNodeExecutable(writeTmp('elf-stripped', makeElf64({ type: 3, stripped: true, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
      assert.equal(isNodeExecutable(writeTmp('elf-so.so', makeElf64({ type: 3, entry: 0n, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), false)
      assert.equal(isNodeExecutable(writeTmp('elf-other', makeElf64({ type: 3, dynstr: '\0napi_module_register\0' })), { platform: 'linux' }), false)
      const corruptElf = Buffer.alloc(4096)
      corruptElf.write('\x7fELF', 0, 'latin1')
      corruptElf[4] = 2
      corruptElf[5] = 1
      corruptElf.writeUInt16LE(3, 16)
      corruptElf.writeBigUInt64LE(0xffffffffn, 40)
      assert.equal(isNodeExecutable(writeTmp('elf-corrupt', corruptElf), { platform: 'linux' }), false)

      // Synthetic macOS Mach-O and Fat cases
      assert.equal(isNodeExecutable(writeTmp('macho-exec', makeMachO64({ filetype: 2, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), true)
      assert.equal(isNodeExecutable(writeTmp('macho-dylib-ref', makeMachO64({ filetype: 2, dylib: '/opt/homebrew/opt/node/lib/libnode.127.dylib', symstr: '\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), true)
      assert.equal(isNodeExecutable(writeTmp('macho-fat', makeFatMachO([
        makeMachO64({ filetype: 2, symstr: '\0_other_symbol\0' }),
        makeMachO64({ filetype: 2, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' }),
      ])), { platform: 'darwin' }), true)
      assert.equal(isNodeExecutable(writeTmp('macho-dylib.dylib', makeMachO64({ filetype: 6, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), false)
      assert.equal(isNodeExecutable(writeTmp('macho-other', makeMachO64({ filetype: 2, symstr: '\0_napi_module_register\0' })), { platform: 'darwin' }), false)
      const corruptMachO = Buffer.alloc(4096)
      corruptMachO.writeUInt32LE(0xfeedfacf, 0)
      corruptMachO.writeUInt32LE(2, 12)
      corruptMachO.writeUInt32LE(99, 16)
      corruptMachO.writeUInt32LE(0x00100000, 20)
      assert.equal(isNodeExecutable(writeTmp('macho-corrupt', corruptMachO), { platform: 'darwin' }), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
