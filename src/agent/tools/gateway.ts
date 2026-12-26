/**
 * 工具网关（P6 · §5.7）：风险标签 + 一次图运行的记账（证据台账 / 待写提案 / 步数）。
 * governTool 执行完每个工具后调 recordToolResult；
 * write_doc 在 defer 模式下由 docs.ts 调 recordPendingWrite 登记完整提案（含 content）。
 * 不另起预算：预算仍由 runtime.ts 的 TOOL_BUDGET 统一控制。
 */

import { createHash } from 'node:crypto'
import type { PendingWrite } from './docs'

export type ToolRisk = 'read' | 'network' | 'write'

/** 12 个冻结工具的风险标签（§5.7）；新增工具必须同步登记 */
export const TOOL_RISK: Record<string, ToolRisk> = {
  get_stock_quote: 'network',
  get_fund_quote: 'network',
  get_dividend_yield: 'network',
  get_kline: 'network',
  search_stock: 'network',
  load_skill: 'read',
  compute_series_stats: 'network',
  get_market_overview: 'network',
  get_portfolio_snapshot: 'network',
  read_doc: 'read',
  write_doc: 'write',
  web_search: 'network'
}

/** 证据台账条目（§5.5：工具名、参数摘要、asOf、结果摘要） */
export interface EvidenceItem {
  tool: string
  risk: ToolRisk
  argsDigest: string
  asOf?: string
  asOfKind?: string
  bytes: number
  errorCode?: string
  cached?: boolean
}

export interface GatewayState {
  evidence: EvidenceItem[]
  pendingWrites: PendingWrite[]
  stepsUsed: number
}

let state: GatewayState | null = null

/** 开始一次图运行的记账（图运行开始时调用，revise 不重置） */
export function startGateway(): GatewayState {
  state = { evidence: [], pendingWrites: [], stepsUsed: 0 }
  return state
}

export function getGateway(): GatewayState | null {
  return state
}

/** 结束记账并返回最终状态（图运行结束时调用） */
export function stopGateway(): GatewayState | null {
  const stopped = state
  state = null
  return stopped
}

/** 参数摘要：JSON 的 sha256 前 16 位，避免把 write_doc 正文塞进证据台账 */
export function digestArgs(args: unknown): string {
  let text = ''
  try {
    text = JSON.stringify(args) ?? ''
  } catch {
    text = String(args)
  }
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

interface EnvelopeLike {
  ok?: boolean
  error?: { code?: unknown }
  meta?: { asOf?: unknown; asOfKind?: unknown; cached?: unknown }
}

/** governTool 每次调用后登记一条证据（含失败 / memo 命中；预算拒绝不计入） */
export function recordToolResult(
  name: string,
  args: unknown,
  result: string
): void {
  if (!state) return
  let parsed: EnvelopeLike | null = null
  try {
    parsed = JSON.parse(result) as EnvelopeLike
  } catch {
    parsed = null // 非 JSON 输出（如测试桩）只记字节数
  }
  // 预算拒绝不是有效取证：不计步数、不进证据台账，保证 stepsUsed ≤ maxSteps
  if (parsed?.ok === false && parsed.error?.code === 'TOOL_BUDGET_EXCEEDED') {
    return
  }
  state.stepsUsed += 1
  const item: EvidenceItem = {
    tool: name,
    risk: TOOL_RISK[name] ?? 'read',
    argsDigest: digestArgs(args),
    bytes: Buffer.byteLength(result, 'utf-8')
  }
  if (parsed?.ok === true && parsed.meta) {
    if (typeof parsed.meta.asOf === 'string') item.asOf = parsed.meta.asOf
    if (typeof parsed.meta.asOfKind === 'string') {
      item.asOfKind = parsed.meta.asOfKind
    }
    if (parsed.meta.cached === true) item.cached = true
  } else if (parsed?.ok === false && typeof parsed.error?.code === 'string') {
    item.errorCode = parsed.error.code
  }
  state.evidence.push(item)
}

/** write_doc 延迟写：登记完整提案（含 content），由 commit 节点落盘 */
export function recordPendingWrite(pending: PendingWrite): void {
  if (!state) return
  state.pendingWrites.push(pending)
}
