import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../../src/memory/index.ts'
import {
  decodeOwnerRequest,
  ownerTermPipeName,
  pipeConnect,
  lineParser,
  encode,
  type OwnerPush,
} from '../../src/runtime/owner-protocol.ts'
import { createTerminalServer } from '../../src/runtime/terminal-server.ts'
import { createVoiceBridge } from '../../src/runtime/voice-bridge.ts'
import { makeTmp } from '../support/tmp.ts'

test('VB1 MemoryStore.updateSpokenOffset 进链、更新投影并在 rebuildProjections 后一致', () => {
  const t = makeTmp('prts-vb-mem-')
  const mem = MemoryStore.open(t.db('mem.sqlite'))
  try {
    const turnId = mem.recordTurn({
      actor: 'system',
      sessionId: 'sess-v1',
      turnIndex: 1,
      speaker: 'assistant',
      text: '第一段实验总结已完成，接下来开始检查光谱峰值与基线漂移。',
      occurredAtMs: 1000,
    })
    assert.equal(mem.turnsForSession('sess-v1')[0]?.spokenOffset, null)

    mem.updateSpokenOffset({ actor: 'system', turnId, spokenOffset: 11, recordedAtMs: 1500 })
    assert.equal(mem.turnsForSession('sess-v1')[0]?.spokenOffset, 11)
    assert.equal(mem.verifyChain().ok, true)

    mem.rebuildProjections()
    assert.equal(mem.turnsForSession('sess-v1')[0]?.spokenOffset, 11)
    assert.equal(mem.verifyChain().ok, true)

    assert.throws(() => mem.updateSpokenOffset({ actor: 'system', turnId, spokenOffset: -1 }))
    assert.throws(() => mem.updateSpokenOffset({ actor: 'system', turnId: 'missing-turn', spokenOffset: 3 }))
  } finally {
    t.cleanup(mem)
  }
})

test('VB2 VoiceBridge + TerminalServer 命名管道 voice.barge-in 端到端停播、落盘 offset 与推送 voice.state', async () => {
  const t = makeTmp('prts-vb-pipe-')
  const mem = MemoryStore.open(t.db('mem.sqlite'))
  const pipeName = ownerTermPipeName()
  let ttsCancelledFor = ''
  let abortedSession = ''
  const receipts: Array<{ sid: string; text: string }> = []

  const server = createTerminalServer(pipeName, {
    onVoiceBargeIn: (req) => {
      const res = bridge.bargeIn({
        sessionId: req.sessionId ?? 'sess-v2',
        spokenOffset: req.spokenOffset,
        turnId: req.turnId,
        userUtterance: req.userUtterance,
      })
      server.pushVoiceState(res.sessionId, 'interrupted', res.spokenOffset, res.turnId)
    },
  })

  const bridge = createVoiceBridge({
    memory: mem,
    tts: { cancel: (sid) => { ttsCancelledFor = sid } },
    onAbortSession: (sid) => { abortedSession = sid; return true },
    onReceipt: (sid, text) => { receipts.push({ sid, text }) },
    onStatePush: (p) => { server.pushVoiceState(p.sessionId, p.state, p.spokenOffset, p.turnId) },
  })

  try {
    // 协议解码边界校验
    assert.equal(decodeOwnerRequest({ type: 'voice.barge-in', spokenOffset: -5 }), null)
    assert.deepEqual(
      decodeOwnerRequest({ type: 'voice.barge-in', sessionId: 's1', spokenOffset: 12.9 }),
      { type: 'voice.barge-in', sessionId: 's1', spokenOffset: 12 },
    )

    const fullText = '这是完整播报文本，共二十多个字符，后面还有很长一段解释说明。'
    const turnId = mem.recordTurn({
      actor: 'system',
      sessionId: 'sess-v2',
      turnIndex: 0,
      speaker: 'assistant',
      text: fullText,
      occurredAtMs: 2000,
    })

    const socket = await pipeConnect(pipeName)
    const pushes: OwnerPush[] = []
    socket.on('data', lineParser((msg) => { pushes.push(msg as OwnerPush) }, () => {}))

    bridge.beginSpeaking('sess-v2', { turnId, fullText })
    // 传入超出原文长度的 offset 测试 clamp
    socket.write(encode({
      type: 'voice.barge-in',
      sessionId: 'sess-v2',
      spokenOffset: 14,
      turnId,
      userUtterance: '直接看第三组数据',
    }))

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const timer = setInterval(() => {
        if (pushes.some((p) => p.type === 'voice.state' && p.state === 'interrupted')) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() > deadline) {
          clearInterval(timer)
          reject(new Error(`timeout waiting for interrupted voice.state, got ${JSON.stringify(pushes)}`))
        }
      }, 20)
    })

    assert.equal(ttsCancelledFor, 'sess-v2')
    assert.equal(abortedSession, 'sess-v2')
    assert.equal(mem.turnsForSession('sess-v2')[0]?.spokenOffset, 14)
    assert.equal(receipts.length, 1)
    assert.match(receipts[0]!.text, /第 14 字符/)
    assert.match(receipts[0]!.text, /直接看第三组数据/)

    socket.destroy()
  } finally {
    server.close()
    t.cleanup(mem)
  }
})
