/**
 * 图运行时执行器（P6/P7）：
 * - streamEvents 驱动外层图，保持与 legacy runWithProgress 一致的流式渲染 / spinner / 工具诊断行；
 * - P7：checkpointer（默认 BunSqliteSaver 落 .agent-sessions/）+ approval interrupt 恢复循环
 *   （唯一确认原语 confirmWrite：TTY y/N 或 --allow-write）+ --resume 跨进程恢复。
 */

import { join } from 'path'
import { Command, type BaseCheckpointSaver } from '@langchain/langgraph'
import { PROJECT_ROOT } from '../../../core/paths'
import { buildInvestGraph } from './graph'
import { BunSqliteSaver } from './checkpointer'
import { graphInputSchema, type InvestGraphStateValue } from './state'
import type { ApprovalDecision, ApprovalInterruptPayload } from './nodes'
import { resetToolRuntime } from '../../tools'
import {
  configureWritePolicy,
  confirmWrite,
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

/** 默认会话库路径（.agent-sessions/ 已入 .gitignore） */
export const SESSIONS_DB = join(
  PROJECT_ROOT,
  '.agent-sessions',
  'checkpoints.sqlite'
)

/** 单次运行内最多审批中断轮数（防异常循环） */
const MAX_APPROVAL_ROUNDS = 16

/** streamEvents 事件的最小结构（避免依赖 @langchain/core 内部路径的类型导出） */
interface StreamEventLike {
  event: string
  name?: string
  run_id?: string
  metadata?: Record<string, unknown>
  data?: { input?: unknown; output?: unknown; chunk?: unknown }
}

/** streamEvents 的宽松调用签名（Command 的节点泛型较窄，运行时由 LangGraph 校验） */
type StreamEventsFn = (
  input: unknown,
  options: { version: 'v2'; configurable?: Record<string, unknown> }
) => Promise<AsyncIterable<StreamEventLike>>

export interface InvestGraphRunOptions {
  runtimeContext?: string
  writeEnabled?: boolean
  allowWrite?: boolean
  confirmPrompt?: (pending: PendingWrite) => Promise<boolean>
  /** REPL 历史（最近若干轮，不含当前问题） */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  threadId?: string
  historySummary?: string
  /** 注入 checkpointer（测试用 :memory: / 临时文件）；不传则默认落 .agent-sessions/ */
  checkpointer?: BaseCheckpointSaver
}

export interface InvestGraphRunResult {
  answer: string
  calls: ToolCallRecord[]
  state: InvestGraphStateValue
  revised: boolean
  /** TTY 下是否已有流式输出（恢复轮 agent 不重跑，可能为 false） */
  streamed: boolean
  threadId: string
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
  const resumed = state.trace.some((t) => t.resumed === true)
  const lines = [
    `[graph] 节点流转：${nodes}`,
    `[graph] 状态：steps=${state.stepsUsed}/${state.maxSteps} 耗时=${state.elapsedMs}ms 校验=${checks} 修订=${state.revisionCount > 0 ? '是' : '否'} 降级=${state.degraded ? '是' : '否'}${resumed ? ' 恢复=是' : ''}${state.uncertainty ? ` 备注=${state.uncertainty}` : ''}`
  ]
  if (state.complianceIssues.length > 0) {
    lines.push(
      `[graph] 合规警告：${state.complianceIssues.join('；')}，请人工复核`
    )
  }
  return lines.join('\n')
}

interface ConsumeState {
  finalState?: InvestGraphStateValue
  streaming: boolean
  streamedAny: boolean
  agentStarts: number
}

interface ConsumeContext {
  calls: ToolCallRecord[]
  starts: Map<string, { index: number; at: number }>
  streamer: ReturnType<typeof createBlockStreamer>
  spinner: ReturnType<typeof createSpinner>
  isTTY: boolean
  state: ConsumeState
}

/** 消费一轮 streamEvents：收集 calls / 流式输出 / 终态（修订轮补打 [合规修订] 标记） */
async function consumeStream(
  stream: AsyncIterable<StreamEventLike>,
  ctx: ConsumeContext
): Promise<void> {
  const { calls, starts, streamer, spinner, isTTY, state } = ctx
  for await (const ev of stream) {
    const metadata = ev.metadata

    // 外层 agent 节点开始：第二次即修订轮（已输出流不回滚，补打修订标记；§5.4）
    if (
      ev.event === 'on_chain_start' &&
      ev.name === 'agent' &&
      metadata?.langgraph_node === 'agent'
    ) {
      state.agentStarts += 1
      if (state.agentStarts > 1) {
        if (spinner.isSpinning) spinner.stop()
        if (isTTY) {
          if (state.streaming) {
            streamer.end()
            state.streaming = false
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
      state.streaming = true
      state.streamedAny = true
      streamer.push(delta)
      continue
    }

    // 外层图终态：on_chain_end 的 output 含 State 全部字段；
    // 中断时也会输出中断快照（trace 不含 finalize），需按 finalize 节点区分
    const output = ev.data?.output as Record<string, unknown> | undefined
    if (
      output &&
      typeof output === 'object' &&
      'draftAnswer' in output &&
      'trace' in output &&
      'evidence' in output &&
      'pendingWrites' in output
    ) {
      const trace = output.trace as Array<{ node?: string }> | undefined
      if (Array.isArray(trace) && trace.some((t) => t.node === 'finalize')) {
        state.finalState = output as unknown as InvestGraphStateValue
      }
    }
  }
}

interface DriveRoundResult {
  finalState?: InvestGraphStateValue
  nextInput?: Command
}

/** 单轮驱动：消费一段流；若停在审批中断，用 confirmWrite 产生 resume 决策 */
async function driveRound(
  graph: ReturnType<typeof buildInvestGraph>,
  streamEvents: StreamEventsFn,
  config: { configurable: { thread_id: string } },
  input: Record<string, unknown> | Command,
  ctx: ConsumeContext,
  options: InvestGraphRunOptions
): Promise<DriveRoundResult> {
  const stream = await streamEvents(input, {
    version: 'v2',
    configurable: config.configurable
  })
  if (ctx.isTTY && !ctx.spinner.isSpinning) ctx.spinner.start()
  await consumeStream(stream, ctx)
  if (ctx.state.finalState) return { finalState: ctx.state.finalState }

  // 未拿到终态：应停在 approval interrupt（P7）
  const snapshot = await graph.getState(config)
  const interrupts = snapshot.tasks.flatMap((t) => t.interrupts ?? [])
  const payload = interrupts[0]?.value as ApprovalInterruptPayload | undefined
  if (!payload) throw new Error('图运行未产出终态（未捕获到 State 输出）')
  const values = snapshot.values as unknown as InvestGraphStateValue
  const pending = values.pendingWrites.find((w) => w.path === payload.target)
  console.error(
    `[graph] 审批中断：${payload.summary}；会话 thread_id=${config.configurable.thread_id}`
  )
  // 唯一确认原语 confirmWrite：TTY y/N；--allow-write 直接放行；否则拒绝
  const approved =
    options.allowWrite === true
      ? true
      : pending
        ? await confirmWrite(pending)
        : false
  const decision: ApprovalDecision = {
    approved,
    by:
      options.allowWrite === true ? 'allow-write' : approved ? 'user' : 'denied'
  }
  return { nextInput: new Command({ resume: decision }) }
}

/** 驱动图直到终态：遇 approval interrupt 时逐条审批并 resume */
async function driveGraph(
  graph: ReturnType<typeof buildInvestGraph>,
  config: { configurable: { thread_id: string } },
  initial: Record<string, unknown> | Command,
  ctx: ConsumeContext,
  options: InvestGraphRunOptions
): Promise<InvestGraphStateValue> {
  const streamEvents = graph.streamEvents.bind(
    graph
  ) as unknown as StreamEventsFn
  let nextInput: Record<string, unknown> | Command = initial
  for (let round = 0; round < MAX_APPROVAL_ROUNDS; round++) {
    // 逐轮审批必须顺序执行：后一轮 resume 依赖前一轮的决策结果
    // eslint-disable-next-line no-await-in-loop
    const step = await driveRound(
      graph,
      streamEvents,
      config,
      nextInput,
      ctx,
      options
    )
    if (step.finalState) return step.finalState
    if (step.nextInput) nextInput = step.nextInput
  }
  throw new Error('图运行超过审批轮次上限仍未完成')
}

/** 统一收尾：打印 stderr 诊断 / 摘要并组装结果 */
function finishRun(
  finalState: InvestGraphStateValue,
  calls: ToolCallRecord[],
  streamed: boolean,
  threadId: string
): InvestGraphRunResult {
  const diagnostics = renderTraceDiagnostics(calls)
  if (diagnostics) console.error(diagnostics)
  console.error(renderGraphSummary(finalState))
  return {
    answer: finalState.draftAnswer,
    calls,
    state: finalState,
    revised: finalState.revisionCount > 0,
    streamed,
    threadId
  }
}

/** 图模式写策略：write_doc 走 defer（网关登记 pendingWrites），approval 用 confirmWrite 确认 */
function setupWritePolicy(
  options: InvestGraphRunOptions,
  spinner: ReturnType<typeof createSpinner>,
  isTTY: boolean
): void {
  const confirmPrompt = options.confirmPrompt
  configureWritePolicy({
    defer: true,
    allowWrite: options.allowWrite === true,
    // 只有注入了交互确认（TTY / 测试）才提供 confirm：
    // approval 节点据此区分「可中断确认」与「非 TTY 直接 CONFIRMATION_REQUIRED」
    ...(confirmPrompt
      ? {
          confirm: async (pending: PendingWrite) => {
            if (isTTY && spinner.isSpinning) spinner.stop()
            return await confirmPrompt(pending)
          }
        }
      : {})
  })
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
  const threadId =
    options.threadId ??
    `graph-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const ownsSaver = options.checkpointer === undefined
  const checkpointer = options.checkpointer ?? new BunSqliteSaver(SESSIONS_DB)

  resetToolRuntime()
  resetWritePolicy()
  const isTTY = process.stdout.isTTY === true
  const spinner = createSpinner('思考中…')
  const ctx: ConsumeContext = {
    calls: [],
    starts: new Map(),
    streamer: createBlockStreamer(),
    spinner,
    isTTY,
    state: { streaming: false, streamedAny: false, agentStarts: 0 }
  }
  setupWritePolicy(options, spinner, isTTY)
  startGateway()

  const graph = buildInvestGraph({
    runtimeContext: options.runtimeContext,
    writeEnabled: options.writeEnabled,
    history: options.history,
    checkpointer
  })
  const config = { configurable: { thread_id: threadId } }
  try {
    const finalState = await driveGraph(graph, config, input, ctx, options)
    if (isTTY && ctx.state.streaming) {
      ctx.streamer.end()
      ctx.state.streaming = false
    }
    return finishRun(finalState, ctx.calls, ctx.state.streamedAny, threadId)
  } finally {
    if (spinner.isSpinning) spinner.stop()
    stopGateway()
    resetWritePolicy()
    if (ownsSaver && checkpointer instanceof BunSqliteSaver)
      checkpointer.close()
  }
}

/** 从同一 sqlite checkpoint 恢复会话（--resume <threadId>）：不重复已完成的工具调用与取证 */
export async function resumeInvestGraph(
  threadId: string,
  options: InvestGraphRunOptions = {}
): Promise<InvestGraphRunResult> {
  const ownsSaver = options.checkpointer === undefined
  const checkpointer = options.checkpointer ?? new BunSqliteSaver(SESSIONS_DB)

  resetToolRuntime()
  resetWritePolicy()
  const isTTY = process.stdout.isTTY === true
  const spinner = createSpinner('思考中…')
  const ctx: ConsumeContext = {
    calls: [],
    starts: new Map(),
    streamer: createBlockStreamer(),
    spinner,
    isTTY,
    state: { streaming: false, streamedAny: false, agentStarts: 0 }
  }
  // 恢复审批时 allowWrite 也走 interrupt 路径：让 approval 消费 resume 载荷并留下 resumed trace；
  // 是否放行由 confirm 回调决定（--allow-write 直接 true，TTY 走 confirmPrompt）
  const confirmPrompt = options.confirmPrompt
  configureWritePolicy({
    defer: true,
    allowWrite: false,
    confirm: async (pending) => {
      if (isTTY && spinner.isSpinning) spinner.stop()
      if (options.allowWrite === true) return true
      return confirmPrompt ? await confirmPrompt(pending) : false
    }
  })
  startGateway()

  const graph = buildInvestGraph({
    runtimeContext: options.runtimeContext,
    writeEnabled: options.writeEnabled,
    history: options.history,
    checkpointer
  })
  const config = { configurable: { thread_id: threadId } }
  try {
    const snapshot = await graph.getState(config)
    const values = snapshot.values as unknown as Partial<InvestGraphStateValue>
    if (!values || !values.question) {
      throw new Error(`未找到可恢复的会话：${threadId}`)
    }
    const interrupts = snapshot.tasks.flatMap((t) => t.interrupts ?? [])
    let initial: Record<string, unknown> | Command
    if (interrupts.length > 0) {
      const payload = interrupts[0]?.value as
        | ApprovalInterruptPayload
        | undefined
      const pending = (values.pendingWrites ?? []).find(
        (w) => w.path === payload?.target
      )
      console.error(
        `[graph] 恢复会话 ${threadId}：审批中断 ${payload?.summary ?? ''}`
      )
      // 非 TTY 且无 --allow-write：直接 CONFIRMATION_REQUIRED，不阻塞 stdin
      if (options.allowWrite !== true && !confirmPrompt) {
        throw new Error(
          'CONFIRMATION_REQUIRED：非 TTY 恢复审批需 --allow-write'
        )
      }
      const approved =
        options.allowWrite === true
          ? true
          : pending
            ? await confirmWrite(pending)
            : false
      const decision: ApprovalDecision = {
        approved,
        by:
          options.allowWrite === true
            ? 'allow-write'
            : approved
              ? 'user'
              : 'denied'
      }
      initial = new Command({ resume: decision })
    } else if (snapshot.next.length === 0) {
      // 会话已结束：直接返回终态
      const finalState = values as InvestGraphStateValue
      return finishRun(finalState, [], false, threadId)
    } else {
      throw new Error(
        `会话 ${threadId} 不在可恢复状态（next=${JSON.stringify(snapshot.next)}）`
      )
    }

    const finalState = await driveGraph(graph, config, initial, ctx, options)
    if (isTTY && ctx.state.streaming) {
      ctx.streamer.end()
      ctx.state.streaming = false
    }
    return finishRun(finalState, ctx.calls, ctx.state.streamedAny, threadId)
  } finally {
    if (spinner.isSpinning) spinner.stop()
    stopGateway()
    resetWritePolicy()
    if (ownsSaver && checkpointer instanceof BunSqliteSaver)
      checkpointer.close()
  }
}
