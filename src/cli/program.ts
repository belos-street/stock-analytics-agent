/**
 * CLI 参数定义（commander program 构建）
 * 从 main.ts 抽离，保持入口文件为纯分发逻辑。
 */

import { Command } from 'commander'

/** CLI 解析后的选项（类型化，避免散落的 any） */
export interface CliOptions {
  stocks: string
  funds: string
  hk: string
  us: string
  dividend: string
  kline: string
  period: string
  search: string
  format: 'json' | 'table' | 'csv'
  pretty: boolean
  agent: boolean
  ask: string
  out: string
  allowWrite: boolean
  /** commander 的 `--no-write` 产出 write=false（省略时为 true） */
  write: boolean
  /** Agent 运行时：legacy（默认）| graph */
  runtime: string
  /** 恢复暂停在审批处的图会话（thread_id） */
  resume: string
}

/** 构建并解析 CLI program，返回类型化选项 */
export function buildProgram(): CliOptions {
  const program = new Command()

  program
    .name('stock-analytics')
    .description('股市投资分析助手 V4.0')
    .version('4.0.0')
    .option(
      '-s, --stocks <codes>',
      'A股/ETF/指数代码列表（逗号分隔，sh/sz前缀可省略）',
      ''
    )
    .option('-f, --funds <codes>', '基金代码列表（逗号分隔）', '')
    .option('--hk <codes>', '港股代码列表（逗号分隔）', '')
    .option('--us <codes>', '美股代码列表（逗号分隔）', '')
    .option('--dividend <codes>', '查询股息率（逗号分隔多个代码）', '')
    .option('--kline <code>', '查询K线数据', '')
    .option('--period <period>', 'K线周期: daily | weekly | monthly', 'daily')
    .option('--search <keyword>', '搜索股票/基金', '')
    .option('-o, --format <type>', '输出格式: json | table | csv', 'json')
    .option('--pretty', 'JSON美化输出', false)
    .option('--agent', '进入 AI 投资分析对话（需配置 .env 的 LLM 密钥）')
    .option('--ask <question>', '向 AI 投资分析助手提单个问题')
    .option('--out <path>', '将 --ask 的最终回答写入 markdown 文件', '')
    .option('--allow-write', '非 TTY 下放行模型自发的 write_doc 写入', false)
    .option('--no-write', '本轮禁用 write_doc（不向模型提供写工具）')
    .option(
      '--runtime <runtime>',
      'Agent 运行时：graph（默认，StateGraph + 校验 + 审批恢复）| legacy（直接工具循环，兼容回退）',
      'graph'
    )
    .option(
      '--resume <threadId>',
      '恢复暂停在审批处的图会话（需 --runtime graph；TTY 交互确认，非 TTY 需 --allow-write）',
      ''
    )
    .parse(process.argv)

  return program.opts<CliOptions>()
}
