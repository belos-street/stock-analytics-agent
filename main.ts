#!/usr/bin/env bun

/**
 * Stock Analytics Skill V3.0 - 薄入口
 *
 * 只做参数解析与分发：
 * - AI agent 模式（--agent / --ask）→ src/agent/
 * - 数据查询模式（-s/-f/--hk/...）→ src/cli/
 *
 * 约定：stdout 只输出数据，标题、提示、错误一律走 stderr，
 * 保证输出可被大模型或管道直接解析。
 */

import chalk from 'chalk'
import { buildProgram } from './src/cli/program'
import { runQuery, printUsage } from './src/cli/query'

async function main() {
  const options = buildProgram()

  if (options.out && !options.ask) {
    console.error('--out 仅与 --ask 搭配使用')
    process.exit(1)
  }

  // AI agent 模式
  if (options.agent || options.ask || options.resume) {
    const runtime: 'legacy' | 'graph' | null =
      options.runtime === 'graph'
        ? 'graph'
        : options.runtime === 'legacy'
          ? 'legacy'
          : null
    if (!runtime) {
      console.error('--runtime 仅支持 legacy | graph')
      process.exit(1)
    }
    if (options.resume && runtime !== 'graph') {
      console.error('--resume 仅支持 --runtime graph')
      process.exit(1)
    }
    try {
      const { askOnce, chatLoop, resumeOnce } =
        await import('./src/agent/runtime/run')
      const runOptions = {
        allowWrite: options.allowWrite,
        noWrite: options.write === false,
        runtime
      }
      if (options.resume) {
        console.log(await resumeOnce(options.resume, runOptions))
      } else if (options.ask) {
        console.log(await askOnce(options.ask, options.out, runOptions))
      } else {
        await chatLoop(runOptions)
      }
    } catch (error) {
      console.error(
        chalk.red(
          `启动 AI 助手失败：${error instanceof Error ? error.message : String(error)}`
        )
      )
      process.exit(1)
    }
    return
  }

  // 数据查询模式
  const hasOptions =
    options.stocks ||
    options.funds ||
    options.hk ||
    options.us ||
    options.dividend ||
    options.kline ||
    options.search

  if (!hasOptions) {
    printUsage()
    process.exit(1)
  }

  await runQuery(options)
}

main()
