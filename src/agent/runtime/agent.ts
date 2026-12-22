/**
 * Agent 组装（模式 2 · 独立 CLI）
 * 基于 LangChain.js `createAgent` 组装：模型 + 工具 + 系统提示。
 * 复用 src/ 数据层作为工具实现，与模式 1 共享，不重复造数据逻辑。
 */

import { createAgent } from 'langchain'
import { ChatOpenAI } from '@langchain/openai'
import { loadModelConfig } from './config'
import { agentTools } from '../tools'
import { buildSystemPrompt } from './prompt'

/** 创建投资分析 agent；runtimeContext 每轮追加在系统提示尾部 */
export function createInvestAgent(runtimeContext = '') {
  const config = loadModelConfig()

  const model = new ChatOpenAI({
    model: config.model,
    apiKey: config.apiKey,
    temperature: 0.3,
    configuration: config.baseURL ? { baseURL: config.baseURL } : undefined
  })

  const base = buildSystemPrompt()
  return createAgent({
    model,
    tools: agentTools,
    systemPrompt: runtimeContext ? `${base}\n\n${runtimeContext}` : base
  }).withConfig({ recursionLimit: 12 })
}
