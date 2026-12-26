import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { WATCHLIST_DIR, REPORTS_DIR } from '../../src/core/paths'
import {
  agentTools,
  loadSkillTool,
  resetToolRuntime
} from '../../src/agent/tools'
import { resetWritePolicy } from '../../src/agent/tools/docs'
import {
  TOOL_RISK,
  getGateway,
  startGateway,
  stopGateway
} from '../../src/agent/tools/gateway'
import {
  classifyTask,
  hasNumericClaim,
  verifyNode
} from '../../src/agent/runtime/graph/nodes'
import { runInvestGraph } from '../../src/agent/runtime/graph/runner'
import {
  graphInputSchema,
  type InvestGraphStateValue
} from '../../src/agent/runtime/graph/state'
import {
  startReplayServer,
  useReplayEnv,
  type ReplayStep
} from '../helpers/replay_llm'

const ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'DEFAULT_MODEL',
  'OPENAI_APPEND_V1'
] as const
let savedEnv: Record<string, string | undefined> = {}
let seq = 0
const created: string[] = []

function tempName(prefix = '__graph_test'): string {
  seq += 1
  return `${prefix}_${process.pid}_${Date.now()}_${seq}.md`
}

function track(path: string): void {
  created.push(path)
}

function makeState(
  overrides: Partial<InvestGraphStateValue> = {}
): InvestGraphStateValue {
  return {
    threadId: '',
    taskKind: 'qa',
    question: '测试问题',
    historySummary: '',
    draftAnswer: '',
    evidence: [],
    pendingWrites: [],
    approvalResult: null,
    trace: [],
    revisionCount: 0,
    maxReplan: 1,
    stepsUsed: 0,
    maxSteps: 12,
    elapsedMs: 0,
    cost: null,
    complianceIssues: [],
    structureIssues: [],
    degraded: false,
    uncertainty: '',
    ...overrides
  }
}

/** 用回放服务器跑一次图；屏蔽 runner 的 stderr 摘要，保持测试输出干净 */
async function runWithReplay(
  steps: ReplayStep[],
  question: string,
  options: Parameters<typeof runInvestGraph>[1] = {}
) {
  const server = startReplayServer(steps)
  useReplayEnv(server.baseURL)
  const originalError = console.error
  console.error = () => {}
  try {
    return await runInvestGraph(question, options)
  } finally {
    console.error = originalError
    server.stop()
  }
}

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  resetToolRuntime()
  resetWritePolicy()
  stopGateway()
})

afterEach(() => {
  stopGateway()
  resetWritePolicy()
  resetToolRuntime()
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (created.length > 0) {
    rmSync(created.pop()!, { recursive: true, force: true })
  }
})

