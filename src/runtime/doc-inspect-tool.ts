/**
 * 只读结构探针工具（`prts_doc_inspect`，Stage 2 工具补齐 2）。
 *
 * 强制经过 `resolveWorkspacePath` 收口：禁止探测工作区外或受保护目录。
 */
import { inspectDocumentStructure } from '../artifacts/inspect.ts'
import { resolveWorkspacePath, type Authority } from '../authority/index.ts'
import type { ToolRegistry } from './task-tools.ts'

export interface DocInspectToolDeps {
  workspace: string
  authority: Pick<Authority, 'protectedRootPaths'>
}

export interface DocInspectTools {
  names: readonly string[]
  dispose(): void
}

export function createDocInspectTool(tools: ToolRegistry, deps: DocInspectToolDeps): DocInspectTools {
  const names: string[] = []
  const off = tools.register({
    name: 'prts_doc_inspect',
    description:
      '只读文档结构探针：一步返回工作区内 .pdf / .xlsx / .docx / .csv / .json / .png 的页数、工作表、表头、标题大纲或尺寸，避免编写试探脚本。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '待探测文档路径（工作区内相对或绝对路径）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          filePath: { type: 'string' },
          summary: { type: 'string' },
          structure: { type: 'object' },
        },
        required: ['ok', 'kind', 'filePath', 'summary', 'structure'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { summary?: unknown }
        return [{ type: 'text', text: typeof v?.summary === 'string' ? v.summary : JSON.stringify(value) }]
      },
    },
    execute: async (args: unknown): Promise<unknown> => {
      const a = (args ?? {}) as { path?: unknown }
      const abs = resolveWorkspacePath(a.path, {
        workspace: deps.workspace,
        protectedRoots: deps.authority.protectedRootPaths(),
        paramName: 'path',
        label: '待探测文档',
      })
      return inspectDocumentStructure(abs)
    },
  })
  names.push('prts_doc_inspect')
  return {
    names,
    dispose: () => {
      try { off() } catch { /* 忽略 */ }
      names.length = 0
    },
  }
}
