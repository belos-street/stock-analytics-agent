/**
 * 图节点实现（P6 · §5.3）：route / agent / verify / revise / approval / commit / finalize。
 * - agent：包装现有 createInvestAgent，模型自主选工具；工具经网关记账，write_doc 走 defer
 * - verify：确定性校验（合规词表 + 证据台账时点 + 报告结构检查），输出 issues
 * - revise：有界修订（revisionCount < maxReplan），超限转 finalize 标 degraded
 * - approval：P7 走 interrupt() 逐条审批（TTY 由运行器用 confirmWrite 确认后 resume）；
 *   非 TTY 无 --allow-write 直接 CONFIRMATION_REQUIRED 不挂起；--allow-write 直接放行
 * - commit：唯一写入口（commitWrite）
 * - finalize：状态摘要（steps / 耗时 / 校验 / 修订 / 降级）
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { interrupt, type LangGraphRunnableConfig } from '@langchain/langgraph'
import { createInvestAgent } from '../agent'
import { checkCompliance } from '../../../domain/compliance'
import { TOOL_BUDGET } from '../../tools'
import { commitWrite, getWritePolicy, runReportCheck } from '../../tools/docs'
import { getGateway } from '../../tools/gateway'
import {
  graphStateSchema,
  type InvestGraphStateValue,
  type TaskKind,
  type TraceEntry
} from './state'

type StateUpdate = Partial<InvestGraphStateValue>

/** 任务类型路由（规则判断，确定性） */
export function classifyTask(question: string): TaskKind {
  const q = question.trim()
  if (/报告|日报|周报|月报|年报/.test(q)) return 'report'
  if (/持仓|再平衡|资产配置|仓位/.test(q)) return 'portfolio-review'
  if (/观察记录|调研|watchlist|自选/i.test(q)) return 'watchlist-research'
  return 'qa'
}

/** 回答是否含数据结论（数字 + 单位/货币），用于决定纯方法论 qa 是否需要证据 */
export function hasNumericClaim(text: string): boolean {
  return /(?:\d+(?:\.\d+)?\s*(?:%|％|倍|元|点|亿|万))|(?:[¥$]\s*\d)/.test(text)
}

export async function routeNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  const taskKind = classifyTask(state.question)
  return {
    taskKind,
    maxSteps: TOOL_BUDGET,
    maxReplan: 1,
    trace: [{ node: 'route', event: 'done', taskKind, startedAt: Date.now() }]
  }
}

interface RawMessageLike {
  type?: string
  role?: string
  content?: unknown
}

function contentText(content: unknown): string {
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
function extractAgentText(result: unknown): string {
  const messages =
    (result as { messages?: RawMessageLike[] } | undefined)?.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && (msg.type === 'ai' || msg.role === 'assistant')) {
      const text = contentText(msg.content)
      if (text) return text
    }
  }
  return ''
}

/** 修订指令：把校验问题带回给模型，要求只输出重写后的回答 */
export function revisionInstruction(state: InvestGraphStateValue): string {
  const issues = [...state.complianceIssues, ...state.structureIssues]
  return `请重写上一条回答，修正以下问题：${issues.join('；')}。要求：不得出现收益承诺、概率承诺、保本表述、精确买卖点；保留数据、来源与时点。只输出重写后的回答。`
}

export interface AgentNodeOptions {
  /** 运行时上下文（日期 / 交易日），由 run 层每轮生成 */
  runtimeContext?: string
  /** false 时省略写文件段落并过滤 write_doc（--no-write） */
  writeEnabled?: boolean
  /** REPL 历史（最近若干轮，不含当前问题）；State 只存 question / historySummary */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
}

/** agent 节点：包装 createInvestAgent；证据 / 待写提案从网关按增量入 State */
export function createAgentNode(options: AgentNodeOptions = {}) {
  let evidenceCursor = 0
  let pendingCursor = 0
  const history = options.history ?? []

  return async (
    state: InvestGraphStateValue,
    config: LangGraphRunnableConfig
  ): Promise<StateUpdate> => {
    const started = performance.now()
    const agent = createInvestAgent(options.runtimeContext ?? '', {
      writeEnabled: options.writeEnabled !== false
    })
    const questionMessage = { role: 'user' as const, content: state.question }
    const messages =
      state.revisionCount > 0
        ? [
            ...history,
            questionMessage,
            { role: 'assistant' as const, content: state.draftAnswer },
            {
              role: 'user' as const,
              content: revisionInstruction(state)
            }
          ]
        : [...history, questionMessage]

    const result = await agent.invoke({ messages }, config)
    const text = extractAgentText(result)

    const gateway = getGateway()
    const evidence = gateway ? gateway.evidence.slice(evidenceCursor) : []
    const pendingWrites = gateway
      ? gateway.pendingWrites.slice(pendingCursor)
      : []
    if (gateway) {
      evidenceCursor = gateway.evidence.length
      pendingCursor = gateway.pendingWrites.length
    }
    return {
      draftAnswer: text,
      evidence,
      pendingWrites,
      stepsUsed: gateway?.stepsUsed ?? state.stepsUsed,
      trace: [
        {
          node: 'agent',
          event: 'done',
          revision: state.revisionCount,
          ms: Math.round(performance.now() - started)
        }
      ]
    }
  }
}

