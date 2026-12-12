import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'

const MAX_STR_SCAN = 64 * 1024 * 1024
const CHUNK_SIZE = 4 * 1024 * 1024
const CHUNK_OVERLAP = 64

const readAt = (fd: number, size: number, offset: number, length: number): Buffer | null => {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || offset + length > size) return null
  const buf = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total)
    if (n <= 0) return null
    total += n
  }
  return buf
}

const chunkScan = (fd: number, fileSize: number, start: number, totalLen: number, needles: readonly (string | Buffer)[]): Set<number> => {
  const hits = new Set<number>()
  if (totalLen <= 0 || start < 0 || start >= fileSize) return hits
  const limit = Math.min(totalLen, MAX_STR_SCAN, fileSize - start)
  const rawNeedles = needles.map(n => (typeof n === 'string' ? Buffer.from(n, 'utf8') : n))
  let pos = 0
  while (pos < limit && hits.size < rawNeedles.length) {
    const readOff = pos === 0 ? start : start + pos - CHUNK_OVERLAP
    const len = Math.min(CHUNK_SIZE, start + limit - readOff)
    const buf = readAt(fd, fileSize, readOff, len)
    if (buf === null) break
    for (let i = 0; i < rawNeedles.length; i += 1) {
      if (!hits.has(i) && buf.includes(rawNeedles[i])) hits.add(i)
    }
    pos += len - (pos === 0 ? 0 : CHUNK_OVERLAP)
  }
  return hits
}

const readCString = (buf: Buffer, offset: number, max = 256): string => {
  if (offset < 0 || offset >= buf.length) return ''
  const end = buf.indexOf(0, offset)
  const stop = end === -1 ? Math.min(buf.length, offset + max) : Math.min(end, offset + max)
  return buf.toString('utf8', offset, stop)
}

