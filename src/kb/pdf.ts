/**
 * PDF 文本层提取（T2-a，**仅 CLI 导入时使用**，聊天运行时零依赖）。
 *
 * 选型：复用本机 `python` + `pypdf`（BSD-3-Clause），不引 npm 依赖、不把 python 拖进运行时。
 * 缺依赖时**明确报错**并给安装命令——静默跳过会让「导入成功但检索不到」变成一场排查。
 *
 * 输出整篇文本与各页起始偏移；页号（1 起）由 `chunkDocument` 的 `pageStarts` 计算。
 * 扫描版 PDF 没有文本层，这里如实报错（需要 OCR，不在本节点范围内）。
 */
import { execFile, execFileSync } from 'node:child_process'

const PY_SCRIPT = `
import json, sys
try:
    from pypdf import PdfReader
except Exception as exc:
    print(json.dumps({"error": "pypdf missing: " + str(exc)}))
    sys.exit(0)
try:
    reader = PdfReader(sys.argv[1])
    pages = [(page.extract_text() or "") for page in reader.pages]
    print(json.dumps({"pages": pages}))
except Exception as exc:
    print(json.dumps({"error": "extract failed: " + str(exc)}))
`

export interface PdfText {
  /** 整篇文本（页之间用空行连接，偏移与 pageStarts 同源）。 */
  text: string
  /** 各页起始字符偏移，升序，第 1 页为 0。 */
  pageStarts: number[]
}

function parsePdfExtractorOutput(filePath: string, raw: string): PdfText {
  let parsed: { pages?: unknown; error?: unknown }
  try {
    parsed = JSON.parse(raw.trim().split('\n').pop() ?? '{}') as { pages?: unknown; error?: unknown }
  } catch {
    throw new Error(`PDF 文本提取失败（${filePath}）：提取器输出不是 JSON`)
  }
  if (typeof parsed.error === 'string' && parsed.error !== '') {
    throw new Error(`PDF 文本提取失败（${filePath}）：${parsed.error}。安装：pip install pypdf`)
  }
  if (!Array.isArray(parsed.pages) || parsed.pages.length === 0) {
    throw new Error(`PDF 没有可提取的文本层（${filePath}）——可能是扫描件，需要 OCR`)
  }

  const pages = parsed.pages.map((p) => (typeof p === 'string' ? p : ''))
  let text = ''
  const pageStarts: number[] = []
  for (let i = 0; i < pages.length; i += 1) {
    if (i > 0) text += '\n\n'
    pageStarts.push(text.length)
    text += pages[i]
  }
  if (text.trim() === '') {
    throw new Error(`PDF 没有可提取的文本层（${filePath}）——可能是扫描件，需要 OCR`)
  }
  return { text, pageStarts }
}

export function extractPdfText(filePath: string): PdfText {
  const python = process.env.PRTS_PDF_PYTHON ?? 'python'
  let raw: string
  try {
    raw = execFileSync(python, ['-c', PY_SCRIPT, filePath], {
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
    throw new Error(
      `PDF 文本提取失败（${filePath}）：需要本机 python 且安装 pypdf（pip install pypdf）。原因：${reason}`,
    )
  }
  return parsePdfExtractorOutput(filePath, raw)
}

/** 非阻塞异步 PDF 文本提取：供 serve 进程内所有者管道 `kb.ingest` 使用，绝不卡死事件循环与 Supervisor 心跳。 */
export function extractPdfTextAsync(filePath: string): Promise<PdfText> {
  const python = process.env.PRTS_PDF_PYTHON ?? 'python'
  return new Promise((resolve, reject) => {
    execFile(
      python,
      ['-c', PY_SCRIPT, filePath],
      {
        encoding: 'utf8',
        timeout: 300_000,
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) {
          const reason = error.message.split('\n')[0] ?? String(error)
          reject(new Error(
            `PDF 文本提取失败（${filePath}）：需要本机 python 且安装 pypdf（pip install pypdf）。原因：${reason}`,
          ))
          return
        }
        try {
          resolve(parsePdfExtractorOutput(filePath, stdout))
        } catch (err) {
          reject(err)
        }
      },
    )
  })
}
