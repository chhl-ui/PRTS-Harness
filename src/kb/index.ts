/**
 * 外部静态知识库 KB 公共入口（ADR-23 / P2-c）。
 * 与对话记忆（`memory.sqlite`）彻底隔离：独立分块/增量/FTS5 trigram 检索，无时间衰减。
 */
export { KbStore, formatKbCitationsBlock } from './store.ts'
export { chunkDocument, type ChunkOptions, type RawChunk } from './chunker.ts'
export {
  ingestPathToKb,
  ingestPathToKbAsync,
  KB_TEXT_EXTENSIONS,
  KB_ALL_EXTENSIONS,
  DEFAULT_KB_MAX_FILE_BYTES,
  DEFAULT_KB_MAX_DIR_FILES,
  type IngestPathOptions,
  type IngestPathAsyncOptions,
  type IngestPathSummary,
} from './ingest-path.ts'
export type {
  KbChunk,
  KbChunkRef,
  KbDocument,
  KbIngestDirectoryOptions,
  KbIngestDirectoryResult,
  KbIngestInput,
  KbIngestResult,
  KbReadFile,
  KbSearchHit,
  KbSearchQuery,
  KbSourceTrust,
} from './types.ts'
