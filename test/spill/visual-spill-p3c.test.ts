import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  attachSpill,
  createVisualSpillStore,
  parseImageDimensions,
} from '../../src/spill/index.ts'
import { makeTmp } from '../support/tmp.ts'

function fakePng(width: number, height: number, totalBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(32, totalBytes), 0xaa)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function fakeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24, 0)
  buf[0] = 0xff; buf[1] = 0xd8 // SOI
  buf[2] = 0xff; buf[3] = 0xe0 // APP0
  buf.writeUInt16BE(4, 4)
  buf[8] = 0xff; buf[9] = 0xc0 // SOF0
  buf.writeUInt16BE(11, 10)
  buf[12] = 8
  buf.writeUInt16BE(height, 13)
  buf.writeUInt16BE(width, 15)
  buf[21] = 0xff; buf[22] = 0xd9 // EOI
  return buf
}

function fakeGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(14, 0)
  buf.write('GIF89a', 0, 'ascii')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  return buf
}

function fakeWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32, 0)
  buf.write('RIFF', 0, 'ascii')
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  buf[24] = wMinus1 & 0xff
  buf[25] = (wMinus1 >> 8) & 0xff
  buf[26] = (wMinus1 >> 16) & 0xff
  buf[27] = hMinus1 & 0xff
  buf[28] = (hMinus1 >> 8) & 0xff
  buf[29] = (hMinus1 >> 16) & 0xff
  return buf
}

test('VS1 纯 Node 图片格式尺寸解析（PNG/JPEG/GIF/WebP）与未知格式回落 null', () => {
  assert.deepEqual(parseImageDimensions(fakePng(1920, 1080, 64)), { width: 1920, height: 1080 })
  assert.deepEqual(parseImageDimensions(fakeJpeg(800, 600)), { width: 800, height: 600 })
  assert.deepEqual(parseImageDimensions(fakeGif(320, 240)), { width: 320, height: 240 })
  assert.deepEqual(parseImageDimensions(fakeWebpVp8x(2560, 1440)), { width: 2560, height: 1440 })
  assert.equal(parseImageDimensions(Buffer.from('not-an-image')), null)
})

test('VS2 超阈值图片落盘、sha256 防篡改、loadVisualRegion 边界校对与越界拒读', async () => {
  const t = makeTmp('prts-vis-1-')
  try {
    const store = createVisualSpillStore({
      root: join(t.dir, 'spill'),
      maxInlineImageBytes: 256,
    })

    // 小图保持内联（不卸载）
    const tiny = fakePng(16, 16, 64)
    assert.equal(await store.maybeSpillImage({
      sessionId: 's1', toolName: 'plot', callId: 'c1', mimeType: 'image/png',
      dataBase64: tiny.toString('base64'),
    }), undefined)

    // 大图卸载
    const large = fakePng(1000, 500, 1024)
    const ref = await store.maybeSpillImage({
      sessionId: 's1', toolName: 'plot', callId: 'c2', mimeType: 'image/png',
      dataBase64: large.toString('base64'),
      caption: '光谱收敛曲线',
    })
    assert.ok(ref !== undefined)
    assert.equal(ref.width, 1000)
    assert.equal(ref.height, 500)
    assert.equal(ref.bytes, 1024)
    assert.match(ref.retrievalHint, /read_image/)
    assert.match(ref.retrievalHint, /1000x500/)
    assert.deepEqual(readFileSync(ref.locator), large)

    // 合法局部区域读取
    const loaded = await store.loadVisualRegion(ref.assetId, { x: 100, y: 50, width: 200, height: 100 })
    assert.equal(loaded.buffer.length, 1024)
    assert.deepEqual(loaded.region, { x: 100, y: 50, width: 200, height: 100 })

    // 越界区域抛 RangeError
    await assert.rejects(
      () => store.loadVisualRegion(ref.assetId, { x: 900, y: 0, width: 200, height: 100 }),
      RangeError,
    )

    // 原图文件被篡改后 fail-closed 拒读
    writeFileSync(ref.locator, Buffer.alloc(1024, 0x01))
    await assert.rejects(
      () => store.loadVisualRegion(ref.assetId),
      /sha256 mismatch/,
    )
  } finally {
    t.cleanup()
  }
})

test('VS3 attachSpill tools/post-execute 集成：大图变轻量占位块，小图与文本原样兼容', async () => {
  const t = makeTmp('prts-vis-hook-')
  const prevImgBytes = process.env.PRTS_SPILL_MAX_IMAGE_BYTES
  process.env.PRTS_SPILL_MAX_IMAGE_BYTES = '128'
  try {
    let hookFn: ((exec: unknown, res: unknown, next: () => unknown) => Promise<unknown>) | undefined
    const att = attachSpill(
      {
        on(_name, fn) {
          hookFn = fn as typeof hookFn
          return () => {}
        },
      },
      {
        dataRoot: join(t.dir, 'data'),
        root: join(t.dir, 'spill'),
        protectedRoots: [join(t.dir, 'data')],
        workspaceRoots: [join(t.dir, 'ws')],
        warn: () => {},
      },
    )
    assert.equal(att.enabled, true)
    assert.ok(att.visualStore !== undefined)

    const bigImg = fakePng(640, 480, 512).toString('base64')
    const smallImg = fakePng(32, 32, 64).toString('base64')

    const out = await hookFn!(
      { name: 'matplotlib_render', callId: 'call-img-1', agent: { session: { id: 'sess-vis' } } },
      { isError: false, content: [] },
      async () => ({
        kind: 'accept',
        content: [
          { type: 'text', text: '图像已生成' },
          { type: 'image', data: bigImg, mimeType: 'image/png', caption: '相位图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: smallImg } },
        ],
      }),
    ) as { kind: string; content: Array<{ type: string; text?: string }> }

    assert.equal(out.kind, 'accept')
    assert.equal(out.content.length, 3)
    assert.equal(out.content[0]!.type, 'text')
    assert.equal(out.content[0]!.text, '图像已生成')
    assert.equal(out.content[1]!.type, 'text')
    assert.match(out.content[1]!.text ?? '', /视觉多尺度卸载/)
    assert.match(out.content[1]!.text ?? '', /640x480/)
    assert.equal(out.content[2]!.type, 'image', '未超阈值小图保留原 image 块')
  } finally {
    if (prevImgBytes === undefined) delete process.env.PRTS_SPILL_MAX_IMAGE_BYTES
    else process.env.PRTS_SPILL_MAX_IMAGE_BYTES = prevImgBytes
    t.cleanup()
  }
})
