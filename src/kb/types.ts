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
  /** 页号（1 起）。纯文本/Markdown 无页概念时为 null；PDF 由提取器给出页起点。 */
  page: number | null
  text: string
  charStart: number
  charEnd: number
  tokenEstimate: number
}

/** 读取单块的返回：块本身 + 所属文档（引用与信任等级都要随内容一起给出）。 */
export interface KbChunkRef {
  chunk: KbChunk
  document: KbDocument
}

export interface KbIngestInput {
  uri: string
  title?: string
  content: string
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  maxChunkChars?: number
  overlapChars?: number
  /**
   * 各页起始字符偏移（升序，第 1 页一般为 0）。PDF 提取器给出；纯文本不传。
   * 传入后每块带 1 起的页号，引用可回到「第几页第几段」。
   */
  pageStarts?: readonly number[]
}

export interface KbIngestResult {
  status: 'inserted' | 'updated' | 'unchanged'
  doc: KbDocument
}

/** 逐文件读取器：默认按 UTF-8 读文本；CLI 用它在导入时接上 PDF 文本层。 */
export type KbReadFile = (
  fullPath: string,
  relPosix: string,
) => { content: string; pageStarts?: readonly number[] }

export interface KbIngestDirectoryOptions {
  extensions?: readonly string[]
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  pruneMissing?: boolean
  maxChunkChars?: number
  overlapChars?: number
  /** 覆盖默认的 `readFileSync(utf8)`；PDF 等二进制格式由调用方提供提取器。 */
  readFile?: KbReadFile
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
  /** 页号（1 起）；无页概念为 null。 */
  page: number | null
  snippet: string
  text: string
  score: number
  sourceTrust: KbSourceTrust
  tags: string[]
  citation: string
}
