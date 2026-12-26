/**
 * P5 spike 夹具：现版本直跑（baseline）与图包裹（graph）的流式投影采集。
 * baseline 复刻 run.ts runWithProgress 的收集逻辑（事件 → calls / answer / 诊断行），
 * graph 用同一套投影口径从 graph.streamEvents 收集，便于 S1 做结构等价对比。
 */

import { createInvestAgent } from '../../../src/agent/runtime/agent'
import {
  parseToolOutput,
  renderTraceDiagnostics,
  type ToolCallRecord
} from '../../../src/agent/runtime/trace'
import {
  configureWritePolicy,
  resetWritePolicy
} from '../../../src/agent/tools/docs'
import { resetToolRuntime } from '../../../src/agent/tools'
import { buildRealAgentGraph, extractAnswer } from './spike_graph'

export interface ProjectedCall {
  name: string
  input: Record<string, unknown>
  bytes?: number
  errorCode?: string
  cached?: boolean
}

export interface Projection {
  answer: string
  toolCalls: Array<{ name: string; input: Record<string, unknown> }>
  chunkContents: string[]
  streamedText: string
  calls: ProjectedCall[]
  diagnostics: string[]
  state?: Record<string, unknown>
}

interface RawMessage {
  type?: string
  content?: unknown
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (typeof part === 'string') return part
        const text = (part as { text?: unknown })?.text
        return typeof text === 'string' ? text : ''
      })
      .join('')
  }
  return ''
}

/** 事件里的 chunk 文本（与 run.ts 同口径） */
export function chunkText(chunk: unknown): string {
  const content = (chunk as { content?: unknown } | undefined)?.content
  return contentToText(content)
}

/** 把 calls 投影为可比较字段（去掉耗时 ms：耗时天然不同，不参与等价断言） */
function projectCalls(calls: ToolCallRecord[]): ProjectedCall[] {
  return calls.map((c) => ({
    name: c.name,
    input: c.input,
    ...(c.bytes !== undefined ? { bytes: c.bytes } : {}),
    ...(c.errorCode ? { errorCode: c.errorCode } : {}),
    ...(c.cached ? { cached: true } : {})
  }))
}

/** 现版本直跑：createInvestAgent + streamEvents，复刻 runWithProgress 的收集逻辑 */
export async function runBaseline(
  question: string,
  options: { allowWrite?: boolean } = {}
): Promise<Projection> {
  resetToolRuntime()
  resetWritePolicy()
  configureWritePolicy({ allowWrite: options.allowWrite === true })
  const agent = createInvestAgent('')
  const calls: ToolCallRecord[] = []
  const starts = new Map<string, number>()
  const chunkContents: string[] = []
  let answer = ''
  try {
    const stream = await agent.streamEvents(
      { messages: [{ role: 'user', content: question }] },
      { version: 'v2' }
    )
    for await (const ev of stream) {
      if (ev.event === 'on_tool_start') {
        calls.push({
          name: ev.name ?? 'tool',
          input: (ev.data?.input ?? {}) as Record<string, unknown>
        })
        if (ev.run_id) starts.set(ev.run_id, performance.now())
        continue
      }
      if (ev.event === 'on_tool_end' || ev.event === 'on_tool_error') {
        const startAt = ev.run_id ? starts.get(ev.run_id) : undefined
        const call =
          calls.findLast((c) => c.name === ev.name && c.ms === undefined) ??
          calls[calls.length - 1]
        if (call) {
          if (startAt !== undefined) {
            call.ms = Math.round(performance.now() - startAt)
          }
          if (ev.event === 'on_tool_error') call.errorCode = 'TOOL_ERROR'
          else Object.assign(call, parseToolOutput(ev.data?.output))
        }
        continue
      }
      if (ev.event === 'on_chat_model_stream') {
        chunkContents.push(
          chunkText((ev.data?.chunk ?? ev.data?.output) as unknown)
        )
        continue
      }
      const output = ev.data?.output as { messages?: RawMessage[] } | undefined
      if (output?.messages && Array.isArray(output.messages)) {
        const text = extractAnswer(output.messages)
        if (text) answer = text
      }
    }
  } finally {
    resetWritePolicy()
  }
  return {
    answer,
    toolCalls: calls.map((c) => ({ name: c.name, input: c.input })),
    chunkContents,
    streamedText: chunkContents.join(''),
    calls: projectCalls(calls),
    diagnostics: renderTraceDiagnostics(calls).split('\n').filter(Boolean)
  }
}

/** 事件是否来自外层 agent 节点（嵌套图的事件 metadata 会被内层节点覆盖，见 S2 结论） */
export function isAgentNodeEvent(
  metadata: Record<string, unknown> | undefined
): boolean {
  const ns = metadata?.langgraph_checkpoint_ns
  return typeof ns === 'string' && ns.startsWith('agent:')
}

/** 图包裹：StateGraph(route → agent → verify → finalize) + streamEvents 投影 */
export async function runGraph(
  question: string,
  options: { allowWrite?: boolean } = {}
): Promise<Projection> {
  const graph = buildRealAgentGraph({ allowWrite: options.allowWrite === true })
  const calls: ToolCallRecord[] = []
  const starts = new Map<string, number>()
  const chunkContents: string[] = []
  let state: Record<string, unknown> | undefined

  const stream = await graph.streamEvents({ question }, { version: 'v2' })
  for await (const ev of stream) {
    const metadata = ev.metadata as Record<string, unknown> | undefined
    if (ev.event === 'on_tool_start') {
      calls.push({
        name: ev.name ?? 'tool',
        input: (ev.data?.input ?? {}) as Record<string, unknown>
      })
      if (ev.run_id) starts.set(ev.run_id, performance.now())
      continue
    }
    if (ev.event === 'on_tool_end' || ev.event === 'on_tool_error') {
      const startAt = ev.run_id ? starts.get(ev.run_id) : undefined
      const call =
        calls.findLast((c) => c.name === ev.name && c.ms === undefined) ??
        calls[calls.length - 1]
      if (call) {
        if (startAt !== undefined) {
          call.ms = Math.round(performance.now() - startAt)
        }
        if (ev.event === 'on_tool_error') call.errorCode = 'TOOL_ERROR'
        else Object.assign(call, parseToolOutput(ev.data?.output))
      }
      continue
    }
    if (ev.event === 'on_chat_model_stream') {
      if (!isAgentNodeEvent(metadata)) continue
      chunkContents.push(
        chunkText((ev.data?.chunk ?? ev.data?.output) as unknown)
      )
      continue
    }
    const output = ev.data?.output as Record<string, unknown> | undefined
    if (
      output &&
      typeof output === 'object' &&
      'draftAnswer' in output &&
      'evidence' in output &&
      'trace' in output
    ) {
      state = output
    }
  }

  return {
    answer: typeof state?.draftAnswer === 'string' ? state.draftAnswer : '',
    toolCalls: calls.map((c) => ({ name: c.name, input: c.input })),
    chunkContents,
    streamedText: chunkContents.join(''),
    calls: projectCalls(calls),
    diagnostics: renderTraceDiagnostics(calls).split('\n').filter(Boolean),
    state
  }
}