const isNodePe = (fd: number, fileSize: number): boolean => {
  const probeHdr = readAt(fd, fileSize, 0, Math.min(fileSize, 64))
  if (probeHdr === null || probeHdr.length < 64) return false
  if (probeHdr[0] !== 0x4d || probeHdr[1] !== 0x5a) return false
  const peOff = probeHdr.readUInt32LE(0x3c)
  if (peOff < 64 || peOff + 24 > fileSize) return false
  const coff = readAt(fd, fileSize, peOff, 24)
  if (coff === null || coff.toString('latin1', 0, 4) !== 'PE\0\0') return false
  const numSec = coff.readUInt16LE(6)
  const optSize = coff.readUInt16LE(20)
  const characteristics = coff.readUInt16LE(22)
  if ((characteristics & 0x0002) === 0 || (characteristics & 0x2000) !== 0) return false
  if (numSec === 0 || numSec > 96 || optSize < 96) return false
  const hdrSpan = 24 + optSize + numSec * 40
  if (hdrSpan > 65536 || peOff + hdrSpan > fileSize) return false
  const peHdr = readAt(fd, fileSize, peOff, hdrSpan)
  if (peHdr === null) return false
  const optOff = 24
  const secOff = optOff + optSize
  const magic = peHdr.readUInt16LE(optOff)
  if (magic !== 0x10b && magic !== 0x20b) return false
  const ddOff = optOff + (magic === 0x20b ? 112 : 96)
  const numDd = ddOff <= secOff ? peHdr.readUInt32LE(ddOff - 4) : 0
  const sections: { name: string; va: number; vsize: number; rawPtr: number; rawSize: number }[] = []
  for (let i = 0; i < numSec; i += 1) {
    const o = secOff + i * 40
    const name = peHdr.toString('latin1', o, o + 8).replace(/\0+$/, '')
    const vsize = peHdr.readUInt32LE(o + 8)
    const va = peHdr.readUInt32LE(o + 12)
    const rawSize = peHdr.readUInt32LE(o + 16)
    const rawPtr = peHdr.readUInt32LE(o + 20)
    if (rawSize === 0 || rawPtr === 0) continue
    // A file cut short does not start, whichever section is missing.
    if (rawPtr + rawSize > fileSize) return false
    sections.push({ name, va, vsize, rawPtr, rawSize })
  }
  const rvaToOff = (rva: number): number => {
    for (const s of sections) {
      const span = Math.max(s.vsize, s.rawSize)
      if (rva >= s.va && rva < s.va + span) {
        const off = s.rawPtr + (rva - s.va)
        return off < fileSize && off - s.rawPtr < s.rawSize ? off : -1
      }
    }
    return -1
  }
  const rsrc = sections.find(s => s.name === '.rsrc')
  if (rsrc !== undefined) {
    const len = Math.min(rsrc.rawSize, 1024 * 1024, fileSize - rsrc.rawPtr)
    const rbuf = readAt(fd, fileSize, rsrc.rawPtr, len)
    if (rbuf !== null && rbuf.includes(Buffer.from('Node.js JavaScript Runtime', 'utf16le'))) return true
  }
  if (numDd >= 1 && ddOff + 8 <= secOff) {
    const expRva = peHdr.readUInt32LE(ddOff)
    const expSize = peHdr.readUInt32LE(ddOff + 4)
    const expOff = expRva > 0 ? rvaToOff(expRva) : -1
    if (expOff >= 0 && expSize >= 40) {
      const edata = readAt(fd, fileSize, expOff, Math.min(expSize, 4 * 1024 * 1024, fileSize - expOff))
      if (edata !== null && edata.length >= 40) {
        const numNames = Math.min(edata.readUInt32LE(24), 65536)
        const namesRva = edata.readUInt32LE(32)
        const namesOff = rvaToOff(namesRva)
        if (namesOff >= 0 && numNames > 0) {
          let sawRegister = false
          let sawNodeStart = false
          let extReads = 0
          const table = namesOff >= expOff && namesOff + numNames * 4 <= expOff + edata.length
            ? edata.subarray(namesOff - expOff, namesOff - expOff + numNames * 4)
            : readAt(fd, fileSize, namesOff, Math.min(numNames * 4, fileSize - namesOff))
          if (table !== null) {
            for (let i = 0; i + 4 <= table.length; i += 4) {
              const nameOff = rvaToOff(table.readUInt32LE(i))
              if (nameOff < 0) continue
              let sym = ''
              if (nameOff >= expOff && nameOff < expOff + edata.length) {
                sym = readCString(edata, nameOff - expOff, 128)
              } else if (extReads < 256) {
                extReads += 1
                const sbuf = readAt(fd, fileSize, nameOff, Math.min(128, fileSize - nameOff))
                if (sbuf !== null) sym = readCString(sbuf, 0, 128)
              }
              if (sym === 'node_module_register') sawRegister = true
              if (sym.includes('?Start@node@@') || sym.includes('_ZN4node5Start')) sawNodeStart = true
              if (sawRegister && sawNodeStart) return true
            }
          }
        }
      }
    }
  }
  if (numDd >= 2 && ddOff + 16 <= secOff) {
    const impRva = peHdr.readUInt32LE(ddOff + 8)
    const impSize = peHdr.readUInt32LE(ddOff + 12)
    const impOff = impRva > 0 ? rvaToOff(impRva) : -1
    if (impOff >= 0 && impSize >= 20) {
      const ibuf = readAt(fd, fileSize, impOff, Math.min(impSize, 256 * 20, fileSize - impOff))
      if (ibuf !== null) {
        for (let i = 0; i + 20 <= ibuf.length; i += 20) {
          const nameRva = ibuf.readUInt32LE(i + 12)
          if (nameRva === 0) break
          const nameOff = rvaToOff(nameRva)
          if (nameOff < 0) continue
          const sbuf = readAt(fd, fileSize, nameOff, Math.min(128, fileSize - nameOff))
          if (sbuf === null) continue
          const dll = readCString(sbuf, 0, 128)
          if (/^libnode(?:[-.\d]*)\.dll$/i.test(dll)) return true
        }
      }
    }
  }
  return false
}

