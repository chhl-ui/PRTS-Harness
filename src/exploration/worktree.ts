/**
 * Stage E2 · Git Worktree 写隔离与 Windows ACL 加固（§2.3 ① / §6）：
 *
 * 为 `isolation: 'worktree'` 的 Phase B Deep-Dive 分支提供独立工作树：
 * 1. 基于 `git rev-parse --show-toplevel` 确认仓库根，在 `<workspace>/.prts-subtask/`
 *    下通过 `git worktree add --detach` 创建隔离目录（零污染主工作区）；
 * 2. 对 worktree 预物化 `prematerializeLocalWriteGrant`（消除 `FS_STALE_VERSION`）并对
 *    worktree 的 `.git` gitfile 施加与主仓同源的 shell 只读保护（local DENY / AppContainer RX），
 *    任一 ACL 保护失败时 fail-closed 自动清理 worktree 并抛错；
 * 3. `cleanupBranchWorktree` 删除终端分支的 worktree 时先捕获 diff 快照（遵守红线 #6：
 *    负结果与变更摘要不静默丢失）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../authority/index.ts'
import {
  prematerializeLocalWriteGrant,
  protectSubpathAppContainer,
  protectSubpathLocal,
  type AclOutcome,
} from '../sandbox/workspace-acl.ts'

export interface WorktreeAclOps {
  prematerializeLocal?: typeof prematerializeLocalWriteGrant
  protectLocal?: typeof protectSubpathLocal
  protectAC?: typeof protectSubpathAppContainer
}

export interface CreateBranchWorktreeOptions {
  workspace: string
  targetDir: string
  ref?: string
  backend?: 'local' | 'appcontainer'
  containerSid?: string
  aclOps?: WorktreeAclOps
}

export interface BranchWorktreeHandle {
  repoRoot: string
  worktreePath: string
  headCommit: string
  aclOutcome: AclOutcome
  prematerialized: boolean
}

export interface WorktreeDiffSnapshot {
  changedFiles: string[]
  diffSummary: string
  truncated: boolean
}

function runGit(cwd: string, args: string[], timeoutMs = 20_000): { code: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  return {
    code: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? '',
    stderr: (res.stderr ?? '') + (res.error ? ` ${res.error.message}` : ''),
  }
}

/** 探测目录所属 git 仓库根；非 git 仓库返回 `undefined`。 */
export function detectGitRepoRoot(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined
  const r = runGit(dir, ['rev-parse', '--show-toplevel'], 10_000)
  if (r.code !== 0) return undefined
  const out = r.stdout.trim()
  return out === '' ? undefined : resolve(out)
}

function assertSubtaskTargetInsideWorkspace(workspace: string, targetDir: string): void {
  const wsReal = realpathBestEffort(workspace)
  const subtaskRoot = resolve(wsReal, '.prts-subtask')
  const targetAbs = resolve(targetDir)
  const parentReal = realpathBestEffort(dirname(targetAbs))
  if (!isWithin(targetAbs, subtaskRoot) && !isWithin(join(parentReal, resolve(targetAbs).slice(resolve(dirname(targetAbs)).length)), subtaskRoot)) {
    throw new Error(`worktree: targetDir must live under ${subtaskRoot}, got ${targetDir}`)
  }
}

/** 捕获 worktree 相对于 HEAD 的改动文件清单与 diff 摘要（清理前留存负结果）。 */
export function captureWorktreeDiff(worktreePath: string, maxChars = 65_536): WorktreeDiffSnapshot {
  if (!existsSync(worktreePath) || !existsSync(join(worktreePath, '.git'))) {
    return { changedFiles: [], diffSummary: '', truncated: false }
  }
  const st = runGit(worktreePath, ['status', '--porcelain'], 10_000)
  const changedFiles = st.code === 0
    ? st.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).trim())
    : []

  const df = runGit(worktreePath, ['diff', 'HEAD'], 15_000)
  const rawDiff = df.code === 0 ? df.stdout : ''
  const truncated = rawDiff.length > maxChars
  const diffSummary = truncated ? rawDiff.slice(0, maxChars) : rawDiff
  return { changedFiles, diffSummary, truncated }
}

