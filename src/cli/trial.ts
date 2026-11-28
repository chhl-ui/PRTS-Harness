/** T0-a 试用核销 CLI：报表构造在 `src/runtime/trial-report.ts`，此处只留格式化与命令入口。 */
import { buildTrialReport } from '../runtime/trial-report.ts'
import type { TrialReport } from '../runtime/trial-report.ts'
export { buildTrialReport } from '../runtime/trial-report.ts'
export type {
  BuildTrialReportOptions, TrialCostBucket, TrialMentionSample, TrialReport,
} from '../runtime/trial-report.ts'

export function formatTrialReport(r: TrialReport): string {
  const lines: string[] = [
    `PRTS T0-a 试用核销只读报告（${r.generatedAt}）`,
    `数据根: ${r.dataRoot} | 当前模型预设: ${r.activeProfile ?? '未设置(默认)'}`
      + (r.sinceMs === null ? '' : ` | 费用起算: ${new Date(r.sinceMs).toISOString()}`),
    '',
    `[V1-13 跨日试用] 活跃日历天: ${r.gates.v1_13_crossDaysProgress}`
      + (r.tasks.activityDates.length > 0 ? ` (${r.tasks.activityDates[0]} .. ${r.tasks.activityDates[r.tasks.activityDates.length - 1]})` : ''),
    `[任务账本] 总计 ${r.tasks.total} (${Object.entries(r.tasks.byPhase).map(([k, v]) => `${k}:${v}`).join(', ') || '无'})`,
    `[记忆与知识库] turns=${r.memory.turns} | 在役事实=${r.memory.activeFacts} (推论卡=${r.memory.inferredCards}) | KB=${r.kb.exists ? `${r.kb.docs} 篇 / ${r.kb.chunks} 块` : '未建库'}`,
    `[T3-a 解冻门槛] verifier 经验事实: ${r.gates.t3a_verifierFactsProgress} | 驳回后修复轨迹: ${r.gates.t3a_rejectFixProgress}`,
    `[V1-16 费用分账] model=${r.cost.model.entries} 笔 (${r.cost.model.inputTokens} in / ${r.cost.model.outputTokens} out / $${r.cost.model.usd.toFixed(6)})`
      + ` | consolidation=${r.cost.consolidation.entries} 笔 ($${r.cost.consolidation.usd.toFixed(6)})`
      + ` | 合计=$${r.cost.totalUsd.toFixed(6)}`
      + (r.cost.priceWarning ? ' [提示: 存在本地零计费或未配单价调用]' : ''),
    `[V1-07 主动回忆] 留痕=${r.proactive.totalMentions} 条`
      + (r.proactive.recentMentions.length > 0
        ? `（最近一条: ${r.proactive.recentMentions[0]!.mentionedAtIso} ${r.proactive.recentMentions[0]!.kind}:${r.proactive.recentMentions[0]!.memoryId}）`
        : ''),
    `[V1-12 审计信号] stop.*=${r.audit.stopEvents} | tool.denied=${r.audit.toolDeniedEvents}`,
  ]
  return lines.join('\n')
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

export function trialCommand(args: string[]): number {
  const sub = args[0]
  if (sub !== 'report') {
    console.error('usage: prts trial report [--data-root <dir>] [--since <iso|ms>] [--json]')
    return 2
  }
  const dataRoot = arg(args.slice(1), '--data-root') ?? process.env.PRTS_DATA_ROOT ?? 'C:\\prts-data'
  const rawSince = arg(args.slice(1), '--since') ?? process.env.PRTS_COST_SINCE
  let sinceMs: number | undefined
  if (rawSince !== undefined && rawSince.trim() !== '') {
    const t = rawSince.trim()
    const parsed = /^\d+$/.test(t) ? Number(t) : Date.parse(t)
    if (Number.isFinite(parsed) && parsed > 0) sinceMs = parsed
  }
  const report = buildTrialReport(dataRoot, sinceMs === undefined ? {} : { sinceMs })
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatTrialReport(report))
  }
  return 0
}