const isNodeElf = (fd: number, fileSize: number): boolean => {
  const hdr = readAt(fd, fileSize, 0, 64)
  if (hdr === null) return false
  if (hdr.toString('latin1', 0, 4) !== '\x7fELF') return false
  const elfClass = hdr[4]
  const elfData = hdr[5]
  if ((elfClass !== 1 && elfClass !== 2) || (elfData !== 1 && elfData !== 2)) return false
  const is64 = elfClass === 2
  const isLe = elfData === 1
  const u16 = (b: Buffer, o: number): number => (isLe ? b.readUInt16LE(o) : b.readUInt16BE(o))
  const u32 = (b: Buffer, o: number): number => (isLe ? b.readUInt32LE(o) : b.readUInt32BE(o))
  const u64 = (b: Buffer, o: number): bigint => (isLe ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o))
  const eType = u16(hdr, 16)
  const eEntry = is64 ? u64(hdr, 24) : BigInt(u32(hdr, 24))
  if ((eType !== 2 && eType !== 3) || eEntry === 0n) return false
  const phoff = Number(is64 ? u64(hdr, 32) : u32(hdr, 28))
  const shoff = Number(is64 ? u64(hdr, 40) : u32(hdr, 32))
  const phentsize = u16(hdr, is64 ? 54 : 42)
  const phnum = u16(hdr, is64 ? 56 : 44)
  const shentsize = u16(hdr, is64 ? 58 : 46)
  const shnum = u16(hdr, is64 ? 60 : 48)
  const matchesDynstr = (off: number, sz: number): boolean => {
    const hits = chunkScan(fd, fileSize, off, sz, ['\0_ZN4node', '_ZN4node5Start', '\0node_module_register\0', '\0libnode.so\0', '\0libnode.so.'])
    return (hits.has(0) || hits.has(1)) && (hits.has(2) || hits.has(3) || hits.has(4))
  }
  const minPh = is64 ? 56 : 32
  const phbuf = phoff > 0 && phnum > 0 && phnum <= 128 && phentsize >= minPh && phentsize <= 128 ? readAt(fd, fileSize, phoff, phnum * phentsize) : null
  const loads: { off: bigint; vaddr: bigint; filesz: bigint }[] = []
  let dynOff = -1
  let dynSz = 0
  if (phbuf !== null) {
    for (let i = 0; i < phnum; i += 1) {
      const o = i * phentsize
      const pType = u32(phbuf, o)
      const pOffset = is64 ? u64(phbuf, o + 8) : BigInt(u32(phbuf, o + 4))
      const pVaddr = is64 ? u64(phbuf, o + 16) : BigInt(u32(phbuf, o + 8))
      const pFilesz = is64 ? u64(phbuf, o + 32) : BigInt(u32(phbuf, o + 16))
      if (pType === 1) loads.push({ off: pOffset, vaddr: pVaddr, filesz: pFilesz })
      else if (pType === 2 && dynOff < 0) { dynOff = Number(pOffset); dynSz = Number(pFilesz) }
    }
  }
  // A file cut short does not start, whichever part the loader maps is missing. A part with no file bytes is memory only.
  if (loads.some(load => load.filesz > 0n && load.off + load.filesz > BigInt(fileSize))) return false
  const minSh = is64 ? 64 : 40
  if (shoff > 0 && shnum > 0 && shnum <= 4096 && shentsize >= minSh && shentsize <= 128 && shnum * shentsize <= 1024 * 1024) {
    const shbuf = readAt(fd, fileSize, shoff, shnum * shentsize)
    if (shbuf !== null) {
      const shAt = (idx: number): { type: number; offset: number; size: number; link: number } => {
        const o = idx * shentsize
        return {
          type: u32(shbuf, o + 4),
          offset: Number(is64 ? u64(shbuf, o + 24) : u32(shbuf, o + 16)),
          size: Number(is64 ? u64(shbuf, o + 32) : u32(shbuf, o + 20)),
          link: u32(shbuf, o + (is64 ? 40 : 24)),
        }
      }
      for (let i = 0; i < shnum; i += 1) {
        const sec = shAt(i)
        if (sec.type === 11 && sec.link < shnum) {
          const str = shAt(sec.link)
          if (str.type === 3 && matchesDynstr(str.offset, str.size)) return true
        }
      }
    }
  }
  if (dynOff >= 0 && dynSz > 0) {
    const dynEntry = is64 ? 16 : 8
    const dynBuf = readAt(fd, fileSize, dynOff, Math.min(dynSz, 4096 * dynEntry, fileSize - dynOff))
    if (dynBuf !== null) {
      let strTabVa = 0n
      let strTabSz = 0
      for (let i = 0; i + dynEntry <= dynBuf.length; i += dynEntry) {
        const tag = is64 ? u64(dynBuf, i) : BigInt(u32(dynBuf, i))
        const val = is64 ? u64(dynBuf, i + (is64 ? 8 : 4)) : BigInt(u32(dynBuf, i + 4))
        if (tag === 0n) break
        if (tag === 5n) strTabVa = val
        else if (tag === 10n) strTabSz = Number(val)
      }
      if (strTabSz > 0) {
        const seg = loads.find(l => strTabVa >= l.vaddr && strTabVa < l.vaddr + l.filesz)
        if (seg !== undefined && matchesDynstr(Number(seg.off + (strTabVa - seg.vaddr)), strTabSz)) return true
      }
    }
  }
  return false
}

