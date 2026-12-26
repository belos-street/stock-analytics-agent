/**
 * S3 进程 1：invoke 到 approval 节点 interrupt()，进程退出。
 * 把中断前状态（evidence / pendingWrites / trace / 中断载荷）落到 before.json，
 * 供进程 2 恢复后对比；checkpointer 用官方 SqliteSaver（经 bun:sqlite shim）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { BunSqliteSaver } from '../../../src/agent/runtime/graph/checkpointer'
import { WATCHLIST_DIR } from '../../../src/core/paths'
import { buildApprovalGraph } from './spike_graph'
import { createChecker } from './spike_check'
import {
  S3_BEFORE,
  S3_COUNTER,
  S3_DB,
  S3_DIR,
  S3_QUESTION,
  S3_REPORT_CONTENT,
  S3_REPORT_NAME,
  S3_THREAD
} from './s3_common'

function lineCount(file: string): number {
  if (!existsSync(file)) return 0
  return readFileSync(file, 'utf-8').split('\n').filter(Boolean).length
}

export async function runS3Interrupt(): Promise<boolean> {
  const c = createChecker('S3-interrupt')
  rmSync(S3_DB, { force: true })
  rmSync(`${S3_DB}-wal`, { force: true })
  rmSync(`${S3_DB}-shm`, { force: true })
  rmSync(S3_COUNTER, { force: true })
  rmSync(S3_BEFORE, { force: true })
  const reportFile = join(WATCHLIST_DIR, S3_REPORT_NAME)
  rmSync(reportFile, { force: true })
  mkdirSync(S3_DIR, { recursive: true })

  // P7 起用生产 saver（bun:sqlite 极简 BaseCheckpointSaver，D38 修订 D35）替代官方 sqlite saver
  const checkpointer = new BunSqliteSaver(S3_DB)
  const graph = buildApprovalGraph({
    checkpointer,
    counterFile: S3_COUNTER,
    reportName: S3_REPORT_NAME,
    reportContent: S3_REPORT_CONTENT
  })
  const config = { configurable: { thread_id: S3_THREAD } }
  const result = (await graph.invoke(
    { question: S3_QUESTION },
    config
  )) as unknown as Record<string, unknown>
  const snapshot = await graph.getState(config)
  const values = snapshot.values as unknown as Record<string, unknown>
  const interrupts = snapshot.tasks.flatMap((t) => t.interrupts ?? [])
  const interruptValue = interrupts[0]?.value as
    | Record<string, unknown>
    | undefined
  const agentRuns = lineCount(S3_COUNTER)

  writeFileSync(
    S3_BEFORE,
    JSON.stringify(
      {
        evidence: values.evidence,
        pendingWrites: values.pendingWrites,
        trace: values.trace,
        interrupt: interruptValue,
        next: snapshot.next,
        agentRuns
      },
      null,
      2
    )
  )

  // 用变量下标访问，避开 no-underscore-dangle 对 __interrupt__ 字段名的告警
  const interruptMarker = result['__interrupt__']
  c.check(
    'invoke 返回中断（__interrupt__ 存在）',
    Array.isArray(interruptMarker),
    JSON.stringify(interruptMarker ?? null)
  )
  c.check(
    'getState.next 停在 approval',
    snapshot.next.includes('approval'),
    JSON.stringify(snapshot.next)
  )
  c.check(
    '中断载荷带 action=write / writes 列表',
    interruptValue?.action === 'write' && Array.isArray(interruptValue?.writes),
    JSON.stringify(interruptValue)
  )
  c.check('中断前磁盘未落盘', !existsSync(reportFile))
  c.check(
    'agent 节点执行 1 次且 evidence 1 条',
    agentRuns === 1 && (values.evidence as unknown[]).length === 1,
    `agentRuns=${agentRuns}`
  )
  c.check(
    'pendingWrites 含完整内容（供恢复后 commit）',
    (values.pendingWrites as Array<{ content?: string }>)[0]?.content ===
      S3_REPORT_CONTENT
  )
  return c.summary()
}

if (import.meta.main) {
  const ok = await runS3Interrupt()
  process.exit(ok ? 0 : 1)
}
