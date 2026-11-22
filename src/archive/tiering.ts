/**
 * 三年尺度冷热分层存储（ADR-17 / P3-d）：
 *
 * - 将重载历史产物从热区 SSD 无损迁移到冷盘目录，在热区原子留下 `.coldref.json`
 *   哈希指针后再清理热区副本（冷盘写入与校验完成前绝不删除原文件）；
 * - `verifyColdLinks` 周期性巡检全部冷指针并验证冷盘实体与 `sha256` 完整性；
 * - `hydrateFromColdTier` 核验 `sha256` 无损后把产物回迁到热区，哈希失配立即 fail-closed 拒绝。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export interface ColdPointer {
  format: 1
  assetId: string
  originalName: string
  sha256: string
  bytes: number
  coldRelPath: string
  migratedAtMs: number
}

export interface ColdLinkProblem {
  pointerPath: string
  reason: string
}

export interface ColdLinksVerifyResult {
  total: number
  ok: number
  broken: ColdLinkProblem[]
}

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function atomicWriteJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, path)
}

export function migrateToColdTier(input: {
  hotFilePath: string
  coldRoot: string
  assetId?: string
  nowMs?: number
}): { pointerPath: string; coldPath: string; pointer: ColdPointer } {
  const hotFilePath = resolve(input.hotFilePath)
  const coldRoot = resolve(input.coldRoot)
  if (!existsSync(hotFilePath)) {
    throw new Error(`tiering: 热区文件不存在 ${hotFilePath}`)
  }
  const st = lstatSync(hotFilePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`tiering: 热区路径不是普通文件 ${hotFilePath}`)
  }

  const sha256 = sha256File(hotFilePath)
  const bytes = st.size
  const originalName = basename(hotFilePath)
  const assetId = input.assetId ?? `cold-${randomUUID().slice(0, 12)}`
  const coldRelPath = join(sha256.slice(0, 2), `${sha256}-${originalName}`)
  const coldPath = join(coldRoot, coldRelPath)

  mkdirSync(dirname(coldPath), { recursive: true })
  if (existsSync(coldPath)) {
    const existingSha = sha256File(coldPath)
    if (existingSha !== sha256) {
      throw new Error(`tiering: 冷盘同路径文件哈希冲突 ${coldPath}`)
    }
  } else {
    const tmpCold = `${coldPath}.${process.pid}.${Date.now()}.tmp`
    copyFileSync(hotFilePath, tmpCold)
    if (sha256File(tmpCold) !== sha256) {
      rmSync(tmpCold, { force: true })
      throw new Error(`tiering: 冷盘拷贝后哈希校验失败 ${hotFilePath}`)
    }
    renameSync(tmpCold, coldPath)
  }

  const pointer: ColdPointer = {
    format: 1,
    assetId,
    originalName,
    sha256,
    bytes,
    coldRelPath,
    migratedAtMs: input.nowMs ?? Date.now(),
  }
  const pointerPath = `${hotFilePath}.coldref.json`
  atomicWriteJson(pointerPath, pointer)

  // 只有在冷盘副本校验无误且指针已原子落盘后才删除热区副本。
  rmSync(hotFilePath)
  return { pointerPath, coldPath, pointer }
}

function collectColdPointers(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isSymbolicLink()) continue
    if (e.isDirectory()) {
      collectColdPointers(full, out)
    } else if (e.isFile() && e.name.endsWith('.coldref.json')) {
      out.push(full)
    }
  }
}

export function verifyColdLinks(hotRoot: string, coldRoot: string): ColdLinksVerifyResult {
  const pointers: string[] = []
  collectColdPointers(resolve(hotRoot), pointers)
  const broken: ColdLinkProblem[] = []
  let ok = 0

  for (const pointerPath of pointers) {
    try {
      const ptr = JSON.parse(readFileSync(pointerPath, 'utf8')) as ColdPointer
      if (ptr.format !== 1 || typeof ptr.sha256 !== 'string' || typeof ptr.coldRelPath !== 'string') {
        broken.push({ pointerPath, reason: '冷指针格式无效' })
        continue
      }
      const coldPath = resolve(coldRoot, ptr.coldRelPath)
      if (!existsSync(coldPath)) {
        broken.push({ pointerPath, reason: `冷盘文件缺失：${ptr.coldRelPath}` })
        continue
      }
      const st = lstatSync(coldPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        broken.push({ pointerPath, reason: `冷盘路径不是普通文件：${coldPath}` })
        continue
      }
      if (st.size !== ptr.bytes) {
        broken.push({ pointerPath, reason: `字节数不一致（期望 ${ptr.bytes}，实际 ${st.size}）` })
        continue
      }
      const actualSha = sha256File(coldPath)
      if (actualSha !== ptr.sha256) {
        broken.push({ pointerPath, reason: `sha256 校验失败（期望 ${ptr.sha256}，实际 ${actualSha}）` })
        continue
      }
      ok += 1
    } catch (error) {
      broken.push({ pointerPath, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  return { total: pointers.length, ok, broken }
}

export function hydrateFromColdTier(
  pointerPath: string,
  coldRoot: string,
  targetPath?: string,
): { restoredPath: string; pointer: ColdPointer } {
  const absPtr = resolve(pointerPath)
  if (!existsSync(absPtr)) {
    throw new Error(`tiering: 冷指针不存在 ${absPtr}`)
  }
  const ptr = JSON.parse(readFileSync(absPtr, 'utf8')) as ColdPointer
  if (ptr.format !== 1 || typeof ptr.sha256 !== 'string' || typeof ptr.coldRelPath !== 'string') {
    throw new Error(`tiering: 冷指针格式非法 ${absPtr}`)
  }
  const coldPath = resolve(coldRoot, ptr.coldRelPath)
  if (!existsSync(coldPath)) {
    throw new Error(`tiering: 冷盘数据缺失 ${coldPath}`)
  }
  const st = statSync(coldPath)
  if (st.size !== ptr.bytes) {
    throw new Error(`tiering: 冷盘大小失配（期望 ${ptr.bytes}，实际 ${st.size}）`)
  }
  const actualSha = sha256File(coldPath)
  if (actualSha !== ptr.sha256) {
    throw new Error(`tiering: 冷盘数据损坏或被篡改（sha256=${actualSha}, expected=${ptr.sha256}）`)
  }

  const dest = resolve(
    targetPath ?? (absPtr.endsWith('.coldref.json') ? absPtr.slice(0, -'.coldref.json'.length) : `${absPtr}.restored`),
  )
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
  copyFileSync(coldPath, tmp)
  if (sha256File(tmp) !== ptr.sha256) {
    rmSync(tmp, { force: true })
    throw new Error(`tiering: 回迁拷贝校验失败 ${dest}`)
  }
  renameSync(tmp, dest)
  return { restoredPath: dest, pointer: ptr }
}
