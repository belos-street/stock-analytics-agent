/**
 * P5 spike：外层 StateGraph 骨架（route → agent → verify → approval / commit → finalize）。
 * 两种 agent 节点：
 * - buildRealAgentGraph：包装真实 createInvestAgent（S1 包裹等价 / S2 嵌套流式 / S4 序列化）
 * - buildApprovalGraph：确定性 agent 节点（真实 load_skill + planWrite），专测 S3 中断恢复
 * 节点集合与 State 字段按 upgrade_plan.md §5.3 / §5.5 简化，只验证图化机制，不落生产代码。
 */

import {
  Annotation,
  END,
  START,
  StateGraph,
  interrupt,
  type BaseCheckpointSaver,
  type LangGraphRunnableConfig
} from '@langchain/langgraph'
import { appendFileSync } from 'fs'
import { createInvestAgent } from '../../../src/agent/runtime/agent'
import { parseToolOutput } from '../../../src/agent/runtime/trace'
import {
  commitWrite,
  configureWritePolicy,
  planWrite,
  resetWritePolicy,
  type PendingWrite
} from '../../../src/agent/tools/docs'
import { loadSkillTool, resetToolRuntime } from '../../../src/agent/tools'
import { checkCompliance } from '../../../src/domain/compliance'

/** 证据台账条目：纯 JSON 对象（§5.5） */
export interface Evidence {
  tool: string
  args: Record<string, unknown>
  bytes?: number
  errorCode?: string
  cached?: boolean
}

/** 审批状态（§5.5） */
export interface Approval {
  required: boolean
  approved?: boolean
  by?: string
  note?: string
}

/** trace 条目：纯 JSON 对象 */
export interface TraceEntry {
  node: string
  event: string
  [key: string]: unknown
}

export const SpikeState = Annotation.Root({
  threadId: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  taskKind: Annotation<string>({ reducer: (_a, b) => b, default: () => 'qa' }),
  question: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  historySummary: Annotation<string>({
    reducer: (_a, b) => b,
    default: () => ''
  }),
  draftAnswer: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  evidence: Annotation<Evidence[]>({
    reducer: (a, b) => a.concat(b),
    default: () => []
  }),
  pendingWrites: Annotation<PendingWrite[]>({
    reducer: (a, b) => a.concat(b),
    default: () => []
  }),
  // 注意：LangGraph 节点名不能与 State 字段同名（节点叫 approval），故字段用 approvalResult
  approvalResult: Annotation<Approval | null>({
    reducer: (_a, b) => b,
    default: () => null
  }),
  trace: Annotation<TraceEntry[]>({
    reducer: (a, b) => a.concat(b),
    default: () => []
  }),
  revisionCount: Annotation<number>({
    reducer: (_a, b) => b,
    default: () => 0
  }),
  maxReplan: Annotation<number>({ reducer: (_a, b) => b, default: () => 1 }),
  stepsUsed: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  maxSteps: Annotation<number>({ reducer: (_a, b) => b, default: () => 12 }),
  elapsedMs: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  cost: Annotation<number | null>({
    reducer: (_a, b) => b,
    default: () => null
  }),
  complianceIssues: Annotation<string[]>({
    reducer: (_a, b) => b,
    default: () => []
  }),
  structureIssues: Annotation<string[]>({
    reducer: (_a, b) => b,
    default: () => []
  }),
  degraded: Annotation<boolean>({
    reducer: (_a, b) => b,
    default: () => false
  }),
  uncertainty: Annotation<string>({ reducer: (_a, b) => b, default: () => '' })
})

type SpikeStateValue = typeof SpikeState.State
type AgentNode = (
  state: SpikeStateValue,
  config: LangGraphRunnableConfig
) => Promise<Partial<SpikeStateValue>>

/** 宽松消息形状（兼容 LangChain BaseMessage） */
interface RawMessage {
  type?: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    name?: string
    args?: Record<string, unknown>
  }>
  tool_call_id?: string
  name?: string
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

/** 取最后一条有文本的 AI 消息（与 run.ts extractText 同口径） */
export function extractAnswer(messages: RawMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type === 'ai') {
      const text = contentToText(msg.content)
      if (text) return text
    }
  }
  return ''
}

/** 从消息链收集证据台账：AI tool_calls 配对 ToolMessage，复用 parseToolOutput */
export function collectEvidence(messages: RawMessage[]): Evidence[] {
  const calls = new Map<
    string,
    { tool: string; args: Record<string, unknown> }
  >()
  const evidence: Evidence[] = []
  for (const msg of messages) {
    if (msg.type === 'ai' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        if (call.id) {
          calls.set(call.id, {
            tool: call.name ?? 'unknown',
            args: call.args ?? {}
          })
        }
      }
    }
    if (msg.type === 'tool') {
      const meta = calls.get(msg.tool_call_id ?? '')
      const text = contentToText(msg.content)
      const parsed = parseToolOutput(text)
      evidence.push({
        tool: meta?.tool ?? msg.name ?? 'unknown',
        args: meta?.args ?? {},
        bytes: parsed.bytes,
        ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
        ...(parsed.cached ? { cached: true } : {})
      })
    }
  }
  return evidence
}

