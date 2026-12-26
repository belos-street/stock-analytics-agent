/**
 * Agent 执行过程追踪（模式 2 · 独立 CLI）
 * 记录 agent 调用了哪些工具（skill / 数据查询），用于：
 * - 思考时实时展示进度（正在干什么）
 * - 回答后输出溯源清单（调了哪些 skill、查了哪些数据）
 */

/** 单次工具调用记录 */
export interface ToolCallRecord {
  /** 工具名（get_stock_quote / load_skill 等） */
  name: string
  /** 工具入参 */
  input: Record<string, unknown>
  /** 耗时（毫秒），由 on_tool_start / on_tool_end 事件时间差得出 */
  ms?: number
  /** 工具输出字节数 */
  bytes?: number
  /** 失败信封里的错误码（或工具抛错时的 TOOL_ERROR） */
  errorCode?: string
  /** 输出信封 meta.cached === true（同参 memo 命中） */
  cached?: boolean
}

/** 工具中文名映射 */
const TOOL_LABELS: Record<string, string> = {
  get_stock_quote: '查行情',
  get_fund_quote: '查基金',
  get_dividend_yield: '查股息率',
  get_kline: '查K线',
  search_stock: '搜索',
  load_skill: '加载方法论'
}

/** 单个工具调用的人类可读描述（实时进度用） */
export function describeToolCall(call: ToolCallRecord): string {
  const label = TOOL_LABELS[call.name] ?? call.name
  const { input } = call

  switch (call.name) {
    case 'get_stock_quote':
    case 'get_fund_quote':
    case 'get_dividend_yield':
      return `${label} ${str(input.codes)}`
    case 'get_kline':
      return `${label} ${str(input.code)}（${str(input.period) || 'daily'}）`
    case 'search_stock':
      return `${label}「${str(input.keyword)}」`
    case 'load_skill':
      return `${label} ${str(input.name)}`
    default:
      return label
  }
}

/** 汇总：加载过的 skill 名（去重） */
export function collectSkills(calls: ToolCallRecord[]): string[] {
  const names = calls
    .filter((c) => c.name === 'load_skill')
    .map((c) => str(c.input.name))
    .filter(Boolean)
  return [...new Set(names)]
}

/** 汇总：数据查询描述（去重） */
export function collectDataQueries(calls: ToolCallRecord[]): string[] {
  const descs = calls
    .filter((c) => c.name !== 'load_skill')
    .map(describeToolCall)
  return [...new Set(descs)]
}

/**
 * 渲染回答后的溯源清单。
 * 展示本次回答依赖的方法论 skill 与实时数据，让用户可核验。
 */
export function renderTrace(calls: ToolCallRecord[]): string {
  if (calls.length === 0) return ''

  const skills = collectSkills(calls)
  const queries = collectDataQueries(calls)

  const lines: string[] = ['📎 本次回答依据']
  if (skills.length > 0) {
    lines.push(`  方法论：${skills.join('、')}`)
  }
  if (queries.length > 0) {
    lines.push(`  实时数据：${queries.join('；')}`)
  }

  return lines.join('\n')
}

/** 流式 chunk 文本（与 run.ts / 图运行器同一口径） */
export function chunkText(chunk: unknown): string {
  return outputText(chunk)
}

/**
 * 工具结束事件：补齐耗时 / 字节 / 状态；优先按 run_id 对应，缺失时按同名未完成记录兜底。
 * legacy（run.ts）与图运行器共用（§3.3）。
 */
export function finishToolCall(
  calls: ToolCallRecord[],
  starts: Map<string, { index: number; at: number }>,
  ev: {
    event: string
    name?: string
    run_id?: string
    data?: { output?: unknown }
  }
): void {
  const start = ev.run_id ? starts.get(ev.run_id) : undefined
  if (ev.run_id) starts.delete(ev.run_id)
  const index =
    start?.index ??
    calls.findLastIndex((c) => c.name === ev.name && c.ms === undefined)
  const call = calls[index]
  if (!call) return
  call.ms = Math.round(performance.now() - (start?.at ?? performance.now()))
  if (ev.event === 'on_tool_error') {
    call.errorCode = 'TOOL_ERROR'
    return
  }
  Object.assign(call, parseToolOutput(ev.data?.output))
}

/**
 * 从工具输出读取状态（§3.3）：bytes 取输出字节数，
 * errorCode / cached 从信封读取（on_tool_end 的 output 可能是 ToolMessage，取 content）。
 */
export function parseToolOutput(output: unknown): {
  bytes: number
  errorCode?: string
  cached?: boolean
} {
  const text = outputText(output)
  const bytes = Buffer.byteLength(text, 'utf-8')
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean
      error?: { code?: unknown }
      meta?: { cached?: unknown }
    }
    if (parsed?.ok === false && typeof parsed.error?.code === 'string') {
      return { bytes, errorCode: parsed.error.code }
    }
    if (parsed?.ok === true && parsed.meta?.cached === true) {
      return { bytes, cached: true }
    }
  } catch {
    // 非 JSON 输出（如桩函数）只记字节数
  }
  return { bytes }
}

/** 工具输出转文本：字符串 / ToolMessage.content / 其他对象序列化 */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (output && typeof output === 'object' && 'content' in output) {
    const content = (output as { content?: unknown }).content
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
  }
  if (output === null || output === undefined) return ''
  try {
    return JSON.stringify(output)
  } catch {
    return String(output)
  }
}

/**
 * trace 诊断行（只走 stderr，stdout 仍只有回答）：
 * 每个工具调用一行，含耗时 / 字节 / 状态（ok / cached / error=CODE）。
 */
export function renderTraceDiagnostics(calls: ToolCallRecord[]): string {
  if (calls.length === 0) return ''
  return calls
    .map((call) => {
      const parts = [`[trace] ${call.name}`]
      if (call.ms !== undefined) parts.push(`${call.ms}ms`)
      if (call.bytes !== undefined) parts.push(formatBytes(call.bytes))
      if (call.errorCode) parts.push(`error=${call.errorCode}`)
      else if (call.cached) parts.push('cached')
      else parts.push('ok')
      return parts.join(' ')
    })
    .join('\n')
}

function formatBytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`
}

function str(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  return String(v)
}
