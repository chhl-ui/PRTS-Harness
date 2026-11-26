/**
 * `.png` 确定性结构与非空白像素校验（Stage 2 感官补齐 1）：
 * 仅用 `node:fs` + `node:zlib`（零外部依赖），校验 PNG 签名、IHDR 尺寸、IDAT 解压、IEND 终止块，
 * 并对 8-bit 标准 PNG 做滤波器逆还原，计算非空白像素比例（防止“纯白空图/假图”蒙混过关）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import type { ArtifactProblem } from './xlsx.ts'

export interface PngVerifyStats {
  bytes: number
  width: number
  height: number
  bitDepth: number
  colorType: number
  idatChunks: number
  nonBlankPixelRatio: number
}

export interface PngVerifyResult {
  ok: boolean
  kind: 'png'
  filePath: string
  stats: PngVerifyStats
  problems: ArtifactProblem[]
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function channelsFor(colorType: number): number {
  if (colorType === 0 || colorType === 3) return 1
  if (colorType === 2) return 3
  if (colorType === 4) return 2
  if (colorType === 6) return 4
  return 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function unfilterRow(
  filter: number,
  raw: Buffer,
  rowStart: number,
  prev: Uint8Array,
  out: Uint8Array,
  rowBytes: number,
  bpp: number,
): boolean {
  for (let i = 0; i < rowBytes; i += 1) {
    const x = raw[rowStart + i]!
    const a = i >= bpp ? out[i - bpp]! : 0
    const b = prev[i]!
    const c = i >= bpp ? prev[i - bpp]! : 0
    let v: number
    if (filter === 0) v = x
    else if (filter === 1) v = (x + a) & 0xff
    else if (filter === 2) v = (x + b) & 0xff
    else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff
    else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff
    else return false
    out[i] = v
  }
  return true
}

function measureNonBlank(raw: Buffer, width: number, height: number, bitDepth: number, colorType: number): number {
  const ch = channelsFor(colorType)
  if (bitDepth !== 8 || ch === 0) return 1
  const rowBytes = width * ch
  if (raw.length < (rowBytes + 1) * height) return 1

  let prev = new Uint8Array(rowBytes)
  let cur = new Uint8Array(rowBytes)
  let bgKey = ''
  let sampled = 0
  let diff = 0
  const yStep = height > 512 ? Math.floor(height / 256) : 1
  const xStep = width > 512 ? Math.floor(width / 256) : 1

  for (let y = 0; y < height; y += 1) {
    const off = y * (rowBytes + 1)
    const filter = raw[off]!
    if (!unfilterRow(filter, raw, off + 1, prev, cur, rowBytes, ch)) return 1
    if (y === 0) {
      bgKey = Array.from({ length: ch }, (_, k) => cur[k]!).join(',')
    }
    if (y % yStep === 0) {
      for (let x = 0; x < width; x += xStep) {
        sampled += 1
        const px = x * ch
        const hasAlpha = colorType === 4 || colorType === 6
        if (hasAlpha && cur[px + ch - 1] === 0) {
          // 完全透明像素视为背景
          continue
        }
        let sameBg = true
        for (let k = 0; k < ch; k += 1) {
          if (cur[px + k] !== Number(bgKey.split(',')[k])) {
            sameBg = false
            break
          }
        }
        if (!sameBg) diff += 1
      }
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }
  return sampled === 0 ? 0 : Number((diff / sampled).toFixed(4))
}

export function verifyPngArtifact(
  filePath: string,
  opts: { minNonBlankRatio?: number } = {},
): PngVerifyResult {
  const minRatio = opts.minNonBlankRatio ?? 0.005
  const problems: ArtifactProblem[] = []
  const emptyStats: PngVerifyStats = {
    bytes: 0, width: 0, height: 0, bitDepth: 0, colorType: 0, idatChunks: 0, nonBlankPixelRatio: 0,
  }
  if (!existsSync(filePath)) {
    return {
      ok: false, kind: 'png', filePath, stats: emptyStats,
      problems: [{ code: 'file-missing', detail: `文件不存在：${filePath}` }],
    }
  }
  const buf = readFileSync(filePath)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return {
      ok: false, kind: 'png', filePath, stats: { ...emptyStats, bytes: buf.length },
      problems: [{ code: 'png-invalid-signature', detail: 'PNG 文件头签名无效' }],
    }
  }

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let sawIhdr = false
  let sawIend = false
  const idatParts: Buffer[] = []
  let pos = 8
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const dataStart = pos + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > buf.length) {
      problems.push({ code: 'png-truncated-chunk', detail: `PNG chunk '${type}' 截断` })
      break
    }
    if (type === 'IHDR' && len >= 13) {
      sawIhdr = true
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      bitDepth = buf[dataStart + 8]!
      colorType = buf[dataStart + 9]!
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      sawIend = true
      break
    }
    pos = dataEnd + 4
  }

  if (!sawIhdr || width <= 0 || height <= 0) {
    problems.push({ code: 'png-invalid-ihdr', detail: `IHDR 无效（width=${width}, height=${height}）` })
  }
  if (!sawIend) {
    problems.push({ code: 'png-missing-iend', detail: '缺少 PNG IEND 结束块' })
  }
  if (idatParts.length === 0) {
    problems.push({ code: 'png-missing-idat', detail: '缺少 PNG IDAT 图像数据块' })
  }

  let nonBlankPixelRatio = 0
  if (idatParts.length > 0 && width > 0 && height > 0) {
    try {
      const raw = inflateSync(Buffer.concat(idatParts))
      nonBlankPixelRatio = measureNonBlank(raw, width, height, bitDepth, colorType)
      if (nonBlankPixelRatio < minRatio) {
        problems.push({
          code: 'png-blank-image',
          detail: `PNG 非空白像素比例 ${(nonBlankPixelRatio * 100).toFixed(2)}% 低于阈值 ${(minRatio * 100).toFixed(2)}%`,
        })
      }
    } catch (error) {
      problems.push({
        code: 'png-corrupt-idat',
        detail: `PNG IDAT 解压失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  return {
    ok: problems.length === 0,
    kind: 'png',
    filePath,
    stats: { bytes: buf.length, width, height, bitDepth, colorType, idatChunks: idatParts.length, nonBlankPixelRatio },
    problems,
  }
}
