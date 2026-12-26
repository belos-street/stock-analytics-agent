/**
 * S3 进程 2：新进程从同一 sqlite checkpoint 恢复（Command resume），
 * 验证：从 approval 处继续、不重复已完成的工具调用、evidence 与中断前一致、
 * trace 能看出这是恢复轮、commit 落盘内容正确。
 */

import { deepStrictEqual } from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { Command } from '@langchain/langgraph'
import { BunSqliteSaver } from '../../../src/agent/runtime/graph/checkpointer'
import { WATCHLIST_DIR } from '../../../src/core/paths'
import { buildApprovalGraph } from './spike_graph'
import { createChecker } from './spike_check'
import {
  S3_BEFORE,
  S3_COUNTER,
  S3_DB,
  S3_REPORT_CONTENT,
  S3_REPORT_NAME,
  S3_THREAD
} from './s3_common'

function lineCount(file: string): number {
  if (!existsSync(file)) return 0
  return readFileSync(file, 'utf-8').split('\n').filter(Boolean).length
}

function equal(a: unknown, b: unknown): boolean {
  try {
    deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}

export async function runS3Resume(): Promise<boolean> {
  const c = createChecker('S3-resume')
  const reportFile = join(WATCHLIST_DIR, S3_REPORT_NAME)
  const before = JSON.parse(readFileSync(S3_BEFORE, 'utf-8')) as {
    evidence: unknown[]
    pendingWrites: unknown[]
    trace: Array<{ node: string; event: string }>
    interrupt: Record<string, unknown>
    next: string[]
    agentRuns: number
  }

  c.check('恢复前磁盘无报告文件', !existsSync(reportFile))
  c.check(
    '恢复前 agent 节点只执行过 1 次',
    before.agentRuns === 1,
    `agentRuns=${before.agentRuns}`
  )
  c.check(
    '恢复前 trace 停在 verify（无 approval / commit）',
    !before.trace.some((t) => t.node === 'approval' || t.node === 'commit'),
    JSON.stringify(before.trace.map((t) => `${t.node}:${t.event}`))
  )

  const checkpointer = new BunSqliteSaver(S3_DB)
  const graph = buildApprovalGraph({
    checkpointer,
    counterFile: S3_COUNTER,
    reportName: S3_REPORT_NAME,
    reportContent: S3_REPORT_CONTENT
  })
  const config = { configurable: { thread_id: S3_THREAD } }
  const finalState = (await graph.invoke(
    new Command({
      resume: { approved: true, by: 'spike', note: 'ok' }
    }),
    config
  )) as unknown as Record<string, unknown>

  const afterAgentRuns = lineCount(S3_COUNTER)
  const fileContent = existsSync(reportFile)
    ? readFileSync(reportFile, 'utf-8')
    : null
  rmSync(reportFile, { force: true })

  const approval = finalState.approvalResult as {
    required?: boolean
    approved?: boolean
    by?: string
  } | null
  const trace = (finalState.trace ?? []) as Array<{
    node: string
    event: string
    approved?: boolean
  }>
  const traceNodes = trace.map((t) => t.node)

  c.check(
    '恢复后不重复执行 agent 节点（计数仍为 1）',
    afterAgentRuns === 1,
    `before=${before.agentRuns} after=${afterAgentRuns}`
  )
  c.check(
    '恢复后 evidence 与中断前一致',
    equal(finalState.evidence, before.evidence),
    JSON.stringify(finalState.evidence)
  )
  c.check(
    '恢复后 pendingWrites 与中断前一致',
    equal(finalState.pendingWrites, before.pendingWrites)
  )
  c.check(
    '审批载荷被消费：approved=true / by=spike',
    approval?.approved === true && approval?.by === 'spike',
    JSON.stringify(approval)
  )
  c.check(
    'trace 标出恢复轮（approval:resumed）',
    trace.some(
      (t) =>
        t.node === 'approval' && t.event === 'resumed' && t.approved === true
    ),
    JSON.stringify(trace.map((t) => `${t.node}:${t.event}`))
  )
  c.check(
    'commit 在恢复轮落盘且内容正确',
    fileContent === S3_REPORT_CONTENT &&
      trace.some((t) => t.node === 'commit' && t.event === 'written'),
    `file=${fileContent?.length ?? 'null'}`
  )
  c.check(
    '恢复后 trace 节点序列 = route, agent, verify, approval, commit, finalize',
    equal(traceNodes, [
      'route',
      'agent',
      'verify',
      'approval',
      'commit',
      'finalize'
    ]),
    JSON.stringify(trace.map((t) => `${t.node}:${t.event}`))
  )

  return c.summary()
}

if (import.meta.main) {
  const ok = await runS3Resume()
  process.exit(ok ? 0 : 1)
}
