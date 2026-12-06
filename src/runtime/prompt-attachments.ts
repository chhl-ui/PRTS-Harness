/**
 * 原生多模态附件装配（WP3：桌面端/所有者通道图片与文件附件 → DSH `ImageBlock`）。
 *
 * 路径域硬红线（AGENTS.md 核心红线 2）：
 * 本模块接收来自 `PromptRequest.attachments` 的文件路径，**绝不信任入参路径**——
 * 每条路径必须经 `resolveWorkspacePath`（`isWithin(realpathBestEffort(...))` 包含工作区且排除
 * `protectedRoots` / `dataRoot`）收敛后才允许读盘并提交给 `dsh-attachment-local`；
 * 越界路径一律拒收并记录到 `rejected`，绝不读盘、绝不泄露给模型。
 */
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { resolveWorkspacePath } from '../authority/index.ts'
import type { PromptAttachment } from './owner-protocol.ts'

export interface PromptTurnInput {
  text: string
  attachments?: readonly PromptAttachment[]
}

export type ChatLineInput = string | PromptTurnInput

export interface BuildUserMessageContentOptions {
  text: string
  attachments?: readonly PromptAttachment[]
  workspace: string
  protectedRoots: readonly string[]
  attachmentsStore?: Pick<AttachmentStore, 'saveImage'>
  maxImageBytes?: number
}

export interface BuildUserMessageContentResult {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; attachment: Awaited<ReturnType<AttachmentStore['saveImage']>> }
  >
  attachedImages: number
  rejected: Array<{ path: string; reason: string }>
}

const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024 // 20 MiB
const SUPPORTED_IMAGE_MIMES: ReadonlySet<ImageMediaType> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const EXT_TO_IMAGE_MIME: Record<string, ImageMediaType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function inferImageMediaType(filePath: string, declared?: string): ImageMediaType | undefined {
  if (declared !== undefined) {
    const clean = declared.split(';')[0]!.trim().toLowerCase()
    if (clean === 'image/jpg') return 'image/jpeg'
    if (SUPPORTED_IMAGE_MIMES.has(clean as ImageMediaType)) return clean as ImageMediaType
  }
  return EXT_TO_IMAGE_MIME[extname(filePath).toLowerCase()]
}

/**
 * 将文本与可选附件列表装配为 `createUserMessage({ content })` 的内容块数组：
 * - 合法工作区内图片经 `dsh-attachment-local` 落为不可变 `ImageBlock`（视觉模型首轮直看，纯文本模型自动占位降级）；
 * - 非图片文件（PDF/DOCX/XLSX/文本）保留在文本路径指引中供模型按需调用 `prts_doc_inspect`/`read`；
 * - 越界或指向 `protectedRoots`/`dataRoot` 的路径一律拒绝。
 */
export async function buildUserMessageContent(
  opts: BuildUserMessageContentOptions,
): Promise<BuildUserMessageContentResult> {
  const content: BuildUserMessageContentResult['content'] = []
  const rejected: Array<{ path: string; reason: string }> = []
  let attachedImages = 0
  const maxBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES

  const items = opts.attachments ?? []
  for (const att of items) {
    let safePath: string
    try {
      safePath = resolveWorkspacePath(att.path, {
        workspace: opts.workspace,
        protectedRoots: opts.protectedRoots,
        paramName: 'attachment.path',
        label: '附件路径',
      })
    } catch (error) {
      rejected.push({
        path: att.path,
        reason: error instanceof Error ? error.message : String(error),
      })
      continue
    }

    if (att.kind !== 'image') continue
    if (opts.attachmentsStore === undefined) continue

    const mediaType = inferImageMediaType(safePath, att.mimeType)
    if (mediaType === undefined) {
      rejected.push({ path: att.path, reason: `不支持的图片格式：${att.mimeType ?? extname(safePath)}` })
      continue
    }

    try {
      const st = statSync(safePath)
      if (!st.isFile()) {
        rejected.push({ path: att.path, reason: '附件路径不是普通文件' })
        continue
      }
      if (st.size <= 0 || st.size > maxBytes) {
        rejected.push({ path: att.path, reason: `图片体积超出范围（${st.size} 字节，上限 ${maxBytes}）` })
        continue
      }
      const data = new Uint8Array(readFileSync(safePath))
      const ref = await opts.attachmentsStore.saveImage({
        data,
        mediaType,
        name: att.name?.trim() || basename(safePath),
      })
      content.push({ type: 'image', attachment: ref })
      attachedImages += 1
    } catch (error) {
      rejected.push({
        path: att.path,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  content.push({ type: 'text', text: opts.text })
  return { content, attachedImages, rejected }
}
