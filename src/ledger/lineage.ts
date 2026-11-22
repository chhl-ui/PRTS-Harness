/**
 * 科研血缘图 DAG 与最小复现胶囊完备性校验（ADR-06 / P2-b）。
 *
 * 内容寻址设计：
 * - 以 `sha256` 作为图节点唯一主键：当 Task A 产出的证据产物（`artifact.sha256`）
 *   在 Task B 的 `repro.inputSha256s` 中被引用时，跨任务自动连通为 `input -> A -> B` DAG；
 * - 全函数纯计算、确定性排序，供 `Ledger.lineageGraph` 与 `Ledger.claimDone` 复用。
 */
import { isAbsolute, normalize, resolve } from 'node:path'

import type { EvidenceRecord, ReproCapsule, TaskId } from './types.ts'

export const REQUIRED_REPRO_FIELDS = [
  'command',
  'codeSha256',
  'inputSha256s',
  'envFingerprint',
  'seed',
  'tolerance',
] as const

export type RequiredReproField = (typeof REQUIRED_REPRO_FIELDS)[number]

export interface ReproCompletenessResult {
  ok: boolean
  missing: RequiredReproField[]
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim() !== ''
}

function isDefinedScalar(val: unknown): val is string | number {
  return isNonEmptyString(val) || (typeof val === 'number' && Number.isFinite(val))
}

/** 校验最小复现胶囊是否具备全部 6 个必填项。 */
export function checkReproCompleteness(repro?: ReproCapsule): ReproCompletenessResult {
  if (repro === undefined || repro === null || typeof repro !== 'object' || Array.isArray(repro)) {
    return { ok: false, missing: [...REQUIRED_REPRO_FIELDS] }
  }
  const missing: RequiredReproField[] = []
  if (!isNonEmptyString(repro.command)) missing.push('command')
  if (!isNonEmptyString(repro.codeSha256)) missing.push('codeSha256')

  const inputs = repro.inputSha256s
  const inputEntries = inputs !== undefined && inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs)
    ? Object.entries(inputs)
    : []
  if (inputEntries.length === 0 || !inputEntries.every(([, sha]) => isNonEmptyString(sha))) {
    missing.push('inputSha256s')
  }

  if (!isNonEmptyString(repro.envFingerprint)) missing.push('envFingerprint')
  if (!isDefinedScalar(repro.seed)) missing.push('seed')
  if (!isDefinedScalar(repro.tolerance)) missing.push('tolerance')

  return { ok: missing.length === 0, missing }
}

export type LineageNodeKind = 'artifact' | 'input' | 'code'
export type LineageEdgeKind = 'input-of' | 'code-of'

export interface LineageNode {
  id: string
  kind: LineageNodeKind
  sha256: string
  paths: string[]
  taskIds: TaskId[]
  producedBy?: string
  recordedAt?: number
  repro?: ReproCapsule
  reproComplete?: boolean
}

export interface LineageEdge {
  from: string
  to: string
  kind: LineageEdgeKind
  label: string
  taskId: TaskId
}

export interface IncompleteEvidenceItem {
  taskId: TaskId
  artifactPath: string
  sha256: string
  missing: RequiredReproField[]
}

export interface ResearchLineageDag {
  nodes: readonly LineageNode[]
  edges: readonly LineageEdge[]
  incompleteEvidence: readonly IncompleteEvidenceItem[]
  hasCycle: boolean
  nodeBySha(sha256: string): LineageNode | undefined
  nodeByPath(artifactPath: string): LineageNode | undefined
  ancestorsOf(shaOrPath: string): LineageNode[]
  descendantsOf(shaOrPath: string): LineageNode[]
}

function pathCompareKey(raw: string): string {
  const trimmed = raw.trim()
  if (isAbsolute(trimmed)) {
    const norm = normalize(resolve(trimmed))
    return process.platform === 'win32' ? norm.toLowerCase() : norm
  }
  const normalizedSlashes = trimmed.replace(/\\/g, '/')
  return process.platform === 'win32' ? normalizedSlashes.toLowerCase() : normalizedSlashes
}

function addUniquePath(node: LineageNode, p: string): void {
  const key = pathCompareKey(p)
  if (!node.paths.some((existing) => pathCompareKey(existing) === key)) {
    node.paths.push(p)
  }
}

function addUniqueTaskId(node: LineageNode, taskId: TaskId): void {
  if (!node.taskIds.includes(taskId)) {
    node.taskIds.push(taskId)
  }
}

function detectCycle(nodeIds: readonly string[], edges: readonly LineageEdge[]): boolean {
  const adj = new Map<string, string[]>()
  for (const id of nodeIds) adj.set(id, [])
  for (const e of edges) {
    if (e.from === e.to) return true
    adj.get(e.from)?.push(e.to)
  }

  // 三色 DFS：0 = 未访，1 = 在栈中，2 = 已完成
  const state = new Map<string, number>()
  for (const start of nodeIds) {
    if ((state.get(start) ?? 0) !== 0) continue
    const stack: Array<{ id: string; nextIdx: number }> = [{ id: start, nextIdx: 0 }]
    state.set(start, 1)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const neighbors = adj.get(top.id) ?? []
      if (top.nextIdx >= neighbors.length) {
        state.set(top.id, 2)
        stack.pop()
        continue
      }
      const next = neighbors[top.nextIdx]
      top.nextIdx += 1
      const nextState = state.get(next) ?? 0
      if (nextState === 1) return true
      if (nextState === 0) {
        state.set(next, 1)
        stack.push({ id: next, nextIdx: 0 })
      }
    }
  }
  return false
}

