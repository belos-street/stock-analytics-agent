/**
 * 对话式运行入口（模式 2 · 独立 CLI）
 * 读取用户问题 → 调用 agent（模型 + 工具循环）→ 输出回答。
 * 支持单次提问与交互式多轮对话。
 *
 * 过程透明化：
 * - 思考/调工具时实时展示进度（正在干什么）；
 * - 回答后输出溯源清单（调了哪些 skill、查了哪些数据）。
 */

import { createInterface, type Interface } from 'readline'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { createInvestAgent } from './agent'
import { renderRulesBrief, renderRuntimeContext } from './prompt'
import { resetToolRuntime } from '../tools'
import {
  configureWritePolicy,
  resetWritePolicy,
  runReportCheck,
  type PendingWrite
} from '../tools/docs'
import { checkCompliance } from '../../domain/compliance'
import { loadPositionBrief } from '../../data/position'
import { compactHistory, summarizeHistory } from './compact'
import { resumeInvestGraph, runInvestGraph } from './graph/runner'
import {
  describeToolCall,
  finishToolCall,
  renderTrace,
  renderTraceDiagnostics,
  type ToolCallRecord
} from './trace'
import {
  renderMarkdown,
  createSpinner,
  createBlockStreamer
} from '../../cli/render'

/** 消息片段：宽松形状，兼容 LangChain BaseMessage（content 类型复杂，用 unknown 收窄） */
interface MessageLike {
  role?: string
  /** LangChain 消息判别字段：ai / human / tool 等 */
  type?: string
  content?: unknown
}

/** agent invoke 返回的最小结构（结构兼容 LangChain 返回，无需断言） */
interface AgentResultLike {
  messages?: MessageLike[]
}

/** agent 类型：从 createInvestAgent 推导，避免 any 且与真实签名匹配 */
type AgentLike = ReturnType<typeof createInvestAgent>

/** 运行选项（来自 CLI --allow-write / --no-write / --runtime） */
export interface AgentRunOptions {
  allowWrite?: boolean
  noWrite?: boolean
  /** 运行时：legacy（默认，直接工具循环）或 graph（外层 StateGraph + 校验） */
  runtime?: 'legacy' | 'graph'
}

/** 写确认提示语（与 docs.ts 同一信息口径） */
function confirmLabel(pending: PendingWrite): string {
  const action = pending.overwrite ? '覆盖已有文件' : '新建文件'
  return `确认写入 ${pending.path}（${pending.bytes} 字节，${action}）？[y/N] `
}

function isYes(answer: string): boolean {
  return /^y(es)?$/i.test(answer.trim())
}

/** --ask 场景的 TTY 确认：短生命周期 readline，提示走 stderr */
function createAskConfirm():
  | ((pending: PendingWrite) => Promise<boolean>)
  | undefined {
  if (process.stdin.isTTY !== true) return undefined
  return (pending) =>
    new Promise<boolean>((resolve) => {
      const rl = createInterface({
        input: process.stdin,
        output: process.stderr
      })
      rl.question(confirmLabel(pending), (answer) => {
        rl.close()
        resolve(isYes(answer))
      })
    })
}

/** 是否为 assistant / AI 回答消息（兼容 role 与 type 两种标识） */
function isAssistantMessage(msg: MessageLike): boolean {
  return msg?.role === 'assistant' || msg?.type === 'ai'
}

/** 从单个消息 content 中提取文本 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c: unknown) => {
        if (typeof c === 'string') return c
        const part = c as { text?: unknown }
        return typeof part?.text === 'string' ? part.text : ''
      })
      .join('')
  }
  return ''
}

/** 从 agent 输出中提取最终文本回答 */
function extractText(result: AgentResultLike): string {
  const messages = result?.messages ?? []
  // 最后一条 assistant / AI 消息即最终回答
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && isAssistantMessage(msg)) {
      const text = contentToText(msg.content)
      if (text) return text
    }
  }
  return JSON.stringify(result, null, 2)
}

/**
 * 运行 agent 并实时展示工具调用进度。
 * 通过 streamEvents 捕获 on_tool_start 事件，展示"正在干什么"，
 * 同时收集工具调用记录用于回答后的溯源清单。
 */
