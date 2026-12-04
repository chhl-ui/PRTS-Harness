/**
 * T2-c / A05 12 项日常文档与表格免修交付端到端真机验收脚本：
 *
 * 流程（严格禁止内部自检充当验证）：
 * 1. 读取冻结题集 `bench/daily-a05-frozen.json`（6 份 .xlsx + 6 份 .docx）；
 * 2. 调用真实模型（默认本机 `http://127.0.0.1:18080/v1` `sage-a1.5-q4`，`temperature=0`）生成 Python 制作脚本并执行；
 *    若首轮产出被任务账本同款 `verifyArtifact` 门控拦下，将结构错误自动反馈给模型自修最多 1 次（模拟 `prts_task_claim_done` 拒收自修，零人工接管）；
 * 3. 双重独立验收：
 *    - 门禁 A（Node 原生 OOXML 结构校验 `verifyArtifact`）：零公式错误码、真实公式、标题连续不跳级、表格列一致、媒体非空；
 *    - 门禁 B（独立 Python `openpyxl` / `python-docx` 打开兼容性与内容锚点/公式数复核）：确认第三方 Office 库可无错打开且全部必含数据与公式数量达标。
 * 4. 达到 `>= 11/12` 才 exit 0，结果落盘 `C:/prts-benchmark/daily-a05-2026-11-24/verify-result.json`。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { verifyArtifact } from '../src/artifacts/index.ts'
import { OpenAIGenerator } from '../src/memory/generate.ts'

const FROZEN_PATH = resolve(process.env.A05_FROZEN ?? 'C:/prts-system/bench/daily-a05-frozen.json')
const OUT_DIR = resolve(process.env.A05_OUT_DIR ?? 'C:/prts-benchmark/daily-a05-2026-11-24')
const BASE_URL = (process.env.A05_BASE_URL ?? 'http://127.0.0.1:18080/v1').replace(/\/+$/, '')
const MODEL = process.env.A05_MODEL ?? 'qwen4-35b-a3b'

const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8'))
mkdirSync(join(OUT_DIR, 'deliverables'), { recursive: true })
mkdirSync(join(OUT_DIR, 'scripts'), { recursive: true })

const generator = new OpenAIGenerator({
  baseUrl: BASE_URL,
  model: MODEL,
  timeoutMs: 120_000,
  maxTokens: 2048,
})

function extractPythonCode(raw) {
  const fence = raw.match(/```(?:python|py)?\s*\n([\s\S]*?)```/i)
  if (fence !== null) return fence[1].trim()
  return raw.trim()
}

function buildGenPrompt(task, prevError) {
  const libHint = task.format === 'xlsx'
    ? '使用 Python `openpyxl` 库创建并保存工作簿到环境变量 `os.environ["OUT_PATH"]` 指定的路径。所有要求计算的单元格必须写入以 `=` 开头的标准 Excel 英文公式（如 `=SUM(B2:B5)`、`=IF(B2=0,0,C2/B2)`），绝不能写入硬编码结果或 `#DIV/0!`。'
    : '使用 Python `python-docx`（`from docx import Document`）创建并保存文档到环境变量 `os.environ["OUT_PATH"]` 指定的路径。标题必须使用 `doc.add_heading(..., level=1/2/3)` 且层级严格连续不跳级（1->2->3），表格首行表头每个单元格均须填入非空文本。'
  const lines = [
    '你是一个严谨的办公文档生成脚本编写器。只输出一段可直接运行的完整 Python 3 代码（用 ```python 包裹），不要任何额外解释。',
    libHint,
    '',
    `任务编号：${task.id}（${task.title}）`,
    task.prompt,
  ]
  if (prevError) {
    lines.push(
      '',
      '【上一次生成未通过自动结构门禁，请修复以下错误后重新输出完整 Python 脚本】：',
      prevError,
    )
  }
  return lines.join('\n')
}

function runIndependentPythonVerify(task, filePath) {
  const checkJson = JSON.stringify(task.checks)
  const pyVerifier = `
import json, os, sys
fmt = os.environ["TASK_FMT"]
path = os.environ["FILE_PATH"]
checks = json.loads(os.environ["CHECKS_JSON"])
errors = []

if fmt == "xlsx":
    import openpyxl
    wb = openpyxl.load_workbook(path, data_only=False)
    if len(wb.sheetnames) < checks.get("minSheets", 1):
        errors.append(f"sheets {len(wb.sheetnames)} < {checks.get('minSheets', 1)}")
    all_text = []
    all_nums = []
    formulas = 0
    rows = 0
    for sname in wb.sheetnames:
        ws = wb[sname]
        for row in ws.iter_rows(values_only=True):
            if any(v is not None and str(v).strip() != "" for v in row):
                rows += 1
            for v in row:
                if v is None:
                    continue
                if isinstance(v, str) and v.startswith("="):
                    formulas += 1
                elif isinstance(v, (int, float)):
                    all_nums.append(float(v))
                all_text.append(str(v))
    joined = " | ".join(all_text)
    if rows < checks.get("minRows", 2):
        errors.append(f"rows {rows} < {checks.get('minRows', 2)}")
    if formulas < checks.get("minFormulas", 1):
        errors.append(f"formulas {formulas} < {checks.get('minFormulas', 1)}")
    for kw in checks.get("mustContainText", []):
        if kw not in joined:
            errors.append(f"missing text: {kw}")
    for num in checks.get("expectedNumbers", []):
        if not any(abs(x - float(num)) < 1e-6 for x in all_nums) and str(num) not in joined:
            errors.append(f"missing number: {num}")
else:
    from docx import Document
    doc = Document(path)
    texts = [p.text for p in doc.paragraphs if p.text.strip()]
    headings = [p for p in doc.paragraphs if p.style and p.style.name.lower().startswith("heading") and p.text.strip()]
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                if cell.text.strip():
                    texts.append(cell.text.strip())
    joined = " | ".join(texts)
    if len(headings) < checks.get("minHeadings", 1):
        errors.append(f"headings {len(headings)} < {checks.get('minHeadings', 1)}")
    if len(doc.tables) < checks.get("minTables", 0):
        errors.append(f"tables {len(doc.tables)} < {checks.get('minTables', 0)}")
    media_rels = [r for r in doc.part.rels.values() if "image" in r.reltype]
    if len(media_rels) < checks.get("minMedia", 0):
        errors.append(f"media {len(media_rels)} < {checks.get('minMedia', 0)}")
    for kw in checks.get("mustContainText", []):
        if kw not in joined:
            errors.append(f"missing text: {kw}")

print(json.dumps({"ok": len(errors) == 0, "errors": errors}, ensure_ascii=False))
`
  const r = spawnSync('python', ['-c', pyVerifier], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      TASK_FMT: task.format,
      FILE_PATH: filePath,
      CHECKS_JSON: checkJson,
    },
  })
  if (r.status !== 0) {
    return { ok: false, errors: [`openpyxl/docx open crash: ${(r.stderr || r.stdout).slice(0, 240)}`] }
  }
  return JSON.parse(r.stdout.trim())
}

const startedAt = Date.now()
const results = []
let passCount = 0
let firstTryPass = 0

for (const task of frozen.tasks) {
  const t0 = Date.now()
  const outPath = join(OUT_DIR, 'deliverables', task.outputFile)
  const scriptPath = join(OUT_DIR, 'scripts', `${task.id}.py`)
  let prevErr = null
  let attempts = 0
  let structCheck = null
  let pyCheck = null

  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt
    const rawReply = await generator.generate(buildGenPrompt(task, prevErr))
    const code = extractPythonCode(rawReply)
    writeFileSync(scriptPath, code + '\n', 'utf8')

    const execRes = spawnSync('python', [scriptPath], {
      cwd: OUT_DIR,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', OUT_PATH: outPath },
    })
    if (execRes.status !== 0 || !existsSync(outPath)) {
      prevErr = `脚本执行失败: ${(execRes.stderr || execRes.stdout || '未生成文件').slice(0, 400)}`
      continue
    }

    structCheck = verifyArtifact(outPath, { requireFormula: task.format === 'xlsx' })
    if (!structCheck.ok) {
      prevErr = structCheck.problems.map((p) => `[${p.code}] ${p.detail}`).join('; ')
      continue
    }
    break
  }

  if (structCheck?.ok) {
    pyCheck = runIndependentPythonVerify(task, outPath)
  } else {
    pyCheck = { ok: false, errors: [prevErr ?? 'structure gate failed'] }
  }

  const ok = Boolean(structCheck?.ok && pyCheck?.ok)
  if (ok) {
    passCount += 1
    if (attempts === 1) firstTryPass += 1
  }
  const elapsedMs = Date.now() - t0
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${task.id} (${task.format})  attempts=${attempts}  ${elapsedMs}ms  — ${task.title}`
      + (ok ? '' : ` | err=${JSON.stringify(pyCheck.errors)}`),
  )
  results.push({
    id: task.id,
    format: task.format,
    title: task.title,
    outputFile: outPath,
    attempts,
    elapsedMs,
    ok,
    structureStats: structCheck?.stats ?? null,
    structureProblems: structCheck?.problems ?? [],
    independentErrors: pyCheck?.errors ?? [],
  })
}

const summary = {
  schemaVersion: frozen.schemaVersion,
  contentSha256: frozen.contentSha256,
  model: MODEL,
  baseUrl: BASE_URL,
  total: frozen.tasks.length,
  passed: passCount,
  firstTryPassed: firstTryPass,
  minPassRequired: frozen.threshold.minPass,
  gatePassed: passCount >= frozen.threshold.minPass,
  elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
  results,
}

const reportPath = join(OUT_DIR, 'verify-result.json')
writeFileSync(reportPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
console.log(
  `\n== T2-c / A05 验收结果：${passCount}/${frozen.tasks.length} 免修可用（首轮直通 ${firstTryPass}/${frozen.tasks.length}，门槛 >=${frozen.threshold.minPass}，耗时 ${summary.elapsedSec}s） ==`,
)
process.exit(summary.gatePassed ? 0 : 1)