const isMachOSlice = (fd: number, fileSize: number, base: number, sliceSize: number): boolean => {
  const probe = readAt(fd, fileSize, base, Math.min(sliceSize, 32))
  if (probe === null || probe.length < 28) return false
  const leMagic = probe.readUInt32LE(0)
  const beMagic = probe.readUInt32BE(0)
  let is64 = false
  let isLe = false
  if (leMagic === 0xfeedfacf || leMagic === 0xfeedface) { isLe = true; is64 = leMagic === 0xfeedfacf }
  else if (beMagic === 0xfeedfacf || beMagic === 0xfeedface) { isLe = false; is64 = beMagic === 0xfeedfacf }
  else return false
  const u32 = (b: Buffer, o: number): number => (isLe ? b.readUInt32LE(o) : b.readUInt32BE(o))
  const u64 = (b: Buffer, o: number): bigint => (isLe ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o))
  const hdrSize = is64 ? 32 : 28
  if (probe.length < hdrSize) return false
  const filetype = u32(probe, 12)
  const ncmds = u32(probe, 16)
  const sizeofcmds = u32(probe, 20)
  if (filetype !== 2 || ncmds === 0 || ncmds > 4096 || sizeofcmds > 2 * 1024 * 1024 || hdrSize + sizeofcmds > sliceSize) return false
  const cmds = readAt(fd, fileSize, base + hdrSize, sizeofcmds)
  if (cmds === null) return false
  let hasLibNodeDylib = false
  let symStrOff = -1
  let symStrSize = 0
  let off = 0
  for (let i = 0; i < ncmds && off + 8 <= cmds.length; i += 1) {
    const cmd = u32(cmds, off)
    const cmdsize = u32(cmds, off + 4)
    if (cmdsize < 8 || off + cmdsize > cmds.length) return false
    if (cmd === 0x2 && cmdsize >= 24) {
      const stroff = u32(cmds, off + 16)
      const strsize = u32(cmds, off + 20)
      if (stroff + strsize > sliceSize) return false
      if (strsize > 0) { symStrOff = base + stroff; symStrSize = strsize }
    } else if (cmd === 0x19 && cmdsize >= 72 || cmd === 0x1 && cmdsize >= 56) {
      // A file cut short does not start, whichever segment is missing.
      const is64Segment = cmd === 0x19
      const fileoff = is64Segment ? u64(cmds, off + 40) : BigInt(u32(cmds, off + 32))
      const filesize = is64Segment ? u64(cmds, off + 48) : BigInt(u32(cmds, off + 36))
      if (fileoff + filesize > BigInt(sliceSize)) return false
    } else if ((cmd === 0xc || cmd === 0x80000018 || cmd === 0x8000001f) && cmdsize >= 16) {
      const nameOff = u32(cmds, off + 8)
      if (nameOff >= 12 && nameOff < cmdsize) {
        const dylibPath = readCString(cmds, off + nameOff, cmdsize - nameOff)
        if (/(?:^|\/)libnode(?:\.[^/]*)?\.dylib$/i.test(dylibPath)) hasLibNodeDylib = true
      }
    }
    off += cmdsize
  }
  if (symStrOff < 0 || symStrSize === 0) return false
  const hits = chunkScan(fd, fileSize, symStrOff, symStrSize, ['\0__ZN4node', '\0_ZN4node', '\0_node_module_register\0'])
  return (hits.has(0) || hits.has(1)) && (hits.has(2) || hasLibNodeDylib)
}

const isNodeMachO = (fd: number, fileSize: number): boolean => {
  const hdr = readAt(fd, fileSize, 0, Math.min(fileSize, 32))
  if (hdr === null || hdr.length < 8) return false
  const fatMagic = hdr.readUInt32BE(0)
  if (fatMagic === 0xcafebabe || fatMagic === 0xcafebabf) {
    const nfat = hdr.readUInt32BE(4)
    if (nfat === 0 || nfat > 16) return false
    const entrySize = fatMagic === 0xcafebabf ? 32 : 20
    const table = readAt(fd, fileSize, 8, nfat * entrySize)
    if (table === null) return false
    const slices = Array.from({ length: nfat }, (_, i) => {
      const o = i * entrySize
      return fatMagic === 0xcafebabf
        ? { offset: Number(table.readBigUInt64BE(o + 8)), size: Number(table.readBigUInt64BE(o + 16)) }
        : { offset: table.readUInt32BE(o + 8), size: table.readUInt32BE(o + 12) }
    })
    // A file cut short is refused whole, so every slice is checked before one is read.
    if (slices.some(({ offset, size }) => offset + size > fileSize)) return false
    return slices.some(({ offset, size }) => offset > 0 && size >= 28 && isMachOSlice(fd, fileSize, offset, size))
  }
  return isMachOSlice(fd, fileSize, 0, fileSize)
}

export const isNodeExecutable = (file: string, options?: { platform?: NodeJS.Platform }): boolean => {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size < 4096) return false
    const platform = options?.platform ?? process.platform
    if (platform === process.platform && platform !== 'win32') accessSync(file, constants.X_OK)
    const fd = openSync(file, 'r')
    try {
      if (platform === 'win32') return isNodePe(fd, st.size)
      if (platform === 'darwin') return isNodeMachO(fd, st.size)
      return isNodeElf(fd, st.size)
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}
