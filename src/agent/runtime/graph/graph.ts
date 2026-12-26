/**
 * 图组装（P6/P7 · §5.3）：route → agent → verify → revise / approval → commit → finalize。
 * P7 带 checkpointer（默认 BunSqliteSaver 落 `.agent-sessions/`）以支持 approval interrupt + --resume。
 */

import {
  END,
  START,
  StateGraph,
  type BaseCheckpointSaver
} from '@langchain/langgraph'
import { InvestGraphState } from './state'
import {
  approvalNode,
  commitNode,
  createAgentNode,
  finalizeNode,
  reviseNode,
  routeNode,
  verifyNode
} from './nodes'

export interface BuildInvestGraphOptions {
  /** 运行时上下文（日期 / 交易日），由 run 层每轮生成 */
  runtimeContext?: string
  /** false 时过滤 write_doc 并省略写文件段落（--no-write） */
  writeEnabled?: boolean
  /** REPL 历史（最近若干轮，不含当前问题） */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  /** 持久化 checkpointer（P7）；不传则无状态编译（仅测试 / 一次性运行） */
  checkpointer?: BaseCheckpointSaver
}

export function buildInvestGraph(options: BuildInvestGraphOptions = {}) {
  const builder = new StateGraph(InvestGraphState)
    .addNode('route', routeNode)
    .addNode(
      'agent',
      createAgentNode({
        runtimeContext: options.runtimeContext,
        writeEnabled: options.writeEnabled,
        history: options.history
      })
    )
    .addNode('verify', verifyNode)
    .addNode('revise', reviseNode)
    .addNode('approval', approvalNode)
    .addNode('commit', commitNode)
    .addNode('finalize', finalizeNode)
    .addEdge(START, 'route')
    .addEdge('route', 'agent')
    .addEdge('agent', 'verify')
    .addConditionalEdges(
      'verify',
      (state) => {
        const failed =
          state.complianceIssues.length > 0 || state.structureIssues.length > 0
        if (failed) {
          return state.revisionCount < state.maxReplan ? 'revise' : 'finalize'
        }
        return state.pendingWrites.length > 0 ? 'approval' : 'finalize'
      },
      ['revise', 'approval', 'finalize']
    )
    .addEdge('revise', 'agent')
    .addConditionalEdges(
      'approval',
      (state) =>
        state.approvalResult?.approved === true ? 'commit' : 'finalize',
      ['commit', 'finalize']
    )
    .addEdge('commit', 'finalize')
    .addEdge('finalize', END)
  return options.checkpointer
    ? builder.compile({ checkpointer: options.checkpointer })
    : builder.compile()
}
