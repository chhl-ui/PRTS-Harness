/**
 * 零外部依赖的最小 ZIP / OOXML 解压读取器（基于 Node 内置 `node:zlib`）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CENTRAL_DIR_SIG = 0x02014b50
const LOCAL_FILE_SIG = 0x04034b50

export interface ZipArchive {
  has(entryName: string): boolean
  names(): string[]
  readBuffer(entryName: string): Buffer
  readText(entryName: string): string
}

interface CentralEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

export function openZipArchive(filePath: string): ZipArchive {
  if (!existsSync(filePath)) {
    throw new Error(`文件不存在：${filePath}`)
  }
  const buf = readFileSync(filePath)
  if (buf.length < 22) {
    throw new Error(`ZIP 文件过短或为空（${buf.length} bytes）`)
  }

  const minEocdOffset = Math.max(0, buf.length - 65_557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 ZIP/OOXML 归档：未找到 EOCD 签名')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16)
  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error('损坏的 ZIP/OOXML 归档：中央目录越界')
  }

  const entries = new Map<string, CentralEntry>()
  let ptr = centralDirOffset
  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== CENTRAL_DIR_SIG) {
      throw new Error('损坏的 ZIP/OOXML 归档：中央目录条目签名不匹配')
    }
    const method = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const uncompressedSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOffset = buf.readUInt32LE(ptr + 42)
    const nameEnd = ptr + 46 + nameLen
    if (nameEnd > buf.length) {
      throw new Error('损坏的 ZIP/OOXML 归档：文件名越界')
    }
    const name = buf.subarray(ptr + 46, nameEnd).toString('utf8').replace(/\\/g, '/')
    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })
    ptr = nameEnd + extraLen + commentLen
  }

  const readBuffer = (entryName: string): Buffer => {
    const norm = entryName.replace(/^\/+/, '').replace(/\\/g, '/')
    const entry = entries.get(norm)
    if (entry === undefined) {
      throw new Error(`ZIP 缺少条目：${norm}`)
    }
    const loc = entry.localHeaderOffset
    if (loc + 30 > buf.length || buf.readUInt32LE(loc) !== LOCAL_FILE_SIG) {
      throw new Error(`损坏的本地文件头：${norm}`)
    }
    const localNameLen = buf.readUInt16LE(loc + 26)
    const localExtraLen = buf.readUInt16LE(loc + 28)
    const dataStart = loc + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > buf.length) {
      throw new Error(`损坏的数据区间：${norm}`)
    }
    const raw = buf.subarray(dataStart, dataEnd)
    if (entry.method === 0) {
      return Buffer.from(raw)
    }
    if (entry.method === 8) {
      const out = inflateRawSync(raw)
      if (entry.uncompressedSize > 0 && out.length !== entry.uncompressedSize) {
        throw new Error(`解压长度不符：${norm}（期望 ${entry.uncompressedSize}，实得 ${out.length}）`)
      }
      return out
    }
    throw new Error(`不支持的 ZIP 压缩算法 method=${entry.method}（${norm}）`)
  }

  return {
    has: (entryName) => entries.has(entryName.replace(/^\/+/, '').replace(/\\/g, '/')),
    names: () => [...entries.keys()],
    readBuffer,
    readText: (entryName) => readBuffer(entryName).toString('utf8'),
  }
}

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}
