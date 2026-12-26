import { describe, expect, test } from 'bun:test'
import { fail, localISO, ok } from '../../src/core/envelope'
import {
  parseToolOutput,
  renderTraceDiagnostics,
  type ToolCallRecord
} from '../../src/agent/runtime/trace'

const meta = {
  source: 'test',
  asOf: localISO(),
  asOfKind: 'fetch' as const,
  fetchedAt: localISO()
}

describe('trace 诊断（§3.3）', () => {
  test('1. parseToolOutput：成功信封记字节数，无 errorCode / cached', () => {
    const out = ok({ v: 1 }, meta)
    const parsed = parseToolOutput(out)
    expect(parsed.bytes).toBe(Buffer.byteLength(out, 'utf-8'))
    expect(parsed.errorCode).toBeUndefined()
    expect(parsed.cached).toBeUndefined()
  })

  test('2. parseToolOutput：cached 信封与失败信封', () => {
    const cached = ok({ v: 1 }, { ...meta, cached: true })
    expect(parseToolOutput(cached).cached).toBe(true)
    const failed = fail('CONFIRMATION_REQUIRED', '需授权')
    expect(parseToolOutput(failed).errorCode).toBe('CONFIRMATION_REQUIRED')
  })

  test('3. parseToolOutput：ToolMessage 形状取 content；非 JSON 只记字节', () => {
    const envelope = ok({ v: 1 }, meta)
    const viaMessage = parseToolOutput({ content: envelope })
    expect(viaMessage.bytes).toBe(Buffer.byteLength(envelope, 'utf-8'))
    expect(parseToolOutput('plain text').bytes).toBe(10)
  })

  test('4. renderTraceDiagnostics：ok / cached / error 三种状态', () => {
    const calls: ToolCallRecord[] = [
      { name: 'get_stock_quote', input: {}, ms: 120, bytes: 1400 },
      { name: 'read_doc', input: {}, ms: 8, bytes: 512, cached: true },
      {
        name: 'write_doc',
        input: {},
        ms: 200,
        bytes: 300,
        errorCode: 'CONFIRMATION_REQUIRED'
      }
    ]
    expect(renderTraceDiagnostics(calls)).toBe(
      [
        '[trace] get_stock_quote 120ms 1.4KB ok',
        '[trace] read_doc 8ms 512B cached',
        '[trace] write_doc 200ms 300B error=CONFIRMATION_REQUIRED'
      ].join('\n')
    )
    expect(renderTraceDiagnostics([])).toBe('')
  })
})
