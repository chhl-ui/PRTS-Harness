/**
 * 交付物确定性结构自检工具（`prts_artifact_check`）。
 *
 * 只读工具，强制经过 `resolveWorkspacePath` 收口：禁止探测工作区外或受保护目录。
 */
import { verifyArtifact } from '../artifacts/index.ts'
import { resolveWorkspacePath, type Authority } from '../authority/index.ts'
import type { ToolRegistry } from './task-tools.ts'

export interface ArtifactToolDeps {
  workspace: string
  authority: Pick<Authority, 'protectedRootPaths'>
}

export interface ArtifactTools {
  names: readonly string[]
  dispose(): void
}

function renderOut(value: unknown): { type: 'text'; text: string }[] {
  const v = value as { message?: unknown }
  return [{ type: 'text', text: typeof v?.message === 'string' ? v.message : JSON.stringify(value) }]
}

/**
 * 注册 `prts_artifact_check`：在登记证据 / `prts_task_claim_done` 之前，
 * 对 `.xlsx` / `.docx` / `.md` / `.json` / `.csv` 产物做确定性结构与语法检查。
 */
export function createArtifactTools(tools: ToolRegistry, deps: ArtifactToolDeps): ArtifactTools {
  const names: string[] = []
  const off = tools.register({
    name: 'prts_artifact_check',
    description:
      '对工作区内的交付物（.xlsx / .docx / .md / .json / .csv / .png / .pdf）执行确定性结构与语法检查：'
      + '检查 Excel 公式错误码/空表头/缺失公式、Word 标题跳级/空表头/断链媒体、PNG 签名/尺寸/非空白像素、PDF 签名/页数/EOF、JSON BOM/语法、CSV 列数一致等。'
      + '建议在 prts_task_add_evidence 或 prts_task_claim_done 之前调用自检。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '待检产物路径（工作区内相对或绝对路径）' },
        requireFormula: { type: 'boolean', description: '可选：对 .xlsx 是否强制要求至少存在一条公式' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          filePath: { type: 'string' },
          stats: { type: 'object' },
          problems: { type: 'array' },
        },
        required: ['message', 'ok', 'kind', 'filePath', 'stats', 'problems'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: unknown) => renderOut(value),
    },
    execute: async (args: unknown): Promise<unknown> => {
      const a = (args ?? {}) as { path?: unknown; requireFormula?: unknown }
      const abs = resolveWorkspacePath(a.path, {
        workspace: deps.workspace,
        protectedRoots: deps.authority.protectedRootPaths(),
        paramName: 'path',
        label: '待检产物',
      })
      const res = verifyArtifact(abs, { requireFormula: a.requireFormula === true })
      const message = res.ok
        ? `[PASS] ${res.kind} ${res.filePath} (${JSON.stringify(res.stats)})`
        : `[FAIL] ${res.kind} ${res.filePath}: ${res.problems.map((p) => `[${p.code}] ${p.detail}`).join('; ')}`
      return {
        message,
        ok: res.ok,
        kind: res.kind,
        filePath: res.filePath,
        stats: res.stats,
        problems: res.problems,
      }
    },
  })
  names.push('prts_artifact_check')

  return {
    names,
    dispose: () => {
      try { off() } catch { /* 注销失败不阻断停机 */ }
      names.length = 0
    },
  }
}