/** 清理探索分支 worktree（仅允许删除 `.prts-subtask/` 下的目录），并先留存 diff 快照。 */
export function cleanupBranchWorktree(
  repoRoot: string,
  worktreePath: string,
  opts?: { workspace?: string; prune?: boolean },
): { removed: boolean; diff?: WorktreeDiffSnapshot } {
  const targetAbs = resolve(worktreePath)
  if (opts?.workspace !== undefined) {
    assertSubtaskTargetInsideWorkspace(opts.workspace, targetAbs)
  } else if (!targetAbs.replace(/\\/g, '/').toLowerCase().includes('/.prts-subtask/')) {
    throw new Error(`worktree: refusing to cleanup path outside .prts-subtask: ${worktreePath}`)
  }

  if (!existsSync(targetAbs)) {
    if (opts?.prune !== false && existsSync(repoRoot)) {
      runGit(repoRoot, ['worktree', 'prune'], 10_000)
    }
    return { removed: false }
  }

  const diff = captureWorktreeDiff(targetAbs)
  if (existsSync(repoRoot)) {
    const rm = runGit(repoRoot, ['worktree', 'remove', '--force', targetAbs], 20_000)
    if (rm.code !== 0 && existsSync(targetAbs)) {
      try { rmSync(targetAbs, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    if (opts?.prune !== false) {
      runGit(repoRoot, ['worktree', 'prune'], 10_000)
    }
  } else {
    rmSync(targetAbs, { recursive: true, force: true })
  }
  return { removed: true, diff }
}

/**
 * 为探索分支创建 detached `git worktree` 并施加与主工作区同源的 ACL 保护。
 */
export async function createBranchWorktree(opts: CreateBranchWorktreeOptions): Promise<BranchWorktreeHandle> {
  const repoRoot = detectGitRepoRoot(opts.workspace)
  if (repoRoot === undefined) {
    throw new Error(`worktree isolation requires a git repository: ${opts.workspace}`)
  }
  const targetAbs = resolve(opts.targetDir)
  assertSubtaskTargetInsideWorkspace(opts.workspace, targetAbs)
  mkdirSync(dirname(targetAbs), { recursive: true })

  if (existsSync(targetAbs)) {
    const entries = readdirSync(targetAbs)
    if (entries.length === 0) {
      rmdirSync(targetAbs)
    } else if (!existsSync(join(targetAbs, '.git'))) {
      throw new Error(`worktree: target directory already exists and is non-empty: ${targetAbs}`)
    }
  }

  const ref = opts.ref?.trim() || 'HEAD'
  if (!existsSync(join(targetAbs, '.git'))) {
    const add = runGit(repoRoot, ['worktree', 'add', '--detach', targetAbs, ref], 30_000)
    if (add.code !== 0) {
      throw new Error(`git worktree add failed (${add.code}): ${add.stderr.trim() || add.stdout.trim()}`)
    }
  }

  const headRes = runGit(targetAbs, ['rev-parse', 'HEAD'], 10_000)
  const headCommit = headRes.code === 0 ? headRes.stdout.trim() : ref
  const backend = opts.backend ?? 'local'
  const prematerialize = opts.aclOps?.prematerializeLocal ?? prematerializeLocalWriteGrant
  const protectLocal = opts.aclOps?.protectLocal ?? protectSubpathLocal
  const protectAC = opts.aclOps?.protectAC ?? protectSubpathAppContainer

  let prematerialized = false
  let aclOutcome: AclOutcome = 'skipped'

  try {
    if (backend === 'local') {
      const preRes = prematerialize(targetAbs)
      prematerialized = preRes === 'applied'
      aclOutcome = await protectLocal(targetAbs, '.git')
    } else if (opts.containerSid !== undefined && opts.containerSid !== '') {
      aclOutcome = await protectAC(targetAbs, '.git', opts.containerSid)
    }
  } catch (error) {
    try {
      cleanupBranchWorktree(repoRoot, targetAbs, { workspace: opts.workspace })
    } catch { /* ignore cleanup failure */ }
    throw error
  }

  return {
    repoRoot,
    worktreePath: targetAbs,
    headCommit,
    aclOutcome,
    prematerialized,
  }
}
