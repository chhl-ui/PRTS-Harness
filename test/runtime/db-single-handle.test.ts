/**
 * P0.5-c / C3：全 8 库统一 `PRAGMA busy_timeout = 5000` + 同进程 `core.sqlite` 单写句柄
 * + 消除 `src/cli/commands/*` 短连接自开。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority, cap } from '../../src/authority/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { openEmotionDb } from '../../src/emotion/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { openMemoryDb } from '../../src/memory/schema.ts'
import { openPersonaDb } from '../../src/persona/index.ts'
import { openSkillDb } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

test('DB1 源码守卫：chat/commands/* 不再自开 PersonaStore/EmotionStore/SkillStore 连接', () => {
  const cmdDir = join(REPO_ROOT, 'src', 'cli', 'commands')
  const files = readdirSync(cmdDir).filter((f) => f.endsWith('.ts'))
  assert.ok(files.length > 0, '命令目录应存在命令模块')
  for (const file of files) {
    const src = readFileSync(join(cmdDir, file), 'utf8')
    assert.doesNotMatch(src, /\bPersonaStore\.open\s*\(/, `${file} 不应自开 PersonaStore 连接`)
    assert.doesNotMatch(src, /\bEmotionStore\.open\s*\(/, `${file} 不应自开 EmotionStore 连接`)
    assert.doesNotMatch(src, /\bSkillStore\.open\s*\(/, `${file} 不应自开 SkillStore 连接`)
  }
})

test('DB2 源码守卫：start.ts 对 core.sqlite 使用单写连接（openCoreDb + fromDb/fromAudit）', () => {
  const src = readFileSync(join(REPO_ROOT, 'src', 'runtime', 'start.ts'), 'utf8')
    + '\n'
    + readFileSync(join(REPO_ROOT, 'src', 'runtime', 'boot', 'stores.ts'), 'utf8')
  assert.match(src, /\bopenCoreDb\s*\(/)
  assert.match(src, /\bLedger\.fromDb\s*\(/)
  assert.match(src, /\bAuditLog\.fromDb\s*\(/)
  assert.match(src, /\bAuthority\.fromAudit\s*\(/)
  assert.doesNotMatch(src, /\bLedger\.open\s*\(/, 'start.ts / boot/stores.ts 不应单独调用 Ledger.open')
  assert.doesNotMatch(src, /\bAuthority\.open\s*\(/, 'start.ts / boot/stores.ts 不应单独调用 Authority.open')
})

test('DB3 功能：Ledger 与 Authority/AuditLog 共享同一 coreDb 交替读写与受控关闭', () => {
  const t = makeTmp('prts-single-core-')
  try {
    const coreDb = openCoreDb(t.db('core.sqlite'))
    const ledger = Ledger.fromDb(coreDb)
    const audit = AuditLog.fromDb(coreDb)
    const authority = Authority.fromAudit(audit, {
      workspaceRoots: [t.dir],
      protectedRoots: [],
    })

    // 交替读写账本与审计/授权，不发生锁冲突
    const task = ledger.create({ kind: 'owner' }, {
      title: '单连接共享测试', objective: '确认同一 coreDb 交替写正常', acceptance: { kind: 'owner-confirm' },
    })
    authority.registerPrimarySession('s-shared')
    const grantId = authority.issueGrant({
      subject: 'model', capability: cap.execShell(), expiresAt: null, sessionId: 's-shared',
    })
    assert.ok(grantId.startsWith('grant-'))

    const active = ledger.activate({ kind: 'owner' }, { id: task.id, revision: task.revision })
    assert.equal(active.phase, 'active')
    assert.equal(authority.decide({
      sessionId: 's-shared', callId: 'c1', tool: 'pwsh', capabilities: [cap.execShell()],
    }).kind, 'allow')

    // fromDb 构造的包装关闭时不得提前关闭共享底层连接
    ledger.close()
    assert.equal(authority.activeGrants().length, 1, 'ledger.close() 后共享连接上的 authority 仍可读')
    authority.close()
    assert.equal(
      (coreDb.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c,
      1,
      'authority.close() 后底层 coreDb 仍未关闭',
    )

    coreDb.close()
  } finally {
    t.cleanup()
  }
})

test('DB4 全 8 库统一设置 PRAGMA busy_timeout = 5000', () => {
  const t = makeTmp('prts-busy-timeout-')
  try {
    const openers = [
      { name: 'core', open: () => openCoreDb(t.db('core.sqlite')) },
      { name: 'memory', open: () => openMemoryDb(t.db('memory.sqlite')) },
      { name: 'persona', open: () => openPersonaDb(t.db('persona.sqlite')) },
      { name: 'emotion', open: () => openEmotionDb(t.db('emotion.sqlite')) },
      { name: 'skills', open: () => openSkillDb(t.db('skills.sqlite')) },
    ]
    for (const item of openers) {
      const db = item.open()
      try {
        const row = db.prepare('PRAGMA busy_timeout').get() as { timeout: number } | undefined
        assert.equal(row?.timeout, 5000, `${item.name} 必须设置 PRAGMA busy_timeout = 5000`)
      } finally {
        db.close()
      }
    }

    // 辅助库 store 不对外暴露裸 DatabaseSync，采用源码守卫核对其打开逻辑
    for (const rel of [
      'src/proactive/store.ts',
      'src/reminders/store.ts',
      'src/cost/store.ts',
    ]) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8')
      assert.match(src, /PRAGMA busy_timeout = 5000/, `${rel} 必须设置 PRAGMA busy_timeout = 5000`)
    }
  } finally {
    t.cleanup()
  }
})
