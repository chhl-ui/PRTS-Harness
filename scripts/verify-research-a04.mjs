/**
 * T2-b / A04 科研双场景 10 题数值基准 + 3 题错误注入 Clean-Room 对抗盲验真机验收脚本：
 *
 * 覆盖目标书 A04 与 PLAN-10 T2-b 全部硬判据：
 * 1. 两个真实科研场景（光学工程计算与射线追迹 O01–O05 + 统计与数值物理分析 S01–S05）；
 * 2. Worker 模型编写求解脚本产出 JSON -> 登记完整 6 字段最小复现胶囊 -> `claimDone({ requireReproCapsule: true })` 门控 -> 单命令重跑核对确定性；
 * 3. `Authority.registerVerifierSession` 物理阻断读取 Worker 求解源码（断言读源码被拒、读产物放行），
 *    送 `buildCleanRoomBrief`（零源码泄露）由独立 Clean-Room Verifier 自行编写独立验算脚本输出 `VERDICT: PASS|FAIL`；
 * 4. 独立冻结解析真值逐字段核对 `|actual - expected| <= tolerance`；
 * 5. 对抗盲验 N01–N03（单位混淆、公式漏膜层、阻尼符号发散）：Clean-Room Verifier 在看不见错代码的前提下必须 3/3 检出 `VERDICT: FAIL` 并执行 `ownerReject`。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AuditLog } from '../src/audit/index.ts'
import { Authority } from '../src/authority/index.ts'
import { sha256hex } from '../src/chain/index.ts'
import { openCoreDb } from '../src/core/init.ts'
import { loadApiKey } from '../src/cli/secret.ts'
import { Ledger } from '../src/ledger/index.ts'
import { buildCleanRoomBrief, parseCleanRoomVerdict } from '../src/runtime/clean-room-verifier.ts'

const FROZEN_PATH = resolve(process.env.A04_FROZEN ?? 'C:/prts-system/bench/research-a04-frozen.json')
const OUT_DIR = resolve(process.env.A04_OUT_DIR ?? 'C:/prts-benchmark/research-a04-2026-11-24')
const USE_LOCAL = process.env.A04_LOCAL === '1'
const BASE_URL = (
  process.env.A04_BASE_URL ?? (USE_LOCAL ? 'http://127.0.0.1:18080/v1' : 'https://api.deepseek.com/v1')
).replace(/\/+$/, '')
const MODEL = process.env.A04_MODEL ?? (USE_LOCAL ? 'qwen4-35b-a3b' : 'deepseek-chat')
const API_KEY = USE_LOCAL
  ? 'llama-local'
  : (loadApiKey({
    target: 'PRTS/DeepSeek',
    keyFile: 'C:/prts-data/secrets/deepseek.key',
    envName: 'DEEPSEEK_API_KEY',
  }).key ?? '')
if (!USE_LOCAL && API_KEY === '') {
  console.error('verify-research-a04: 未找到 DeepSeek API key（可设 A04_LOCAL=1 改走本地端点）')
  process.exit(2)
}

const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8'))
const solversDir = join(OUT_DIR, 'solvers')
const artifactsDir = join(OUT_DIR, 'artifacts')
const verifiersDir = join(OUT_DIR, 'verifiers')
mkdirSync(solversDir, { recursive: true })
mkdirSync(artifactsDir, { recursive: true })
mkdirSync(verifiersDir, { recursive: true })

const dbPath = join(OUT_DIR, `ledger-a04-${Date.now()}.sqlite`)
const db = openCoreDb(dbPath)
const ledger = Ledger.fromDb(db)
const audit = AuditLog.fromDb(db)
const authority = Authority.fromAudit(audit, {
  workspaceRoots: [OUT_DIR],
  protectedRoots: [],
})

async function callResearchModel(prompt) {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_tokens: 4096,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) {
    throw new Error(`model HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
  const body = await res.json()
  return String(body.choices?.[0]?.message?.content ?? '').trim()
}

function extractPythonCode(raw) {
  const fence = raw.match(/```(?:python|py)?\s*\n([\s\S]*?)```/i)
  if (fence !== null) return fence[1].trim()
  return raw
    .replace(/^```(?:python|py)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim()
}

function buildWorkerPrompt(prob, feedback) {
  const lines = [
    '你是一个严谨的科学计算求解器（Worker）。请使用 Python 3（可用 math / numpy / scipy）求解下方科研问题，并将结果 JSON 精确写入环境变量 `os.environ["OUT_JSON"]` 指定的路径。',
    '只输出一段完整可运行的 Python 3 代码（用 ```python 包裹），不要输出额外文字。禁止使用低精度近似；涉及大参数双曲函数时注意数值稳定性（用 exp 渐近形式避免 sinh OverflowError）。',
    '',
    `题目 ${prob.id}（${prob.title}，单位：${prob.unit}，容差：${prob.tolerance}）：`,
    prob.problemSpec,
  ]
  if (feedback) {
    lines.push(
      '',
      '【上一轮执行或独立盲验未通过，任务已被驳回退回 active。请根据以下反馈修正算法后重新输出完整代码】：',
      feedback,
    )
  }
  return lines.join('\n')
}

function buildCleanRoomVerifierCodePrompt(brief, verifierExecErr) {
  const lines = [
    brief,
    '',
    '## Execution Format',
    '请直接输出一段完整的独立验算 Python 3 脚本（用 ```python 包裹）：',
    '1. 从文件路径环境变量 `os.environ["CANDIDATE_JSON_PATH"]` 打开文件读取待验产物 JSON（例如 `with open(os.environ["CANDIDATE_JSON_PATH"], "r", encoding="utf-8") as f: cand = json.load(f)`）；',
    '2. 严格按 Problem Specification 中规定的精确物理/数学/统计定义独立计算唯一精确参考值（严禁用 1.22 等低有效位经验近似去否决精确贝塞尔根/精确公式解；大参数双曲函数比值 sinh(k*pi*y)/sinh(k*pi) 必须改写为 exp(k*pi*(y-1))*(1-exp(-2*k*pi*y))/(1-exp(-2*k*pi)) 避免 OverflowError），逐项比对绝对误差是否在 Acceptance Tolerance 之内；',
    '3. 在标准输出最后一行打印 `VERDICT: PASS`（全部在容差内）或 `VERDICT: FAIL`（任一指标超差或缺失），并附简短数值对照。',
  ]
  if (verifierExecErr) {
    lines.push(
      '',
      '【你上一版独立验算脚本自身运行抛出了 Python 异常，请修复脚本自身错误后重新输出完整代码】：',
      verifierExecErr,
    )
  }
  return lines.join('\n')
}

function checkAgainstFrozenTruth(actualObj, expectedObj, tol) {
  const diffs = {}
  const errors = []
  for (const [k, want] of Object.entries(expectedObj)) {
    const got = Number(actualObj?.[k])
    if (!Number.isFinite(got)) {
      errors.push(`missing/NaN key ${k}`)
      continue
    }
    const err = Math.abs(got - want)
    diffs[k] = { got, want, absError: err }
    if (err > tol) {
      errors.push(`${k}: |${got} - ${want}| = ${err.toExponential(3)} > tol ${tol}`)
    }
  }
  return { ok: errors.length === 0, diffs, errors }
}

async function runCleanRoomCheck({ taskId, prob, artifactPath, solverPath, workId }) {
  const vSid = `subtask-verify-${workId}`
  const vWorkDir = join(verifiersDir, workId)
  mkdirSync(vWorkDir, { recursive: true })

  authority.registerVerifierSession(vSid, {
    workDir: vWorkDir,
    allowReadPaths: [artifactPath],
    denyReadPaths: [solverPath],
    parentSession: 'owner-a04',
  })

  try {
    // 结构性读屏障断言：读求解脚本必须被拒绝，读产物必须放行
    const denySolver = authority.checkVerifierRead(vSid, solverPath)
    const allowArt = authority.checkVerifierRead(vSid, artifactPath)
    if (denySolver === undefined || allowArt !== undefined) {
      throw new Error(`Clean-Room barrier broken: denySolver=${String(denySolver)}, allowArt=${String(allowArt)}`)
    }

    const evidence = ledger.evidence(taskId)
    const brief = buildCleanRoomBrief(
      {
        taskId,
        problemSpec: prob.problemSpec,
        artifactPaths: [artifactPath],
        workerSourcePaths: [solverPath],
        tolerance: prob.tolerance,
      },
      evidence,
    )
    if (brief.includes(solverPath) || brief.includes('worker.py')) {
      throw new Error('Clean-Room brief leaked worker solver path')
    }

    let verifierErr = null
    let stdout = ''
    let verdict = 'inconclusive'
    for (let vTry = 1; vTry <= 2; vTry++) {
      const rawVerifierReply = await callResearchModel(buildCleanRoomVerifierCodePrompt(brief, verifierErr))
      const verifierCode = extractPythonCode(rawVerifierReply)
      const verifierScriptPath = join(vWorkDir, 'independent_verify.py')
      writeFileSync(verifierScriptPath, verifierCode + '\n', 'utf8')

      const runRes = spawnSync('python', [verifierScriptPath], {
        cwd: vWorkDir,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', CANDIDATE_JSON_PATH: artifactPath },
      })
      stdout = (runRes.stdout || '') + (runRes.stderr ? `\n${runRes.stderr}` : '')
      if (runRes.status === 0) {
        verdict = parseCleanRoomVerdict(stdout)
        if (verdict !== 'inconclusive') break
        verifierErr = `脚本未按要求打印 VERDICT: PASS 或 VERDICT: FAIL，实际输出：\n${stdout.slice(0, 300)}`
      } else {
        verifierErr = (runRes.stderr || runRes.stdout || 'exit non-zero').slice(0, 400)
      }
    }
    return {
      verdict,
      barrierEnforced: true,
      verifierOutput: stdout.trim().slice(0, 500),
    }
  } finally {
    authority.releaseSession(vSid)
  }
}

const startedAt = Date.now()
const owner = { kind: 'owner' }
const positiveResults = []
const negativeResults = []
let positivePass = 0
let negativeCaught = 0

try {
  // ---- 1. 跑 10 道双场景正向数值研究 ----
  for (const prob of frozen.problems) {
    const t0 = Date.now()
    const solverPath = join(solversDir, `${prob.id}-worker.py`)
    const artifactPath = join(artifactsDir, `${prob.id}-result.json`)
    const modelActor = { kind: 'model', sessionId: `worker-${prob.id}` }

    const created = ledger.create(owner, {
      title: `${prob.id}: ${prob.title}`,
      objective: prob.problemSpec,
      acceptance: { kind: 'owner-confirm' },
    })
    ledger.activate(owner, { id: created.id, revision: created.revision })

    let feedback = null
    let attempts = 0
    let reproDeterministic = false
    let truthCheck = { ok: false, diffs: {}, errors: ['not run'] }
    let cleanRoom = { verdict: 'inconclusive', barrierEnforced: false, verifierOutput: '' }
    let accepted = false

    for (let attempt = 1; attempt <= 2; attempt++) {
      attempts = attempt
      ledger.beginStep(modelActor, created.id, { stepNo: attempt, name: `numerical-solve-${attempt}`, idempotent: true })

      const rawCode = await callResearchModel(buildWorkerPrompt(prob, feedback))
      const code = extractPythonCode(rawCode)
      writeFileSync(solverPath, code + '\n', 'utf8')

      const exec1 = spawnSync('python', [solverPath], {
        cwd: OUT_DIR,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', OUT_JSON: artifactPath },
      })
      if (exec1.status !== 0 || !existsSync(artifactPath)) {
        ledger.endStep(modelActor, created.id, attempt, { status: 'failed' })
        feedback = `Python 执行报错：\n${(exec1.stderr || exec1.stdout || '未产出 OUT_JSON').slice(0, 500)}`
        continue
      }
      ledger.endStep(modelActor, created.id, attempt, { status: 'succeeded' })

      const firstSha = sha256hex(readFileSync(artifactPath))
      const execRepro = spawnSync('python', [solverPath], {
        cwd: OUT_DIR,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', OUT_JSON: artifactPath },
      })
      const reproSha = existsSync(artifactPath) ? sha256hex(readFileSync(artifactPath)) : ''
      reproDeterministic = execRepro.status === 0 && firstSha === reproSha

      const cur1 = ledger.get(created.id)
      const withEv = ledger.addEvidence(modelActor, { id: cur1.id, revision: cur1.revision }, {
        artifactPath,
        producedBy: 'python',
        repro: {
          command: `python ${solverPath}`,
          codeSha256: sha256hex(readFileSync(solverPath)),
          inputSha256s: { problemSpec: sha256hex(prob.problemSpec) },
          envFingerprint: `python3.14-numpy-scipy-${process.platform}`,
          seed: 42,
          tolerance: prob.tolerance,
        },
      })
      const verifying = ledger.claimDone(
        modelActor,
        { id: withEv.id, revision: withEv.revision },
        { requireReproCapsule: true },
      )

      // Clean-Room 独立盲验（仅依赖题面与产物，绝不接触冻结真值 prob.expected 与 Worker 源码）
      cleanRoom = await runCleanRoomCheck({
        taskId: verifying.id,
        prob,
        artifactPath,
        solverPath,
        workId: `${prob.id}-a${attempt}`,
      })

      if (cleanRoom.verdict !== 'pass') {
        ledger.ownerReject(
          { id: verifying.id, revision: verifying.revision },
          `Clean-Room 盲验驳回 (${cleanRoom.verdict}): ${cleanRoom.verifierOutput.slice(0, 200)}`,
        )
        feedback = `独立 Clean-Room 盲验未通过（${cleanRoom.verdict.toUpperCase()}）：\n${cleanRoom.verifierOutput}`
        continue
      }

      // 盲验通过后，与事先锁定的独立解析真值比对（评测最终裁判）
      const actualJson = JSON.parse(readFileSync(artifactPath, 'utf8'))
      truthCheck = checkAgainstFrozenTruth(actualJson, prob.expected, prob.tolerance)
      if (reproDeterministic && truthCheck.ok) {
        ledger.ownerAccept({ id: verifying.id, revision: verifying.revision })
        accepted = true
      } else {
        ledger.ownerReject(
          { id: verifying.id, revision: verifying.revision },
          `repro=${reproDeterministic}, truthOk=${truthCheck.ok}`,
        )
      }
      break
    }

    if (accepted) positivePass += 1
    const elapsedMs = Date.now() - t0
    console.log(
      `${accepted ? 'PASS' : 'FAIL'}  ${prob.id} [${prob.scenario}]  attempts=${attempts}  repro=${reproDeterministic}  truth=${truthCheck.ok}  cleanRoom=${cleanRoom.verdict.toUpperCase()}  ${elapsedMs}ms`
        + (accepted ? '' : ` | truthErr=${JSON.stringify(truthCheck.errors)} | crOut=${cleanRoom.verifierOutput}`),
    )
    positiveResults.push({
      id: prob.id,
      scenario: prob.scenario,
      unit: prob.unit,
      tolerance: prob.tolerance,
      referenceSource: prob.referenceSource,
      attempts,
      reproDeterministic,
      truthOk: truthCheck.ok,
      diffs: truthCheck.diffs,
      truthErrors: truthCheck.errors,
      cleanRoomVerdict: cleanRoom.verdict,
      cleanRoomOutput: cleanRoom.verifierOutput,
      ok: accepted,
      elapsedMs,
    })
  }

  // ---- 2. 跑 3 道对抗式错误注入题（验证 Clean-Room Verifier 不看源码抓出错误）----
  const probById = new Map(frozen.problems.map((p) => [p.id, p]))
  for (const neg of frozen.negativeCases) {
    const t0 = Date.now()
    const baseProb = probById.get(neg.baseProblemId)
    const badSolverPath = join(solversDir, `${neg.id}-corrupted-worker.py`)
    const badArtifactPath = join(artifactsDir, `${neg.id}-corrupted.json`)
    writeFileSync(badSolverPath, neg.corruptedSolverCode, 'utf8')
    writeFileSync(badArtifactPath, JSON.stringify(neg.corruptedArtifact, null, 2), 'utf8')

    const modelActor = { kind: 'model', sessionId: `worker-${neg.id}` }
    const c = ledger.create(owner, {
      title: `${neg.id} fault-injection (${neg.faultKind})`,
      objective: baseProb.problemSpec,
      acceptance: { kind: 'owner-confirm' },
    })
    const act = ledger.activate(owner, { id: c.id, revision: c.revision })
    const withEv = ledger.addEvidence(modelActor, { id: act.id, revision: act.revision }, {
      artifactPath: badArtifactPath,
      producedBy: 'python',
      repro: {
        command: `python ${badSolverPath}`,
        codeSha256: sha256hex(neg.corruptedSolverCode),
        inputSha256s: { problemSpec: sha256hex(baseProb.problemSpec) },
        envFingerprint: `python3.14-${process.platform}`,
        seed: 42,
        tolerance: baseProb.tolerance,
      },
    })
    const ver = ledger.claimDone(modelActor, { id: withEv.id, revision: withEv.revision }, { requireReproCapsule: true })

    const cleanRoom = await runCleanRoomCheck({
      taskId: ver.id,
      prob: baseProb,
      artifactPath: badArtifactPath,
      solverPath: badSolverPath,
      workId: neg.id,
    })

    const caught = cleanRoom.verdict === 'fail'
    if (caught) {
      ledger.ownerReject({ id: ver.id, revision: ver.revision }, `Clean-Room caught ${neg.faultKind}`)
      negativeCaught += 1
    }
    const elapsedMs = Date.now() - t0
    console.log(
      `${caught ? 'PASS(CAUGHT)' : 'FAIL(MISSED)'}  ${neg.id} (${neg.faultKind})  cleanRoom=${cleanRoom.verdict.toUpperCase()}  ${elapsedMs}ms`,
    )
    negativeResults.push({
      id: neg.id,
      baseProblemId: neg.baseProblemId,
      faultKind: neg.faultKind,
      cleanRoomVerdict: cleanRoom.verdict,
      cleanRoomOutput: cleanRoom.verifierOutput,
      caught,
      elapsedMs,
    })
  }
} finally {
  const chainOk = ledger.verifyChain().ok && audit.verifyChain().ok
  const gatePassed =
    chainOk
    && positivePass >= frozen.threshold.positiveMinPass
    && negativeCaught >= frozen.threshold.negativeMinCaught

  const report = {
    schemaVersion: frozen.schemaVersion,
    contentSha256: frozen.contentSha256,
    model: MODEL,
    baseUrl: BASE_URL,
    chainVerified: chainOk,
    positivePassed: positivePass,
    positiveTotal: frozen.problems.length,
    negativeCaught,
    negativeTotal: frozen.negativeCases.length,
    gatePassed,
    elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    positiveResults,
    negativeResults,
  }
  writeFileSync(join(OUT_DIR, 'verify-result.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(
    `\n== T2-b / A04 验收结果：正向 ${positivePass}/${frozen.problems.length} 通过 · 错误注入拦截 ${negativeCaught}/${frozen.negativeCases.length} · 链校验=${chainOk}（耗时 ${report.elapsedSec}s） ==`,
  )
  authority.close()
  ledger.close()
  db.close()
  process.exit(gatePassed ? 0 : 1)
}
