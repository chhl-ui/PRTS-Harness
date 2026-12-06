import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { decodeOwnerRequest } from '../../src/runtime/owner-protocol.ts'
import { buildUserMessageContent } from '../../src/runtime/prompt-attachments.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

function makeValidPng1x1(): Buffer {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const t = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
    return Buffer.concat([len, t, data, crc])
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0) // width=1
  ihdr.writeUInt32BE(1, 4) // height=1
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const idat = deflateSync(Buffer.from([0, 255, 0, 0, 255]))
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}
const TINY_PNG = makeValidPng1x1()

test('PA1 decodeOwnerRequest 向后兼容纯文本并清洗可选 attachments 载荷', () => {
  assert.deepEqual(decodeOwnerRequest({ type: 'prompt', text: 'hello' }), { type: 'prompt', text: 'hello' })
  assert.deepEqual(decodeOwnerRequest({ type: 'prompt', text: 'hi', attachments: [] }), { type: 'prompt', text: 'hi' })

  const decoded = decodeOwnerRequest({
    type: 'prompt',
    text: '看图',
    attachments: [
      { path: 'C:\\ws\\.prts-inbox\\a.png', kind: 'image', name: 'a.png', mimeType: 'image/png' },
      { path: '', kind: 'image' }, // 空路径应被清洗
      { path: 'C:\\ws\\doc.pdf', kind: 'pdf' },
    ],
  })
  assert.equal(decoded?.type, 'prompt')
  if (decoded?.type === 'prompt') {
    assert.equal(decoded.attachments?.length, 2)
    assert.equal(decoded.attachments?.[0]?.kind, 'image')
    assert.equal(decoded.attachments?.[1]?.kind, 'pdf')
  }
})

test('PA2 buildUserMessageContent 对合法工作区图片生成原生 ImageBlock，并硬拒工作区外与 dataRoot 路径', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-pa2-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const outside = join(t.dir, 'outside')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(join(ws, '.prts-inbox'), { recursive: true })
  mkdirSync(outside, { recursive: true })

  const imgInWs = join(ws, '.prts-inbox', 'shot.png')
  const imgOutside = join(outside, 'escape.png')
  const secretInData = join(dataRoot, 'secrets', 'secret.png')
  writeFileSync(imgInWs, TINY_PNG)
  writeFileSync(imgOutside, TINY_PNG)
  writeFileSync(secretInData, TINY_PNG)

  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    const store = app.ctx.get('attachments') as AttachmentStore | undefined
    assert.ok(store !== undefined, 'dsh-attachment-local 应已挂载')

    const built = await buildUserMessageContent({
      text: '请分析这张截图',
      attachments: [
        { path: imgInWs, kind: 'image', name: 'shot.png', mimeType: 'image/png' },
        { path: imgOutside, kind: 'image', name: 'escape.png', mimeType: 'image/png' },
        { path: secretInData, kind: 'image', name: 'secret.png', mimeType: 'image/png' },
      ],
      workspace: ws,
      protectedRoots: [...app.authority.protectedRootPaths(), dataRoot],
      attachmentsStore: store,
    })

    assert.equal(built.attachedImages, 1, `只有工作区内合法图片应生成 ImageBlock，rejected=${JSON.stringify(built.rejected)}`)
    assert.equal(built.rejected.length, 2, '工作区外与 dataRoot 路径必须被硬拒')
    assert.equal(built.content.length, 2)
    assert.equal(built.content[0]?.type, 'image')
    assert.equal(built.content[1]?.type, 'text')
    if (built.content[0]?.type === 'image') {
      assert.equal(built.content[0].attachment.mediaType, 'image/png')
      assert.equal(built.content[0].attachment.width, 1)
      assert.equal(built.content[0].attachment.height, 1)
    }
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