async function runWithProgress(
  agent: AgentLike,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  options: {
    allowWrite?: boolean
    confirmPrompt?: (pending: PendingWrite) => Promise<boolean>
  } = {}
): Promise<{ answer: string; calls: ToolCallRecord[] }> {
  // 每轮重置工具预算与同参 memo：生命周期 = 单次 askOnce / 单轮 REPL
  resetToolRuntime()

  const calls: ToolCallRecord[] = []
  let answer = ''
  // 工具开始事件：run_id → 调用记录下标与开始时刻（用于算耗时）
  const starts = new Map<string, { index: number; at: number }>()

  // 流式打字机效果仅在真实终端（TTY）生效；管道/脚本调用走一次性渲染
  const isTTY = process.stdout.isTTY === true

  // 块流式渲染器：按 markdown 块边界输出彩色成品，stdout 始终行对齐
  const streamer = createBlockStreamer()
  const spinner = createSpinner('思考中…')
  let streaming = false

  // 本轮写策略：--allow-write 直接放行；否则走注入的交互确认；都没有则拒绝
  resetWritePolicy()
  configureWritePolicy({
    allowWrite: options.allowWrite === true,
    confirm: async (pending) => {
      if (!options.confirmPrompt) return false
      if (isTTY && spinner.isSpinning) spinner.stop()
      return await options.confirmPrompt(pending)
    }
  })

  try {
    const stream = await agent.streamEvents({ messages }, { version: 'v2' })

    // loading 动画：思考/调工具期间持续旋转（TTY 才有意义）
    if (isTTY) spinner.start()

    for await (const ev of stream) {
      // 工具开始：spinner 文案实时更新 + 恢复动画（覆盖工具执行的停顿期）
      if (ev.event === 'on_tool_start') {
        const call: ToolCallRecord = {
          name: ev.name ?? 'tool',
          input: ev.data?.input ?? {}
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

      // 工具结束 / 抛错：补耗时、字节、错误码与 cached（§3.3）
      if (ev.event === 'on_tool_end' || ev.event === 'on_tool_error') {
        finishToolCall(calls, starts, ev)
        continue
      }

      // 模型流式增量 token：推入块流式器，按块边界实时渲染
      if (ev.event === 'on_chat_model_stream') {
        const chunk = (ev.data?.chunk ?? ev.data?.output) as
          | { content?: unknown }
          | undefined
        const delta = chunk ? contentToText(chunk.content) : ''
        if (!delta || !isTTY) continue
        if (spinner.isSpinning) spinner.stop() // 有 token 可写，先停动画避免混排
        streaming = true
        streamer.push(delta)
        continue
      }

      // chain 结束且输出含 messages：更新最终回答（用于 history 与非 TTY 渲染）
      const output = ev.data?.output as AgentResultLike | undefined
      if (output?.messages && Array.isArray(output.messages)) {
        const text = extractText(output)
        if (text && text.trim().startsWith('{')) continue // 兜底 JSON 不采纳
        if (text) answer = text
      }
    }
  } finally {
    // 无论正常/异常都停掉 spinner，避免错误提示上残留动画
    if (spinner.isSpinning) spinner.stop()
    resetWritePolicy()
  }

  // TTY：冲刷剩余块（最后未闭合部分）
  if (isTTY && streaming) streamer.end()

  // trace 诊断（耗时 / 字节 / 状态）只走 stderr，stdout 仍只有回答（§3.3）
  const diagnostics = renderTraceDiagnostics(calls)
  if (diagnostics) console.error(diagnostics)

  return { answer, calls }
}

/** 合规命中后让模型重写一次；请求失败时保留原文 */
async function rewriteForCompliance(
  agent: AgentLike,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  answer: string,
  terms: string[]
): Promise<string> {
  const instruction = `请重写上一条回答，删除或改写以下违规表述：${terms.join('、')}。要求：不得出现收益承诺、概率承诺、保本表述、精确买卖点；保留数据、来源与时点。只输出重写后的回答。`
  try {
    const result = await agent.invoke({
      messages: [
        ...messages,
        { role: 'assistant', content: answer },
        { role: 'user', content: instruction }
      ]
    })
    return extractText(result as AgentResultLike) || answer
  } catch {
    return answer
  }
}

/** 写入报告并运行结构检查；所有提示走 stderr，保持 stdout 只有回答 */
function saveReport(out: string, content: string): void {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, content.endsWith('\n') ? content : `${content}\n`, 'utf-8')
  console.error(`报告已写入：${out}`)
  const check = runReportCheck(out)
  if (check.lines.length > 0) console.error(check.lines.join('\n'))
  if (!check.ok) {
    console.error('check-report 未通过，请按上方问题修正报告')
  }
  console.error(
    '提示：交付前请运行 report-review 审查（.agents/business/report-review/SKILL.md）'
  )
}

/** 运行一次单次问答；out 非空时把最终回答写入 markdown 并做结构检查 */
export async function askOnce(
  question: string,
  out?: string,
  options: AgentRunOptions = {}
): Promise<string> {
  if (options.runtime === 'graph') {
    return askOnceGraph(question, out, options)
  }
  const writeEnabled = options.noWrite !== true
  const agent = createInvestAgent(await renderRuntimeContext(), {
    writeEnabled
  })
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    { role: 'user', content: question }
  ]
  const confirmPrompt = writeEnabled ? createAskConfirm() : undefined
  const { answer: raw, calls } = await runWithProgress(agent, messages, {
    allowWrite: options.allowWrite,
    confirmPrompt
  })
  let answer = raw
  let revised = false

  const lint = checkCompliance(answer)
  if (lint.hit) {
    const original = answer
    answer = await rewriteForCompliance(agent, messages, answer, lint.terms)
    const again = checkCompliance(answer)
    if (again.hit) {
      answer = original
      console.error(
        `合规警告：回答仍含 ${again.terms.join('、')}，已保留原文，请人工复核`
      )
    } else {
      revised = true
    }
  }

  if (out) saveReport(out, answer)

  // 非 TTY（管道/脚本）：runWithProgress 未流式，此处一次性渲染成品 + 溯源
  // TTY：块流式已写 stdout；若合规重写则补打修订版，避免用户只看到原回答
  if (process.stdout.isTTY === true) {
    if (revised) console.log(`\n[合规修订]\n${renderMarkdown(answer)}`)
    return ''
  }
  const trace = renderTrace(calls)
  return trace ? `${renderMarkdown(answer)}\n${trace}` : renderMarkdown(answer)
}

