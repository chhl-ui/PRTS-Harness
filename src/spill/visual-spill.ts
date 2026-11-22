/**
 * 视觉多尺度卸载（Visual Multi-Scale Spill，ADR-16 / P3-c）：
 *
 * 将超阈值的工具图片输出从内联 Base64 卸载至独立 `spillRoot`：
 * - 落盘原始二进制图片（`0o600` 独占创建 + `lstat` 防符号链接穿越）；
 * - 解析 PNG / JPEG / GIF / WebP 原始分辨率（纯 Node 零依赖，无法识别时安全回落 null）；
 * - 向模型上下文仅返回轻量多尺度描述（分辨率 / 字节 / sha256 / 轻图注 / `read_image` 回读指针）；
 * - 提供 `loadVisualRegion(assetId, region?)` 供视觉核验器按需校验哈希与裁剪边界后加载原图。
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync, closeSync } from 'node:fs'
import { lstat, mkdir, open, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { encodeSegment } from './encode.ts'

export interface ImageDimensions {
  width: number
  height: number
}

export interface VisualSpillInput {
  sessionId: string
  toolName: string
  callId: string
  mimeType: string
  dataBase64: string
  caption?: string
  suggestedName?: string
}

export interface VisualSpillRef {
  assetId: string
  locator: string
  sha256: string
  mimeType: string
  bytes: number
  width: number | null
  height: number | null
  caption: string
  retrievalHint: string
}

export interface VisualRegion {
  x: number
  y: number
  width: number
  height: number
}

export interface VisualLoadResult {
  ref: VisualSpillRef
  buffer: Buffer
  region?: VisualRegion
}

export interface VisualSpillStoreOptions {
  root: string
  maxInlineImageBytes?: number
  sessionMaxBytes?: number
  sessionMaxFiles?: number
  warn?: (message: string) => void
}

export interface VisualSpillStore {
  maybeSpillImage(input: VisualSpillInput): Promise<VisualSpillRef | undefined>
  loadVisualRegion(assetId: string, region?: VisualRegion): Promise<VisualLoadResult>
  getMeta(assetId: string): VisualSpillRef | undefined
}

const DEFAULT_MAX_INLINE_IMAGE_BYTES = 64 * 1024
const DEFAULT_SESSION_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_SESSION_MAX_FILES = 200

function sha256Hex(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function sessionDirName(sessionId: string): string {
  return `session-${sha256Hex(sessionId).slice(0, 16)}`
}

function extForMime(mimeType: string): string {
  const m = mimeType.toLowerCase().split(';')[0]?.trim()
  if (m === 'image/png') return '.png'
  if (m === 'image/jpeg' || m === 'image/jpg') return '.jpg'
  if (m === 'image/gif') return '.gif'
  if (m === 'image/webp') return '.webp'
  return '.bin'
}

/** 纯 Buffer 解析常见图片格式分辨率；无法识别时返回 null，绝不抛错。 */
export function parseImageDimensions(buf: Uint8Array): ImageDimensions | null {
  try {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
    if (b.length < 10) return null

    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
    if (
      b.length >= 24
      && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
      && b.toString('ascii', 12, 16) === 'IHDR'
    ) {
      const width = b.readUInt32BE(16)
      const height = b.readUInt32BE(20)
      return width > 0 && height > 0 ? { width, height } : null
    }

    // GIF: GIF87a / GIF89a
    if (b.length >= 10) {
      const sig = b.toString('ascii', 0, 6)
      if (sig === 'GIF87a' || sig === 'GIF89a') {
        const width = b.readUInt16LE(6)
        const height = b.readUInt16LE(8)
        return width > 0 && height > 0 ? { width, height } : null
      }
    }

    // WebP: RIFF....WEBP
    if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = b.toString('ascii', 12, 16)
      if (chunk === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
        const width = b.readUInt16LE(26) & 0x3fff
        const height = b.readUInt16LE(28) & 0x3fff
        return width > 0 && height > 0 ? { width, height } : null
      }
      if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
        const bits = b.readUInt32LE(21)
        const width = (bits & 0x3fff) + 1
        const height = ((bits >> 14) & 0x3fff) + 1
        return width > 0 && height > 0 ? { width, height } : null
      }
      if (chunk === 'VP8X' && b.length >= 30) {
        const width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16))
        const height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16))
        return width > 0 && height > 0 ? { width, height } : null
      }
    }

    // JPEG: FF D8 ... SOFn
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let offset = 2
      while (offset + 3 < b.length) {
        if (b[offset] !== 0xff) {
          offset += 1
          continue
        }
        while (offset < b.length && b[offset] === 0xff) offset += 1
        if (offset >= b.length) break
        const marker = b[offset]!
        offset += 1
        if (marker === 0xd9 || marker === 0xda) break
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
        if (offset + 2 > b.length) break
        const segLen = b.readUInt16BE(offset)
        if (segLen < 2 || offset + segLen > b.length) break
        const isSof = (
          (marker >= 0xc0 && marker <= 0xc3)
          || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb)
          || (marker >= 0xcd && marker <= 0xcf)
        )
        if (isSof && segLen >= 7) {
          const height = b.readUInt16BE(offset + 3)
          const width = b.readUInt16BE(offset + 5)
          return width > 0 && height > 0 ? { width, height } : null
        }
        offset += segLen
      }
    }
  } catch {
    return null
  }
  return null
}

