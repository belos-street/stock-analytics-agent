/**
 * REPL 多轮上下文压缩（D28 · §3.2）
 * 历史累计超过阈值时，用不带 tools 的独立模型调用生成摘要，
 * 替换最近 2 轮以外的历史；系统提示与持仓上下文由 agent 单独注入，
 * 不在 history 内，天然保留原文。
 */

import { ChatOpenAI } from '@langchain/openai'
import { loadModelConfig } from './config'

/** 对话消息（与 run.ts 的 history 形状一致） */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

/** 触发压缩的历史累计字数阈值（中文按 1 字 ≈ 1 token 粗算） */
export const COMPACT_THRESHOLD = 30000

/** 保留的最近轮数（1 轮 = 一对 user + assistant 消息） */
export const KEEP_ROUNDS = 2

/** 摘要字数上限 */
export const SUMMARY_MAX_CHARS = 600

/** 估算消息列表累计字数 */
export function estimateChars(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + m.content.length, 0)
}

/** 摘要器：把多轮对话转录压成一段摘要（可注入，单测不依赖网络） */
export type Summarizer = (transcript: string) => Promise<string>

export interface CompactResult {
  /** 压缩后的历史（未触发压缩时为原数组） */
  history: ChatMessage[]
  /** 生成的摘要；未压缩时为 undefined */
  summary?: string
  beforeChars: number
  afterChars: number
}

/**
 * 历史累计超过阈值时压缩：保留最近 keepRounds 轮原文，
 * 更早消息交给 summarize 生成摘要，替换为单条 assistant 消息。
 * 压缩后反而更长（如最近几轮本身就超长）时放弃压缩、保留原历史。
 */
export async function compactHistory(
  history: ChatMessage[],
  summarize: Summarizer,
  options: { threshold?: number; keepRounds?: number } = {}
): Promise<CompactResult> {
  const threshold = options.threshold ?? COMPACT_THRESHOLD
  const keepRounds = options.keepRounds ?? KEEP_ROUNDS
  const beforeChars = estimateChars(history)
  const unchanged: CompactResult = {
    history,
    beforeChars,
    afterChars: beforeChars
  }
  if (beforeChars <= threshold) return unchanged

  const keepCount = keepRounds * 2
  if (history.length <= keepCount) return unchanged

  const older = history.slice(0, -keepCount)
  const recent = history.slice(-keepCount)
  const transcript = older
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`)
    .join('\n\n')
  const summary = (await summarize(transcript))
    .trim()
    .slice(0, SUMMARY_MAX_CHARS)
  if (!summary) return unchanged

  const compacted: ChatMessage[] = [
    {
      role: 'assistant',
      content: `（更早 ${older.length} 条对话的摘要）\n${summary}`
    },
    ...recent
  ]
  const afterChars = estimateChars(compacted)
  if (afterChars >= beforeChars) return unchanged
  return { history: compacted, summary, beforeChars, afterChars }
}

const SUMMARY_INSTRUCTION =
  '请把以下投资分析对话历史压缩成不超过 600 字的摘要，供后续对话继续参考。' +
  '要求：保留用户关注点、已给出的核心结论与关键数据（含时点/口径）、未决问题；' +
  '不要新增未出现的信息；只输出摘要正文。'

/**
 * 默认摘要器：不带 tools 的独立 ChatOpenAI 调用。
 * 不走 agent.invoke，避免触发工具循环、计入 TOOL_BUDGET 或污染 memo。
 */
export async function summarizeHistory(transcript: string): Promise<string> {
  const config = loadModelConfig()
  const model = new ChatOpenAI({
    model: config.model,
    apiKey: config.apiKey,
    temperature: 0.3,
    configuration: config.baseURL ? { baseURL: config.baseURL } : undefined
  })
  const result = await model.invoke([
    { role: 'user', content: `${SUMMARY_INSTRUCTION}\n\n${transcript}` }
  ])
  return contentToText(result.content)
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