describe('图运行时 · 路由 / 校验 / 网关（离线）', () => {
  test('classifyTask：report / portfolio-review / watchlist-research / qa', () => {
    expect(classifyTask('帮我写一份持仓分析报告')).toBe('report')
    expect(classifyTask('我的持仓需要再平衡吗')).toBe('portfolio-review')
    expect(classifyTask('记录一条观察记录')).toBe('watchlist-research')
    expect(classifyTask('股息率应该怎么算')).toBe('qa')
  })

  test('hasNumericClaim：数字+单位/货币才算数据结论', () => {
    expect(hasNumericClaim('该标的股息率为 3.5%')).toBe(true)
    expect(hasNumericClaim('估值约 12倍')).toBe(true)
    expect(hasNumericClaim('长期投资应分散配置，不构成投资建议')).toBe(false)
  })

  test('verify：合规命中进入 complianceIssues', async () => {
    const res = await verifyNode(
      makeState({ draftAnswer: '这只标的必然上涨，可以放心持有。' })
    )
    expect(res.complianceIssues).toContain('合规表述：概率承诺')
    expect(res.trace?.[0]).toMatchObject({ node: 'verify', event: 'failed' })
  })

  test('verify：证据要求按 taskKind 区分，纯方法论 qa 不要求', async () => {
    const numericQa = await verifyNode(
      makeState({ taskKind: 'qa', draftAnswer: '该标的股息率 3.5%。' })
    )
    expect(numericQa.structureIssues).toContain(
      '缺少证据台账：未调用任何工具即给出数据/报告结论'
    )
    const pureQa = await verifyNode(
      makeState({
        taskKind: 'qa',
        draftAnswer: '长期投资应分散配置，不构成投资建议。'
      })
    )
    expect(pureQa.structureIssues).toEqual([])
    const review = await verifyNode(
      makeState({
        taskKind: 'portfolio-review',
        draftAnswer: '持仓结构整体均衡。'
      })
    )
    expect(review.structureIssues).toContain(
      '缺少证据台账：未调用任何工具即给出数据/报告结论'
    )
  })

  test('verify：证据时点校验（缺失 / 未来 / 失败条目跳过）', async () => {
    const missing = await verifyNode(
      makeState({
        taskKind: 'portfolio-review',
        draftAnswer: '持仓结构整体均衡。',
        evidence: [
          {
            tool: 'get_portfolio_snapshot',
            risk: 'network',
            argsDigest: 'abc',
            bytes: 10
          }
        ]
      })
    )
    expect(
      missing.structureIssues?.some((s) => s.includes('证据时点缺失'))
    ).toBe(true)

    const future = await verifyNode(
      makeState({
        taskKind: 'portfolio-review',
        draftAnswer: '持仓结构整体均衡。',
        evidence: [
          {
            tool: 'get_portfolio_snapshot',
            risk: 'network',
            argsDigest: 'abc',
            bytes: 10,
            asOf: '2999-01-01T00:00:00+08:00'
          }
        ]
      })
    )
    expect(
      future.structureIssues?.some((s) => s.includes('晚于当前时间'))
    ).toBe(true)

    const failedCall = await verifyNode(
      makeState({
        taskKind: 'portfolio-review',
        draftAnswer: '持仓结构整体均衡。',
        evidence: [
          {
            tool: 'get_portfolio_snapshot',
            risk: 'network',
            argsDigest: 'abc',
            bytes: 10,
            errorCode: 'NO_DATA'
          }
        ]
      })
    )
    expect(failedCall.structureIssues).toEqual([])
  })

  test('verify：报告类结构检查（缺免责声明关键词 → structureIssues）', async () => {
    const now = new Date().toISOString()
    const bad = await verifyNode(
      makeState({
        taskKind: 'report',
        draftAnswer: '测试报告正文。',
        evidence: [
          {
            tool: 'load_skill',
            risk: 'read',
            argsDigest: 'abc',
            bytes: 10,
            asOf: now
          }
        ]
      })
    )
    expect(bad.structureIssues?.some((s) => s.includes('报告结构'))).toBe(true)
    expect(bad.structureIssues?.some((s) => s.includes('不构成'))).toBe(true)

    const good = await verifyNode(
      makeState({
        taskKind: 'report',
        draftAnswer: '测试报告正文。不构成投资建议，市场有风险。',
        evidence: [
          {
            tool: 'load_skill',
            risk: 'read',
            argsDigest: 'abc',
            bytes: 10,
            asOf: now
          }
        ]
      })
    )
    expect(good.structureIssues).toEqual([])
  })

  test('网关：风险标签覆盖 12 个工具，证据记账含 asOf / cached / 失败码', async () => {
    const names = agentTools.map((t) => t.name).sort()
    expect(Object.keys(TOOL_RISK).sort()).toEqual(names)
    expect(TOOL_RISK.write_doc).toBe('write')
    expect(TOOL_RISK.load_skill).toBe('read')

    startGateway()
    const first = await loadSkillTool.invoke({ name: 'stock-analytics' })
    expect(JSON.parse(first).ok).toBe(true)
    const second = JSON.parse(
      await loadSkillTool.invoke({ name: 'stock-analytics' })
    )
    expect(second.meta.cached).toBe(true)

    const gw = getGateway()
    expect(gw?.stepsUsed).toBe(2)
    expect(gw?.evidence).toHaveLength(2)
    expect(gw?.evidence[0]).toMatchObject({ tool: 'load_skill', risk: 'read' })
    expect(gw?.evidence[0].asOf).toBeDefined()
    expect(gw?.evidence[0].argsDigest.length).toBe(16)
    expect(gw?.evidence[1].cached).toBe(true)
  })

  test('graphInputSchema：空问题被拒绝', () => {
    expect(() => graphInputSchema.parse({ question: '   ' })).toThrow()
  })
})