/** 从账本证据列表构筑确定性科研血缘 DAG。 */
export function buildLineageDag(records: readonly EvidenceRecord[]): ResearchLineageDag {
  const nodeMap = new Map<string, LineageNode>()
  const pathIndex = new Map<string, string>()
  const edgeMap = new Map<string, LineageEdge>()
  const incompleteEvidence: IncompleteEvidenceItem[] = []

  const ensureNode = (sha256: string, defaultKind: LineageNodeKind): LineageNode => {
    let node = nodeMap.get(sha256)
    if (node === undefined) {
      node = { id: sha256, kind: defaultKind, sha256, paths: [], taskIds: [] }
      nodeMap.set(sha256, node)
    } else if (defaultKind === 'artifact' && node.kind !== 'artifact') {
      // 上游产物节点已在后序记录里作为输入建过壳：升回 artifact 身份
      node.kind = 'artifact'
    }
    return node
  }

  const addEdge = (edge: LineageEdge): void => {
    const key = `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.label}\0${edge.taskId}`
    if (!edgeMap.has(key)) edgeMap.set(key, edge)
  }

  for (const rec of records) {
    const comp = checkReproCompleteness(rec.repro)
    if (!comp.ok) {
      incompleteEvidence.push({
        taskId: rec.taskId,
        artifactPath: rec.artifactPath,
        sha256: rec.sha256,
        missing: comp.missing,
      })
    }

    const artNode = ensureNode(rec.sha256, 'artifact')
    addUniquePath(artNode, rec.artifactPath)
    pathIndex.set(pathCompareKey(rec.artifactPath), rec.sha256)
    addUniqueTaskId(artNode, rec.taskId)
    artNode.producedBy = rec.producedBy
    artNode.recordedAt = rec.recordedAt
    if (rec.repro !== undefined) {
      artNode.repro = rec.repro
    }
    artNode.reproComplete = artNode.reproComplete === true || comp.ok

    if (rec.repro?.inputSha256s !== undefined) {
      const sortedInputs = Object.entries(rec.repro.inputSha256s).sort(([a], [b]) => a.localeCompare(b))
      for (const [label, inputSha] of sortedInputs) {
        const inNode = ensureNode(inputSha, 'input')
        addUniquePath(inNode, label)
        const labelKey = pathCompareKey(label)
        if (!pathIndex.has(labelKey)) pathIndex.set(labelKey, inputSha)
        addUniqueTaskId(inNode, rec.taskId)
        addEdge({
          from: inputSha,
          to: rec.sha256,
          kind: 'input-of',
          label,
          taskId: rec.taskId,
        })
      }
    }

    if (isNonEmptyString(rec.repro?.codeSha256)) {
      const codeSha = rec.repro.codeSha256
      const codeNode = ensureNode(codeSha, 'code')
      addUniqueTaskId(codeNode, rec.taskId)
      addEdge({
        from: codeSha,
        to: rec.sha256,
        kind: 'code-of',
        label: 'code',
        taskId: rec.taskId,
      })
    }
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  const edges = [...edgeMap.values()].sort((a, b) =>
    a.from.localeCompare(b.from)
    || a.to.localeCompare(b.to)
    || a.kind.localeCompare(b.kind)
    || a.label.localeCompare(b.label)
    || a.taskId.localeCompare(b.taskId),
  )

  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const n of nodes) {
    incoming.set(n.id, [])
    outgoing.set(n.id, [])
  }
  for (const e of edges) {
    outgoing.get(e.from)?.push(e.to)
    incoming.get(e.to)?.push(e.from)
  }

  const resolveStart = (shaOrPath: string): LineageNode | undefined => {
    const bySha = nodeMap.get(shaOrPath)
    if (bySha !== undefined) return bySha
    const sha = pathIndex.get(pathCompareKey(shaOrPath))
    return sha === undefined ? undefined : nodeMap.get(sha)
  }

  const traverse = (shaOrPath: string, adj: Map<string, string[]>): LineageNode[] => {
    const start = resolveStart(shaOrPath)
    if (start === undefined) return []
    const visited = new Set<string>([start.id])
    const queue: string[] = [...(adj.get(start.id) ?? [])]
    const out: LineageNode[] = []
    while (queue.length > 0) {
      const curId = queue.shift()!
      if (visited.has(curId)) continue
      visited.add(curId)
      const node = nodeMap.get(curId)
      if (node !== undefined) out.push(node)
      for (const nextId of adj.get(curId) ?? []) {
        if (!visited.has(nextId)) queue.push(nextId)
      }
    }
    return out
  }

  const hasCycle = detectCycle(nodes.map((n) => n.id), edges)

  return {
    nodes,
    edges,
    incompleteEvidence,
    hasCycle,
    nodeBySha(sha256: string): LineageNode | undefined {
      return nodeMap.get(sha256)
    },
    nodeByPath(artifactPath: string): LineageNode | undefined {
      const sha = pathIndex.get(pathCompareKey(artifactPath))
      return sha === undefined ? undefined : nodeMap.get(sha)
    },
    ancestorsOf(shaOrPath: string): LineageNode[] {
      return traverse(shaOrPath, incoming)
    },
    descendantsOf(shaOrPath: string): LineageNode[] {
      return traverse(shaOrPath, outgoing)
    },
  }
}