/** 组装外层图：route → agent → verify → revise / approval → commit → finalize */
function buildGraph(agentNode: AgentNode, checkpointer?: BaseCheckpointSaver) {
  return new StateGraph(SpikeState)
    .addNode('route', async (state) => ({
      taskKind: state.question.includes('报告') ? 'report' : 'qa',
      trace: [{ node: 'route', event: 'done' }]
    }))
    .addNode('agent', agentNode)
    .addNode('verify', async (state) => {
      const compliance = checkCompliance(state.draftAnswer)
      const complianceIssues = compliance.hit
        ? compliance.terms.map((t) => `合规: ${t}`)
        : []
      const structureIssues = state.pendingWrites.some(
        (w) => !/\.(md|html)$/i.test(w.name)
      )
        ? ['待写文件不是 md/html']
        : []
      return {
        complianceIssues,
        structureIssues,
        trace: [
          {
            node: 'verify',
            event:
              complianceIssues.length > 0 || structureIssues.length > 0
                ? 'failed'
                : 'passed'
          }
        ]
      }
    })
    .addNode('revise', async (state) => ({
      revisionCount: state.revisionCount + 1,
      trace: [
        {
          node: 'revise',
          event: 'retry',
          revisionCount: state.revisionCount + 1
        }
      ]
    }))
    .addNode('approval', async (state) => {
      if (state.pendingWrites.length === 0) {
        return { approvalResult: { required: false } }
      }
      const payload = {
        action: 'write',
        writes: state.pendingWrites.map((w) => ({
          path: w.path,
          bytes: w.bytes,
          overwrite: w.overwrite
        }))
      }
      const resume = interrupt(payload) as {
        approved?: boolean
        by?: string
        note?: string
      } | null
      return {
        approvalResult: {
          required: true,
          approved: resume?.approved === true,
          by: resume?.by,
          note: resume?.note
        },
        trace: [
          {
            node: 'approval',
            event: 'resumed',
            approved: resume?.approved === true
          }
        ]
      }
    })
    .addNode('commit', async (state) => {
      const trace: TraceEntry[] = []
      for (const pending of state.pendingWrites) {
        const result = commitWrite(pending)
        trace.push({
          node: 'commit',
          event: result.ok ? 'written' : 'failed',
          path: pending.path
        })
      }
      return { trace }
    })
    .addNode('finalize', async (state) => {
      const failed =
        state.complianceIssues.length > 0 || state.structureIssues.length > 0
      return {
        degraded: failed,
        uncertainty: failed ? '合规/结构校验未通过' : '',
        trace: [{ node: 'finalize', event: 'done' }]
      }
    })
    .addEdge(START, 'route')
    .addEdge('route', 'agent')
    .addEdge('agent', 'verify')
    .addConditionalEdges(
      'verify',
      (state) => {
        const failed =
          state.complianceIssues.length > 0 || state.structureIssues.length > 0
        if (failed) {
          return state.revisionCount < state.maxReplan ? 'revise' : 'finalize'
        }
        return state.pendingWrites.length > 0 ? 'approval' : 'finalize'
      },
      ['revise', 'approval', 'finalize']
    )
    .addEdge('revise', 'agent')
    .addConditionalEdges(
      'approval',
      (state) =>
        state.approvalResult?.approved === true ? 'commit' : 'finalize',
      ['commit', 'finalize']
    )
    .addEdge('commit', 'finalize')
    .addEdge('finalize', END)
    .compile(checkpointer ? { checkpointer } : {})
}

export interface RealAgentGraphOptions {
  /** 写策略：true 时 write_doc 直接落盘（S1 对比用；审批/延迟写由 S3 单独验证） */
  allowWrite?: boolean
}

/** S1 / S2 / S4：agent 节点包装真实 createInvestAgent（经回放模型服务器） */
export function buildRealAgentGraph(options: RealAgentGraphOptions = {}) {
  const agent = createInvestAgent('')
  return buildGraph(async (state, config) => {
    resetToolRuntime()
    resetWritePolicy()
    configureWritePolicy({ allowWrite: options.allowWrite === true })
    const started = performance.now()
    try {
      const result = await agent.invoke(
        { messages: [{ role: 'user', content: state.question }] },
        config
      )
      const messages = ((result as { messages?: RawMessage[] }).messages ??
        []) as RawMessage[]
      return {
        draftAnswer: extractAnswer(messages),
        evidence: collectEvidence(messages),
        trace: [
          {
            node: 'agent',
            event: 'done',
            ms: Math.round(performance.now() - started)
          }
        ]
      }
    } finally {
      resetWritePolicy()
    }
  })
}

export interface ApprovalGraphOptions {
  checkpointer: BaseCheckpointSaver
  /** 每次 agent 节点执行追加一行，用于验证 resume 后不重复执行 */
  counterFile: string
  reportName: string
  reportContent: string
}

/** S3：确定性 agent 节点（真实 load_skill + planWrite），专测 interrupt / resume / commit */
export function buildApprovalGraph(options: ApprovalGraphOptions) {
  return buildGraph(async (state) => {
    appendFileSync(options.counterFile, 'agent-run\n')
    resetToolRuntime()
    const skillOutput = await loadSkillTool.invoke({ name: 'stock-analytics' })
    const parsed = parseToolOutput(skillOutput)
    const planned = planWrite({
      dir: 'watchlist',
      name: options.reportName,
      content: options.reportContent
    })
    if (!planned.ok) {
      throw new Error(`planWrite 失败：${planned.code} ${planned.hint}`)
    }
    return {
      draftAnswer: '（S3 审批验证草稿）报告内容见待写提案。',
      evidence: [
        {
          tool: 'load_skill',
          args: { name: 'stock-analytics' },
          bytes: parsed.bytes
        }
      ],
      pendingWrites: [planned.pending],
      trace: [{ node: 'agent', event: 'done', question: state.question }]
    }
  }, options.checkpointer)
}
