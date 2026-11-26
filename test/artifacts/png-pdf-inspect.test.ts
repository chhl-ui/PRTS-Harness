/**
 * Stage 2 · `.png`/`.pdf` 产物校验与 `prts_doc_inspect` 只读结构探针（AP1–AP5）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { inspectDocumentStructure, verifyArtifact } from '../../src/artifacts/index.ts'
import { createDocInspectTool } from '../../src/runtime/doc-inspect-tool.ts'
import { makeTmp } from '../support/tmp.ts'

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 4, 'ascii')
  const body = Buffer.concat([head.subarray(4, 8), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([head, data, crc])
}

/** 构造真实 8-bit RGB PNG（blank=true 为全白，false 含绘制像素）。 */
function makePng(width: number, height: number, blank: boolean): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height, 255)
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1)
    raw[row] = 0 // Filter: None
    if (!blank && y >= 2 && y < height - 2) {
      for (let x = 2; x < width - 2; x += 1) {
        const px = row + 1 + x * 3
        raw[px] = 20
        raw[px + 1] = 120
        raw[px + 2] = 220
      }
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makePdf(pages: number, withEof = true): Buffer {
  const parts = ['%PDF-1.4\n', '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n', '2 0 obj << /Type /Pages /Count ' + pages + ' >> endobj\n']
  for (let i = 0; i < pages; i += 1) {
    parts.push(`${3 + i} 0 obj << /Type /Page /Parent 2 0 R >>\nstream\nBT (Hello) Tj ET\nendstream\nendobj\n`)
  }
  if (withEof) parts.push('%%EOF\n')
  return Buffer.from(parts.join(''), 'latin1')
}

test('AP1 PNG 校验：有效绘图图通过，纯白空图与坏签名报错', () => {
  const t = makeTmp('prts-ap-png-')
  try {
    const good = join(t.dir, 'chart.png')
    const blank = join(t.dir, 'blank.png')
    const bad = join(t.dir, 'bad.png')
    writeFileSync(good, makePng(16, 16, false))
    writeFileSync(blank, makePng(16, 16, true))
    writeFileSync(bad, Buffer.from('not-a-png'))

    const rGood = verifyArtifact(good)
    assert.equal(rGood.ok, true)
    assert.equal(rGood.kind, 'png')
    assert.equal(rGood.stats.width, 16)
    assert.ok((rGood.stats.nonBlankPixelRatio ?? 0) > 0.4)

    const rBlank = verifyArtifact(blank)
    assert.equal(rBlank.ok, false)
    assert.ok(rBlank.problems.some((p) => p.code === 'png-blank-image'))

    const rBad = verifyArtifact(bad)
    assert.equal(rBad.ok, false)
    assert.ok(rBad.problems.some((p) => p.code === 'png-invalid-signature'))
  } finally { t.cleanup() }
})

test('AP2 PDF 校验：有效多页 PDF 通过，缺 %%EOF 与零页报错', () => {
  const t = makeTmp('prts-ap-pdf-')
  try {
    const good = join(t.dir, 'report.pdf')
    const noEof = join(t.dir, 'no-eof.pdf')
    const zero = join(t.dir, 'zero.pdf')
    writeFileSync(good, makePdf(3, true))
    writeFileSync(noEof, makePdf(1, false))
    writeFileSync(zero, makePdf(0, true))

    const rGood = verifyArtifact(good)
    assert.equal(rGood.ok, true)
    assert.equal(rGood.kind, 'pdf')
    assert.equal(rGood.stats.version, '1.4')
    assert.equal(rGood.stats.pageCount, 3)
    assert.equal(rGood.stats.streamCount, 3)

    assert.ok(verifyArtifact(noEof).problems.some((p) => p.code === 'pdf-missing-eof'))
    assert.ok(verifyArtifact(zero).problems.some((p) => p.code === 'pdf-zero-pages'))
  } finally { t.cleanup() }
})

test('AP3 inspectDocumentStructure 覆盖 pdf / csv / json / png 并给出紧凑结构', () => {
  const t = makeTmp('prts-ap-ins-')
  try {
    const pdf = join(t.dir, 'a.pdf')
    const csv = join(t.dir, 'a.csv')
    const json = join(t.dir, 'a.json')
    const png = join(t.dir, 'a.png')
    writeFileSync(pdf, makePdf(2, true))
    writeFileSync(csv, '姓名,金额,日期\n博士,100,2026-11-26\n')
    writeFileSync(json, JSON.stringify({ effl_mm: 88.2, bfl_mm: 17.6 }))
    writeFileSync(png, makePng(12, 10, false))

    const ip = inspectDocumentStructure(pdf)
    assert.equal(ip.ok, true)
    assert.equal(ip.structure.pageCount, 2)
    const ic = inspectDocumentStructure(csv)
    assert.deepEqual(ic.structure.headers, ['姓名', '金额', '日期'])
    const ij = inspectDocumentStructure(json)
    assert.deepEqual(ij.structure.keys, ['effl_mm', 'bfl_mm'])
    const im = inspectDocumentStructure(png)
    assert.equal(im.structure.width, 12)
  } finally { t.cleanup() }
})

test('AP4 prts_doc_inspect 工具工作区内放行，区外与受保护根一律拒', async () => {
  const t = makeTmp('prts-ap-tool-')
  try {
    const ws = join(t.dir, 'ws')
    const prot = join(t.dir, 'data')
    mkdirSync(ws, { recursive: true })
    mkdirSync(prot, { recursive: true })
    writeFileSync(join(ws, 'q.json'), '{"ok":true}')
    writeFileSync(join(prot, 'secret.json'), '{"k":"v"}')

    let registered: { execute(a: unknown): Promise<unknown> } | undefined
    const tools = createDocInspectTool(
      { register: (d) => { registered = d as typeof registered; return () => {} } },
      { workspace: ws, authority: { protectedRootPaths: () => [prot] } },
    )
    assert.deepEqual([...tools.names], ['prts_doc_inspect'])
    const res = await registered!.execute({ path: 'q.json' }) as { ok: boolean; kind: string }
    assert.equal(res.ok, true)
    assert.equal(res.kind, 'json')

    await assert.rejects(() => registered!.execute({ path: '../outside.json' }), /工作区内/)
    await assert.rejects(() => registered!.execute({ path: join(prot, 'secret.json') }), /工作区内|受保护/)
    tools.dispose()
  } finally { t.cleanup() }
})