/** 用报告结构检查脚本检查草稿 / 待写报告正文（写临时 md 文件，跑完即删） */
export function checkReportContent(content: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'invest-graph-report-'))
  const file = join(dir, 'draft.md')
  try {
    writeFileSync(file, content, 'utf-8')
    const result = runReportCheck(file)
    return result.lines
      .map((l) => l.trim())
      .filter((l) => /^(?:🔴|🟡)/.test(l))
      .map((l) => `报告结构: ${l}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function verifyNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  const complianceIssues: string[] = []
  const structureIssues: string[] = []

  // 1) 合规词表：草稿 + 待写报告正文
  const pendingReport = state.pendingWrites.find(
    (w) => w.dir === 'reports' && /\.md$/i.test(w.name)
  )
  const terms = new Set<string>()
  for (const text of [state.draftAnswer, pendingReport?.content ?? '']) {
    if (!text) continue
    const result = checkCompliance(text)
    if (result.hit) for (const term of result.terms) terms.add(term)
  }
  for (const term of terms) complianceIssues.push(`合规表述：${term}`)

  // 2) 证据台账：report / portfolio-review / 含数据结论的 qa 要求非空
  const evidenceRequired =
    state.taskKind === 'report' ||
    state.taskKind === 'portfolio-review' ||
    (state.taskKind === 'qa' && hasNumericClaim(state.draftAnswer))
  if (evidenceRequired && state.evidence.length === 0) {
    structureIssues.push('缺少证据台账：未调用任何工具即给出数据/报告结论')
  }
  // 3) 证据时点校验：成功调用必须有可解析 asOf，且不晚于当前时间
  const now = Date.now()
  for (const item of state.evidence) {
    if (item.errorCode) continue
    const ts = item.asOf ? Date.parse(item.asOf) : Number.NaN
    if (!item.asOf || !Number.isFinite(ts)) {
      structureIssues.push(`证据时点缺失或不可解析：${item.tool}`)
    } else if (ts > now + 60_000) {
      structureIssues.push(`证据时点晚于当前时间：${item.tool}（${item.asOf}）`)
    }
  }
  // 4) 报告结构检查（仅报告类；优先查待写的 reports/*.md 正文）
  if (state.taskKind === 'report') {
    const target = pendingReport?.content ?? state.draftAnswer
    if (target.trim()) structureIssues.push(...checkReportContent(target))
  }

  const failed = complianceIssues.length > 0 || structureIssues.length > 0
  return {
    complianceIssues,
    structureIssues,
    trace: [
      {
        node: 'verify',
        event: failed ? 'failed' : 'passed',
        complianceCount: complianceIssues.length,
        structureCount: structureIssues.length
      }
    ]
  }
}

export async function reviseNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  const next = state.revisionCount + 1
  return {
    revisionCount: next,
    trace: [{ node: 'revise', event: 'retry', revisionCount: next }]
  }
}

/** 审批中断载荷（§5.6：action / target / bytes / overwrite / summary） */
export interface ApprovalInterruptPayload {
  action: 'write'
  target: string
  bytes: number
  overwrite: boolean
  summary: string
}

/** 审批恢复载荷（Command resume） */
export interface ApprovalDecision {
  approved: boolean
  by?: string
  note?: string
}

/**
 * 审批节点（P7 · §5.6）：只管模型自发的 pendingWrites。
 * - --allow-write：直接放行（by=allow-write），不中断；
 * - 非 TTY 且无 --allow-write：直接返回 CONFIRMATION_REQUIRED，不阻塞 stdin、不中断；
 * - TTY（注入了 confirm）：逐条 pending 调 interrupt()，由运行器用 confirmWrite() 确认后 resume；
 *   resume 时节点从头重跑，interrupt() 返回上一条决策，全部通过才进 commit。
 */
export async function approvalNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  if (state.pendingWrites.length === 0) {
    return { approvalResult: { required: false } }
  }
  const policy = getWritePolicy()

  if (policy.allowWrite === true) {
    return {
      approvalResult: { required: true, approved: true, by: 'allow-write' },
      trace: [
        {
          node: 'approval',
          event: 'approved',
          by: 'allow-write',
          paths: state.pendingWrites.map((w) => w.path)
        }
      ]
    }
  }

  if (!policy.confirm) {
    return {
      approvalResult: {
        required: true,
        approved: false,
        note: 'CONFIRMATION_REQUIRED'
      },
      uncertainty: 'CONFIRMATION_REQUIRED：非 TTY 写文件需 --allow-write',
      trace: [
        {
          node: 'approval',
          event: 'confirmation_required',
          paths: state.pendingWrites.map((w) => w.path)
        }
      ]
    }
  }

  const decisions: Array<{ path: string } & ApprovalDecision> = []
  let approved = true
  for (const pending of state.pendingWrites) {
    const payload: ApprovalInterruptPayload = {
      action: 'write',
      target: pending.path,
      bytes: pending.bytes,
      overwrite: pending.overwrite,
      summary: `${pending.overwrite ? '覆盖' : '新建'} ${pending.path}（${pending.bytes} 字节）`
    }
    // 逐条中断审批：resume 后 interrupt() 返回该条的决策，节点从头重跑重放已决策项
    const decision = interrupt(payload) as ApprovalDecision | undefined
    const item: { path: string } & ApprovalDecision = {
      path: pending.path,
      approved: decision?.approved === true,
      ...(decision?.by ? { by: decision.by } : {}),
      ...(decision?.note ? { note: decision.note } : {})
    }
    decisions.push(item)
    if (!item.approved) {
      approved = false
      break
    }
  }

  const trace: TraceEntry = {
    node: 'approval',
    event: approved ? 'approved' : 'rejected',
    resumed: true,
    decisions
  }
  if (approved) {
    return {
      approvalResult: {
        required: true,
        approved: true,
        by: decisions[0]?.by ?? 'user'
      },
      trace: [trace]
    }
  }
  return {
    approvalResult: { required: true, approved: false, note: '未获授权' },
    uncertainty: '写入未获授权，未落盘',
    trace: [trace]
  }
}

export async function commitNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  const trace: TraceEntry[] = []
  let failed = 0
  for (const pending of state.pendingWrites) {
    const result = commitWrite(pending)
    if (result.ok) {
      trace.push({
        node: 'commit',
        event: 'written',
        path: pending.path,
        bytes: result.data.bytes
      })
    } else {
      failed += 1
      trace.push({
        node: 'commit',
        event: 'failed',
        path: pending.path,
        code: result.code
      })
    }
  }
  if (failed > 0) {
    return {
      trace,
      degraded: true,
      uncertainty: `写入失败 ${failed} 个文件`
    }
  }
  return { trace }
}

export async function finalizeNode(
  state: InvestGraphStateValue
): Promise<StateUpdate> {
  const failed =
    state.complianceIssues.length > 0 || state.structureIssues.length > 0
  const degraded = state.degraded || failed
  const notes: string[] = []
  if (state.uncertainty) notes.push(state.uncertainty)
  if (failed) {
    notes.push(
      state.revisionCount > 0 ? '校验未通过（已修订仍失败）' : '校验未通过'
    )
  }
  const startedAt = state.trace.find((t) => t.node === 'route')?.startedAt
  const elapsedMs =
    typeof startedAt === 'number' ? Math.max(0, Date.now() - startedAt) : 0
  const uncertainty = notes.join('；')
  const event = degraded
    ? 'degraded'
    : state.revisionCount > 0
      ? 'revised'
      : 'done'

  // Zod 终态校验（§5.5 双重约束）：不合法时降级并记录原因
  const candidate = { ...state, degraded, uncertainty, elapsedMs }
  const parsed = graphStateSchema.safeParse(candidate)
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? '未知错误'
    return {
      degraded: true,
      uncertainty: `State 校验失败：${reason}`,
      elapsedMs,
      trace: [{ node: 'finalize', event: 'invalid', elapsedMs }]
    }
  }
  return {
    degraded,
    uncertainty,
    elapsedMs,
    trace: [{ node: 'finalize', event, elapsedMs }]
  }
}
