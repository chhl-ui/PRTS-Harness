/**
 * P2-b 科研血缘图 DAG 与最小复现胶囊门控测试（LN1–LN3）：
 *
 * - LN1: 跨任务科研血缘 DAG 构筑（raw -> TaskA preproc -> TaskB result + code 节点）、
 *        ancestorsOf / descendantsOf（sha256 与路径双口径）、单任务子图及 exportDoc/importDoc 往返；
 * - LN2: claimDone({ requireReproCapsule: true }) 门控：无证据、缺字段、空 inputSha256s 均抛 EVIDENCE_MISSING
 *        且列出缺失字段，补齐 6 字段后放行；默认 claimDone 保持向后兼容；
 * - LN3: 人工环检出（hasCycle === true）与不完整证据清单（incompleteEvidence）准确报告。
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256hex } from '../../src/chain/index.ts'
import {
  Ledger,
  LedgerError,
  REQUIRED_REPRO_FIELDS,
  buildLineageDag,
  checkReproCompleteness,
  type EvidenceRecord,
  type ReproCapsule,
  type TaskId,
} from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = { kind: 'model', sessionId: 's-research' } as const

test('LN1 跨任务科研血缘 DAG 构筑、上下游溯源、单任务视图与导出导入重建一致', () => {
  const t = makeTmp('prts-ln1-')
  const dbPath = join(t.dir, 'core.sqlite')
  const dbCopyPath = join(t.dir, 'core-copy.sqlite')
  const preprocPath = join(t.dir, 'preproc.csv')
  const resultPath = join(t.dir, 'result.json')
  writeFileSync(preprocPath, 'x,y\n1,2\n3,4\n', 'utf8')
  writeFileSync(resultPath, '{"rmse": 0.0012}\n', 'utf8')

  const rawSha = sha256hex(Buffer.from('raw-measurements-v1', 'utf8'))
  const preprocSha = sha256hex(Buffer.from('x,y\n1,2\n3,4\n', 'utf8'))
  const resultSha = sha256hex(Buffer.from('{"rmse": 0.0012}\n', 'utf8'))
  const codeASha = '1'.repeat(64)
  const codeBSha = '2'.repeat(64)

  const ledger = Ledger.open(dbPath)
  let imported: Ledger | undefined
  try {
    const tA0 = ledger.create(OWNER, {
      title: 'Step A: 数据预处理',
      objective: '清洗原始观测数据',
      acceptance: { kind: 'owner-confirm' },
    })
    const tA1 = ledger.activate(OWNER, { id: tA0.id, revision: tA0.revision })
    const reproA: ReproCapsule = {
      command: 'python preproc.py --in raw.csv --out preproc.csv',
      codeSha256: codeASha,
      inputSha256s: { 'raw.csv': rawSha },
      envFingerprint: 'win32-py312',
      seed: 0,
      tolerance: 'exact',
    }
    ledger.addEvidence(OWNER, { id: tA1.id, revision: tA1.revision }, {
      artifactPath: preprocPath,
      producedBy: 'worker-preproc',
      repro: reproA,
    })

    const tB0 = ledger.create(OWNER, {
      title: 'Step B: 模型拟合与结果生成',
      objective: '基于预处理产物求解系数',
      acceptance: { kind: 'owner-confirm' },
    })
    const tB1 = ledger.activate(OWNER, { id: tB0.id, revision: tB0.revision })
    const reproB: ReproCapsule = {
      command: 'python solve.py --in preproc.csv --out result.json',
      codeSha256: codeBSha,
      inputSha256s: { 'preprocessed_table': preprocSha },
      envFingerprint: 'win32-py312',
      seed: 42,
      tolerance: 1e-6,
    }
    ledger.addEvidence(OWNER, { id: tB1.id, revision: tB1.revision }, {
      artifactPath: resultPath,
      producedBy: 'worker-solver',
      repro: reproB,
    })

    const dag = ledger.lineageGraph()
    assert.equal(dag.hasCycle, false)
    assert.equal(dag.incompleteEvidence.length, 0)
    // 5 个节点：rawSha(input), preprocSha(artifact), resultSha(artifact), codeASha(code), codeBSha(code)
    assert.equal(dag.nodes.length, 5)
    assert.equal(dag.edges.length, 4)

    const preprocNode = dag.nodeBySha(preprocSha)
    assert.ok(preprocNode)
    assert.equal(preprocNode.kind, 'artifact')
    assert.ok(preprocNode.paths.includes(preprocPath))
    assert.deepEqual(preprocNode.taskIds, [tA0.id, tB0.id])

    // 分别用 sha256 和路径检索 result.json 祖先：包含 preproc, raw, codeA, codeB
    const ancBySha = dag.ancestorsOf(resultSha).map((n) => n.sha256).sort()
    const ancByPath = dag.ancestorsOf(resultPath).map((n) => n.sha256).sort()
    assert.deepEqual(ancBySha, [rawSha, preprocSha, codeASha, codeBSha].sort())
    assert.deepEqual(ancByPath, ancBySha)

    // 从 rawSha 下游追到 preproc 与 result
    const descOfRaw = dag.descendantsOf(rawSha).map((n) => n.sha256).sort()
    assert.deepEqual(descOfRaw, [preprocSha, resultSha].sort())

    // 单任务子图：只查 Task B，不包含 Task A 的原始输入与 codeA
    const subB = ledger.lineageGraph(tB0.id)
    assert.equal(subB.hasCycle, false)
    assert.equal(subB.edges.length, 2)
    assert.deepEqual(subB.ancestorsOf(resultSha).map((n) => n.sha256).sort(), [preprocSha, codeBSha].sort())

    // exportDoc / importDoc 往返重建后 DAG 完整一致
    const doc = ledger.exportDoc()
    imported = Ledger.importDoc(dbCopyPath, doc)
    imported.rebuildProjections()
    const dagRebuilt = imported.lineageGraph()
    assert.equal(dagRebuilt.edges.length, dag.edges.length)
    assert.equal(dagRebuilt.nodes.length, dag.nodes.length)
    assert.deepEqual(
      dagRebuilt.ancestorsOf(resultSha).map((n) => n.sha256).sort(),
      ancBySha,
    )
  } finally {
    imported?.close()
    ledger.close()
    t.cleanup()
  }
})

test('LN2 claimDone 最小复现胶囊严格门控与向后兼容性', () => {
  const t = makeTmp('prts-ln2-')
  const dbPath = join(t.dir, 'core.sqlite')
  const artPath = join(t.dir, 'out.dat')
  writeFileSync(artPath, 'data=1\n', 'utf8')

  const ledger = Ledger.open(dbPath)
  try {
    // 1) 无任何证据时 requireReproCapsule: true 拒绝且列出全部 6 项
    const task0 = ledger.create(MODEL, {
      title: '需复现胶囊的求解任务',
      objective: '检查严格门控',
      acceptance: { kind: 'owner-confirm' },
    })
    let cur = ledger.activate(OWNER, { id: task0.id, revision: task0.revision })

    assert.throws(
      () => ledger.claimDone(MODEL, { id: cur.id, revision: cur.revision }, { requireReproCapsule: true }),
      (err: unknown) => {
        assert.ok(err instanceof LedgerError)
        assert.equal(err.code, 'EVIDENCE_MISSING')
        for (const f of REQUIRED_REPRO_FIELDS) assert.ok(err.message.includes(f))
        return true
      },
    )
    assert.equal(ledger.get(cur.id)?.phase, 'active')

    // 2) 只附带无 repro 的证据 -> 同样拒绝
    cur = ledger.addEvidence(MODEL, { id: cur.id, revision: cur.revision }, {
      artifactPath: artPath,
      producedBy: 'worker',
    })
    assert.throws(
      () => ledger.claimDone(MODEL, { id: cur.id, revision: cur.revision }, { requireReproCapsule: true }),
      (err: unknown) => err instanceof LedgerError && err.code === 'EVIDENCE_MISSING',
    )

    // 3) 附带缺字段与空 inputSha256s 的 repro -> 准确报出缺失字段
    cur = ledger.addEvidence(MODEL, { id: cur.id, revision: cur.revision }, {
      artifactPath: artPath,
      producedBy: 'worker',
      repro: {
        command: 'node sim.js',
        codeSha256: 'c'.repeat(64),
        inputSha256s: {},
        envFingerprint: 'win32-node24',
      },
    })
    const partialCheck = checkReproCompleteness(ledger.evidence(cur.id)[1]?.repro)
    assert.equal(partialCheck.ok, false)
    assert.deepEqual(partialCheck.missing, ['inputSha256s', 'seed', 'tolerance'])

    assert.throws(
      () => ledger.claimDone(MODEL, { id: cur.id, revision: cur.revision }, { requireReproCapsule: true }),
      (err: unknown) => err instanceof LedgerError && err.code === 'EVIDENCE_MISSING',
    )

    // 4) 补齐完整 6 字段复现胶囊 -> 放行进入 verifying
    cur = ledger.addEvidence(MODEL, { id: cur.id, revision: cur.revision }, {
      artifactPath: artPath,
      producedBy: 'worker',
      repro: {
        command: 'node sim.js --seed 7',
        codeSha256: 'c'.repeat(64),
        inputSha256s: { 'cfg.json': 'd'.repeat(64) },
        envFingerprint: 'win32-node24',
        seed: 7,
        tolerance: 1e-8,
      },
    })
    const verifying = ledger.claimDone(MODEL, { id: cur.id, revision: cur.revision }, { requireReproCapsule: true })
    assert.equal(verifying.phase, 'verifying')

    // 5) 未开启 requireReproCapsule 选项时，不破坏原有无胶囊任务提交流程
    const compat0 = ledger.create(MODEL, {
      title: '常规非科研任务',
      objective: '兼容普通 claimDone',
      acceptance: { kind: 'owner-confirm' },
    })
    const compat1 = ledger.activate(OWNER, { id: compat0.id, revision: compat0.revision })
    const compatDone = ledger.claimDone(MODEL, { id: compat1.id, revision: compat1.revision })
    assert.equal(compatDone.phase, 'verifying')
  } finally {
    ledger.close()
    t.cleanup()
  }
})

test('LN3 buildLineageDag 对循环引用检出 hasCycle 且准确记录不完整证据', () => {
  const taskId = 'task-cycle' as TaskId
  const shaA = 'a'.repeat(64)
  const shaB = 'b'.repeat(64)
  const codeSha = 'f'.repeat(64)

  const records: EvidenceRecord[] = [
    {
      taskId,
      artifactPath: 'C:\\ws\\a.dat',
      sha256: shaA,
      producedBy: 'step-1',
      recordedAt: 1000,
      repro: {
        command: 'cmd-a',
        codeSha256: codeSha,
        inputSha256s: { b: shaB },
        envFingerprint: 'env1',
        // 刻意缺少 seed 与 tolerance
      },
    },
    {
      taskId,
      artifactPath: 'C:\\ws\\b.dat',
      sha256: shaB,
      producedBy: 'step-2',
      recordedAt: 2000,
      repro: {
        command: 'cmd-b',
        codeSha256: codeSha,
        inputSha256s: { a: shaA },
        envFingerprint: 'env1',
        seed: 1,
        tolerance: '1e-5',
      },
    },
  ]

  const dag = buildLineageDag(records)
  assert.equal(dag.hasCycle, true)
  assert.equal(dag.incompleteEvidence.length, 1)
  assert.equal(dag.incompleteEvidence[0]?.sha256, shaA)
  assert.deepEqual(dag.incompleteEvidence[0]?.missing, ['seed', 'tolerance'])

  // 即使有环，ancestorsOf 与 descendantsOf 也必须正常终止且不包含自身
  const ancA = dag.ancestorsOf(shaA).map((n) => n.sha256)
  assert.ok(ancA.includes(shaB))
  assert.ok(ancA.includes(codeSha))
  assert.equal(ancA.includes(shaA), false)
})