function buildRetrievalHint(ref: Omit<VisualSpillRef, 'retrievalHint'>): string {
  const dim = ref.width !== null && ref.height !== null ? `${ref.width}x${ref.height}` : '未知尺寸'
  const capPart = ref.caption !== '' ? `；图注：${ref.caption}` : ''
  return `[视觉多尺度卸载 asset=${ref.assetId}] ${ref.mimeType} ${dim} (${ref.bytes} 字节, sha256=${ref.sha256.slice(0, 12)})${capPart}。`
    + `高清原图已存至 ${ref.locator}；需要核验细节或公式时请调用 read_image 读取该路径。`
}

export function createVisualSpillStore(options: VisualSpillStoreOptions): VisualSpillStore {
  const root = resolve(options.root)
  const maxInlineImageBytes = options.maxInlineImageBytes ?? DEFAULT_MAX_INLINE_IMAGE_BYTES
  const sessionMaxBytes = options.sessionMaxBytes ?? DEFAULT_SESSION_MAX_BYTES
  const sessionMaxFiles = options.sessionMaxFiles ?? DEFAULT_SESSION_MAX_FILES
  const used = new Map<string, { bytes: number; files: number }>()
  const metaPathByAsset = new Map<string, string>()

  const warn = (msg: string): void => {
    try { options.warn?.(`[prts] visual-spill: ${msg}`) } catch { /* ignore */ }
  }

  const findMetaOnDisk = (assetId: string): string | undefined => {
    const cached = metaPathByAsset.get(assetId)
    if (cached !== undefined) return cached
    const safeName = `${encodeSegment(assetId)}.meta.json`
    try {
      const entries = readdirSync(root, { withFileTypes: true })
      for (const e of entries) {
        if (!e.isDirectory() || !e.name.startsWith('session-')) continue
        const candidate = join(root, e.name, safeName)
        try {
          const st = lstatSync(candidate)
          if (!st.isSymbolicLink() && st.isFile()) {
            metaPathByAsset.set(assetId, candidate)
            return candidate
          }
        } catch { /* not in this dir */ }
      }
    } catch { /* root missing */ }
    return undefined
  }

  return {
    async maybeSpillImage(input: VisualSpillInput): Promise<VisualSpillRef | undefined> {
      try {
        if (maxInlineImageBytes <= 0) return undefined
        if (input.sessionId.trim() === '') return undefined
        const cleanBase64 = input.dataBase64.replace(/\s+/g, '')
        if (cleanBase64 === '') return undefined
        const buffer = Buffer.from(cleanBase64, 'base64')
        if (buffer.length === 0 || buffer.length <= maxInlineImageBytes) return undefined

        const stat = used.get(input.sessionId) ?? { bytes: 0, files: 0 }
        if (stat.files >= sessionMaxFiles) {
          warn(`会话 ${input.sessionId} 已达图片卸载文件数上限 ${sessionMaxFiles}`)
          return undefined
        }
        if (stat.bytes + buffer.length > sessionMaxBytes) {
          warn(`会话 ${input.sessionId} 已达图片卸载字节上限 ${sessionMaxBytes}`)
          return undefined
        }

        const dir = join(root, sessionDirName(input.sessionId))
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const dirStat = await lstat(dir)
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new Error(`visual-spill: session dir is not a plain directory: ${dir}`)
        }

        const assetId = `vis-${randomBytes(8).toString('hex')}`
        const ext = extForMime(input.mimeType)
        const baseName = encodeSegment(input.suggestedName ?? `${input.toolName || 'image'}${ext}`)
        const fileName = `${assetId}-${baseName.endsWith(ext) ? baseName : `${baseName}${ext}`}`
        const locator = join(dir, fileName)
        const metaPath = join(dir, `${encodeSegment(assetId)}.meta.json`)

        const handle = await open(locator, 'wx', 0o600)
        try {
          await handle.writeFile(buffer)
        } finally {
          await handle.close()
        }

        const dims = parseImageDimensions(buffer)
        const sha256 = sha256Hex(buffer)
        const caption = (input.caption ?? `${input.toolName || 'tool'} 产出的图像`).trim()
        const baseRef: Omit<VisualSpillRef, 'retrievalHint'> = {
          assetId,
          locator,
          sha256,
          mimeType: input.mimeType,
          bytes: buffer.length,
          width: dims?.width ?? null,
          height: dims?.height ?? null,
          caption,
        }
        const ref: VisualSpillRef = {
          ...baseRef,
          retrievalHint: buildRetrievalHint(baseRef),
        }

        mkdirSync(dir, { recursive: true })
        const metaFd = openSync(metaPath, 'wx', 0o600)
        try {
          writeSync(metaFd, JSON.stringify(ref, null, 2), null, 'utf8')
        } finally {
          closeSync(metaFd)
        }

        metaPathByAsset.set(assetId, metaPath)
        used.set(input.sessionId, { bytes: stat.bytes + buffer.length, files: stat.files + 1 })
        return ref
      } catch (error) {
        warn(`图片卸载失败，保留原内联结果：${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    },

    getMeta(assetId: string): VisualSpillRef | undefined {
      const metaPath = findMetaOnDisk(assetId)
      if (metaPath === undefined) return undefined
      try {
        const st = lstatSync(metaPath)
        if (st.isSymbolicLink() || !st.isFile()) return undefined
        return JSON.parse(readFileSync(metaPath, 'utf8')) as VisualSpillRef
      } catch {
        return undefined
      }
    },

    async loadVisualRegion(assetId: string, region?: VisualRegion): Promise<VisualLoadResult> {
      const metaPath = findMetaOnDisk(assetId)
      if (metaPath === undefined) {
        throw new Error(`visual-spill: asset not found: ${assetId}`)
      }
      const metaStat = await lstat(metaPath)
      if (metaStat.isSymbolicLink() || !metaStat.isFile()) {
        throw new Error(`visual-spill: metadata path is unsafe: ${metaPath}`)
      }
      const ref = JSON.parse(await readFile(metaPath, 'utf8')) as VisualSpillRef
      const fileStat = await lstat(ref.locator)
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(`visual-spill: locator is unsafe: ${ref.locator}`)
      }
      const buffer = await readFile(ref.locator)
      const actualSha = sha256Hex(buffer)
      if (actualSha !== ref.sha256) {
        throw new Error(`visual-spill: sha256 mismatch for ${assetId} (expected ${ref.sha256}, got ${actualSha})`)
      }

      if (region !== undefined) {
        if (
          !Number.isFinite(region.x) || !Number.isFinite(region.y)
          || !Number.isFinite(region.width) || !Number.isFinite(region.height)
          || region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0
        ) {
          throw new RangeError(`visual-spill: invalid region dimensions`)
        }
        if (
          ref.width !== null && ref.height !== null
          && (region.x + region.width > ref.width || region.y + region.height > ref.height)
        ) {
          throw new RangeError(
            `visual-spill: region (${region.x},${region.y},${region.width}x${region.height}) exceeds ${ref.width}x${ref.height}`,
          )
        }
      }

      return {
        ref,
        buffer,
        ...(region === undefined ? {} : { region }),
      }
    },
  }
}