/** 图运行时单次问答：校验 / 修订在图内完成，--out 仍属用户显式授权（免确认，不进图） */
async function askOnceGraph(
  question: string,
  out?: string,
  options: AgentRunOptions = {}
): Promise<string> {
  const writeEnabled = options.noWrite !== true
  const confirmPrompt = writeEnabled ? createAskConfirm() : undefined
  const result = await runInvestGraph(question, {
    runtimeContext: await renderRuntimeContext(),
    writeEnabled,
    allowWrite: options.allowWrite,
    confirmPrompt
  })
  if (out) saveReport(out, result.answer)
  // TTY：图运行器已块流式输出（恢复轮无流式时补打）；非 TTY：一次性渲染成品 + 溯源
  if (process.stdout.isTTY === true) {
    if (!result.streamed) console.log(renderMarkdown(result.answer))
    return ''
  }
  const trace = renderTrace(result.calls)
  return trace
    ? `${renderMarkdown(result.answer)}\n${trace}`
    : renderMarkdown(result.answer)
}

/** 恢复暂停在审批处的图会话（--resume <threadId>）：从 sqlite checkpoint 继续，不重复已完成取证 */
export async function resumeOnce(
  threadId: string,
  options: AgentRunOptions = {}
): Promise<string> {
  const writeEnabled = options.noWrite !== true
  const confirmPrompt = writeEnabled ? createAskConfirm() : undefined
  const result = await resumeInvestGraph(threadId, {
    writeEnabled,
    allowWrite: options.allowWrite,
    confirmPrompt
  })
  if (process.stdout.isTTY === true) {
    if (!result.streamed) console.log(renderMarkdown(result.answer))
    return ''
  }
  const trace = renderTrace(result.calls)
  return trace
    ? `${renderMarkdown(result.answer)}\n${trace}`
    : renderMarkdown(result.answer)
}

