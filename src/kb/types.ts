/** 外部静态知识库 KB 类型定义（ADR-23 / P2-c）。 */

export type KbSourceTrust = 'owner' | 'local' | 'external'

export interface KbDocument {
  docId: string
  uri: string
  title: string
  contentSha256: string
  sourceTrust: KbSourceTrust
  tags: string[]
  chunkCount: number
  byteLength: number
  updatedAtMs: number
}

export interface KbChunk {
  chunkId: string
  docId: string
  chunkIndex: number
  heading: string | null
  text: string
  charStart: number
  charEnd: number
  tokenEstimate: number
}

export interface KbIngestInput {
  uri: string
  title?: string
  content: string
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  maxChunkChars?: number
  overlapChars?: number
}

export interface KbIngestResult {
  status: 'inserted' | 'updated' | 'unchanged'
  doc: KbDocument
}

export interface KbIngestDirectoryOptions {
  extensions?: readonly string[]
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  pruneMissing?: boolean
  maxChunkChars?: number
  overlapChars?: number
}

export interface KbIngestDirectoryResult {
  inserted: number
  updated: number
  unchanged: number
  removed: number
}

export interface KbSearchQuery {
  query: string
  limit?: number
  tags?: readonly string[]
  uriPrefix?: string
  allowedTrusts?: readonly KbSourceTrust[]
}

export interface KbSearchHit {
  chunkId: string
  docId: string
  uri: string
  title: string
  heading: string | null
  snippet: string
  text: string
  score: number
  sourceTrust: KbSourceTrust
  tags: string[]
  citation: string
}