describe('图运行时 · 端到端（回放模型）', () => {
  test('失败→修订→通过：合规命中触发 revise，第二稿通过且标已修订', async () => {
    const result = await runWithReplay(
      [
        { text: '这只标的必然上涨，可以放心持有。' },
        { text: '长期投资应分散配置，以上分析不构成投资建议。' }
      ],
      '这只标的值得长期持有吗'
    )
    expect(result.revised).toBe(true)
    expect(result.state.revisionCount).toBe(1)
    expect(result.state.degraded).toBe(false)
    expect(result.state.complianceIssues).toEqual([])
    expect(result.answer).toBe('长期投资应分散配置，以上分析不构成投资建议。')
    expect(result.state.trace.map((t) => t.node)).toEqual([
      'route',
      'agent',
      'verify',
      'revise',
      'agent',
      'verify',
      'finalize'
    ])
    expect(result.state.trace.at(-1)).toMatchObject({
      node: 'finalize',
      event: 'revised'
    })
  })

  test('超限降级：修订后仍命中合规 → degraded + uncertain，不再修订', async () => {
    const result = await runWithReplay(
      [
        { text: '大概率上涨，建议持有。' },
        { text: '大概率上涨，仍建议持有。' }
      ],
      '这只标的值得长期持有吗'
    )
    expect(result.state.revisionCount).toBe(1)
    expect(result.state.degraded).toBe(true)
    expect(result.state.complianceIssues).toContain('合规表述：概率承诺')
    expect(result.state.uncertainty).toContain('校验未通过（已修订仍失败）')
    expect(result.state.trace.at(-1)).toMatchObject({
      node: 'finalize',
      event: 'degraded'
    })
  })

  test('工具证据 + 数据结论 qa：证据非空且时点有效则通过', async () => {
    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'load_skill',
              args: { name: 'stock-analytics' }
            }
          ]
        },
        { text: '根据方法论，该标的股息率 3.5%，不构成投资建议。' }
      ],
      '帮我看看这个标的的股息率'
    )
    expect(result.state.degraded).toBe(false)
    expect(result.state.structureIssues).toEqual([])
    expect(result.state.stepsUsed).toBe(1)
    expect(result.state.evidence).toHaveLength(1)
    expect(result.state.evidence[0]).toMatchObject({
      tool: 'load_skill',
      risk: 'read'
    })
    expect(result.state.evidence[0].asOf).toBeDefined()
    expect(result.state.trace.map((t) => t.node)).toEqual([
      'route',
      'agent',
      'verify',
      'finalize'
    ])
    // 终态可 JSON 序列化（§5.5）
    expect(JSON.parse(JSON.stringify(result.state))).toEqual(result.state)
  })

  test('write_doc 延迟写 + 审批通过 + commit 落盘', async () => {
    const name = tempName('__graph_write')
    const content = '# 图运行时观察\n\n内容\n'
    const file = join(WATCHLIST_DIR, name)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file)

    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'write_doc',
              args: { dir: 'watchlist', name, content }
            }
          ]
        },
        { text: '已记录观察。' }
      ],
      '请写入一条观察记录',
      { allowWrite: true }
    )

    expect(result.state.pendingWrites).toHaveLength(1)
    expect(result.state.pendingWrites[0].content).toBe(content)
    expect(result.state.approvalResult).toMatchObject({
      required: true,
      approved: true
    })
    expect(result.state.trace.map((t) => `${t.node}:${t.event}`)).toEqual([
      'route:done',
      'agent:done',
      'verify:passed',
      'approval:approved',
      'commit:written',
      'finalize:done'
    ])
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe(content)
  })

  test('write_doc 未授权：不落盘，标记未落盘', async () => {
    const name = tempName('__graph_denied')
    const file = join(WATCHLIST_DIR, name)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file)

    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'write_doc',
              args: { dir: 'watchlist', name, content: '不应落盘' }
            }
          ]
        },
        { text: '已尝试记录观察。' }
      ],
      '请写入一条观察记录'
    )

    expect(result.state.approvalResult).toMatchObject({
      required: true,
      approved: false
    })
    expect(result.state.uncertainty).toContain('未落盘')
    expect(result.state.trace.map((t) => `${t.node}:${t.event}`)).toContain(
      'approval:rejected'
    )
    expect(existsSync(file)).toBe(false)
  })

  test('报告类：缺免责声明 → verify 失败 → 修订重写提案 → commit 落盘正确内容', async () => {
    const name = tempName('__graph_report')
    const badContent = '# 测试报告\n\n正文内容。\n'
    const goodContent =
      '# 测试报告\n\n正文内容。\n\n不构成投资建议，市场有风险。\n'
    const file = join(REPORTS_DIR, name)
    mkdirSync(REPORTS_DIR, { recursive: true })
    track(file)

    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'write_doc',
              args: { dir: 'reports', name, content: badContent }
            }
          ]
        },
        { text: '报告已生成。' },
        {
          toolCalls: [
            {
              id: 'call_2',
              name: 'write_doc',
              args: { dir: 'reports', name, content: goodContent }
            }
          ]
        },
        { text: '已按结构检查修订报告。' }
      ],
      '请写一份测试报告',
      { allowWrite: true }
    )

    expect(result.state.revisionCount).toBe(1)
    expect(result.state.degraded).toBe(false)
    expect(result.state.pendingWrites).toHaveLength(1)
    expect(result.state.pendingWrites[0].content).toBe(goodContent)
    expect(result.state.trace.map((t) => `${t.node}:${t.event}`)).toEqual([
      'route:done',
      'agent:done',
      'verify:failed',
      'revise:retry',
      'agent:done',
      'verify:passed',
      'approval:approved',
      'commit:written',
      'finalize:revised'
    ])
    expect(readFileSync(file, 'utf-8')).toBe(goodContent)
  })
})
