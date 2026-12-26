/**
 * Agent 组装（模式 2 · 独立 CLI）
 * 基于 LangChain.js `createAgent` 组装：模型 + 工具 + 系统提示。
 * 复用 src/ 数据层作为工具实现，与模式 1 共享，不重复造数据逻辑。
 */

import { createAgent } from 'langchain'
import { ChatOpenAI } from '@langchain/openai'
import { loadModelConfig } from './config'
import { agentTools, TOOL_BUDGET } from '../tools'
import { buildSystemPrompt } from './prompt'

export interface InvestAgentOptions {
  /** false 时过滤 write_doc 并省略系统提示中的写文件段落（--no-write） */
  writeEnabled?: boolean
}

/** 创建投资分析 agent；runtimeContext 每轮追加在系统提示尾部 */
export function createInvestAgent(
  runtimeContext = '',
  options: InvestAgentOptions = {}
) {
  const config = loadModelConfig()
  const writeEnabled = options.writeEnabled !== false

  const model = new ChatOpenAI({
    model: config.model,
    apiKey: config.apiKey,
    temperature: 0.3,
    configuration: config.baseURL ? { baseURL: config.baseURL } : undefined
  })

  const tools = writeEnabled
    ? agentTools
    : agentTools.filter((t) => t.name !== 'write_doc')
  const base = buildSystemPrompt({ writeEnabled })
  // 一次工具轮 ≈ 2 个 superstep（model + tools），递归上限随 TOOL_BUDGET 联动（D37）
  return createAgent({
    model,
    tools,
    systemPrompt: runtimeContext ? `${base}\n\n${runtimeContext}` : base
  }).withConfig({ recursionLimit: 2 * TOOL_BUDGET + 2 })
}
