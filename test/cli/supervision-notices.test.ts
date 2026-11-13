/**
 * 两句「监督提示」的判据（2026-11-14 真实任务循环第 1 轮发现）。
 *
 * ## 为什么这两句要有测试
 *
 * 它们都不是逻辑，而是**故障时博士唯一能看到的线索**。前科很明确：
 * `docs/TODO.md` §C 那条「管道提示文案与行为不符」把排查引向「重连必然 ENOENT」的
 * 错误结论，最后改的也是文案而不是逻辑。文案错了、或漏掉了下一步动作，代价是博士
 * 在错误方向上多花一轮。
 *
 * 两条具体依据（本轮实测，本地 Strata）：
 *
 * - **超时放弃**：`PRTS_TURN_TIMEOUT_MS` 默认 120s，本地后端跑一个真实盘点任务
 *   时不够；超时只放弃**等待**，账本里的任务仍在（`active`），但原提示只说
 *   「已放弃等待」，没有任何接回入口——与 chat-serve 启动恢复那句（带
 *   `/task-bind <taskId>`）不一致。同一件事，两个出口两种说法。
 * - **完成声明**：第 1 轮 13 次工具调用做「统计 .md 总行数」，`claim_done` 前只做了
 *   「条目求和 = 首行 total」——同一份数据内部自洽，而 ground truth 差 375 行
 *   （`Measure-Object -Line` 数的是非空行）。自洽不是复核；工具说明必须要求
 *   **独立于主路径**的复核，否则「自校通过」会一直等价于「对」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnAbandonNotice } from '../../src/cli/chat.ts'
import { CLAIM_DONE_DESCRIPTION } from '../../src/runtime/task-tools.ts'

test('N1 超时提示：保留原句，并给出接回入口（/tasks 与 /task-bind）', () => {
  const text = turnAbandonNotice()
  assert.ok(text.includes('回合未在时限内收敛，已放弃等待'),
    `原句被改动了（它已是既有日志/文档的引用锚点）：${text}`)
  assert.ok(text.includes('/tasks'), `没告诉博士去哪里看未结任务：${text}`)
  assert.ok(text.includes('/task-bind'), `没告诉博士怎么接回任务：${text}`)
  assert.ok(text.includes('未取消') || text.includes('仍在'),
    `没说清「放弃的是等待、不是任务」：${text}`)
  assert.ok(text.startsWith('[prts] '), `缺少 [prts] 前缀（与既有提示同一出口）：${text}`)
})

test('N2 完成声明说明：要求独立复核，且保留「不能自己判定完成」', () => {
  assert.ok(CLAIM_DONE_DESCRIPTION.includes('独立'),
    `没要求独立复核——自校会被当成复核：${CLAIM_DONE_DESCRIPTION}`)
  assert.ok(CLAIM_DONE_DESCRIPTION.includes('复核'),
    `没出现「复核」二字，模型不会把它当成动作：${CLAIM_DONE_DESCRIPTION}`)
  assert.ok(CLAIM_DONE_DESCRIPTION.includes('你不能自己判定完成'),
    `既有裁决边界被删掉了（这是 verify 语义的锚点）：${CLAIM_DONE_DESCRIPTION}`)
})