/** REPL 每轮开始前的历史压缩：超阈值则摘要并替换，失败保留原历史（§3.2） */
async function compactIfNeeded(
  history: Array<{ role: 'user' | 'assistant'; content: string }>
): Promise<void> {
  try {
    const compacted = await compactHistory(history, summarizeHistory)
    if (!compacted.summary) return
    history.splice(0, history.length, ...compacted.history)
    console.error(
      `[上下文压缩] 历史 ${compacted.beforeChars} 字 → ${compacted.afterChars} 字\n摘要：${compacted.summary}`
    )
  } catch (error) {
    console.error(
      `[上下文压缩] 失败，保留原历史：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/** 交互式多轮对话（REPL） */
export async function chatLoop(options: AgentRunOptions = {}): Promise<void> {
  console.error(
    '投资分析 Agent 已启动（/reload 重载持仓与口径，exit / quit 退出）\n'
  )
  const writeEnabled = options.noWrite !== true

  // 多轮对话历史
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = []

  // readline 全程复用一个实例：跨问题保留输入历史（↑ 调出上一条），不反复抢 stdin
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
    historySize: 100
  })

  // TTY 写确认复用同一 readline，避免另开接口抢 stdin（§2.4）
  const confirmPrompt =
    writeEnabled && process.stdin.isTTY === true
      ? (pending: PendingWrite) => prompt(rl, confirmLabel(pending)).then(isYes)
      : undefined

  try {
    while (true) {
      // REPL 逐轮读取用户输入，顺序 await 是交互式对话的必然结构
      // eslint-disable-next-line no-await-in-loop
      const question = await prompt(rl, '你 > ')
      if (!question) continue
      const trimmed = question.trim()
      if (trimmed === '/reload') {
        // 每轮重建 agent 已自动重读；这里显式读取并回显，方便确认文件已生效
        const pos = loadPositionBrief()
        const rules = renderRulesBrief()
        console.error(
          `已重新加载：position.md ${pos.length} 字符、agent_brief.md ${rules.length} 字符；下一轮生效`
        )
        continue
      }
      if (['exit', 'quit', 'q'].includes(trimmed.toLowerCase())) break

      history.push({ role: 'user', content: trimmed })
      try {
        // 多轮压缩（§3.2）：累计超阈值时生成摘要，替换最近 2 轮以外的历史
        // eslint-disable-next-line no-await-in-loop
        await compactIfNeeded(history)
        let answer = ''
        let calls: ToolCallRecord[] = []
        if (options.runtime === 'graph') {
          // 图运行时：history 去掉刚 push 的当前问题，作为最近轮次上下文传入
          // eslint-disable-next-line no-await-in-loop
          const runtimeContext = await renderRuntimeContext()
          // eslint-disable-next-line no-await-in-loop
          const result = await runInvestGraph(trimmed, {
            runtimeContext,
            writeEnabled,
            allowWrite: options.allowWrite,
            confirmPrompt,
            history: history.slice(0, -1)
          })
          answer = result.answer
          calls = result.calls
        } else {
          // 每轮重建 agent：运行时上下文（日期/交易日）随轮次更新
          const agent = createInvestAgent(await renderRuntimeContext(), {
            writeEnabled
          })
          // 对话循环需逐轮顺序处理（上一轮回答进入下一轮上下文），await-in-loop 是设计必然
          // eslint-disable-next-line no-await-in-loop
          const result = await runWithProgress(agent, history, {
            allowWrite: options.allowWrite,
            confirmPrompt
          })
          answer = result.answer
          calls = result.calls
        }
        history.push({ role: 'assistant', content: answer })
        // TTY：块流式已输出，仅补溯源；非 TTY 不适用（REPL 必为 TTY），此处兜底渲染
        if (process.stdout.isTTY !== true) {
          console.log(`\n${renderMarkdown(answer)}`)
        }
        const trace = renderTrace(calls)
        if (trace) console.log(`${trace}\n`)
      } catch (error) {
        console.error(
          `\n出错：${error instanceof Error ? error.message : String(error)}\n`
        )
      }
    }
  } finally {
    rl.close()
  }
  console.error('再见 👋')
}

/** 复用 readline 实例读取一行（保留输入历史与行编辑） */
function prompt(rl: Interface, label: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(label, (answer) => {
      resolve(answer.trim())
    })
  })
}
