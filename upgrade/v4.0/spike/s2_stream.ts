/**
 * S2 嵌套流式判据：graph.streamEvents(..., {version:'v2'}) 过滤出 agent 节点的
 * on_chat_model_stream，块流式渲染不乱序、不重复。
 * 同时验证计划原文的过滤条件 metadata.langgraph_node === 'agent' 是否成立。
 */

import { deepStrictEqual } from 'node:assert/strict'
import { createInvestAgent } from '../../../src/agent/runtime/agent'
import { resetToolRuntime } from '../../../src/agent/tools'
import {
  startReplayServer,
  useReplayEnv,
  type ReplayStep
} from '../../../test/helpers/replay_llm'
import { chunkText, isAgentNodeEvent } from './spike_harness'
import { buildRealAgentGraph } from './spike_graph'
import { createChecker } from './spike_check'

const QUESTION = '测试问题'
const STEPS: ReplayStep[] = [
  {
    toolCalls: [
      { id: 'call_1', name: 'load_skill', args: { name: 'stock-analytics' } }
    ]
  },
  { text: '这是回放模型生成的最终回答，用于验证嵌套流式过滤。' }
]

function equal(a: unknown, b: unknown): boolean {
  try {
    deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}

export async function runS2(): Promise<boolean> {
  const c = createChecker('S2')

  // 基线：现版本直跑，收集全部 on_chat_model_stream 分片
  const baselineServer = startReplayServer(STEPS)
  useReplayEnv(baselineServer.baseURL)
  resetToolRuntime()
  const agent = createInvestAgent('')
  const baselineChunks: string[] = []
  try {
    const stream = await agent.streamEvents(
      { messages: [{ role: 'user', content: QUESTION }] },
      { version: 'v2' }
    )
    for await (const ev of stream) {
      if (ev.event === 'on_chat_model_stream') {
        baselineChunks.push(
          chunkText((ev.data?.chunk ?? ev.data?.output) as unknown)
        )
      }
    }
  } finally {
    baselineServer.stop()
  }

  // 图包裹：分别按字面判据与 checkpoint_ns 前缀过滤
  const graphServer = startReplayServer(STEPS)
  useReplayEnv(graphServer.baseURL)
  const graph = buildRealAgentGraph()
  const allChunks: string[] = []
  const literalFilterChunks: string[] = []
  const nsFilterChunks: string[] = []
  let sampleMeta: Record<string, unknown> | undefined
  let outerAgentMeta: Record<string, unknown> | undefined
  try {
    const stream = await graph.streamEvents(
      { question: QUESTION },
      { version: 'v2' }
    )
    for await (const ev of stream) {
      const metadata = ev.metadata as Record<string, unknown> | undefined
      if (ev.event === 'on_chain_start' && ev.name === 'agent') {
        outerAgentMeta = metadata
      }
      if (ev.event !== 'on_chat_model_stream') continue
      const text = chunkText((ev.data?.chunk ?? ev.data?.output) as unknown)
      allChunks.push(text)
      if (metadata?.langgraph_node === 'agent') {
        literalFilterChunks.push(text)
      }
      if (isAgentNodeEvent(metadata)) {
        nsFilterChunks.push(text)
        sampleMeta ??= metadata
      }
    }
  } finally {
    graphServer.stop()
  }

  console.log(
    `[S2] 嵌套事件样本 metadata：langgraph_node=${String(sampleMeta?.langgraph_node)} checkpoint_ns=${String(sampleMeta?.langgraph_checkpoint_ns)}`
  )
  console.log(
    `[S2] 外层 agent 节点 on_chain_start metadata.langgraph_node=${String(outerAgentMeta?.langgraph_node)}`
  )
  console.log(
    `[S2] 字面过滤 metadata.langgraph_node==='agent' 命中 ${literalFilterChunks.length} 个 chunk；ns 前缀过滤命中 ${nsFilterChunks.length} 个 chunk`
  )

  c.check(
    '外层 agent 节点自身 metadata.langgraph_node === agent',
    outerAgentMeta?.langgraph_node === 'agent'
  )
  c.check(
    '按 checkpoint_ns 前缀过滤的 chunk 与基线逐片一致（顺序 + 无重复）',
    equal(baselineChunks, nsFilterChunks),
    `baseline=${baselineChunks.length} filtered=${nsFilterChunks.length}`
  )
  c.check(
    '过滤后的流式文本与基线一致且非空',
    baselineChunks.join('') === nsFilterChunks.join('') &&
      nsFilterChunks.join('').length > 0,
    JSON.stringify(nsFilterChunks.join(''))
  )
  c.check(
    '图中所有 chat_model_stream 都落在 agent 节点命名空间（无旁路事件）',
    allChunks.length === nsFilterChunks.length,
    `all=${allChunks.length} agentNs=${nsFilterChunks.length}`
  )
  c.check(
    '字面判据 langgraph_node === agent 对嵌套事件不命中（判据需改为 ns 前缀）',
    literalFilterChunks.length === 0,
    `命中 ${literalFilterChunks.length}`
  )

  return c.summary()
}

if (import.meta.main) {
  const ok = await runS2()
  process.exit(ok ? 0 : 1)
}
