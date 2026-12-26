/**
 * S1 包裹判据：StateGraph + agent 节点包住 createInvestAgent 后，
 * 事件投影与终态（answer、trace / evidence、落盘内容）与现版本结构等价。
 * 模型走本地回放服务器（replay_llm.ts），不依赖真实 LLM 的随机性。
 */

import { deepStrictEqual } from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { WATCHLIST_DIR } from '../../../src/core/paths'
import {
  startReplayServer,
  useReplayEnv,
  type ReplayStep
} from '../../../test/helpers/replay_llm'
import { runBaseline, runGraph } from './spike_harness'
import { createChecker } from './spike_check'

const REPORT_NAME = 'spike_s1_probe.md'
const REPORT_CONTENT = '# P5 S1 探针\n\n回放模型写入的观察记录。\n'
const QUESTION = '请加载 stock-analytics 方法论，写入一条观察记录并给出结论。'
const STEPS: ReplayStep[] = [
  {
    toolCalls: [
      { id: 'call_1', name: 'load_skill', args: { name: 'stock-analytics' } }
    ]
  },
  {
    toolCalls: [
      {
        id: 'call_2',
        name: 'write_doc',
        args: { dir: 'watchlist', name: REPORT_NAME, content: REPORT_CONTENT }
      }
    ]
  },
  { text: '基于已加载的方法论与写入的记录，这是最终回答（S1 回放）。' }
]

function probePath(): string {
  return join(WATCHLIST_DIR, REPORT_NAME)
}

function readProbe(): string | null {
  const file = probePath()
  return existsSync(file) ? readFileSync(file, 'utf-8') : null
}

function equal(a: unknown, b: unknown): boolean {
  try {
    deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}

function stripMs(lines: string[]): string[] {
  return lines.map((l) => l.replace(/\s\d+ms\s/, ' '))
}

export async function runS1(): Promise<boolean> {
  const c = createChecker('S1')
  rmSync(probePath(), { force: true })

  // 现版本直跑
  const baselineServer = startReplayServer(STEPS)
  useReplayEnv(baselineServer.baseURL)
  const baseline = await runBaseline(QUESTION, { allowWrite: true })
  baselineServer.stop()
  const baselineFile = readProbe()
  rmSync(probePath(), { force: true })

  // 图包裹
  const graphServer = startReplayServer(STEPS)
  useReplayEnv(graphServer.baseURL)
  const graph = await runGraph(QUESTION, { allowWrite: true })
  graphServer.stop()
  const graphFile = readProbe()
  rmSync(probePath(), { force: true })

  c.check(
    '工具调用序列一致',
    equal(baseline.toolCalls, graph.toolCalls),
    `baseline=${JSON.stringify(baseline.toolCalls)} graph=${JSON.stringify(graph.toolCalls)}`
  )
  c.check(
    '流式分片与文本一致',
    equal(baseline.chunkContents, graph.chunkContents) &&
      baseline.streamedText === graph.streamedText,
    `chunks ${baseline.chunkContents.length} vs ${graph.chunkContents.length}`
  )
  c.check(
    '终态 answer 一致',
    baseline.answer === graph.answer && baseline.answer.length > 0,
    JSON.stringify(graph.answer)
  )
  c.check(
    'trace 投影一致（name/input/bytes/status）',
    equal(baseline.calls, graph.calls),
    `calls=${JSON.stringify(graph.calls)}`
  )
  c.check(
    'stderr 诊断行结构一致（忽略耗时）',
    equal(stripMs(baseline.diagnostics), stripMs(graph.diagnostics)),
    JSON.stringify(graph.diagnostics)
  )
  c.check(
    '落盘内容一致且等于写入内容',
    baselineFile === REPORT_CONTENT && graphFile === REPORT_CONTENT,
    `baseline=${baselineFile?.length} graph=${graphFile?.length}`
  )

  const evidence = (graph.state?.evidence ?? []) as Array<{
    tool: string
    args: Record<string, unknown>
    bytes?: number
    errorCode?: string
    cached?: boolean
  }>
  const projectedEvidence = evidence.map((e) => ({
    name: e.tool,
    input: e.args,
    ...(e.bytes !== undefined ? { bytes: e.bytes } : {}),
    ...(e.errorCode ? { errorCode: e.errorCode } : {}),
    ...(e.cached ? { cached: true } : {})
  }))
  c.check(
    'State.evidence 与现版本 calls 结构等价',
    equal(baseline.calls, projectedEvidence),
    JSON.stringify(projectedEvidence)
  )

  const traceNodes = (
    (graph.state?.trace ?? []) as Array<{ node: string }>
  ).map((t) => t.node)
  c.check(
    '图节点序列 route → agent → verify → finalize',
    equal(traceNodes, ['route', 'agent', 'verify', 'finalize']),
    JSON.stringify(traceNodes)
  )
  c.check(
    '无待写提案时不进 approval',
    graph.state?.approvalResult === null &&
      traceNodes.includes('approval') === false
  )

  return c.summary()
}

if (import.meta.main) {
  const ok = await runS1()
  process.exit(ok ? 0 : 1)
}
