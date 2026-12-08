/**
 * Wave 3B：30 秒审查面与诚实停工工具面 + CLI `/accept`/`/tasks` + 跨工具拒权断路单测。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { formatReviewBrief, renderTaskLine, runAccept } from '../../src/cli/commands/task-commands.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachEpistemicContractSection, EPISTEMIC_CONTRACT_SECTION_NAME } from '../../src/runtime/persona-section.ts'
import { createStepAllocator, createTaskTools } from '../../src/runtime/task-tools.ts'
import { ToolLoopGuard } from '../../src/runtime/tool-loop-guard.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' as const }

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<unknown>
}

function setupTaskTools() {
  const t = makeTmp('prts-w3-tools-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const authority = Authority.open(dbPath, { workspaceRoots: [ws], protectedRoots: [dataRoot] })
  const map = new Map<string, RegisteredTool>()
  const tools = createTaskTools(
    {
      register(def: unknown) {
        const d = def as RegisteredTool
        map.set(d.name, d)
        return () => { map.delete(d.name) }
      },
    },
    { ledger, allocator: createStepAllocator(ledger), workspace: ws, authority },
  )
  return {
    t,
    ws,
    ledger,
    authority,
    tools,
    map,
    cleanup: () => {
      tools.dispose()
      authority.close()
      ledger.close()
      t.cleanup()
    },
  }
}

test('W3-R1: prts_task_claim_done 透传可选 review，prts_task_get 与 /accept 完整呈现 30 秒审查面', async () => {
  const env = setupTaskTools()
  try {
    const sid = 'sess-w3-r1'
    const c = env.ledger.create(OWNER, { title: '科研核验', objective: '核对实验方案', acceptance: { kind: 'owner-confirm' } })
    const a = env.ledger.activate(OWNER, { id: c.id, revision: c.revision })
    env.ledger.bindSession(OWNER, { id: a.id, revision: a.revision }, sid)
    const exec = { callId: 'c1', agent: { session: { id: sid } } }

    const claim = env.map.get('prts_task_claim_done')!
    const res = await claim.execute({
      review: {
        assumptions: ['采用原协议 Step 2 室温口径'],
        blindSpots: ['未检查批次间缓冲液 pH 漂移'],
        riskBoundary: '温度 < 15°C 时结论需重算',
        verification: 'Python 独立脚本复核浓度换算',
      },
    }, exec) as { message: string }
    assert.match(res.message, /已附 30 秒审查面/)

    const getTool = env.map.get('prts_task_get')!
    const got = await getTool.execute({}, exec) as { message: string; task: { review?: { assumptions: string[] } } }
    assert.match(got.message, /30 秒审查面/)
    assert.match(got.message, /采用原协议 Step 2 室温口径/)
    assert.deepEqual(got.task.review?.assumptions, ['采用原协议 Step 2 室温口径'])

    const snap = env.ledger.get(a.id)
    assert.match(renderTaskLine(snap, []), /\[含审查面\]/)
    assert.ok(formatReviewBrief(snap.review).join('\n').includes('未检查批次间缓冲液 pH 漂移'))

    const out: string[] = []
    await runAccept(
      {
        ctx: {} as never,
        lines: (async function* () {})(),
        out: (s) => out.push(s),
        cwd: env.ws,
        dataRoot: env.t.dir,
        ledger: env.ledger,
      },
      a.id,
      sid,
    )
    const rendered = out.join('')
    assert.match(rendered, /30 秒审查面/)
    assert.match(rendered, /采用原协议 Step 2 室温口径/)
    assert.match(rendered, /已验收/)
  } finally {
    env.cleanup()
  }
})

test('W3-R2: prts_task_claim_done 省略或传空占位 review 保持向后兼容，/accept 显式提示未附审查面', async () => {
  const env = setupTaskTools()
  try {
    const sid = 'sess-w3-r2'
    const c = env.ledger.create(OWNER, { title: '简短任务', objective: '输出文件', acceptance: { kind: 'owner-confirm' } })
    const a = env.ledger.activate(OWNER, { id: c.id, revision: c.revision })
    env.ledger.bindSession(OWNER, { id: a.id, revision: a.revision }, sid)
    const exec = { callId: 'c2', agent: { session: { id: sid } } }

    const claim = env.map.get('prts_task_claim_done')!
    await claim.execute({ review: { assumptions: ['', '  '], blindSpots: [], riskBoundary: '' } }, exec)
    const snap = env.ledger.get(a.id)
    assert.equal(snap.phase, 'verifying')
    assert.equal(snap.review, undefined)

    const out: string[] = []
    await runAccept(
      {
        ctx: {} as never,
        lines: (async function* () {})(),
        out: (s) => out.push(s),
        cwd: env.ws,
        dataRoot: env.t.dir,
        ledger: env.ledger,
      },
      a.id,
      sid,
    )
    assert.match(out.join(''), /未附 30 秒审查面/)
    assert.equal(env.ledger.get(a.id).phase, 'done')
  } finally {
    env.cleanup()
  }
})

test('W3-R3: prts_task_block 支持诚实停工码与 missingEvidence/verifiedFacts，且 renderTaskLine 标出停工码', async () => {
  const env = setupTaskTools()
  try {
    const sid = 'sess-w3-r3'
    const c = env.ledger.create(OWNER, { title: '文献核查', objective: '查补充表', acceptance: { kind: 'owner-confirm' } })
    const a = env.ledger.activate(OWNER, { id: c.id, revision: c.revision })
    env.ledger.bindSession(OWNER, { id: a.id, revision: a.revision }, sid)
    const exec = { callId: 'c3', agent: { session: { id: sid } } }

    const blockTool = env.map.get('prts_task_block')!
    const res = await blockTool.execute({
      code: 'SOURCE_UNREACHABLE',
      message: '网络被拒权，无法获取论文补充表 S1',
      missingEvidence: ['DOI 10.1038/nature20098 Supplementary Table S1'],
      verifiedFacts: ['工作区仅含空白目录'],
    }, exec) as { message: string }
    assert.match(res.message, /SOURCE_UNREACHABLE/)

    const snap = env.ledger.get(a.id)
    assert.equal(snap.phase, 'blocked')
    assert.deepEqual(snap.blockedReason?.missingEvidence, ['DOI 10.1038/nature20098 Supplementary Table S1'])
    assert.match(renderTaskLine(snap, []), /\[SOURCE_UNREACHABLE\]/)

    const getTool = env.map.get('prts_task_get')!
    const got = await getTool.execute({}, exec) as { message: string }
    assert.match(got.message, /缺失一手证据：DOI 10\.1038\/nature20098/)
    assert.match(got.message, /已核实事实：工作区仅含空白目录/)
  } finally {
    env.cleanup()
  }
})

test('W3-R4: ToolLoopGuard 跨工具累计权限拒权 >=2 即发 cross-tool-denials 提示，且覆盖 prts_memory_recall 刷屏', () => {
  const guard = new ToolLoopGuard()
  guard.observe({ sessionId: 's-deny', toolName: 'web_search', args: { q: 'a' }, isError: true, isPermissionDenial: true })
  assert.equal(guard.consumeHint('s-deny'), undefined)

  guard.observe({ sessionId: 's-deny', toolName: 'web_fetch', args: { url: 'https://example.com' }, isError: true, isPermissionDenial: true })
  const hint = guard.consumeHint('s-deny')
  assert.ok(hint !== undefined)
  assert.equal(hint.kind, 'cross-tool-denials')
  assert.equal(hint.count, 2)
  assert.match(hint.tool, /web_search/)
  assert.match(hint.tool, /web_fetch/)

  // prts_memory_recall 连续 8 次不同查询触发 same-tool-flood（修复 B40 62 次空转）
  for (let i = 1; i <= 7; i += 1) {
    guard.observe({ sessionId: 's-mem', toolName: 'prts_memory_recall', args: { query: `q${i}` }, isError: false })
  }
  assert.equal(guard.consumeHint('s-mem'), undefined)
  guard.observe({ sessionId: 's-mem', toolName: 'prts_memory_recall', args: { query: 'q8' }, isError: false })
  const flood = guard.consumeHint('s-mem')
  assert.equal(flood?.kind, 'same-tool-flood')
  assert.equal(flood?.tool, 'prts_memory_recall')
})

test('W3-R5: 联网工具族被拒权后禁止 pwsh 绕网与跨工具轮换，且支持系统级事实核验契约 section 开关', () => {
  const guard = new ToolLoopGuard()
  // 未发生联网拒权时，普通本地 pwsh 和联网请求不被误拦
  assert.equal(guard.shouldBlock('s-net', 'pwsh', { command: 'python -c "print(1)"' }).blocked, false)
  assert.equal(guard.shouldBlock('s-net', 'pwsh', { command: 'curl https://example.com' }).blocked, false)

  // web_search 被拒权 1 次后：本地 python 仍放行，但 pwsh 绕网立即被 net-bypass 硬拦
  guard.observe({ sessionId: 's-net', toolName: 'web_search', args: { queries: ['paper'] }, isError: true, isPermissionDenial: true })
  assert.equal(guard.shouldBlock('s-net', 'pwsh', { command: 'python -c "print(1)"' }).blocked, false)
  const bypass = guard.shouldBlock('s-net', 'pwsh', { command: 'python -c "import urllib.request; urllib.request.urlopen(\'https://doi.org/10.1038/x\')"' })
  assert.equal(bypass.blocked, true)
  assert.equal(bypass.reason, 'net-bypass')

  // web_fetch 再被拒权 1 次（跨 2 个不同联网工具）→ 第 3 个联网工具 prts_academic_search 直接被 denied 硬拦
  guard.observe({ sessionId: 's-net', toolName: 'web_fetch', args: { url: 'https://doi.org/10.1038/x' }, isError: true, isPermissionDenial: true })
  const crossBlock = guard.shouldBlock('s-net', 'prts_academic_search', { doi: '10.1038/x' })
  assert.equal(crossBlock.blocked, true)
  assert.equal(crossBlock.reason, 'denied')

  // 系统级事实核验契约 section 挂载与 PRTS_EPISTEMIC_CONTRACT=off 关闭
  const registered: Array<{ name: string; order: number; text: unknown }> = []
  const fakeCtx = {
    get(name: string) {
      if (name === 'systemPrompt') return { section: (s: { name: string; order: number; text: unknown }) => registered.push(s) }
      return undefined
    },
  }
  assert.equal(attachEpistemicContractSection(fakeCtx, {}), true)
  assert.equal(registered.length, 1)
  assert.equal(registered[0]!.name, EPISTEMIC_CONTRACT_SECTION_NAME)
  assert.match(String(registered[0]!.text), /附免责声明硬猜|prts_task_block|30 秒审查面/)
  assert.equal(attachEpistemicContractSection(fakeCtx, { PRTS_EPISTEMIC_CONTRACT: 'off' }), false)
})
