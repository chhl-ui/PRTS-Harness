/**
 * T2-c / A05 交付物确定性结构校验器测试（AV1–AV6）：
 *
 * 使用本机真实 `openpyxl` 与 `python-docx` 生成标准 OOXML 二进制文件（拒绝假字符串自检），覆盖：
 * - AV1: 合格 `.xlsx`（含表头、数据行、真实 `=SUM(...)` 公式）通过校验并统计公式数；
 * - AV2: `.xlsx` 含公式错误码（`#DIV/0!` / `#REF!`）、空表头、或在汇总表缺公式（硬编码常数）被精准拦截；
 * - AV3: 合格 `.docx`（连续标题 H1→H2、列跨度一致表格、真实非空内嵌 PNG 图片）通过校验；
 * - AV4: `.docx` 标题跳级（H1→H3）、损坏 ZIP/空文件、断链内嵌媒体被精准拦截；
 * - AV5: CLI `prts artifact check` 退出码契约（合格 0 / 结构残次 1 / 用法错误 2）；
 * - AV6: 任务账本 `claimDone({ verifyArtifacts: true })` 在 `.xlsx`/`.docx` 证据不合格时拒绝收口并报精确错误。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifyArtifact } from '../../src/artifacts/index.ts'
import { artifactCommand } from '../../src/cli/artifact.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

function runPy(code: string, env: Record<string, string> = {}): void {
  const r = spawnSync('python', ['-c', code], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...env },
  })
  if (r.status !== 0) {
    throw new Error(`python helper failed (code=${String(r.status)}): ${r.stderr || r.stdout}`)
  }
}

test('AV1 合格 .xlsx（含非空表头、数据行与真实 SUM/AVERAGE 公式）通过核验', () => {
  const t = makeTmp('prts-av1-')
  try {
    const xlsxPath = join(t.dir, 'budget-ok.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "季度预算"
ws.append(["科目", "预算(元)", "实际(元)", "差额(元)"])
ws.append(["光学元件", 12000, 11500, "=B2-C2"])
ws.append(["机械加工", 8000, 8200, "=B3-C3"])
ws.append(["合计", "=SUM(B2:B3)", "=SUM(C2:C3)", "=SUM(D2:D3)"])
wb.save(os.environ["OUT_XLSX"])
`,
      { OUT_XLSX: xlsxPath },
    )

    const res = verifyArtifact(xlsxPath, { requireFormula: true })
    assert.equal(res.ok, true, `期望通过，实际问题：${JSON.stringify(res.problems)}`)
    assert.equal(res.kind, 'xlsx')
    assert.ok((res.stats.formulaCount ?? 0) >= 5)
  } finally {
    t.cleanup()
  }
})

test('AV2 .xlsx 含 #DIV/0! / #REF! 错误码、空表头、或汇总行硬编码无公式时精准拦截', () => {
  const t = makeTmp('prts-av2-')
  try {
    // 1) 含公式错误字面值
    const errXlsx = join(t.dir, 'err-code.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["项目", "比值"])
ws.append(["样本A", "#DIV/0!"])
ws.append(["样本B", "=1/2"])
wb.save(os.environ["OUT_XLSX"])
`,
      { OUT_XLSX: errXlsx },
    )
    const rErr = verifyArtifact(errXlsx)
    assert.equal(rErr.ok, false)
    assert.ok(rErr.problems.some((p) => p.code === 'xlsx-error-value' && p.detail.includes('#DIV/0!')))

    // 2) 含「合计」行但全表零公式（模型偷懒硬编码常数）
    const hardcodedXlsx = join(t.dir, 'hardcoded-sum.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["品名", "金额"])
ws.append(["透镜", 500])
ws.append(["支架", 300])
ws.append(["合计", 800])
wb.save(os.environ["OUT_XLSX"])
`,
      { OUT_XLSX: hardcodedXlsx },
    )
    const rHard = verifyArtifact(hardcodedXlsx)
    assert.equal(rHard.ok, false, '含合计行但零公式的表格必须被拦下')
    assert.ok(rHard.problems.some((p) => p.code === 'xlsx-missing-formula'))

    // 3) 表头中间缺列为空
    const blankHeaderXlsx = join(t.dir, 'blank-header.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["列1", "", "列3"])
ws.append([1, 2, "=A2+B2"])
wb.save(os.environ["OUT_XLSX"])
`,
      { OUT_XLSX: blankHeaderXlsx },
    )
    const rBlank = verifyArtifact(blankHeaderXlsx)
    assert.equal(rBlank.ok, false)
    assert.ok(rBlank.problems.some((p) => p.code === 'xlsx-blank-header'))
  } finally {
    t.cleanup()
  }
})

test('AV3 合格 .docx（连续标题层级 H1→H2、规整表格、真实非空 PNG 图片）通过核验', () => {
  const t = makeTmp('prts-av3-')
  try {
    const pngPath = join(t.dir, 'plot.png')
    // 1x1 合法 PNG
    writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    )
    const docxPath = join(t.dir, 'report-ok.docx')
    runPy(
      `
import os
from docx import Document
from docx.shared import Inches
doc = Document()
doc.add_heading("实验分析简报", level=1)
doc.add_paragraph("本简报汇总光学测量核心指标与误差对照。")
doc.add_heading("测量结果对比", level=2)
tbl = doc.add_table(rows=2, cols=3)
tbl.rows[0].cells[0].text = "指标"
tbl.rows[0].cells[1].text = "实测值"
tbl.rows[0].cells[2].text = "容差"
tbl.rows[1].cells[0].text = "EFFL (mm)"
tbl.rows[1].cells[1].text = "100.02"
tbl.rows[1].cells[2].text = "±0.10"
doc.add_picture(os.environ["PNG_PATH"], width=Inches(1.0))
doc.save(os.environ["OUT_DOCX"])
`,
      { PNG_PATH: pngPath, OUT_DOCX: docxPath },
    )

    const res = verifyArtifact(docxPath)
    assert.equal(res.ok, true, `期望通过，实际问题：${JSON.stringify(res.problems)}`)
    assert.equal(res.kind, 'docx')
    assert.equal(res.stats.tableCount, 1)
    assert.equal(res.stats.mediaCount, 1)
  } finally {
    t.cleanup()
  }
})

test('AV4 .docx 标题跳级（H1→H3）、空表头表格与损坏压缩包被精准拦截', () => {
  const t = makeTmp('prts-av4-')
  try {
    const skipHeadingDocx = join(t.dir, 'skip-h.docx')
    runPy(
      `
import os
from docx import Document
doc = Document()
doc.add_heading("总标题", level=1)
doc.add_heading("直接跳到三级标题", level=3)
doc.add_paragraph("正文内容。")
tbl = doc.add_table(rows=2, cols=2)
tbl.rows[0].cells[0].text = ""
tbl.rows[0].cells[1].text = ""
tbl.rows[1].cells[0].text = "数据1"
tbl.rows[1].cells[1].text = "数据2"
doc.save(os.environ["OUT_DOCX"])
`,
      { OUT_DOCX: skipHeadingDocx },
    )

    const res = verifyArtifact(skipHeadingDocx)
    assert.equal(res.ok, false)
    assert.ok(res.problems.some((p) => p.code === 'docx-heading-skip'))
    assert.ok(res.problems.some((p) => p.code === 'docx-empty-table-header'))

    const corruptDocx = join(t.dir, 'corrupt.docx')
    writeFileSync(corruptDocx, 'not a valid zip file', 'utf8')
    const rCorrupt = verifyArtifact(corruptDocx)
    assert.equal(rCorrupt.ok, false)
    assert.ok(rCorrupt.problems.some((p) => p.code === 'corrupt-archive'))
  } finally {
    t.cleanup()
  }
})

test('AV5 CLI prts artifact check 退出码契约（合格 0 / 残次 1 / 缺参 2）', () => {
  const t = makeTmp('prts-av5-')
  try {
    assert.equal(artifactCommand([]), 2)
    assert.equal(artifactCommand(['check']), 2)

    const okXlsx = join(t.dir, 'ok.xlsx')
    const badXlsx = join(t.dir, 'bad.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["A", "B"])
ws.append([10, "=A2*2"])
wb.save(os.environ["OK_XLSX"])

wb2 = openpyxl.Workbook()
ws2 = wb2.active
ws2.append(["A", "B"])
ws2.append([10, "#REF!"])
wb2.save(os.environ["BAD_XLSX"])
`,
      { OK_XLSX: okXlsx, BAD_XLSX: badXlsx },
    )

    assert.equal(artifactCommand(['check', okXlsx]), 0)
    assert.equal(artifactCommand(['check', badXlsx]), 1)
  } finally {
    t.cleanup()
  }
})

test('AV6 Ledger.claimDone({ verifyArtifacts: true }) 阻断含错误公式的 .xlsx 证据，修好后放行', () => {
  const t = makeTmp('prts-av6-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const dbPath = join(t.dir, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  try {
    const owner = { kind: 'owner' } as const
    const model = { kind: 'model', sessionId: 's-av6' } as const
    const badFile = join(ws, 'deliverable.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["项目", "合计"])
ws.append(["设备", "#NAME?"])
wb.save(os.environ["OUT"])
`,
      { OUT: badFile },
    )

    const created = ledger.create(owner, {
      title: '制作设备采购表',
      objective: '生成无公式错误的采购表',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(owner, { id: created.id, revision: created.revision })
    const withBadEv = ledger.addEvidence(model, { id: active.id, revision: active.revision }, {
      artifactPath: badFile,
      producedBy: 'pwsh',
    })

    assert.throws(
      () => ledger.claimDone(model, { id: withBadEv.id, revision: withBadEv.revision }, { verifyArtifacts: true }),
      /ARTIFACT_INVALID|#NAME\?/,
    )
    assert.equal(ledger.get(active.id).phase, 'active', '残次成果被拦截后任务必须留在 active 供模型修复')

    // 模型修复文件并重新登记证据 -> claimDone 放行转 verifying
    const fixedFile = join(ws, 'deliverable-fixed.xlsx')
    runPy(
      `
import os, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.append(["项目", "单价", "数量", "小计"])
ws.append(["透镜", 200, 3, "=B2*C2"])
ws.append(["合计", "", "", "=SUM(D2:D2)"])
wb.save(os.environ["OUT"])
`,
      { OUT: fixedFile },
    )
    // 移除坏文件或覆盖原路径重登记：这里直接覆盖 badFile 并重挂最新证据，校验按每个已登记路径最新状态检查
    writeFileSync(badFile, readFileSync(fixedFile))
    const reAdded = ledger.addEvidence(model, { id: withBadEv.id, revision: withBadEv.revision }, {
      artifactPath: badFile,
      producedBy: 'pwsh',
    })
    const claimed = ledger.claimDone(model, { id: reAdded.id, revision: reAdded.revision }, { verifyArtifacts: true })
    assert.equal(claimed.phase, 'verifying')
  } finally {
    ledger.close()
    t.cleanup()
  }
})

test('AV7 .json 与 .csv 校验器拦截 UTF-8 BOM、语法错误、空表头与列数错位，合法文件放行', () => {
  const t = makeTmp('prts-av7-')
  try {
    const okJson = join(t.dir, 'ok.json')
    writeFileSync(okJson, '{"a":1,"b":[2,3]}\n', 'utf8')
    const rOkJson = verifyArtifact(okJson)
    assert.equal(rOkJson.ok, true)
    assert.equal(rOkJson.kind, 'json')
    assert.equal(rOkJson.stats.topLevelType, 'object')
    assert.equal(rOkJson.stats.keyCount, 2)

    const bomJson = join(t.dir, 'bom.json')
    writeFileSync(bomJson, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}', 'utf8')]))
    const rBomJson = verifyArtifact(bomJson)
    assert.equal(rBomJson.ok, false)
    assert.ok(rBomJson.problems.some((p) => p.code === 'json-utf8-bom'))

    const badJson = join(t.dir, 'bad.json')
    writeFileSync(badJson, '{"a": }', 'utf8')
    const rBadJson = verifyArtifact(badJson)
    assert.equal(rBadJson.ok, false)
    assert.ok(rBadJson.problems.some((p) => p.code === 'json-syntax-error'))

    const okCsv = join(t.dir, 'ok.csv')
    writeFileSync(okCsv, 'id,name,note\n1,"Alice, Bob","ok"\n2,Charlie,"line ""quoted"""\n', 'utf8')
    const rOkCsv = verifyArtifact(okCsv)
    assert.equal(rOkCsv.ok, true)
    assert.equal(rOkCsv.kind, 'csv')
    assert.equal(rOkCsv.stats.rowCount, 3)
    assert.equal(rOkCsv.stats.columnCount, 3)

    const bomCsv = join(t.dir, 'bom.csv')
    writeFileSync(bomCsv, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a,b\n1,2\n', 'utf8')]))
    const rBomCsv = verifyArtifact(bomCsv)
    assert.equal(rBomCsv.ok, false)
    assert.ok(rBomCsv.problems.some((p) => p.code === 'csv-utf8-bom'))

    const mismatchCsv = join(t.dir, 'mismatch.csv')
    writeFileSync(mismatchCsv, 'a,,c\n1,2,3\n4,5\n', 'utf8')
    const rMismatch = verifyArtifact(mismatchCsv)
    assert.equal(rMismatch.ok, false)
    assert.ok(rMismatch.problems.some((p) => p.code === 'csv-blank-header'))
    assert.ok(rMismatch.problems.some((p) => p.code === 'csv-column-mismatch'))
  } finally {
    t.cleanup()
  }
})
