/**
 * 会话日志保留策略：只提示、不自动删；执行口是 owner 通道的 `/sessions prune`。
 *
 * 挂账原话：「会话日志 92 份 10.2 MB（无保留策略）」。策略的三件事在这里钉住：
 * 保留期解析（`0` 有意义、写错要报）、过期判定（live 永不参与）、执行口的行为
 * （不带 --yes 只列计划、带了才删、删完保留期内的不动）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { runChat } from '../../src/cli/chat.ts'
import {
  formatBytes, parsePruneDays, renderRetentionSummary, resolveRetentionDays, summarizeSessions,
  DEFAULT_RETENTION_DAYS,
} from '../../src/runtime/session-retention.ts'
import type { SessionEntry } from '../../src/runtime/session-table.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'

async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}

const DAY = 86_400_000
const NOW = Date.parse('2026-11-14T12:00:00Z')

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: 's1', live: false, onDisk: true,
    lastModifiedMs: NOW - 40 * DAY, bytes: 1024,
    ...over,
  }
}

test('RE1 保留期解析：默认 30 天，0 = 不设期限，写错回落默认并报出来', () => {
  assert.deepEqual(resolveRetentionDays(undefined), { days: DEFAULT_RETENTION_DAYS, problems: [] })
  assert.equal(resolveRetentionDays('0').days, 0, '0 是合法值：只统计不判定过期')
  assert.equal(resolveRetentionDays('7').days, 7)
  const bad = resolveRetentionDays('abc')
  assert.equal(bad.days, DEFAULT_RETENTION_DAYS, '写错不能变成「永不清理」')
  assert.equal(bad.problems.length, 1)
  assert.equal(resolveRetentionDays('-1').problems.length, 1)
  assert.equal(resolveRetentionDays('1.5').problems.length, 1)
})

test('RE2 过期判定：只算「磁盘上、不在用、超过保留期」的会话', () => {
  const usage = summarizeSessions([
    entry({ sessionId: 'old', lastModifiedMs: NOW - 40 * DAY, bytes: 1000 }),
    entry({ sessionId: 'fresh', lastModifiedMs: NOW - 2 * DAY, bytes: 500 }),
    entry({ sessionId: 'live-old', live: true, lastModifiedMs: NOW - 90 * DAY, bytes: 999 }),
    entry({ sessionId: 'live-only', live: true, onDisk: false, lastModifiedMs: null, bytes: 0 }),
  ], NOW, 30)
  assert.deepEqual(usage.expired, ['old'], 'live 再旧也不参与；刚写过的不过期')
  assert.equal(usage.sessions, 4)
  assert.equal(usage.onDisk, 3)
  assert.equal(usage.live, 2)
  assert.equal(usage.bytes, 2499, 'live 的磁盘字节也要算进占用')
})

test('RE2b 保留期 0：不判定过期（不是「全部都过期」）', () => {
  const usage = summarizeSessions([entry({ lastModifiedMs: NOW - 4000 * DAY })], NOW, 0)
  assert.deepEqual(usage.expired, [])
})

test('RE3 汇总行：无过期 / 有过期给命令 / 未设期限明说「不判定」', () => {
  const none = renderRetentionSummary({ sessions: 3, onDisk: 3, live: 1, bytes: 2048, expired: [] }, 30)
  assert.match(none, /共 3 个会话/)
  assert.match(none, /2\.0 KB/)
  assert.match(none, /没有超过保留期（30 天）/)

  const some = renderRetentionSummary({ sessions: 3, onDisk: 3, live: 0, bytes: 2048, expired: ['a', 'b'] }, 30)
  assert.match(some, /超过保留期（30 天）2 个/)
  assert.match(some, /\/sessions prune 30 --yes/)

  const off = renderRetentionSummary({ sessions: 1, onDisk: 1, live: 0, bytes: 10, expired: [] }, 0)
  assert.match(off, /保留期未设/)
})

test('RE3b 体量格式：字节 / KB / MB 三档', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
})

test('RE4 prune 天数：缺省用保留期，显式值必须 ≥1（0 会把历史一次删光）', () => {
  assert.deepEqual(parsePruneDays(undefined, 30), { days: 30 })
  assert.deepEqual(parsePruneDays('', 30), { days: 30 })
  assert.deepEqual(parsePruneDays('7', 30), { days: 7 })
  assert.ok('error' in parsePruneDays('0', 30))
  assert.ok('error' in parsePruneDays('-3', 30))
  assert.ok('error' in parsePruneDays('三十', 30))
  // 保留期本身是 0 时，缺省给一个安全值而不是 0。
  assert.deepEqual(parsePruneDays(undefined, 0), { days: DEFAULT_RETENTION_DAYS })
})

// ---------------------------------------------------------------- 命令层

function seedSession(dataRoot: string, sid: string, ageDays: number, bytes = 100): string {
  const dir = join(dataRoot, 'dsh-home', 'sessions', '--ws--', sid)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl')
  writeFileSync(file, `{"type":"header","sid":"${sid}"}\n`)
  const at = (Date.now() - ageDays * DAY) / 1000
  utimesSync(file, at, at)
  return dir
}

const liveAgents = (ids: string[]) => ({ list: () => ids.map((id) => ({ session: { id } })) })

function ctxWith(ids: string[]): Context {
  const agent = { status: 'idle', followup: () => { /* 这些命令不驱动模型 */ } }
  return {
    get(name: string): unknown {
      if (name !== 'agents') return undefined
      return {
        ...liveAgents(ids),
        get: () => undefined,
        async create(): Promise<unknown> {
          return { agent, dispose: async () => { /* noop */ } }
        },
      }
    },
    on: () => () => {},
  } as unknown as Context
}

