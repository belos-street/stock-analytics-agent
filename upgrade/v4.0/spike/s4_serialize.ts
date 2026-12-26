/**
 * S4 序列化判据：
 * A. State 全 JSON 可序列化（只含纯 JSON 值，往返 deepEqual）
 * B. LangChain 消息转纯结构（toDict）后往返不失真（tool_calls / tool 结果字段保留）
 */

import { deepStrictEqual } from 'node:assert/strict'
import { createInvestAgent } from '../../../src/agent/runtime/agent'
import { resetToolRuntime } from '../../../src/agent/tools'
import {
  startReplayServer,
  useReplayEnv,
  type ReplayStep
} from '../../../test/helpers/replay_llm'
import { buildRealAgentGraph } from './spike_graph'
import { createChecker } from './spike_check'

const QUESTION = '测试问题'
const STEPS: ReplayStep[] = [
  {
    toolCalls: [
      { id: 'call_1', name: 'load_skill', args: { name: 'stock-analytics' } }
    ]
  },
  { text: 'S4 序列化验证的最终回答。' }
]

function equal(a: unknown, b: unknown): boolean {
  try {
    deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}

/** 递归去除值为 undefined 的对象键（JSON 往返会丢弃这些键，语义上无数据） */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      out[k] = stripUndefined(v)
    }
    return out
  }
  return value
}

/** 递归检查是否只含纯 JSON 值；返回首个违规路径，合法返回 null */
function plainJsonViolation(value: unknown, path = '$'): string | null {
  if (value === null) return null
  const kind = typeof value
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return null
  if (kind === 'undefined') return `${path} 为 undefined`
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = plainJsonViolation(value[i], `${path}[${i}]`)
      if (bad) return bad
    }
    return null
  }
  if (kind === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      const name = (proto as { constructor?: { name?: string } } | null)
        ?.constructor?.name
      return `${path} 不是纯对象（原型=${name}）`
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const bad = plainJsonViolation(v, `${path}.${k}`)
      if (bad) return bad
    }
    return null
  }
  return `${path} 类型 ${kind} 不可 JSON 序列化`
}

export async function runS4(): Promise<boolean> {
  const c = createChecker('S4')

  // A. State 全 JSON 可序列化
  const graphServer = startReplayServer(STEPS)
  useReplayEnv(graphServer.baseURL)
  const graph = buildRealAgentGraph()
  const finalState = (await graph.invoke({
    question: QUESTION
  })) as unknown as Record<string, unknown>
  graphServer.stop()

  const json = JSON.stringify(finalState)
  const round = JSON.parse(json) as Record<string, unknown>
  c.check(
    'State JSON 往返 deepEqual',
    equal(round, finalState),
    `bytes=${json.length}`
  )
  const badPath = plainJsonViolation(finalState)
  c.check(
    'State 只含纯 JSON 值（无函数 / 类实例 / undefined）',
    badPath === null,
    badPath ?? `keys=${Object.keys(finalState).length}`
  )
  const expectedFields = [
    'threadId',
    'taskKind',
    'question',
    'historySummary',
    'draftAnswer',
    'evidence',
    'pendingWrites',
    'approvalResult',
    'trace',
    'revisionCount',
    'maxReplan',
    'stepsUsed',
    'maxSteps',
    'elapsedMs',
    'cost',
    'complianceIssues',
    'structureIssues',
    'degraded',
    'uncertainty'
  ]
  const missing = expectedFields.filter((k) => !(k in finalState))
  c.check(
    'State 字段齐备（§5.5 全部字段）',
    missing.length === 0,
    missing.length
      ? `缺 ${missing.join(',')}`
      : `共 ${expectedFields.length} 字段`
  )

  // B. LangChain 消息转纯结构后往返不失真
  const msgServer = startReplayServer(STEPS)
  useReplayEnv(msgServer.baseURL)
  resetToolRuntime()
  const agent = createInvestAgent('')
  const result = await agent.invoke({
    messages: [{ role: 'user', content: QUESTION }]
  })
  msgServer.stop()
  const messages = ((result as { messages?: unknown[] }).messages ??
    []) as unknown[]

  let allRoundtrip = true
  let anyUndefinedKey = false
  let rawJsonIsLcEnvelope = true
  const types: string[] = []
  for (const raw of messages) {
    const msg = raw as {
      toDict?: () => unknown
      type?: string
    }
    const dict = typeof msg.toDict === 'function' ? msg.toDict() : null
    if (dict === null) {
      allRoundtrip = false
      continue
    }
    types.push((dict as { type?: string }).type ?? '?')
    const normalized = stripUndefined(dict)
    if (!equal(dict, normalized)) anyUndefinedKey = true
    const roundDict = JSON.parse(JSON.stringify(dict))
    if (!equal(roundDict, normalized)) allRoundtrip = false
    const rawJson = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
    if (!('lc' in rawJson)) rawJsonIsLcEnvelope = false
  }
  c.check(
    '消息链含 human / ai(tool_calls) / tool / ai 四类',
    messages.length === 4,
    `count=${messages.length} types=${types.join(',')}`
  )
  c.check(
    'toDict 纯结构 JSON 往返 deepEqual（去除 undefined 值键后，全部消息）',
    allRoundtrip && messages.length > 0,
    anyUndefinedKey
      ? '存在 undefined 值键（JSON 会丢弃，语义无丢失）'
      : '无 undefined 键'
  )
  c.check(
    '原始消息对象直接 JSON 序列化是 lc 信封（不能直接入 State）',
    rawJsonIsLcEnvelope && messages.length > 0
  )

  const aiCall = messages.find((m) =>
    Array.isArray((m as { tool_calls?: unknown[] }).tool_calls)
  ) as { toDict?: () => { data?: Record<string, unknown> } } | undefined
  const toolMsg = messages.find(
    (m) => (m as { type?: string }).type === 'tool'
  ) as { toDict?: () => { data?: Record<string, unknown> } } | undefined
  const aiDict = aiCall?.toDict?.() as
    | { type?: string; data?: Record<string, unknown> }
    | undefined
  const toolDict = toolMsg?.toDict?.() as
    | { type?: string; data?: Record<string, unknown> }
    | undefined
  const aiToolCalls = (aiDict?.data?.tool_calls ?? []) as Array<{
    id?: string
    name?: string
    args?: Record<string, unknown>
  }>
  c.check(
    'AI tool_calls 往返保留 id / name / args',
    aiToolCalls[0]?.id === 'call_1' &&
      aiToolCalls[0]?.name === 'load_skill' &&
      equal(aiToolCalls[0]?.args, { name: 'stock-analytics' }),
    JSON.stringify(aiToolCalls)
  )
  c.check(
    'ToolMessage 往返保留 tool_call_id / name / content',
    toolDict?.data?.tool_call_id === 'call_1' &&
      toolDict?.data?.name === 'load_skill' &&
      typeof toolDict?.data?.content === 'string' &&
      (toolDict.data.content as string).length > 0,
    JSON.stringify({
      tool_call_id: toolDict?.data?.tool_call_id,
      name: toolDict?.data?.name,
      contentLength: (toolDict?.data?.content as string | undefined)?.length
    })
  )

  return c.summary()
}

if (import.meta.main) {
  const ok = await runS4()
  process.exit(ok ? 0 : 1)
}
