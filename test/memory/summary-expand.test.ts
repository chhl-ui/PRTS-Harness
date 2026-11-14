/**
 * 摘要回表（C 的第一步）：摘要只是**入口**，答案仍在原文。
 *
 * 现状问题（2026-11-14 实测）：`search` 的摘要路命中后产出的是 `kind:'summary'`
 * 的 hit，text 是摘要正文。而 479 题门禁脚本只统计 `kind === 'turn'`
 * （`scripts/eval-longmemeval-retrieval.mjs` 的 `.filter(h => h.kind === 'turn')`），
 * 所以**摘要路对 any@8 的贡献恒为 0**——生成再多摘要也测不出来。
 * 设计稿 §流式窗口写的是「检索命中摘要时回表取原文」，这条桥此前没实现。
 *
 * 这里钉住三件事：能展开、默认关闭时零影响、坏数据不炸。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

function open(): { store: MemoryStore; tmp: { cleanup(): void } } {
  const tmp = makeTmp('prts-summary-expand-')
  return { store: MemoryStore.open(join(tmp.dir, 'memory.sqlite')), tmp }
}

function turn(store: MemoryStore, sessionId: string, turnIndex: number, text: string): string {
  return store.recordTurn({ actor: 'system', sessionId, turnIndex, speaker: 'user', text })
}

test('SS1 命中摘要后，它覆盖的 turn 出现在结果里（摘要不是答案来源）', () => {
  const { store, tmp } = open()
  try {
    // 含关键词的 turn：摘要文本里才会出现 lens，原文不含
    const covered = turn(store, 's1', 0, '我把那支镜头收进柜子里了')
    turn(store, 's1', 1, '还有别的事要说')
    store.putSummary({
      subjectKind: 'session',
      subjectId: 's1',
      text: '博士提到 lens 偏好与相关安排',
      sourceTurnIds: [covered],
    })

    const hits = store.search({ text: 'lens', limit: 8, summaryQuota: 4 })
    const turnHits = hits.filter((h) => h.kind === 'turn').map((h) => h.id)
    assert.ok(
      turnHits.includes(covered),
      `摘要覆盖的 turn 必须被展开进结果；实际拿到的 turn 命中：${JSON.stringify(turnHits)}`,
    )
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('SS2 summaryQuota=0（默认）时完全不展开——零影响是默认关闭的底线', () => {
  const { store, tmp } = open()
  try {
    const covered = turn(store, 's1', 0, '我把那支镜头收进柜子里了')
    store.putSummary({
      subjectKind: 'session',
      subjectId: 's1',
      text: '博士提到 lens 偏好与相关安排',
      sourceTurnIds: [covered],
    })
    const hits = store.search({ text: 'lens', limit: 8 })
    assert.ok(!hits.some((h) => h.id === covered), '默认配置下不得因为摘要而多出 turn')
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('SS3 摘要有正文但没 sourceTurnIds：不炸、不产出伪 turn', () => {
  const { store, tmp } = open()
  try {
    turn(store, 's1', 0, '普通内容')
    store.putSummary({ subjectKind: 'session', subjectId: 's1', text: '提到了 lens 这件事' })
    const hits = store.search({ text: 'lens', limit: 8, summaryQuota: 4 })
    assert.ok(Array.isArray(hits))
    assert.equal(hits.filter((h) => h.kind === 'turn').length, 0, '没有来源 turn 时不得凭空造 turn')
  } finally {
    store.close()
    tmp.cleanup()
  }
})