async function runCmds(dataRoot: string, cmds: string[], live: string[] = []): Promise<string> {
  const printed: string[] = []
  await runChat({
    ctx: ctxWith(live),
    lines: lines(...cmds, '/exit'),
    out: (t) => printed.push(t),
    cwd: dataRoot,
    dataRoot,
  })
  return printed.join('')
}

test('RE5 /sessions 打出汇总行：会话数、磁盘占用、过期数', async () => {
  const t = makeTmp('prts-retention-')
  try {
    seedSession(t.dir, 's-old', 45, 2048)
    seedSession(t.dir, 's-new', 1)
    const text = await runCmds(t.dir, ['/sessions'])
    assert.match(text, /s-old/)
    assert.match(text, /共 2 个会话/)
    assert.match(text, /超过保留期（30 天）1 个/)
    assert.match(text, /\/sessions prune 30 --yes/)
  } finally { t.cleanup() }
})

test('RE6 /sessions prune 不带 --yes：只列计划，一个文件都不删', async () => {
  const t = makeTmp('prts-retention-')
  try {
    const old = seedSession(t.dir, 's-old', 45)
    seedSession(t.dir, 's-new', 1)
    const text = await runCmds(t.dir, ['/sessions prune 30'])
    assert.match(text, /删除计划（未执行）/)
    assert.match(text, /s-old/)
    assert.doesNotMatch(text, /s-new/, '保留期内的不进计划')
    assert.equal(existsSync(old), true, '没确认就不能动文件')
  } finally { t.cleanup() }
})

test('RE7 /sessions prune --yes：删过期、留新鲜、留 live', async () => {
  const t = makeTmp('prts-retention-')
  try {
    const old = seedSession(t.dir, 's-old', 45)
    const fresh = seedSession(t.dir, 's-new', 1)
    const live = seedSession(t.dir, 's-live-old', 90)
    const text = await runCmds(t.dir, ['/sessions prune 30 --yes'], ['s-live-old'])
    assert.match(text, /删成 1 个/)
    assert.equal(existsSync(old), false, '过期会话目录必须整目录消失')
    assert.equal(existsSync(fresh), true, '保留期内的不能动')
    assert.equal(existsSync(live), true, '在用会话即便很旧也不能删')
  } finally { t.cleanup() }
})

test('RE8 /sessions prune 天数非法：明确报错且不改磁盘', async () => {
  const t = makeTmp('prts-retention-')
  try {
    const old = seedSession(t.dir, 's-old', 45)
    const text = await runCmds(t.dir, ['/sessions prune 0 --yes'])
    assert.match(text, /不小于 1 的整数/)
    assert.equal(existsSync(old), true)
  } finally { t.cleanup() }
})
