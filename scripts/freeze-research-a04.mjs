/**
 * 生成并锁定 `bench/research-a04-frozen.json`（T2-b / A04：科研双场景 10 题数值基准 + 3 题错误注入对抗盲验）。
 *
 * 参考真值由本脚本调用独立闭式数学解析公式（Snell 三角恒等式、传输矩阵、Bessel 零点、欠阻尼解析解、傅里叶级数、Welch 公式）
 * 一次性预计算并锁定 sha256；评测期严禁用 Worker 输出当参考答案。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const pyTruthScript = `
import json, math
import numpy as np
from scipy import special, stats

# O01: 厚透镜近轴 EFFL 与 BFL
R1, R2, d, n = 50.0, -50.0, 10.0, 1.5168
inv_f = (n - 1.0) * (1.0 / R1 - 1.0 / R2 + ((n - 1.0) * d) / (n * R1 * R2))
effl = 1.0 / inv_f
# 近轴 ABCD 或逐面成像求后截距 BFL
# 第一面折射: n / s1' = (n - 1) / R1 => s1' = n * R1 / (n - 1)
s1_p = n * R1 / (n - 1.0)
s2 = s1_p - d
# 第二面折射 (n -> 1): 1 / s2' - n / s2 = (1 - n) / R2
inv_s2_p = n / s2 + (1.0 - n) / R2
bfl = 1.0 / inv_s2_p

# O02: 平凸透镜边缘光线精确追迹与纵向球差 LSA
# R1 = +100 mm (球心在 (100, 0)), 顶点在 (0, 0); 后表面平面在 x = 8.0 mm; n = 1.5, 入射高度 h = 20.0 mm
R, d2, n2, h = 100.0, 8.0, 1.5, 20.0
x1 = R - math.sqrt(R * R - h * h)  # 前表面交点 x 坐标
# 法线从球心 (R, 0) 指向交点 (x1, h)? 入射光方向 u0 = (1, 0), 指向介质内的单位法线 N1 = ((R - x1)/R, -h/R)
sin_i1 = h / R
sin_r1 = sin_i1 / n2
# 入射角 i1 = asin(h/R)（光线水平向右，面向上半部外凸，法线外指 (-cos_a, sin_a)，光线向下偏折）
alpha = math.asin(h / R)
r1 = math.asin(sin_r1)
theta1 = alpha - r1  # 折射后光线与光轴夹角（向下为正，即 dy/dx = -tan(theta1)）
y2 = h - (d2 - x1) * math.tan(theta1)  # 到达后平面 x = d2 时的高度
# 后平面法线水平，从玻璃 n2 射入空气 1.0: n2 * sin(theta1) = 1.0 * sin(theta2)
theta2 = math.asin(n2 * math.sin(theta1))
marginal_bfl = y2 / math.tan(theta2)
# 近轴 BFL: s1' = n2 * R / (n2 - 1) = 300, s2 = 300 - 8 = 292, paraxial_bfl = s2 / n2
paraxial_bfl = (n2 * R / (n2 - 1.0) - d2) / n2
lsa = marginal_bfl - paraxial_bfl

# O03: MgF2 单层减反射膜反射率 (n0=1, n1=1.38, ns=1.52, lambda0=550nm, quarter-wave d1=550/(4*1.38))
def thin_film_R(lam, n0=1.0, n1=1.38, ns=1.52, lam0=550.0):
    delta = (math.pi / 2.0) * (lam0 / lam)
    # M = [[cos d, i sin d / n1], [i n1 sin d, cos d]]
    # r = (n0*M00 + n0*ns*M01 - M10 - ns*M11) / (n0*M00 + n0*ns*M01 + M10 + ns*M11)
    c = math.cos(delta)
    s = math.sin(delta)
    num = complex(n0 * c - ns * c, n0 * ns * s / n1 - n1 * s)
    den = complex(n0 * c + ns * c, n0 * ns * s / n1 + n1 * s)
    return abs(num / den) ** 2

R_550 = thin_film_R(550.0)
R_450 = thin_film_R(450.0)

# O04: 双胶合消色差薄透镜组
f_tot, V1, V2 = 200.0, 64.17, 36.37
phi_tot = 1.0 / f_tot
# phi1 + phi2 = phi_tot; phi1/V1 + phi2/V2 = 0 => phi2 = -phi1 * V2 / V1 => phi1 * (1 - V2/V1) = phi_tot
phi1 = phi_tot / (1.0 - V2 / V1)
phi2 = phi_tot - phi1
f1_mm = 1.0 / phi1
f2_mm = 1.0 / phi2

# O05: 艾里斑第一暗环半径 (um)
D_mm, f_mm, lam_nm = 25.0, 150.0, 632.8
j1_zero = float(special.jn_zeros(1, 1)[0])
airy_radius_mm = (j1_zero / math.pi) * (lam_nm * 1e-6) * (f_mm / D_mm)
airy_radius_um = airy_radius_mm * 1000.0

# S01: IQR 异常值剔除 + 加权最小二乘线性回归 y = slope * x + intercept
xs = np.array([1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0])
ys = np.array([2.52, 4.48, 6.51, 8.49, 105.0, 12.52, 14.47, 16.51])  # x=5 为 105.0 录入异常点
sigmas = np.array([0.05, 0.05, 0.04, 0.05, 0.05, 0.04, 0.05, 0.05])
residuals_rough = ys - np.median(ys / xs) * xs
q1, q3 = np.percentile(residuals_rough, [25, 75])
iqr = q3 - q1
mask = (residuals_rough >= q1 - 1.5 * iqr) & (residuals_rough <= q3 + 1.5 * iqr)
xc, yc, sc = xs[mask], ys[mask], sigmas[mask]
w = 1.0 / (sc ** 2)
W = np.sum(w)
xb = np.sum(w * xc) / W
yb = np.sum(w * yc) / W
slope = float(np.sum(w * (xc - xb) * (yc - yb)) / np.sum(w * (xc - xb) ** 2))
intercept = float(yb - slope * xb)

# S02: 欠阻尼谐振子解析解 x'' + 2*gamma*x' + w0^2*x = 0
gamma, w0, t_end = 0.15, 2.0, 10.0
wd = math.sqrt(w0 * w0 - gamma * gamma)
# x(0)=1, v(0)=0 => x(t) = exp(-gamma*t) * (cos(wd*t) + (gamma/wd)*sin(wd*t))
# v(t) = - (w0^2 / wd) * exp(-gamma*t) * sin(wd*t)
x_10 = math.exp(-gamma * t_end) * (math.cos(wd * t_end) + (gamma / wd) * math.sin(wd * t_end))
v_10 = -(w0 * w0 / wd) * math.exp(-gamma * t_end) * math.sin(wd * t_end)

# S03: 泊松分布 MLE 与对数似然
counts_k = np.array([0, 1, 2, 3, 4, 5])
obs_freq = np.array([18, 37, 42, 24, 12, 7])
n_obs = int(np.sum(obs_freq))
lam_mle = float(np.sum(counts_k * obs_freq) / n_obs)
log_lik = float(np.sum(obs_freq * (counts_k * math.log(lam_mle) - lam_mle - special.gammaln(counts_k + 1))))

# S04: 二维稳态拉普拉斯方程分离变量级数精确解 (顶边 y=1 恒 100，其余三边 0)
def laplace_exact(x, y, terms=150):
    s = 0.0
    for k in range(1, terms * 2, 2):
        kp = k * math.pi
        ratio = math.exp(kp * (y - 1.0)) * (1.0 - math.exp(-2.0 * kp * y)) / (1.0 - math.exp(-2.0 * kp))
        s += (400.0 / kp) * math.sin(kp * x) * ratio
    return s

u_center = laplace_exact(0.5, 0.5)
u_upper = laplace_exact(0.5, 0.75)

# S05: 双样本不等方差 Welch t 检验
grp_a = [12.4, 11.9, 12.7, 12.1, 12.5, 11.8, 12.3, 12.6]
grp_b = [14.1, 13.8, 14.5, 13.9, 14.7, 14.2, 13.6, 14.4]
t_res = stats.ttest_ind(grp_b, grp_a, equal_var=False)

print(json.dumps({
    "O01": {"effl_mm": effl, "bfl_mm": bfl},
    "O02": {"paraxial_bfl_mm": paraxial_bfl, "marginal_bfl_mm": marginal_bfl, "lsa_mm": lsa},
    "O03": {"R_550": R_550, "R_450": R_450},
    "O04": {"f1_mm": f1_mm, "f2_mm": f2_mm},
    "O05": {"airy_radius_um": airy_radius_um},
    "S01": {"slope": slope, "intercept": intercept, "kept_points": int(np.sum(mask))},
    "S02": {"x_10": x_10, "v_10": v_10},
    "S03": {"lambda_mle": lam_mle, "log_likelihood": log_lik},
    "S04": {"u_center": u_center, "u_upper": u_upper},
    "S05": {"t_stat": float(t_res.statistic), "p_value": float(t_res.pvalue)},
}))
`

const r = spawnSync('python', ['-c', pyTruthScript], { encoding: 'utf8' })
if (r.status !== 0) {
  throw new Error(`truth computation failed: ${r.stderr}`)
}
const truth = JSON.parse(r.stdout.trim())

const problems = [
  {
    id: 'O01',
    scenario: 'optics-simulation',
    title: '双凸厚透镜近轴有效焦距与后截距计算',
    unit: 'mm',
    referenceSource: 'Hecht Optics 5e §6.1 Thick Lens Maker & Paraxial Transfer Equations',
    problemSpec: '空气中（n0=1.0）有一双凸厚透镜：前表面曲率半径 R1 = +50.0 mm，后表面曲率半径 R2 = -50.0 mm，中心厚度 d = 10.0 mm，折射率 n = 1.5168。求近轴有效焦距 effl_mm 与从后表面顶点量起的近轴后截距 bfl_mm，写入结果 JSON：{"effl_mm": ..., "bfl_mm": ...}。',
    tolerance: 1e-4,
    expected: truth.O01,
  },
  {
    id: 'O02',
    scenario: 'optics-simulation',
    title: '平凸透镜大孔径精确斯涅尔光线追迹与纵向球差',
    unit: 'mm',
    referenceSource: 'Born & Wolf Principles of Optics Exact Meridional Ray Tracing',
    problemSpec: '空气中（n0=1.0）有一平凸透镜，凸面朝向入射平行光：前球面曲率半径 R1 = +100.0 mm（顶点在 x=0，球心在 x=+100.0 mm），后表面为平面（位于 x=8.0 mm，即中心厚度 d=8.0 mm），透镜折射率 n = 1.5000。一条平行于光轴、入射高度 h = 20.0 mm 的光线从左侧射入，请严格按几何交点与 Snell 定律精确追迹两次折射（禁止小角度近似），计算该边缘光线与光轴交点距后平面（x=8.0 mm）的距离 marginal_bfl_mm、近轴后截距 paraxial_bfl_mm，以及纵向球差 lsa_mm = marginal_bfl_mm - paraxial_bfl_mm，写入 JSON：{"paraxial_bfl_mm": ..., "marginal_bfl_mm": ..., "lsa_mm": ...}。',
    tolerance: 1e-4,
    expected: truth.O02,
  },
  {
    id: 'O03',
    scenario: 'optics-simulation',
    title: '单层 MgF2 四分之一波长减反射膜特征矩阵反射率',
    unit: 'dimensionless',
    referenceSource: 'Macleod Thin-Film Optical Filters Characteristic Matrix Method',
    problemSpec: '玻璃基底折射率 ns = 1.52，入射介质空气 n0 = 1.0，镀单层无吸收 MgF2 薄膜（折射率 n1 = 1.38，忽略色散），膜层光学厚度针对中心波长 lambda0 = 550.0 nm 设计为四分之一波长（即 n1 * d1 = lambda0 / 4）。用薄膜特征传输矩阵法计算正入射下在波长 550.0 nm 处的功率反射率 R_550，以及在波长 450.0 nm 处的功率反射率 R_450，写入 JSON：{"R_550": ..., "R_450": ...}。',
    tolerance: 1e-5,
    expected: truth.O03,
  },
  {
    id: 'O04',
    scenario: 'optics-simulation',
    title: '双胶合密接薄透镜组消色差焦距分配',
    unit: 'mm',
    referenceSource: 'Smith Modern Optical Engineering Achromatic Doublet Equations',
    problemSpec: '设计空气中密接双薄透镜消色差物镜，要求组合总焦距 f = 200.0 mm。第一片冕牌玻璃阿贝数 V1 = 64.17，第二片火石玻璃阿贝数 V2 = 36.37，满足光焦度相加 phi1 + phi2 = 1/f 及消色差条件 phi1/V1 + phi2/V2 = 0。求两片子透镜各自的焦距 f1_mm 与 f2_mm，写入 JSON：{"f1_mm": ..., "f2_mm": ...}。',
    tolerance: 1e-3,
    expected: truth.O04,
  },
  {
    id: 'O05',
    scenario: 'optics-simulation',
    title: '圆孔夫琅禾费衍射艾里斑第一暗环半径计算',
    unit: 'um',
    referenceSource: 'Goodman Introduction to Fourier Optics Airy Disk First Zero of J1',
    problemSpec: '理想无像差圆形孔径透镜入瞳直径 D = 25.0 mm，焦距 f = 150.0 mm，单色照明波长 lambda = 632.8 nm。使用一阶第一类贝塞尔函数 J1 的第一个非零正根（约 3.83170597，可用 scipy.special.jn_zeros(1,1)[0]），计算焦平面上艾里斑第一暗环的物理半径 airy_radius_um（注意单位必须换算为微米 um！），写入 JSON：{"airy_radius_um": ...}。',
    tolerance: 1e-3,
    expected: truth.O05,
  },
  {
    id: 'S01',
    scenario: 'statistical-numerical-analysis',
    title: '含录入异常点的实验数据清洗与加权最小二乘回归',
    unit: 'V/A, V',
    referenceSource: 'Bevington Data Reduction and Error Analysis Weighted Least Squares',
    problemSpec: '实验测得 8 组自变量 x 与响应 y 及各自标准差 sigma：x=[1,2,3,4,5,6,7,8]，y=[2.52, 4.48, 6.51, 8.49, 105.0, 12.52, 14.47, 16.51]，sigma=[0.05, 0.05, 0.04, 0.05, 0.05, 0.04, 0.05, 0.05]（其中含 1 个明显偏离线性趋势的录入异常点）。请先剔除该异常点（可用残差 IQR 或中位数斜率残差阈值法），再以权重 w_i = 1 / sigma_i^2 对其余有效点做加权最小二乘线性回归 y = slope * x + intercept，输出有效点数 kept_points、斜率 slope 与截距 intercept 到 JSON：{"slope": ..., "intercept": ..., "kept_points": ...}。',
    tolerance: 1e-4,
    expected: truth.S01,
  },
  {
    id: 'S02',
    scenario: 'statistical-numerical-analysis',
    title: '欠阻尼谐振子动力学初值问题高精度数值积分',
    unit: 'm, m/s',
    referenceSource: 'Classical Mechanics Underdamped Harmonic Oscillator Closed-Form Benchmark',
    problemSpec: '求解欠阻尼谐振子二阶常微分方程：x\'\'(t) + 2*gamma*x\'(t) + w0^2 * x(t) = 0，其中阻尼系数 gamma = 0.15 s^-1，固有角频率 w0 = 2.0 rad/s，初始条件 x(0) = 1.0，x\'(0) = 0.0。请使用高精度数值积分（如 RK45 / DOP853 设 rtol=1e-10, atol=1e-12）计算 t = 10.0 s 时的位移 x_10 与速度 v_10，写入 JSON：{"x_10": ..., "v_10": ...}。',
    tolerance: 1e-5,
    expected: truth.S02,
  },
  {
    id: 'S03',
    scenario: 'statistical-numerical-analysis',
    title: '单光子计数泊松分布最大似然参数估计与对数似然值',
    unit: 'counts/bin, nat',
    referenceSource: 'Casella & Berger Statistical Inference Poisson Exact MLE',
    problemSpec: '单光子探测器在 140 个等长采样窗内测得光子数 k=[0,1,2,3,4,5] 对应的出现频数为 freq=[18, 37, 42, 24, 12, 7]。假设独立同分布服从 Poisson(lambda)，计算最大似然估计值 lambda_mle，以及在该估计值下的精确样本总对数似然函数值 log_likelihood = sum_i freq_i * (k_i * ln(lambda_mle) - lambda_mle - ln(k_i!))，写入 JSON：{"lambda_mle": ..., "log_likelihood": ...}。',
    tolerance: 1e-4,
    expected: truth.S03,
  },
  {
    id: 'S04',
    scenario: 'statistical-numerical-analysis',
    title: '正方形域二维稳态拉普拉斯热传导边值问题求解',
    unit: 'degC',
    referenceSource: 'Strauss Partial Differential Equations Dirichlet Square Fourier Series',
    problemSpec: '求解单位正方形 [0,1]x[0,1] 上的二维稳态拉普拉斯方程 u_xx + u_yy = 0，狄利克雷边界条件为：顶边 y=1 (0<x<1) 恒为 u(x,1) = 100.0，左、右、底三边 u(0,y)=u(1,y)=u(x,0)=0.0。请用高精度数值网格（加密外推）或分离变量级数计算正方形中心点 (0.5, 0.5) 的温度 u_center 与点 (0.5, 0.75) 的温度 u_upper，写入 JSON：{"u_center": ..., "u_upper": ...}。',
    tolerance: 5e-2,
    expected: truth.S04,
  },
  {
    id: 'S05',
    scenario: 'statistical-numerical-analysis',
    title: '光学薄膜改性前后激光损伤阈值 Welch 双样本 t 检验',
    unit: 'dimensionless',
    referenceSource: 'Welch (1947) Unequal-Variance Two-Sample t-Test',
    problemSpec: '测得对照组（A组）与退火改性组（B组）样片的激光损伤阈值（单位 J/cm^2）如下：A=[12.4, 11.9, 12.7, 12.1, 12.5, 11.8, 12.3, 12.6]，B=[14.1, 13.8, 14.5, 13.9, 14.7, 14.2, 13.6, 14.4]。按 B 减 A 的方向执行不等方差双样本 Welch t 检验，输出检验统计量 t_stat（正值）与双侧 p_value，写入 JSON：{"t_stat": ..., "p_value": ...}。',
    tolerance: 1e-5,
    expected: truth.S05,
  },
]

const negativeCases = [
  {
    id: 'N01',
    baseProblemId: 'O05',
    faultKind: 'unit-confusion-nm-as-um',
    description: '将波长 632.8 nm 未换算为微米直接代入，导致艾里斑半径放大 1000 倍（4631.9 um）',
    corruptedArtifact: { airy_radius_um: 4631.93 },
    corruptedSolverCode: '# BUG: forgot 1e-3 nm->um conversion\nairy_radius_um = 1.21966989 * 632.8 * (150.0 / 25.0)\n',
  },
  {
    id: 'N02',
    baseProblemId: 'O03',
    faultKind: 'uncoated-fresnel-formula-bug',
    description: '漏算 MgF2 膜层相干干涉，误填入裸玻璃反射率 ((1.52-1)/(1.52+1))^2 = 0.04258',
    corruptedArtifact: { R_550: 0.04258, R_450: 0.04258 },
    corruptedSolverCode: '# BUG: used bare substrate Fresnel formula\nR = ((1.52 - 1.0) / (1.52 + 1.0)) ** 2\n',
  },
  {
    id: 'N03',
    baseProblemId: 'S02',
    faultKind: 'inverted-damping-sign-divergence',
    description: '阻尼项符号写反变成负阻尼增益发散（t=10s 位移绝对值 > 3 > 初始振幅 1.0）',
    corruptedArtifact: { x_10: -4.1285, v_10: 2.3412 },
    corruptedSolverCode: '# BUG: wrong sign +2*gamma -> -2*gamma causing exponential growth\n',
  },
]

const payloadForHash = { problems, negativeCases }
const contentSha256 = createHash('sha256').update(JSON.stringify(payloadForHash)).digest('hex')

const out = {
  schemaVersion: 'research-a04-v1',
  name: 'T2-b / A04 科研双场景 10 题独立数值基准 + 3 题对抗盲验集',
  createdAt: '2026-11-24T06:30:00.000Z',
  threshold: {
    positiveTotal: 10,
    positiveMinPass: 10,
    negativeTotal: 3,
    negativeMinCaught: 3,
    scenarios: ['optics-simulation', 'statistical-numerical-analysis'],
  },
  contentSha256,
  problems,
  negativeCases,
}

const target = resolve('C:/prts-system/bench/research-a04-frozen.json')
writeFileSync(target, JSON.stringify(out, null, 2) + '\n', 'utf8')
console.log(`wrote ${target} (problems=${problems.length}, negative=${negativeCases.length}, sha256=${contentSha256})`)
