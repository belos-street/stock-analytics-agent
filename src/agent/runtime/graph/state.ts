/**
 * 图运行时 State（P6 · §5.5）：外层 StateGraph 的共享状态。
 * Annotation.Root 定义 reducer / 默认值，Zod 约束图输入与终态形状（双重约束）。
 * State 只放可 JSON 序列化数据：不放 SDK 实例 / 函数 / 完整消息链。
 */

import { Annotation } from '@langchain/langgraph'
import { z } from 'zod'
import type { PendingWrite } from '../../tools/docs'
import type { EvidenceItem } from '../../tools/gateway'

export type TaskKind =
  | 'qa'
  | 'report'
  | 'portfolio-review'
  | 'watchlist-research'

export interface ApprovalResult {
  required: boolean
  approved?: boolean
  by?: string
  note?: string
}

export interface TraceEntry {
  node: string
  event: string
  [key: string]: unknown
}

export const InvestGraphState = Annotation.Root({
  threadId: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  taskKind: Annotation<TaskKind>({
    reducer: (_a, b) => b,
    default: () => 'qa'
  }),
  question: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  historySummary: Annotation<string>({
    reducer: (_a, b) => b,
    default: () => ''
  }),
  draftAnswer: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  evidence: Annotation<EvidenceItem[]>({
    reducer: (a, b) => a.concat(b),
    default: () => []
  }),
  pendingWrites: Annotation<PendingWrite[]>({
    reducer: (a, b) => {
      // 同路径后写覆盖先写：revise 重写同一文件不产生重复提案
      const byPath = new Map(a.map((w) => [w.path, w]))
      for (const w of b) byPath.set(w.path, w)
      return [...byPath.values()]
    },
    default: () => []
  }),
  // 注意：LangGraph 节点名不能与 State 字段同名（节点叫 approval），故字段用 approvalResult
  approvalResult: Annotation<ApprovalResult | null>({
    reducer: (_a, b) => b,
    default: () => null
  }),
  trace: Annotation<TraceEntry[]>({
    reducer: (a, b) => a.concat(b),
    default: () => []
  }),
  revisionCount: Annotation<number>({
    reducer: (_a, b) => b,
    default: () => 0
  }),
  maxReplan: Annotation<number>({ reducer: (_a, b) => b, default: () => 1 }),
  stepsUsed: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  maxSteps: Annotation<number>({ reducer: (_a, b) => b, default: () => 12 }),
  elapsedMs: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  cost: Annotation<number | null>({
    reducer: (_a, b) => b,
    default: () => null
  }),
  complianceIssues: Annotation<string[]>({
    reducer: (_a, b) => b,
    default: () => []
  }),
  structureIssues: Annotation<string[]>({
    reducer: (_a, b) => b,
    default: () => []
  }),
  degraded: Annotation<boolean>({
    reducer: (_a, b) => b,
    default: () => false
  }),
  uncertainty: Annotation<string>({ reducer: (_a, b) => b, default: () => '' })
})

export type InvestGraphStateValue = typeof InvestGraphState.State

/** 图输入（Zod 校验边界，与 Annotation.Root 双重约束） */
export const graphInputSchema = z.object({
  question: z.string().trim().min(1, 'question 不能为空'),
  threadId: z.string().optional(),
  historySummary: z.string().optional()
})

export type GraphInput = z.infer<typeof graphInputSchema>

const evidenceSchema = z.object({
  tool: z.string(),
  risk: z.enum(['read', 'network', 'write']),
  argsDigest: z.string(),
  asOf: z.string().optional(),
  asOfKind: z.string().optional(),
  bytes: z.number(),
  errorCode: z.string().optional(),
  cached: z.boolean().optional()
})

const pendingWriteSchema = z.object({
  path: z.string(),
  dir: z.enum(['watchlist', 'reports']),
  name: z.string(),
  content: z.string(),
  bytes: z.number(),
  overwrite: z.boolean()
})

/** 终态 Zod 校验（finalize 节点与单测使用） */
export const graphStateSchema = z.object({
  threadId: z.string(),
  taskKind: z.enum(['qa', 'report', 'portfolio-review', 'watchlist-research']),
  question: z.string(),
  historySummary: z.string(),
  draftAnswer: z.string(),
  evidence: z.array(evidenceSchema),
  pendingWrites: z.array(pendingWriteSchema),
  approvalResult: z
    .object({
      required: z.boolean(),
      approved: z.boolean().optional(),
      by: z.string().optional(),
      note: z.string().optional()
    })
    .nullable(),
  trace: z
    .object({ node: z.string(), event: z.string() })
    .catchall(z.unknown())
    .array(),
  revisionCount: z.number(),
  maxReplan: z.number(),
  stepsUsed: z.number(),
  maxSteps: z.number(),
  elapsedMs: z.number(),
  cost: z.number().nullable(),
  complianceIssues: z.array(z.string()),
  structureIssues: z.array(z.string()),
  degraded: z.boolean(),
  uncertainty: z.string()
})
