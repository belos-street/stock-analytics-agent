import { describe, expect, test } from 'bun:test'
import {
  COMPACT_THRESHOLD,
  KEEP_ROUNDS,
  SUMMARY_MAX_CHARS,
  compactHistory,
  estimateChars,
  type ChatMessage
} from '../../src/agent/runtime/compact'

/** 构造 n 轮对话（每轮 user + assistant 各一条） */
function rounds(n: number, charsPerMessage: number): ChatMessage[] {
  const history: ChatMessage[] = []
  for (let i = 0; i < n; i++) {
    history.push({
      role: 'user',
      content: `问${i}` + 'x'.repeat(charsPerMessage)
    })
    history.push({
      role: 'assistant',
      content: `答${i}` + 'y'.repeat(charsPerMessage)
    })
  }
  return history
}

describe('REPL 上下文压缩（§3.2）', () => {
  test('1. estimateChars 累加全部消息字数', () => {
    expect(estimateChars([])).toBe(0)
    expect(
      estimateChars([
        { role: 'user', content: 'abc' },
        { role: 'assistant', content: '中文四字' }
      ])
    ).toBe(7)
  })

  test('2. 未超阈值不压缩、不调用摘要器', async () => {
    const history = rounds(3, 10)
    let called = 0
    const result = await compactHistory(history, async () => {
      called += 1
      return '摘要'
    })
    expect(called).toBe(0)
    expect(result.summary).toBeUndefined()
    expect(result.history).toBe(history)
    expect(result.beforeChars).toBe(result.afterChars)
  })

  test('3. 超阈值压缩：保留最近 2 轮原文，更早历史替换为摘要', async () => {
    const history = rounds(5, 4000)
    expect(estimateChars(history)).toBeGreaterThan(COMPACT_THRESHOLD)
    let transcript = ''
    const summary = '早前讨论了招商银行与中国移动的持仓结论。'
    const result = await compactHistory(history, async (text) => {
      transcript = text
      return summary
    })
    expect(result.summary).toBe(summary)
    expect(result.history).toHaveLength(1 + KEEP_ROUNDS * 2)
    expect(result.history[0].role).toBe('assistant')
    expect(result.history[0].content).toContain(summary)
    expect(result.history.slice(1)).toEqual(history.slice(-KEEP_ROUNDS * 2))
    expect(transcript).toContain('问0')
    expect(transcript).not.toContain('问4')
    expect(result.afterChars).toBeLessThan(result.beforeChars)
  })

  test('4. 摘要超长截断到 600 字', async () => {
    const history = rounds(5, 4000)
    const result = await compactHistory(history, async () => '摘'.repeat(1000))
    expect(result.summary?.length).toBe(SUMMARY_MAX_CHARS)
  })

  test('5. 轮数不超过保留轮数时不压缩（无可压缩的更早历史）', async () => {
    const history = rounds(2, 20000)
    expect(estimateChars(history)).toBeGreaterThan(COMPACT_THRESHOLD)
    let called = 0
    const result = await compactHistory(history, async () => {
      called += 1
      return '摘要'
    })
    expect(called).toBe(0)
    expect(result.history).toBe(history)
    expect(result.summary).toBeUndefined()
  })

  test('6. 摘要为空串时不压缩', async () => {
    const history = rounds(5, 4000)
    const result = await compactHistory(history, async () => '   ')
    expect(result.history).toBe(history)
    expect(result.summary).toBeUndefined()
  })
})
