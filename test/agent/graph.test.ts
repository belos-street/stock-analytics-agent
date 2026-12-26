import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  Annotation,
  Command,
  END,
  START,
  StateGraph,
  interrupt
} from '@langchain/langgraph'
import { WATCHLIST_DIR, REPORTS_DIR } from '../../src/core/paths'
import {
  agentTools,
  governTool,
  loadSkillTool,
  resetToolRuntime
} from '../../src/agent/tools'
import {
  configureWritePolicy,
  resetWritePolicy
} from '../../src/agent/tools/docs'
import {
  TOOL_RISK,
  getGateway,
  startGateway,
  stopGateway
} from '../../src/agent/tools/gateway'
import { BunSqliteSaver } from '../../src/agent/runtime/graph/checkpointer'
import { buildInvestGraph } from '../../src/agent/runtime/graph/graph'
import {
  classifyTask,
  hasNumericClaim,
  verifyNode
} from '../../src/agent/runtime/graph/nodes'
import {
  resumeInvestGraph,
  runInvestGraph
} from '../../src/agent/runtime/graph/runner'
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

/** 用回放服务器跑一次图；默认注入内存 checkpointer，屏蔽 runner 的 stderr 摘要 */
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
    return await runInvestGraph(question, {
      checkpointer: new BunSqliteSaver(':memory:'),
      ...options
    })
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

  test('网关：预算拒绝不计入 stepsUsed 与证据台账（stepsUsed ≤ maxSteps）', async () => {
    resetToolRuntime()
    startGateway()
    const stub = governTool('stub', async () => 'ok')
    // 逐次调用以验证预算计数（顺序执行是断言前提）
    for (let i = 0; i < 13; i++) {
      // eslint-disable-next-line no-await-in-loop
      await stub({ i })
    }
    const gw = getGateway()
    expect(gw?.stepsUsed).toBe(12)
    expect(gw?.evidence).toHaveLength(12)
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

  test('write_doc 未授权（非 TTY 无 --allow-write）：CONFIRMATION_REQUIRED 不落盘不挂起', async () => {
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
      approved: false,
      note: 'CONFIRMATION_REQUIRED'
    })
    expect(result.state.uncertainty).toContain('CONFIRMATION_REQUIRED')
    expect(result.state.trace.map((t) => `${t.node}:${t.event}`)).toContain(
      'approval:confirmation_required'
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

describe('图运行时 · P7 审批中断与恢复（sqlite checkpointer）', () => {
  /** 直接用图 + 内存/文件 saver 跑到 approval 中断，返回中断前状态值 */
  async function pauseWithPendingWrite(
    checkpointer: BunSqliteSaver,
    threadId: string,
    name: string,
    content = '待审批内容'
  ): Promise<InvestGraphStateValue> {
    const server = startReplayServer([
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
    ])
    useReplayEnv(server.baseURL)
    const originalError = console.error
    console.error = () => {}
    const graph = buildInvestGraph({ checkpointer })
    const config = { configurable: { thread_id: threadId } }
    resetToolRuntime()
    configureWritePolicy({ defer: true, confirm: async () => true })
    startGateway()
    try {
      await graph.invoke({ question: '请写入一条观察记录' }, config)
    } finally {
      stopGateway()
      resetWritePolicy()
      console.error = originalError
      server.stop()
    }
    const snapshot = await graph.getState(config)
    return snapshot.values as unknown as InvestGraphStateValue
  }

  test('BunSqliteSaver：interrupt → resume 往返、list 与 deleteThread', async () => {
    const saver = new BunSqliteSaver(':memory:')
    const MiniState = Annotation.Root({
      value: Annotation<string>({ reducer: (_a, b) => b, default: () => '' })
    })
    const graph = new StateGraph(MiniState)
      .addNode('ask', async () => {
        const resume = interrupt({ action: 'write', target: 'x' })
        return { value: JSON.stringify(resume) }
      })
      .addEdge(START, 'ask')
      .addEdge('ask', END)
      .compile({ checkpointer: saver })
    const config = { configurable: { thread_id: 't-1' } }

    const first = (await graph.invoke({}, config)) as unknown as Record<
      string,
      unknown
    >
    expect(Array.isArray(first['__interrupt__'])).toBe(true)
    const snapshot = await graph.getState(config)
    expect(snapshot.next).toContain('ask')

    const second = (await graph.invoke(
      new Command({ resume: { approved: true } }),
      config
    )) as unknown as { value: string }
    expect(second.value).toContain('"approved":true')

    const tuples: unknown[] = []
    for await (const tuple of saver.list(config)) tuples.push(tuple)
    expect(tuples.length).toBeGreaterThan(0)

    await saver.deleteThread('t-1')
    expect(await saver.getTuple(config)).toBeUndefined()
    saver.close()
  })

  test('TTY 确认通过：interrupt → confirmWrite → resume → commit 落盘', async () => {
    const name = tempName('__graph_confirm')
    const file = join(WATCHLIST_DIR, name)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file)

    const confirmCalls: Array<{ path: string; overwrite: boolean }> = []
    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'write_doc',
              args: { dir: 'watchlist', name, content: '确认通过' }
            }
          ]
        },
        { text: '已记录观察。' }
      ],
      '请写入一条观察记录',
      {
        confirmPrompt: async (pending) => {
          confirmCalls.push({
            path: pending.path,
            overwrite: pending.overwrite
          })
          return true
        }
      }
    )

    expect(confirmCalls).toEqual([
      { path: `watchlist/${name}`, overwrite: false }
    ])
    expect(result.state.approvalResult).toMatchObject({
      required: true,
      approved: true,
      by: 'user'
    })
    expect(result.state.trace.find((t) => t.node === 'approval')).toMatchObject(
      { event: 'approved', resumed: true }
    )
    expect(result.state.trace.map((t) => `${t.node}:${t.event}`)).toEqual([
      'route:done',
      'agent:done',
      'verify:passed',
      'approval:approved',
      'commit:written',
      'finalize:done'
    ])
    expect(readFileSync(file, 'utf-8')).toBe('确认通过')
    expect(result.threadId.length).toBeGreaterThan(0)
  })

  test('TTY 确认拒绝：不落盘，trace 标 rejected 且带 resumed', async () => {
    const name = tempName('__graph_reject')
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
              args: { dir: 'watchlist', name, content: '应被拒绝' }
            }
          ]
        },
        { text: '已尝试记录观察。' }
      ],
      '请写入一条观察记录',
      { confirmPrompt: async () => false }
    )

    expect(result.state.approvalResult).toMatchObject({
      required: true,
      approved: false
    })
    expect(result.state.uncertainty).toContain('未落盘')
    expect(result.state.trace.find((t) => t.node === 'approval')).toMatchObject(
      { event: 'rejected', resumed: true }
    )
    expect(result.state.trace.map((t) => t.node)).not.toContain('commit')
    expect(existsSync(file)).toBe(false)
  })

  test('多条 pending 逐条审批：确认两次后全部落盘', async () => {
    const name1 = tempName('__graph_multi1')
    const name2 = tempName('__graph_multi2')
    const file1 = join(WATCHLIST_DIR, name1)
    const file2 = join(WATCHLIST_DIR, name2)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file1)
    track(file2)

    const confirmCalls: string[] = []
    const result = await runWithReplay(
      [
        {
          toolCalls: [
            {
              id: 'call_1',
              name: 'write_doc',
              args: { dir: 'watchlist', name: name1, content: '文件一' }
            },
            {
              id: 'call_2',
              name: 'write_doc',
              args: { dir: 'watchlist', name: name2, content: '文件二' }
            }
          ]
        },
        { text: '已记录两条观察。' }
      ],
      '请写入一条观察记录',
      {
        confirmPrompt: async (pending) => {
          confirmCalls.push(pending.path)
          return true
        }
      }
    )

    expect(confirmCalls.sort()).toEqual(
      [`watchlist/${name1}`, `watchlist/${name2}`].sort()
    )
    expect(result.state.pendingWrites).toHaveLength(2)
    expect(result.state.approvalResult).toMatchObject({
      required: true,
      approved: true
    })
    const approvalTrace = result.state.trace.find(
      (t) => t.node === 'approval'
    ) as { decisions?: Array<{ approved?: boolean }> } | undefined
    expect(approvalTrace?.decisions).toHaveLength(2)
    expect(readFileSync(file1, 'utf-8')).toBe('文件一')
    expect(readFileSync(file2, 'utf-8')).toBe('文件二')
  })

  test('跨实例恢复（模拟进程重启）：不重跑 agent、evidence 一致、commit 落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p7-graph-'))
    track(dir)
    const dbPath = join(dir, 'checkpoints.sqlite')
    const threadId = 'thread-resume-1'
    const name = tempName('__graph_resume')
    const content = '# 恢复测试\n\n内容\n'
    const file = join(WATCHLIST_DIR, name)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file)

    const originalError = console.error
    console.error = () => {}
    try {
      const saver1 = new BunSqliteSaver(dbPath)
      const before = await pauseWithPendingWrite(
        saver1,
        threadId,
        name,
        content
      )
      saver1.close()

      expect(before.evidence).toHaveLength(1)
      expect(before.pendingWrites).toHaveLength(1)
      expect(existsSync(file)).toBe(false)
      // 中断前 trace 停在 verify
      expect(before.trace.map((t) => `${t.node}:${t.event}`)).toEqual([
        'route:done',
        'agent:done',
        'verify:passed'
      ])

      // 新 saver 实例（等价新进程）：不需要回放模型，agent 不重跑
      const saver2 = new BunSqliteSaver(dbPath)
      const confirmCalls: string[] = []
      try {
        const resumed = await resumeInvestGraph(threadId, {
          checkpointer: saver2,
          confirmPrompt: async (pending) => {
            confirmCalls.push(pending.path)
            return true
          }
        })
        expect(confirmCalls).toEqual([`watchlist/${name}`])
        expect(resumed.state.evidence).toEqual(before.evidence)
        expect(resumed.state.pendingWrites).toEqual(before.pendingWrites)
        expect(resumed.state.approvalResult).toMatchObject({
          required: true,
          approved: true
        })
        expect(resumed.state.trace.map((t) => `${t.node}:${t.event}`)).toEqual([
          'route:done',
          'agent:done',
          'verify:passed',
          'approval:approved',
          'commit:written',
          'finalize:done'
        ])
        expect(
          resumed.state.trace.find((t) => t.node === 'approval')
        ).toMatchObject({ resumed: true })
        expect(readFileSync(file, 'utf-8')).toBe(content)
        expect(resumed.streamed).toBe(false)
      } finally {
        saver2.close()
      }
    } finally {
      console.error = originalError
    }
  })

  test('resumeInvestGraph：非 TTY 无 --allow-write 直接 CONFIRMATION_REQUIRED', async () => {
    const name = tempName('__graph_resume_denied')
    const file = join(WATCHLIST_DIR, name)
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    track(file)

    const saver = new BunSqliteSaver(':memory:')
    const threadId = 'thread-resume-denied'
    const before = await pauseWithPendingWrite(saver, threadId, name)
    expect(before.pendingWrites).toHaveLength(1)

    await expect(
      resumeInvestGraph(threadId, { checkpointer: saver, writeEnabled: true })
    ).rejects.toThrow('CONFIRMATION_REQUIRED')
    expect(existsSync(file)).toBe(false)
    saver.close()
  })
})
