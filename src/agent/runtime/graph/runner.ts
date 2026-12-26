/**
 * 图运行时执行器（P6）：streamEvents 驱动外层图，保持与 legacy runWithProgress 一致的
 * 流式渲染 / spinner / 工具诊断行；额外输出节点流转与状态摘要（只走 stderr）。
 */

import { buildInvestGraph } from './graph'
import { graphInputSchema, type InvestGraphStateValue } from './state'
import { resetToolRuntime } from '../../tools'
import {
  configureWritePolicy,
  resetWritePolicy,
  type PendingWrite
} from '../../tools/docs'
import { startGateway, stopGateway } from '../../tools/gateway'
import {
  chunkText,
  describeToolCall,
  finishToolCall,
  renderTraceDiagnostics,
  type ToolCallRecord
} from '../trace'
import { createBlockStreamer, createSpinner } from '../../../cli/render'

export interface InvestGraphRunOptions {
  runtimeContext?: string
  writeEnabled?: boolean
  allowWrite?: boolean
  confirmPrompt?: (pending: PendingWrite) => Promise<boolean>
  /** REPL 历史（最近若干轮，不含当前问题） */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  threadId?: string
  historySummary?: string
}

export interface InvestGraphRunResult {
  answer: string
  calls: ToolCallRecord[]
  state: InvestGraphStateValue
  revised: boolean
}

/**
 * 嵌套事件是否来自外层 agent 节点。
 * P5 spike 结论：嵌套 ReactAgent 的事件 metadata.langgraph_node 会被内层节点覆盖
 * （model_request / tools），需用 metadata.langgraph_checkpoint_ns 的 `agent:` 前缀过滤。
 */
export function isAgentNodeStream(
  metadata: Record<string, unknown> | undefined
): boolean {
  const ns = metadata?.langgraph_checkpoint_ns
  return typeof ns === 'string' && ns.startsWith('agent:')
}

/** 节点流转 + 状态摘要（只走 stderr；§5.3 finalize） */
export function renderGraphSummary(state: InvestGraphStateValue): string {
  const nodes = state.trace.map((t) => t.node).join(' → ')
  const checks =
    state.complianceIssues.length > 0 || state.structureIssues.length > 0
      ? '未通过'
      : '通过'
  const lines = [
    `[graph] 节点流转：${nodes}`,
    `[graph] 状态：steps=${state.stepsUsed}/${state.maxSteps} 耗时=${state.elapsedMs}ms 校验=${checks} 修订=${state.revisionCount > 0 ? '是' : '否'} 降级=${state.degraded ? '是' : '否'}${state.uncertainty ? ` 备注=${state.uncertainty}` : ''}`
  ]
  if (state.complianceIssues.length > 0) {
    lines.push(
      `[graph] 合规警告：${state.complianceIssues.join('；')}，请人工复核`
    )
  }
  return lines.join('\n')
}

/** 运行一次图（单次问答 / REPL 单轮）；预算按一次图运行重置，revise 不重置（D37） */
export async function runInvestGraph(
  question: string,
  options: InvestGraphRunOptions = {}
): Promise<InvestGraphRunResult> {
  const input = graphInputSchema.parse({
    question,
    ...(options.threadId ? { threadId: options.threadId } : {}),
    ...(options.historySummary
      ? { historySummary: options.historySummary }
      : {})
  })

  resetToolRuntime()
  resetWritePolicy()
  const isTTY = process.stdout.isTTY === true
  const streamer = createBlockStreamer()
  const spinner = createSpinner('思考中…')
  let streaming = false

  // 图模式写策略：write_doc 走 defer（网关登记 pendingWrites），approval 调 confirmWrite
  configureWritePolicy({
    defer: true,
    allowWrite: options.allowWrite === true,
    confirm: async (pending) => {
      if (!options.confirmPrompt) return false
      if (isTTY && spinner.isSpinning) spinner.stop()
      return await options.confirmPrompt(pending)
    }
  })
  startGateway()

  const graph = buildInvestGraph({
    runtimeContext: options.runtimeContext,
    writeEnabled: options.writeEnabled,
    history: options.history
  })
  const calls: ToolCallRecord[] = []
  const starts = new Map<string, { index: number; at: number }>()
  let finalState: InvestGraphStateValue | undefined
  let agentStarts = 0

  try {
    const stream = await graph.streamEvents(input, { version: 'v2' })
    if (isTTY) spinner.start()

    for await (const ev of stream) {
      const metadata = ev.metadata as Record<string, unknown> | undefined

      // 外层 agent 节点开始：第二次即修订轮（已输出流不回滚，补打修订标记；§5.4）
      if (
        ev.event === 'on_chain_start' &&
        ev.name === 'agent' &&
        metadata?.langgraph_node === 'agent'
      ) {
        agentStarts += 1
        if (agentStarts > 1) {
          if (spinner.isSpinning) spinner.stop()
          if (isTTY) {
            if (streaming) {
              streamer.end()
              streaming = false
            }
            console.log('\n[合规修订]\n')
          }
        }
        continue
      }

      if (ev.event === 'on_tool_start') {
        const call: ToolCallRecord = {
          name: ev.name ?? 'tool',
          input: (ev.data?.input ?? {}) as Record<string, unknown>
        }
        calls.push(call)
        if (ev.run_id) {
          starts.set(ev.run_id, {
            index: calls.length - 1,
            at: performance.now()
          })
        }
        if (isTTY) {
          spinner.text = describeToolCall(call)
          if (!spinner.isSpinning) spinner.start()
        }
        continue
      }

      if (ev.event === 'on_tool_end' || ev.event === 'on_tool_error') {
        finishToolCall(calls, starts, ev)
        continue
      }

      if (ev.event === 'on_chat_model_stream') {
        if (!isAgentNodeStream(metadata)) continue
        const delta = chunkText(ev.data?.chunk ?? ev.data?.output)
        if (!delta || !isTTY) continue
        if (spinner.isSpinning) spinner.stop()
        streaming = true
        streamer.push(delta)
        continue
      }

      // 外层图终态：on_chain_end 的 output 含 State 全部字段
      const output = ev.data?.output as Record<string, unknown> | undefined
      if (
        output &&
        typeof output === 'object' &&
        'draftAnswer' in output &&
        'trace' in output &&
        'evidence' in output &&
        'pendingWrites' in output
      ) {
        finalState = output as unknown as InvestGraphStateValue
      }
    }
  } finally {
    if (spinner.isSpinning) spinner.stop()
    stopGateway()
    resetWritePolicy()
  }

  if (isTTY && streaming) streamer.end()
  if (!finalState) throw new Error('图运行未产出终态（未捕获到 State 输出）')

  const diagnostics = renderTraceDiagnostics(calls)
  if (diagnostics) console.error(diagnostics)
  console.error(renderGraphSummary(finalState))

  return {
    answer: finalState.draftAnswer,
    calls,
    state: finalState,
    revised: finalState.revisionCount > 0
  }
}
