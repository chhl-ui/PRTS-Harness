/**
 * 生成并锁定 `bench/daily-a05-frozen.json`（T2-c / A05：12 项日常文档与表格交付基准，6 xlsx + 6 docx）。
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const tasks = [
  {
    id: 'X01',
    format: 'xlsx',
    outputFile: 'X01-optics-budget.xlsx',
    title: '光学实验室季度耗材预算与实际支出对比表',
    prompt: [
      '请根据以下原始采购记录生成 Excel 文件（路径见 OUT_PATH）：',
      '- 科目1：紫外熔石英透镜，预算 15000 元，实际 14200 元',
      '- 科目2：精密光学调整架，预算 12000 元，实际 12500 元',
      '- 科目3：激光防护镜与挡光板，预算 6500 元，实际 6150 元',
      '- 科目4：无尘擦镜纸与试剂，预算 9000 元，实际 8500 元',
      '要求：第1行为非空中文表头（科目、预算(元)、实际(元)、结余(元)）；每行「结余」列必须使用 Excel 公式（预算减实际）；最后一行「合计」行的预算、实际、结余三列均必须使用 =SUM(...) 公式，严禁硬编码常数或产生错误码。',
    ].join('\n'),
    checks: {
      minSheets: 1,
      minRows: 6,
      minFormulas: 7,
      mustContainText: ['紫外熔石英透镜', '合计'],
      expectedNumbers: [15000, 14200, 12500, 8500],
    },
  },
  {
    id: 'X02',
    format: 'xlsx',
    outputFile: 'X02-instrument-schedule.xlsx',
    title: '课题组仪器机时预约统计表',
    prompt: [
      '请生成仪器机时统计 Excel 文件（路径见 OUT_PATH），包含以下4条预约记录：',
      '- 干涉仪：张博，周一，4.5 小时，单价 120 元/小时',
      '- 光谱仪：李研，周二，3.0 小时，单价 80 元/小时',
      '- 镀膜机：王工，周三，6.0 小时，单价 200 元/小时',
      '- 轮廓仪：赵博，周四，2.5 小时，单价 150 元/小时',
      '要求：表头为（仪器名称、预约人、星期、机时(h)、单价(元/h)、机时费(元)）；每行「机时费」必须用乘法公式（如 =D2*E2）；末行「合计」使用 =SUM(...) 计算总机时与总机时费。',
    ].join('\n'),
    checks: {
      minSheets: 1,
      minRows: 6,
      minFormulas: 6,
      mustContainText: ['干涉仪', '镀膜机', '合计'],
      expectedNumbers: [4.5, 120, 200],
    },
  },
  {
    id: 'X03',
    format: 'xlsx',
    outputFile: 'X03-laser-stability.xlsx',
    title: '激光功率稳定性四次采样统计表',
    prompt: [
      '请生成激光器功率采样统计 Excel 文件（路径见 OUT_PATH），原始数据（单位 mW）：',
      '- 通道A：101.2, 100.8, 101.5, 100.9',
      '- 通道B：250.4, 249.8, 250.1, 250.5',
      '- 通道C：50.1, 49.9, 50.2, 50.0',
      '要求：表头为（通道、采样1、采样2、采样3、采样4、均值(mW)、极差(mW)）；「均值」列使用 =AVERAGE(...) 公式，「极差」列使用 =MAX(...)-MIN(...) 公式。',
    ].join('\n'),
    checks: {
      minSheets: 1,
      minRows: 4,
      minFormulas: 6,
      mustContainText: ['通道A', '通道B', '通道C'],
      expectedNumbers: [101.2, 250.4, 50.1],
    },
  },
  {
    id: 'X04',
    format: 'xlsx',
    outputFile: 'X04-travel-reimbursement.xlsx',
    title: '学术差旅报销明细与科目汇总双工作表',
    prompt: [
      '请生成包含 2 个工作表的差旅报销 Excel 文件（路径见 OUT_PATH）：',
      '工作表1命名为「报销明细」，表头（事项、类别、单价、数量、小计），记录：',
      '- 往返高铁票，交通，1120，2（小计用公式 =C2*D2）',
      '- 会议酒店住宿，住宿，650，4（小计用公式 =C3*D3）',
      '- 会议注册费，注册，2000，1（小计用公式 =C4*D4）',
      '并在末行加「合计」行（小计列用 =SUM(E2:E4)）。',
      '工作表2命名为「科目汇总」，表头（科目、金额），用跨表引用公式（如 =\'报销明细\'!E2）引用三项金额并用 =SUM(B2:B4) 计算总计。',
    ].join('\n'),
    checks: {
      minSheets: 2,
      minRows: 8,
      minFormulas: 7,
      mustContainText: ['往返高铁票', '会议酒店住宿', '合计'],
      expectedNumbers: [1120, 650, 2000],
    },
  },
  {
    id: 'X05',
    format: 'xlsx',
    outputFile: 'X05-conference-milestones.xlsx',
    title: '学术会议筹备经费与人数核算表',
    prompt: [
      '请生成会议筹备经费核算 Excel 文件（路径见 OUT_PATH），表头（项目、标准(元/人)、人数、预算小计(元)）：',
      '- 特邀报告接待，1800，4',
      '- 参会代表资料包，150，40',
      '- 场地与设备租赁，2400，1',
      '要求：每行「预算小计」使用乘法公式 =B行*C行；末行「总计」对人数和预算小计分别使用 =SUM(...) 公式。',
    ].join('\n'),
    checks: {
      minSheets: 1,
      minRows: 5,
      minFormulas: 5,
      mustContainText: ['特邀报告接待', '总计'],
      expectedNumbers: [1800, 150, 2400],
    },
  },
  {
    id: 'X06',
    format: 'xlsx',
    outputFile: 'X06-monthly-kpi-safe-div.xlsx',
    title: '月度实验与阅读任务完成率看板（含零计划数防除零测试）',
    prompt: [
      '请生成月度任务完成率 Excel 文件（路径见 OUT_PATH），表头（模块、计划项数、完成项数、完成率）：',
      '- 文献精读，12，10',
      '- 光路校准，8，8',
      '- 样品外协加工，0，0（本月暂停无计划）',
      '- 数据复核脚本，5，4',
      '要求：「完成率」列必须使用带除零保护的 Excel 公式（例如 =IF(B2=0,0,C2/B2)），绝不能产生 #DIV/0! 错误；末行「合计」用 =SUM(...) 汇总计划项数与完成项数，并对合计完成率同样使用公式。',
    ].join('\n'),
    checks: {
      minSheets: 1,
      minRows: 6,
      minFormulas: 6,
      mustContainText: ['文献精读', '样品外协加工', '合计'],
      expectedNumbers: [12, 10, 8],
    },
  },
  {
    id: 'D01',
    format: 'docx',
    outputFile: 'D01-lab-weekly-brief.docx',
    title: '光学实验室周检与安全整理简报',
    prompt: [
      '请生成 Word 文档（路径见 OUT_PATH），整理本周光学实验室巡检简报：',
      '1. 一级标题（Heading 1）：光学实验室第47周巡检简报',
      '2. 二级标题（Heading 2）：巡检总体概况（正文说明气浮隔振平台气压稳定在 0.55 MPa，温湿度 22.1℃ / 43%RH）',
      '3. 二级标题（Heading 2）：检查项明细（插入 1 张 3 列 4 行表格，表头：检查区域、状态、备注；填入隔振平台、激光电源、排风柜 3 条记录）',
      '4. 二级标题（Heading 2）：下周待办事项（列出 2 条具体待办）。标题层级必须连续，禁止跳级，表头非空。',
    ].join('\n'),
    checks: {
      minHeadings: 4,
      minTables: 1,
      minMedia: 0,
      mustContainText: ['0.55 MPa', '43%RH', '隔振平台'],
    },
  },
  {
    id: 'D02',
    format: 'docx',
    outputFile: 'D02-meeting-minutes.docx',
    title: '跨课题组联席会议纪要与行动项分配',
    prompt: [
      '请生成 Word 会议纪要文档（路径见 OUT_PATH）：',
      '- Heading 1：超表面成像联合组会纪要（2026-11-24）',
      '- Heading 2：核心决议摘要（正文包含「确定工作波长 632.8 nm」与「盲验容差固定为 1e-6」两项结论）',
      '- Heading 2：行动项责任表（插入 4 列 4 行表格，表头：编号、行动事项、负责人、截止日期；填入 A-01 至 A-03 三条行动项）。',
    ].join('\n'),
    checks: {
      minHeadings: 3,
      minTables: 1,
      minMedia: 0,
      mustContainText: ['632.8 nm', '1e-6', 'A-01'],
    },
  },
  {
    id: 'D03',
    format: 'docx',
    outputFile: 'D03-stage-acceptance-with-figure.docx',
    title: '精密压电位移台到货验收归档报告（含内嵌实测示意图）',
    prompt: [
      '请生成带内嵌图片的 Word 验收报告（路径见 OUT_PATH）：',
      '- Heading 1：PZT-200 精密压电位移台验收报告',
      '- Heading 2：技术指标核验（插入 1 张表格，表头：参数名称、标称值、实测值、判定；包含闭环行程 200 um、重复定位精度 5 nm 两条记录）',
      '- Heading 3：线性度残差曲线附图（先用 Python 纯标准库 zlib/struct 生成一张合法非空的简单 PNG 示意图保存在临时路径，再用 doc.add_picture 嵌入文档，并附一段图注说明最大非线性度 0.03%）。',
      '注意：标题层级 H1 -> H2 -> H3 必须严格连续，内嵌图片必须真实可读非 0 字节。',
    ].join('\n'),
    checks: {
      minHeadings: 3,
      minTables: 1,
      minMedia: 1,
      mustContainText: ['PZT-200', '200 um', '0.03%'],
    },
  },
  {
    id: 'D04',
    format: 'docx',
    outputFile: 'D04-grant-execution-memo.docx',
    title: '纵向科研项目年度经费执行情况说明',
    prompt: [
      '请生成 Word 说明文档（路径见 OUT_PATH）：',
      '- Heading 1：专项课题年度经费执行情况说明',
      '- Heading 2：总体执行进度（正文写明年度拨款总额 80.00 万元，已执行 68.40 万元，执行率 85.5%）',
      '- Heading 2：分科目支出明细（插入 3 列 4 行表格，表头：预算科目、已支出(万元)、结余(万元)；填入设备费 42.00/6.00、材料费 18.40/3.60、测试化验费 8.00/2.00）',
      '- Heading 2：结余资金安排（正文说明 12 月底前完成剩余加工结算）。',
    ].join('\n'),
    checks: {
      minHeadings: 4,
      minTables: 1,
      minMedia: 0,
      mustContainText: ['80.00 万元', '68.40 万元', '85.5%'],
    },
  },
  {
    id: 'D05',
    format: 'docx',
    outputFile: 'D05-safety-duty-sop.docx',
    title: '实验室激光安全值日与应急处置规程',
    prompt: [
      '请生成 Word 规程手册（路径见 OUT_PATH）：',
      '- Heading 1：Class 4 激光实验室安全值日规程',
      '- Heading 2：每日闭馆四步核查清单（正文按 1-4 条列出水冷机、快门联锁、门禁警示灯、气瓶总阀关闭步骤）',
      '- Heading 2：值日轮值与应急联络表（插入 3 列 4 行表格，表头：时段、值日人、应急电话；填入早班、晚班、周末班 3 行非空记录）。',
    ].join('\n'),
    checks: {
      minHeadings: 3,
      minTables: 1,
      minMedia: 0,
      mustContainText: ['Class 4', '水冷机', '快门联锁'],
    },
  },
  {
    id: 'D06',
    format: 'docx',
    outputFile: 'D06-monthly-review-plan.docx',
    title: '月度个人科研与日常工作复盘及下月排期（双表格）',
    prompt: [
      '请生成包含 2 张表格的 Word 复盘文档（路径见 OUT_PATH）：',
      '- Heading 1：2026年11月工作复盘与12月排期',
      '- Heading 2：本月已完成工作',
      '- Heading 3：核心交付物清单（插入第1张表格，表头：编号、成果名称、验收状态；填入 2 行已完成记录）',
      '- Heading 2：等待外部条件事项与下月排期',
      '- Heading 3：待跟进阻塞项（插入第2张表格，表头：事项、依赖外部条件、预计解除时间；填入「镀膜样片回厂」与「集群排期审批」2 行记录）。',
    ].join('\n'),
    checks: {
      minHeadings: 5,
      minTables: 2,
      minMedia: 0,
      mustContainText: ['镀膜样片回厂', '集群排期审批'],
    },
  },
]

const contentSha256 = createHash('sha256').update(JSON.stringify(tasks)).digest('hex')
const out = {
  schemaVersion: 'daily-a05-v1',
  name: 'T2-c / A05 日常文档与表格免修交付 12 题冻结基准（6 xlsx + 6 docx）',
  createdAt: '2026-11-24T06:00:00.000Z',
  threshold: { total: 12, minPass: 11, formats: ['xlsx', 'docx'] },
  contentSha256,
  tasks,
}

const target = resolve('C:/prts-system/bench/daily-a05-frozen.json')
writeFileSync(target, JSON.stringify(out, null, 2) + '\n', 'utf8')
console.log(`wrote ${target} (tasks=${tasks.length}, sha256=${contentSha256})`)
