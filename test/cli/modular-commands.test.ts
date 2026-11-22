/**
 * CLI 命令子模块单测：验证从 `src/cli/chat.ts` 拆出的三个命令模块
 * （`memory-commands.ts` / `system-commands.ts` / `skill-command.ts`）可独立调用并保持行为不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ChatDeps } from '../../src/cli/chat.ts'
import { runMemoryFind, runIntent, runSessionsPrune } from '../../src/cli/commands/memory-commands.ts'
import { runClock, runCost, runModel, runPersona, runSandbox } from '../../src/cli/commands/system-commands.ts'
import { runSkill } from '../../src/cli/commands/skill-command.ts'
import {
  describeOpenTasks, runAccept, runTaskBind, runTaskCommand, runTasks,
} from '../../src/cli/commands/task-commands.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { SkillStore } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

function baseDeps(dir: string, out: string[]): ChatDeps {
  return {
    ctx: { get: () => undefined } as unknown as Context,
    lines: (async function* () {})(),
    out: (s) => out.push(s),
    cwd: dir,
    dataRoot: dir,
  }
}

test('MC1 memory-commands：未配记忆库时明确报错；/sessions prune 非法天数被拒', async () => {
  const t = makeTmp('prts-mc1-')
  try {
    const out: string[] = []
    const deps = baseDeps(t.dir, out)
    await runMemoryFind(deps, '咖啡')
    await runIntent(deps, 'list')
    await runSessionsPrune(deps, '0')
    const joined = out.join('')
    assert.match(joined, /未配置记忆库，\/memory 不可用/)
    assert.match(joined, /未配置记忆库，\/intent 不可用/)
    assert.match(joined, /用法：\/sessions prune/)
  } finally {
    t.cleanup()
  }
})

test('MC2 system-commands：/model /persona /clock /cost /sandbox 可独立调用', async () => {
  const t = makeTmp('prts-mc2-')
  const persona = PersonaStore.open(join(t.dir, 'persona.sqlite'))
  try {
    const out: string[] = []
    const deps: ChatDeps = { ...baseDeps(t.dir, out), persona }
    await runModel(deps, '')
    await runPersona(deps, '')
    await runClock(deps, '')
    await runCost(deps)
    await runSandbox(deps, {}, {}, '')
    const joined = out.join('')
    assert.match(joined, /当前模型预设/)
    assert.match(joined, /当前人格预设/)
    assert.match(joined, /时钟未启用/)
    assert.match(joined, /费用库不可用/)
    assert.match(joined, /当前会话对象不支持 mode 事件/)

    out.length = 0
    await runPersona(baseDeps(t.dir, out), '')
    assert.match(out.join(''), /未配置人格库/)
  } finally {
    persona.close()
    t.cleanup()
  }
})

test('MC3 skill-command：空技能库下 /skill 默认列待评估候选为 0', async () => {
  const t = makeTmp('prts-mc3-')
  const skills = SkillStore.open(join(t.dir, 'skills.sqlite'))
  try {
    const out: string[] = []
    await runSkill({ ...baseDeps(t.dir, out), skills }, '')
    assert.match(out.join(''), /没有待评估的候选/)

    out.length = 0
    await runSkill(baseDeps(t.dir, out), '')
    assert.match(out.join(''), /未配置技能库/)
  } finally {
    skills.close()
    t.cleanup()
  }
})

test('MC4 task-commands：/task /tasks /task-bind /accept 可独立调用', async () => {
  const t = makeTmp('prts-mc4-')
  const ledger = Ledger.open(join(t.dir, 'core.sqlite'))
  try {
    const out: string[] = []
    const deps: ChatDeps = { ...baseDeps(t.dir, out), ledger }
    await runTaskCommand(deps, 's-1', '测试任务模块拆分')
    assert.match(out.join(''), /已开任务.*active，已绑定本会话/)
    assert.match(describeOpenTasks(ledger), /测试任务模块拆分/)

    out.length = 0
    await runTasks(deps, '')
    assert.match(out.join(''), /未结任务 1 个/)

    const task = ledger.taskForSession('s-1')!
    out.length = 0
    await runTaskBind(deps, task.id, 's-2')
    assert.match(out.join(''), /已把.*接回本会话/)

    ledger.claimDone({ kind: 'model', sessionId: 's-2' }, { id: task.id, revision: ledger.get(task.id).revision })
    out.length = 0
    await runAccept(deps, '', 's-2')
    assert.match(out.join(''), /已验收.*（done）/)
  } finally {
    ledger.close()
    t.cleanup()
  }
})
