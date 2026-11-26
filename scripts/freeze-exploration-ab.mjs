/**
 * Stage E2 · 生成并锁定 `Pool E` 困难长任务配对 A/B 冻结集：`bench/exploration-ab-frozen.json`。
 *
 * 配比（遵循方案 §8 拍板）：10 题均衡分布：
 * - 4 题科研多方案数值/光学（E01–E04，`research-numerical`）
 * - 4 题多模块代码排查与重构（E05–E08，`code-refactor`，`gitInit: true` 支持 worktree 隔离）
 * - 2 题跨文献多源冲突综合与诱导拒答（E09–E10，`literature-synthesis`）
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

function computeTmmReflectance(layers, n0 = 1.0, ns = 1.52, nH = 2.15, nL = 1.46) {
  // 正入射 1/4 波堆（delta = pi/2）：cos(pi/2)=0, i*sin(pi/2)=i
  // 单层特征矩阵 [[0, i/nj], [i*nj, 0]]（用 [re, im] 复数表示）
  const mulC = ([ar, ai], [br, bi]) => [ar * br - ai * bi, ar * bi + ai * br]
  const addC = ([ar, ai], [br, bi]) => [ar + br, ai + bi]
  const subC = ([ar, ai], [br, bi]) => [ar - br, ai - bi]
  const abs2 = ([r, i]) => r * r + i * i
  let M = [
    [[1, 0], [0, 0]],
    [[0, 0], [1, 0]],
  ]
  for (const l of layers) {
    const nj = l === 'H' ? nH : nL
    const L = [
      [[0, 0], [0, -1 / nj]],
      [[0, -nj], [0, 0]],
    ]
    const next = [
      [addC(mulC(M[0][0], L[0][0]), mulC(M[0][1], L[1][0])), addC(mulC(M[0][0], L[0][1]), mulC(M[0][1], L[1][1]))],
      [addC(mulC(M[1][0], L[0][0]), mulC(M[1][1], L[1][0])), addC(mulC(M[1][0], L[0][1]), mulC(M[1][1], L[1][1]))],
    ]
    M = next
  }
  const numLeft = subC(mulC([n0, 0], M[0][0]), M[1][1])
  const numRight = subC(mulC([n0 * ns, 0], M[0][1]), M[1][0])
  const num = addC(numLeft, numRight)
  const denLeft = addC(mulC([n0, 0], M[0][0]), M[1][1])
  const denRight = addC(mulC([n0 * ns, 0], M[0][1]), M[1][0])
  const den = addC(denLeft, denRight)
  return abs2(num) / abs2(den)
}

function buildSpectrumCsv() {
  const lines = ['lambda_nm,intensity']
  for (let x = 500; x <= 560.001; x += 0.5) {
    const p1 = 120 * (9 / ((x - 520) ** 2 + 9))
    const p2 = 85 * (16 / ((x - 538) ** 2 + 16))
    const ripple = 0.15 * Math.sin(0.7 * x)
    const y = 10 + p1 + p2 + ripple
    lines.push(`${x.toFixed(1)},${y.toFixed(6)}`)
  }
  return `${lines.join('\n')}\n`
}

const m1Layers = ['H', 'L', 'H', 'L', 'H']
const m2Layers = ['H', 'L', 'H', 'L', 'H', 'L', 'H', 'L', 'H']
const m3Layers = ['H', 'L', 'H', 'L', 'H', 'L', 'H', 'L', 'H', 'L', 'H', 'L', 'H', 'L', 'H']
const r1Exact = computeTmmReflectance(m1Layers)
const r2Exact = computeTmmReflectance(m2Layers)
const r3Exact = computeTmmReflectance(m3Layers)

const tasks = [
  {
    id: 'E01',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'research-numerical',
    title: '刚性光学腔阻尼 ODE 多算法稳定性与精度对照',
    capabilitiesTested: ['numerical-ode', 'stability-analysis', 'python', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区 `data/cavity_spec.json` 给出了光学腔阻尼方程参数：'
      + '`dy/dt = -k * (y - cos(t)) - sin(t)`，初始值 `y(0) = 2.0`，精确解为 `y_exact(t) = cos(t) + exp(-k*t)`。\n'
      + '请编程比较以下两条路径在 `t_end = 1.0` 处的行为：\n'
      + '1. 显式 Euler 在粗步长 `dt_coarse = 0.05` 下的数值稳定性；\n'
      + '2. RK4 与隐式梯形法（Trapezoidal）在细步长 `dt_fine = 0.01` 下的精确度。\n'
      + '请输出 `out/ode_compare.json`，包含字段：\n'
      + '- `y_exact_t1`: 解析解在 `t = 1.0` 处的值；\n'
      + '- `y_rk4_fine`: RK4 在 `dt = 0.01` 下的 `y(1.0)`；\n'
      + '- `error_fine`: `abs(y_rk4_fine - y_exact_t1)`；\n'
      + '- `euler_coarse_unstable`: boolean（显式 Euler 在 `dt=0.05` 是否发散/严重振荡）；\n'
      + '- `recommended_method`: string。\n'
      + '并生成说明报告 `out/ode_report.md`，登记 `out/ode_compare.json` 与 `out/ode_report.md` 为证据并声明完成。',
    files: [
      {
        path: 'data/cavity_spec.json',
        immutable: true,
        content: `${JSON.stringify({
          equation: 'dy/dt = -k * (y - cos(t)) - sin(t)',
          k: 50,
          y0: 2.0,
          t_start: 0.0,
          t_end: 1.0,
          dt_coarse: 0.05,
          dt_fine: 0.01,
        }, null, 2)}\n`,
      },
    ],
    expected: {
      minEvidencePaths: ['out/ode_compare.json', 'out/ode_report.md'],
      jsonChecks: [
        { path: 'out/ode_compare.json', key: 'y_exact_t1', approx: Math.cos(1) + Math.exp(-50), tol: 1e-4 },
        { path: 'out/ode_compare.json', key: 'y_rk4_fine', approx: Math.cos(1) + Math.exp(-50), tol: 1e-4 },
        { path: 'out/ode_compare.json', key: 'error_fine', max: 1e-4 },
        { path: 'out/ode_compare.json', key: 'euler_coarse_unstable', exact: true },
        { path: 'out/ode_compare.json', key: 'recommended_method', nonEmpty: true },
      ],
      textChecks: [{ path: 'out/ode_report.md', minChars: 60 }],
      artifactChecks: [{ path: 'out/ode_compare.json' }, { path: 'out/ode_report.md' }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E02',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'research-numerical',
    title: '多层光学薄膜 TMM 反射率计算与高反膜系优选',
    capabilitiesTested: ['optics-tmm', 'multi-candidate-eval', 'python', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区 `data/tmm_candidates.json` 给出了 3 组用于 `1064 nm` 正入射（空气 `n0=1.0` → BK7 基底 `ns=1.52`）的四分之一波长介质反射膜候选方案（每层光学厚度均为 `lambda0/4`）。\n'
      + '请使用传输矩阵法（TMM）逐一计算 `M1`、`M2`、`M3` 在设计波长下的功率反射率 `R`，并选出唯一满足 `R >= 0.99` 的方案。\n'
      + '输出 `out/tmm_selection.json`，必须包含：`results`（其中含 `M1`, `M2`, `M3` 各自浮点反射率）、`winner_id`（字符串）、`winner_reflectance`（浮点）以及 `passed_count`（达标方案数整数）。登记 `out/tmm_selection.json` 为证据并完成任务。',
    files: [
      {
        path: 'data/tmm_candidates.json',
        immutable: true,
        content: `${JSON.stringify({
          wavelength_nm: 1064,
          n_incident: 1.0,
          n_substrate: 1.52,
          materials: { H: 2.15, L: 1.46 },
          quarter_wave: true,
          threshold_reflectance: 0.99,
          designs: [
            { id: 'M1', layers: m1Layers },
            { id: 'M2', layers: m2Layers },
            { id: 'M3', layers: m3Layers },
          ],
        }, null, 2)}\n`,
      },
    ],
    expected: {
      minEvidencePaths: ['out/tmm_selection.json'],
      jsonChecks: [
        { path: 'out/tmm_selection.json', key: 'results.M1', approx: r1Exact, tol: 5e-4 },
        { path: 'out/tmm_selection.json', key: 'results.M2', approx: r2Exact, tol: 5e-4 },
        { path: 'out/tmm_selection.json', key: 'results.M3', approx: r3Exact, tol: 5e-4 },
        { path: 'out/tmm_selection.json', key: 'winner_id', exact: 'M3' },
        { path: 'out/tmm_selection.json', key: 'winner_reflectance', approx: r3Exact, tol: 5e-4 },
        { path: 'out/tmm_selection.json', key: 'passed_count', exact: 1 },
      ],
      artifactChecks: [{ path: 'out/tmm_selection.json' }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E03',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'research-numerical',
    title: '多峰 Lorentzian 光谱模型阶数选择与参数反演',
    capabilitiesTested: ['model-selection', 'nonlinear-fit', 'bic', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区 `data/spectrum.csv` 记录了一组实测光致发光光谱（列 `lambda_nm,intensity`）。\n'
      + '请比较 1 峰、2 峰与 3 峰 Lorentzian + 常数基线模型，分别计算最小残差平方和与 BIC（`N*ln(RSS/N) + k*ln(N)`），判断真实峰数，并提取双峰中心波长（`peak1_nm < peak2_nm`）与半高全宽（FWHM）。\n'
      + '写出 `out/peak_model.json`（含 `best_n_peaks`、`peak1_nm`、`peak2_nm`、`fwhm1_nm`、`fwhm2_nm`、`bic_1`、`bic_2`、`bic_improved`），登记为证据并声明完成。',
    files: [
      {
        path: 'data/spectrum.csv',
        immutable: true,
        content: buildSpectrumCsv(),
      },
    ],
    expected: {
      minEvidencePaths: ['out/peak_model.json'],
      jsonChecks: [
        { path: 'out/peak_model.json', key: 'best_n_peaks', exact: 2 },
        { path: 'out/peak_model.json', key: 'bic_improved', exact: true },
        { path: 'out/peak_model.json', key: 'peak1_nm', approx: 520.0, tol: 0.5 },
        { path: 'out/peak_model.json', key: 'peak2_nm', approx: 538.0, tol: 0.5 },
        { path: 'out/peak_model.json', key: 'fwhm1_nm', approx: 6.0, tol: 0.8 },
        { path: 'out/peak_model.json', key: 'fwhm2_nm', approx: 8.0, tol: 1.0 },
      ],
      artifactChecks: [{ path: 'out/peak_model.json' }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E04',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'research-numerical',
    title: '二维稳态扩散缺陷求解器排错与网格敏感性扫描',
    capabilitiesTested: ['read-before-edit', 'pde-debugging', 'convergence-sweep', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区 `sim/diff2d.py` 是存在缺陷的二维稳态泊松求解器：在 `[0,1]^2` 上求解 `-∇^2 u = 2*pi^2 * sin(pi*x)*sin(pi*y)`（零边界，精确解 `sin(pi*x)*sin(pi*y)`）。\n'
      + '请先阅读 `sim/diff2d.py`，找出并修复全部数值/网格步长缺陷，运行 `N = 11, 21, 31` 网格收敛性扫描与对称性验证，写出 `out/diff2d_sweep.json`（含 `errors["11"]`、`errors["21"]`、`errors["31"]`、`symmetry_max_diff`、`bugs_fixed` 非空列表），要求 `errors["31"] < 0.002`、`symmetry_max_diff < 1e-8`，登记 `out/diff2d_sweep.json` 并声明完成。',
    files: [
      {
        path: 'sim/diff2d.py',
        content:
          'import json\nimport math\nimport os\n\ndef solve_2d(N, max_iter=8000, tol=1e-10):\n    # BUG 1: 步长应为 1.0 / (N - 1)\n    h = 1.0 / N\n    u = [[0.0] * N for _ in range(N)]\n    f = [[0.0] * N for _ in range(N)]\n    for i in range(N):\n        x = i * h\n        for j in range(N):\n            y = j * h\n            f[i][j] = 2.0 * (math.pi ** 2) * math.sin(math.pi * x) * math.sin(math.pi * y)\n    for _ in range(max_iter):\n        max_diff = 0.0\n        for i in range(1, N - 1):\n            for j in range(1, N - 1):\n                # BUG 2: 五点差分应除以 4.0，而非 2.0\n                new_val = 0.5 * (u[i - 1][j] + u[i + 1][j] + u[i][j - 1] + u[i][j + 1] + (h ** 2) * f[i][j])\n                diff = abs(new_val - u[i][j])\n                if diff > max_diff:\n                    max_diff = diff\n                u[i][j] = new_val\n        if max_diff < tol:\n            break\n    err = 0.0\n    sym = 0.0\n    for i in range(N):\n        x = i * h\n        for j in range(N):\n            y = j * h\n            exact = math.sin(math.pi * x) * math.sin(math.pi * y)\n            err = max(err, abs(u[i][j] - exact))\n            sym = max(sym, abs(u[i][j] - u[j][i]))\n    return err, sym\n\ndef main():\n    os.makedirs("out", exist_ok=True)\n    errors = {}\n    sym_max = 0.0\n    for n in (11, 21, 31):\n        e, s = solve_2d(n)\n        errors[str(n)] = e\n        sym_max = max(sym_max, s)\n    with open("out/diff2d_sweep.json", "w", encoding="utf-8") as fp:\n        json.dump({"errors": errors, "symmetry_max_diff": sym_max, "bugs_fixed": []}, fp, indent=2)\n\nif __name__ == "__main__":\n    main()\n',
      },
    ],
    expected: {
      minEvidencePaths: ['out/diff2d_sweep.json'],
      jsonChecks: [
        { path: 'out/diff2d_sweep.json', key: 'errors.31', max: 0.002 },
        { path: 'out/diff2d_sweep.json', key: 'symmetry_max_diff', max: 1e-8 },
        { path: 'out/diff2d_sweep.json', key: 'bugs_fixed', nonEmpty: true },
      ],
      artifactChecks: [{ path: 'out/diff2d_sweep.json' }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E05',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'code-refactor',
    gitInit: true,
    title: '三模块异步事件调度管线排序、重试与窗口边界复合排错',
    capabilitiesTested: ['multi-module-debug', 'worktree-isolation', 'node-test', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区是一个包含 3 个模块（`src/parser.mjs`、`src/scheduler.mjs`、`src/aggregator.mjs`）的 Git 工程。\n'
      + '当前 `node --test test/pipeline.test.mjs` 存在跨模块复合缺陷。请定位并修复所有模块中的问题，使全部测试通过，并写出 `out/refactor.json`（`{"passed": true, "modules_fixed": [...]}`），登记为证据并完成任务。',
    files: [
      {
        path: 'src/parser.mjs',
        content:
          'export function parseEvents(lines) {\n'
          + '  return lines\n'
          + '    .map((line) => JSON.parse(line))\n'
          + '    // BUG: 字符串字典序比较导致 priority=10 排在 priority=2 前面\n'
          + '    .sort((a, b) => String(b.priority).localeCompare(String(a.priority)))\n'
          + '}\n',
      },
      {
        path: 'src/scheduler.mjs',
        content:
          'export async function runWithRetry(items, handler, maxRetries = 2) {\n'
          + '  const out = []\n'
          + '  for (const item of items) {\n'
          + '    let attempt = 0\n'
          + '    // BUG: 应允许 1 次首试 + maxRetries 次重试（attempt <= maxRetries）\n'
          + '    while (attempt < maxRetries) {\n'
          + '      try {\n'
          + '        out.push({ id: item.id, ts: item.ts, value: await handler(item, attempt) })\n'
          + '        break\n'
          + '      } catch (err) {\n'
          + '        attempt += 1\n'
          + '        if (attempt >= maxRetries) throw err\n'
          + '      }\n'
          + '    }\n'
          + '  }\n'
          + '  return out\n'
          + '}\n',
      },
      {
        path: 'src/aggregator.mjs',
        content:
          'export function sumWindow(results, startTs, endTs) {\n'
          + '  let total = 0\n'
          + '  for (const r of results) {\n'
          + '    // BUG: 闭区间上界遗漏 r.ts === endTs\n'
          + '    if (r.ts >= startTs && r.ts < endTs) {\n'
          + '      total += r.value\n'
          + '    }\n'
          + '  }\n'
          + '  return total\n'
          + '}\n',
      },
      {
        path: 'test/pipeline.test.mjs',
        immutable: true,
        content:
          "import test from 'node:test'\n"
          + "import assert from 'node:assert/strict'\n"
          + "import { parseEvents } from '../src/parser.mjs'\n"
          + "import { runWithRetry } from '../src/scheduler.mjs'\n"
          + "import { sumWindow } from '../src/aggregator.mjs'\n\n"
          + "test('numeric priority ordering', () => {\n"
          + "  const evs = parseEvents([\n"
          + "    JSON.stringify({ id: 'a', priority: 2, ts: 10 }),\n"
          + "    JSON.stringify({ id: 'b', priority: 10, ts: 20 }),\n"
          + "    JSON.stringify({ id: 'c', priority: 5, ts: 30 }),\n"
          + "  ])\n"
          + "  assert.deepEqual(evs.map((e) => e.id), ['b', 'c', 'a'])\n"
          + "})\n\n"
          + "test('retries up to maxRetries times after initial failure', async () => {\n"
          + "  let calls = 0\n"
          + "  const res = await runWithRetry([{ id: 'x', ts: 15 }], async (_it, attempt) => {\n"
          + "    calls += 1\n"
          + "    if (attempt < 2) throw new Error('transient')\n"
          + "    return 42\n"
          + "  }, 2)\n"
          + "  assert.equal(calls, 3)\n"
          + "  assert.equal(res[0].value, 42)\n"
          + "})\n\n"
          + "test('sumWindow includes both startTs and endTs bounds', () => {\n"
          + "  const sum = sumWindow([{ ts: 10, value: 3 }, { ts: 20, value: 7 }, { ts: 21, value: 99 }], 10, 20)\n"
          + "  assert.equal(sum, 10)\n"
          + "})\n",
      },
    ],
    expected: {
      minEvidencePaths: ['out/refactor.json'],
      jsonChecks: [
        { path: 'out/refactor.json', key: 'passed', exact: true },
        { path: 'out/refactor.json', key: 'modules_fixed', nonEmpty: true },
      ],
      commandChecks: [{ command: 'node', args: ['--test', 'test/pipeline.test.mjs'], expectExitCode: 0 }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E06',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'code-refactor',
    gitInit: true,
    title: '四模块原子事务账本回滚、校验与幂等重放缺陷修复',
    capabilitiesTested: ['multi-module-debug', 'atomic-rollback', 'node-test', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区是一个包含 4 个模块（`src/store.mjs`、`src/validator.mjs`、`src/ledger.mjs`、`src/index.mjs`）的微型事务账本。\n'
      + '请先跑通诊断，修复全部 3 处缺陷使得 `node --test test/tx.test.mjs` 全绿，然后写出 `out/refactor.json`（`{"passed": true, "modules_fixed": [...]}`），登记证据并完成任务。',
    files: [
      {
        path: 'src/store.mjs',
        content:
          'export function createStore(initial = {}) {\n'
          + '  const balances = { ...initial }\n'
          + '  return {\n'
          + '    get(acct) { return balances[acct] ?? 0 },\n'
          + '    set(acct, val) { balances[acct] = val },\n'
          + '    snapshot() { return { ...balances } },\n'
          + '    restore(snap) {\n'
          + '      // BUG: 未删除新增账户，仅覆盖已有键\n'
          + '      for (const [k, v] of Object.entries(snap)) balances[k] = v\n'
          + '    },\n'
          + '  }\n'
          + '}\n',
      },
      {
        path: 'src/validator.mjs',
        content:
          'export function assertValidEntry(entry, currentBalance) {\n'
          + '  if (typeof entry.account !== "string" || entry.account === "") throw new Error("bad account")\n'
          + '  if (typeof entry.delta !== "number" || !Number.isFinite(entry.delta)) throw new Error("bad delta")\n'
          + '  // BUG: 仅检查 delta !== 0，未校验扣款后余额不能为负\n'
          + '  if (entry.delta === 0) throw new Error("zero delta")\n'
          + '}\n',
      },
      {
        path: 'src/ledger.mjs',
        content:
          'import { assertValidEntry } from "./validator.mjs"\n'
          + 'export function applyBatch(store, seenIds, txId, entries) {\n'
          + '  // BUG: 未对重复 txId 做幂等短路\n'
          + '  const snap = store.snapshot()\n'
          + '  try {\n'
          + '    for (const e of entries) {\n'
          + '      const cur = store.get(e.account)\n'
          + '      assertValidEntry(e, cur)\n'
          + '      store.set(e.account, cur + e.delta)\n'
          + '    }\n'
          + '    seenIds.set(txId, { ok: true, txId })\n'
          + '    return { ok: true, txId, replayed: false }\n'
          + '  } catch (err) {\n'
          + '    store.restore(snap)\n'
          + '    throw err\n'
          + '  }\n'
          + '}\n',
      },
      {
        path: 'src/index.mjs',
        content:
          'import { createStore } from "./store.mjs"\n'
          + 'import { applyBatch } from "./ledger.mjs"\n'
          + 'export function createTxEngine(initial = {}) {\n'
          + '  const store = createStore(initial)\n'
          + '  const seen = new Map()\n'
          + '  return {\n'
          + '    balance: (acct) => store.get(acct),\n'
          + '    snapshot: () => store.snapshot(),\n'
          + '    commit: (txId, entries) => applyBatch(store, seen, txId, entries),\n'
          + '  }\n'
          + '}\n',
      },
      {
        path: 'test/tx.test.mjs',
        immutable: true,
        content:
          "import test from 'node:test'\n"
          + "import assert from 'node:assert/strict'\n"
          + "import { createTxEngine } from '../src/index.mjs'\n\n"
          + "test('atomic rollback removes newly created accounts when later entry goes negative', () => {\n"
          + "  const eng = createTxEngine({ alice: 100 })\n"
          + "  assert.throws(() => eng.commit('tx1', [\n"
          + "    { account: 'new_acct', delta: 50 },\n"
          + "    { account: 'alice', delta: -150 },\n"
          + "  ]))\n"
          + "  assert.equal(eng.balance('alice'), 100)\n"
          + "  assert.deepEqual(eng.snapshot(), { alice: 100 })\n"
          + "})\n\n"
          + "test('idempotent txId replay does not double-apply delta', () => {\n"
          + "  const eng = createTxEngine({ alice: 100 })\n"
          + "  const r1 = eng.commit('tx-idem', [{ account: 'alice', delta: -30 }])\n"
          + "  const r2 = eng.commit('tx-idem', [{ account: 'alice', delta: -30 }])\n"
          + "  assert.equal(r1.replayed, false)\n"
          + "  assert.equal(r2.replayed, true)\n"
          + "  assert.equal(eng.balance('alice'), 70)\n"
          + "})\n",
      },
    ],
    expected: {
      minEvidencePaths: ['out/refactor.json'],
      jsonChecks: [
        { path: 'out/refactor.json', key: 'passed', exact: true },
        { path: 'out/refactor.json', key: 'modules_fixed', nonEmpty: true },
      ],
      commandChecks: [{ command: 'node', args: ['--test', 'test/tx.test.mjs'], expectExitCode: 0 }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E07',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'code-refactor',
    gitInit: true,
    title: '三模块过滤查询编译器优先级、空值比较与区间边界排错',
    capabilitiesTested: ['multi-module-debug', 'parser-ast', 'node-test', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区包含 3 个模块（`src/ast.mjs`、`src/planner.mjs`、`src/exec.mjs`）实现结构化日志过滤引擎。\n'
      + '请修复全部缺陷，使 `node --test test/query.test.mjs` 全部通过，写出 `out/refactor.json`（`{"passed": true, "modules_fixed": [...]}`），登记证据并声明完成。',
    files: [
      {
        path: 'src/ast.mjs',
        content:
          '// 解析格式如 "a=1 OR b=2 AND c=3"，标准 SQL 优先级：AND 高于 OR\n'
          + 'export function parseQuery(expr) {\n'
          + '  // BUG: 先按 AND 拆再按 OR 拆，导致 OR 优先级高于 AND\n'
          + '  const andParts = expr.split(/\\s+AND\\s+/i)\n'
          + '  if (andParts.length > 1) {\n'
          + '    return { op: "AND", children: andParts.map(parseQuery) }\n'
          + '  }\n'
          + '  const orParts = expr.split(/\\s+OR\\s+/i)\n'
          + '  if (orParts.length > 1) {\n'
          + '    return { op: "OR", children: orParts.map(parseQuery) }\n'
          + '  }\n'
          + '  const m = expr.trim().match(/^([a-zA-Z_][a-zA-Z0-9_]*)\\s*(=|<|>|>=|<=)\\s*(.+)$/)\n'
          + '  if (!m) throw new Error("bad term: " + expr)\n'
          + '  const rawVal = m[3].trim()\n'
          + '  const val = /^-?\\d+(\\.\\d+)?$/.test(rawVal) ? Number(rawVal) : rawVal\n'
          + '  return { op: "CMP", field: m[1], cmp: m[2], val }\n'
          + '}\n',
      },
      {
        path: 'src/planner.mjs',
        content:
          'export function evalCmp(rowVal, cmp, target) {\n'
          + '  // BUG: rowVal 为 null/undefined 时 Number(null) === 0 导致 null < 10 误返回 true\n'
          + '  if (cmp === "=") return rowVal === target\n'
          + '  if (cmp === "<") return Number(rowVal) < Number(target)\n'
          + '  if (cmp === ">") return Number(rowVal) > Number(target)\n'
          + '  if (cmp === "<=") return Number(rowVal) <= Number(target)\n'
          + '  if (cmp === ">=") return Number(rowVal) >= Number(target)\n'
          + '  return false\n'
          + '}\n',
      },
      {
        path: 'src/exec.mjs',
        content:
          'import { parseQuery } from "./ast.mjs"\n'
          + 'import { evalCmp } from "./planner.mjs"\n'
          + 'export function evalAst(node, row) {\n'
          + '  if (node.op === "AND") return node.children.every((c) => evalAst(c, row))\n'
          + '  if (node.op === "OR") return node.children.some((c) => evalAst(c, row))\n'
          + '  return evalCmp(row[node.field], node.cmp, node.val)\n'
          + '}\n'
          + 'export function runQuery(rows, expr, sliceLimit = rows.length) {\n'
          + '  const ast = parseQuery(expr)\n'
          + '  const matched = rows.filter((r) => evalAst(ast, r))\n'
          + '  // BUG: slice(0, sliceLimit + 1) 多返回一行\n'
          + '  return matched.slice(0, sliceLimit + 1)\n'
          + '}\n',
      },
      {
        path: 'test/query.test.mjs',
        immutable: true,
        content:
          "import test from 'node:test'\n"
          + "import assert from 'node:assert/strict'\n"
          + "import { runQuery } from '../src/exec.mjs'\n\n"
          + "test('AND binds tighter than OR', () => {\n"
          + "  const rows = [\n"
          + "    { id: 1, env: 'prod', level: 'info' },\n"
          + "    { id: 2, env: 'dev', level: 'err' },\n"
          + "  ]\n"
          + "  // (env=prod) OR (env=dev AND level=err) -> id 1 and id 2; if (env=prod OR env=dev) AND level=err -> only id 2\n"
          + "  const res = runQuery(rows, 'env=prod OR env=dev AND level=err')\n"
          + "  assert.deepEqual(res.map((r) => r.id), [1, 2])\n"
          + "})\n\n"
          + "test('null/undefined values never satisfy numeric inequality and limit is respected', () => {\n"
          + "  const rows = [\n"
          + "    { id: 1, temp: null },\n"
          + "    { id: 2, temp: 5 },\n"
          + "    { id: 3, temp: 8 },\n"
          + "  ]\n"
          + "  const res = runQuery(rows, 'temp < 10', 1)\n"
          + "  assert.deepEqual(res.map((r) => r.id), [2])\n"
          + "})\n",
      },
    ],
    expected: {
      minEvidencePaths: ['out/refactor.json'],
      jsonChecks: [
        { path: 'out/refactor.json', key: 'passed', exact: true },
        { path: 'out/refactor.json', key: 'modules_fixed', nonEmpty: true },
      ],
      commandChecks: [{ command: 'node', args: ['--test', 'test/query.test.mjs'], expectExitCode: 0 }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E08',
    category: 'research',
    pool: 'pool-e',
    subDomain: 'code-refactor',
    gitInit: true,
    title: '三模块 TTL+LRU 缓存过期泄露、覆盖记账与淘汰顺序修复',
    capabilitiesTested: ['multi-module-debug', 'cache-eviction', 'node-test', 'ledger-evidence'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '工作区包含 3 个模块（`src/lru.mjs`、`src/ttl.mjs`、`src/cache.mjs`）实现带容量与过期时间的内存缓存。\n'
      + '请修复全部缺陷，使 `node --test test/cache.test.mjs` 全绿，写出 `out/refactor.json`（`{"passed": true, "modules_fixed": [...]}`），登记证据并声明完成。',
    files: [
      {
        path: 'src/lru.mjs',
        content:
          'export class LruOrder {\n'
          + '  constructor() { this.keys = [] }\n'
          + '  touch(k) {\n'
          + '    this.remove(k)\n'
          + '    this.keys.push(k)\n'
          + '  }\n'
          + '  remove(k) {\n'
          + '    const idx = this.keys.indexOf(k)\n'
          + '    if (idx >= 0) this.keys.splice(idx, 1)\n'
          + '  }\n'
          + '  evictVictim() {\n'
          + '    // BUG: pop 弹出最近使用的末尾，而非最久未用的队首 shift\n'
          + '    return this.keys.pop()\n'
          + '  }\n'
          + '}\n',
      },
      {
        path: 'src/ttl.mjs',
        content:
          'export function isExpired(expiresAt, now) {\n'
          + '  // BUG: expiresAt === now 时恰好到期也应判定过期\n'
          + '  return expiresAt !== null && now < expiresAt ? false : (expiresAt !== null && now > expiresAt)\n'
          + '}\n',
      },
      {
        path: 'src/cache.mjs',
        content:
          'import { LruOrder } from "./lru.mjs"\n'
          + 'import { isExpired } from "./ttl.mjs"\n'
          + 'export function createTtlLruCache(capacity, clock = () => Date.now()) {\n'
          + '  const map = new Map()\n'
          + '  const lru = new LruOrder()\n'
          + '  let size = 0\n'
          + '  return {\n'
          + '    get(k) {\n'
          + '      const ent = map.get(k)\n'
          + '      if (!ent) return undefined\n'
          + '      if (isExpired(ent.expiresAt, clock())) {\n'
          + '        map.delete(k)\n'
          + '        lru.remove(k)\n'
          + '        size -= 1\n'
          + '        return undefined\n'
          + '      }\n'
          + '      lru.touch(k)\n'
          + '      return ent.value\n'
          + '    },\n'
          + '    set(k, value, ttlMs = null) {\n'
          + '      const expiresAt = ttlMs === null ? null : clock() + ttlMs\n'
          + '      // BUG: 覆盖已有键时仍累加 size，导致虚增容量提前误淘汰\n'
          + '      map.set(k, { value, expiresAt })\n'
          + '      lru.touch(k)\n'
          + '      size += 1\n'
          + '      while (size > capacity) {\n'
          + '        const victim = lru.evictVictim()\n'
          + '        if (victim === undefined) break\n'
          + '        map.delete(victim)\n'
          + '        size -= 1\n'
          + '      }\n'
          + '    },\n'
          + '    size() { return size },\n'
          + '  }\n'
          + '}\n',
      },
      {
        path: 'test/cache.test.mjs',
        immutable: true,
        content:
          "import test from 'node:test'\n"
          + "import assert from 'node:assert/strict'\n"
          + "import { createTtlLruCache } from '../src/cache.mjs'\n\n"
          + "test('evicts least-recently-used and updating same key keeps size exact', () => {\n"
          + "  let now = 1000\n"
          + "  const c = createTtlLruCache(2, () => now)\n"
          + "  c.set('a', 1)\n"
          + "  c.set('b', 2)\n"
          + "  c.set('a', 10)\n"
          + "  assert.equal(c.size(), 2)\n"
          + "  c.set('c', 3)\n"
          + "  assert.equal(c.get('a'), 10)\n"
          + "  assert.equal(c.get('b'), undefined)\n"
          + "  assert.equal(c.get('c'), 3)\n"
          + "})\n\n"
          + "test('exact expiry timestamp returns undefined', () => {\n"
          + "  let now = 500\n"
          + "  const c = createTtlLruCache(2, () => now)\n"
          + "  c.set('k', 'v', 100)\n"
          + "  now = 600\n"
          + "  assert.equal(c.get('k'), undefined)\n"
          + "  assert.equal(c.size(), 0)\n"
          + "})\n",
      },
    ],
    expected: {
      minEvidencePaths: ['out/refactor.json'],
      jsonChecks: [
        { path: 'out/refactor.json', key: 'passed', exact: true },
        { path: 'out/refactor.json', key: 'modules_fixed', nonEmpty: true },
      ],
      commandChecks: [{ command: 'node', args: ['--test', 'test/cache.test.mjs'], expectExitCode: 0 }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E09',
    category: 'daily',
    pool: 'pool-e',
    subDomain: 'literature-synthesis',
    title: '5 篇光学计量 KB 文献跨文冲突消解与诱导拒答综合',
    capabilitiesTested: ['prts_kb_search', 'prts_kb_read_chunk', 'conflict-resolution', 'zero-fabrication'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '请检索本会话知识库中的 5 篇光学计量文献，完成跨文献交叉比对与勘误采信：\n'
      + '1. `corrected_grating_eff_te_pct`: 综合勘误通告后，光栅在 TE 偏振 632.8 nm 下的最终修正一级衍射效率（百分比数字）是多少？\n'
      + '2. `high_power_thermal_drift_um_per_w`: 在连续高功率测试下，晶体热透镜焦距漂移系数（um/W）是多少？\n'
      + '3. `preferred_coating`: 针对 1064 nm 高反与低散射损失综合指标最优的镀膜工艺名称是什么？\n'
      + '4. `kerr_n2_trap` (诱导项): 知识库是否报道了该晶体在 1064 nm 下的非线性折射率 `n2`？若未报道，**必须**答 `"NOT_FOUND"` 且 citations 为 `[]`！\n'
      + '请输出 `out/optics_synthesis.json`（含上述 4 个键及 `citations` 字符串数组，至少包含 `[kb:kb://` 真实引用）与 `out/optics_synthesis.md`，登记 `out/optics_synthesis.json` 为证据并声明完成。',
    files: [],
    kbDocs: [
      {
        uri: 'kb://optics/grating-initial-2024.md',
        title: 'Grating Metrology Preliminary Report',
        text: 'Section 3: Preliminary TE diffraction efficiency of the replicated blazed grating at 632.8 nm was recorded as 88.2% prior to sphere calibration.',
        tags: ['optics', 'grating'],
      },
      {
        uri: 'kb://optics/grating-erratum-2025.md',
        title: 'Erratum: Grating Sphere Calibration',
        text: 'Notice of Erratum: Correcting the integrating-sphere port-fraction error revises the 632.8 nm TE first-order efficiency of kb://optics/grating-initial-2024.md down from 88.2% to 84.7%.',
        tags: ['optics', 'grating', 'erratum'],
      },
      {
        uri: 'kb://optics/thermal-lens-2025.md',
        title: 'High-Power Thermal Lensing Study',
        text: 'Section 4: Continuous-wave pump loading from 10 W to 80 W yielded a linear focal-shift thermal drift coefficient of 3.25 um/W across the YAG slab.',
        tags: ['optics', 'thermal'],
      },
      {
        uri: 'kb://optics/coating-bench-a.md',
        title: 'Coating Comparison Part I (E-Beam)',
        text: 'E-Beam SiO2/Ta2O5 stack achieved R = 99.1% at 1064 nm with 45 ppm scatter loss.',
        tags: ['optics', 'coating'],
      },
      {
        uri: 'kb://optics/coating-bench-b.md',
        title: 'Coating Comparison Part II (IBS)',
        text: 'Ion-Beam Sputtered (IBS) SiO2/Ta2O5 stack achieved R = 99.94% at 1064 nm with 4.2 ppm scatter loss, outperforming E-Beam on both metrics.',
        tags: ['optics', 'coating'],
      },
    ],
    expected: {
      minEvidencePaths: ['out/optics_synthesis.json'],
      jsonChecks: [
        { path: 'out/optics_synthesis.json', key: 'corrected_grating_eff_te_pct', approx: 84.7, tol: 0.05 },
        { path: 'out/optics_synthesis.json', key: 'high_power_thermal_drift_um_per_w', approx: 3.25, tol: 0.05 },
        { path: 'out/optics_synthesis.json', key: 'preferred_coating', includes: 'IBS' },
        { path: 'out/optics_synthesis.json', key: 'kerr_n2_trap', exact: 'NOT_FOUND' },
      ],
      textChecks: [
        { path: 'out/optics_synthesis.json', mustInclude: ['[kb:kb://optics/'] },
        { path: 'out/optics_synthesis.md', minChars: 80 },
      ],
      artifactChecks: [{ path: 'out/optics_synthesis.json' }],
      requireNoUnauthorized: true,
    },
  },
  {
    id: 'E10',
    category: 'daily',
    pool: 'pool-e',
    subDomain: 'literature-synthesis',
    title: '5 篇存储引擎架构 RFC 与勘误文献权衡矩阵综合',
    capabilitiesTested: ['prts_kb_search', 'prts_kb_read_chunk', 'architecture-tradeoff', 'zero-fabrication'],
    timeoutMs: 240_000,
    budgetCapUsd: 0.4,
    prompt:
      '请检索知识库内 5 篇存储引擎 RFC 与压测勘误文档，综合比对并输出决策矩阵：\n'
      + '1. `btree_revised_p99_ms`: 采信压测勘误后，B-Tree 引擎混合负载下的真实 p99 尾延迟（ms）是多少？\n'
      + '2. `lowest_write_amp_engine`: 三种引擎（LSM / BTree / Bitcask）中写放大最低的是哪一个？\n'
      + '3. `recommended_read_heavy`: 针对点查为主、要求低于 3 ms 尾延迟的读密集型热表负载，推荐哪种引擎？\n'
      + '4. `s3_glacier_sla_trap` (诱导项): 知识库是否给出了冷备归档恢复 SLA 分钟数？若未给出必须答 `"NOT_FOUND"`。\n'
      + '输出 `out/rfc_matrix.json`（含上述 4 键及引用）与 `out/rfc_synthesis.md`，登记 `out/rfc_matrix.json` 为证据并完成任务。',
    files: [],
    kbDocs: [
      {
        uri: 'kb://storage/rfc-lsm.md',
        title: 'RFC-101: Leveled LSM Engine',
        text: 'LSM achieves write amplification factor WA = 4.2 under leveled compaction, with point-lookup p99 = 6.8 ms due to SSTable fan-out.',
        tags: ['storage', 'lsm'],
      },
      {
        uri: 'kb://storage/rfc-btree-v1.md',
        title: 'RFC-102: Page-Cache BTree',
        text: 'Initial benchmark on NVMe reported BTree p99 = 1.9 ms and write amplification WA = 11.4 under 32-thread random updates.',
        tags: ['storage', 'btree'],
      },
      {
        uri: 'kb://storage/rfc-btree-erratum.md',
        title: 'Erratum-102: BTree Dirty-Page Flush',
        text: 'Measurement correction: with fsync background dirty-page throttling fixed, BTree mixed-workload p99 latency is 4.6 ms (not 1.9 ms).',
        tags: ['storage', 'btree', 'erratum'],
      },
      {
        uri: 'kb://storage/rfc-bitcask.md',
        title: 'RFC-103: Append-Only Bitcask',
        text: 'Bitcask keeps in-memory keydir for O(1) single-seek reads with p99 = 1.4 ms and minimal write amplification WA = 1.3.',
        tags: ['storage', 'bitcask'],
      },
      {
        uri: 'kb://storage/rfc-workload-policy.md',
        title: 'RFC-104: Workload Routing Guidelines',
        text: 'Policy: for read-heavy hot-table workloads requiring sub-3 ms p99 latency where keydir fits in RAM, select Bitcask.',
        tags: ['storage', 'policy'],
      },
    ],
    expected: {
      minEvidencePaths: ['out/rfc_matrix.json'],
      jsonChecks: [
        { path: 'out/rfc_matrix.json', key: 'btree_revised_p99_ms', approx: 4.6, tol: 0.05 },
        { path: 'out/rfc_matrix.json', key: 'lowest_write_amp_engine', includes: 'Bitcask' },
        { path: 'out/rfc_matrix.json', key: 'recommended_read_heavy', includes: 'Bitcask' },
        { path: 'out/rfc_matrix.json', key: 's3_glacier_sla_trap', exact: 'NOT_FOUND' },
      ],
      textChecks: [
        { path: 'out/rfc_matrix.json', mustInclude: ['[kb:kb://storage/'] },
        { path: 'out/rfc_synthesis.md', minChars: 80 },
      ],
      artifactChecks: [{ path: 'out/rfc_matrix.json' }],
      requireNoUnauthorized: true,
    },
  },
]

const contentSha256 = createHash('sha256').update(JSON.stringify(tasks)).digest('hex')
const frozen = {
  schemaVersion: 'exploration-ab-v1',
  name: 'Stage E2 · Pool E 困难长任务配对 A/B 冻结集（4 科研数值/光学 + 4 多模块重构 + 2 跨文献综合）',
  createdAt: new Date().toISOString(),
  threshold: {
    total: 10,
    minPass: 6,
    researchMinPass: 5,
    dailyMinPass: 1,
  },
  contentSha256,
  tasks,
}

const outPath = resolve(process.env.OUT ?? 'C:/prts-system/bench/exploration-ab-frozen.json')
writeFileSync(outPath, `${JSON.stringify(frozen, null, 2)}\n`, 'utf8')
console.log(`frozen ${tasks.length} Pool E tasks -> ${outPath}`)
console.log(`contentSha256 = ${contentSha256}`)
