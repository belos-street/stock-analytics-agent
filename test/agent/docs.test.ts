import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import {
  agentTools,
  configureWritePolicy,
  readDocTool,
  resetWritePolicy,
  resetToolRuntime,
  writeDocTool
} from '../../src/agent/tools'
import {
  commitWrite,
  listDocs,
  planWrite
} from '../../src/agent/tools/docs'
import { buildSystemPrompt } from '../../src/agent/runtime/prompt'
import {
  PROJECT_ROOT,
  REPORTS_DIR,
  WATCHLIST_DIR
} from '../../src/core/paths'

/**
 * 文档读写工具用例（计划 §6.2）。
 * 写路径会在真实 watchlist/ reports/ 下创建临时文件并在 afterEach 清理，不触碰既有文件。
 */

let seq = 0
const created: string[] = []

function tempName(): string {
  seq += 1
  return `__test_doc_${process.pid}_${Date.now()}_${seq}.md`
}

function track(p: string): void {
  created.push(p)
}

async function callWrite(args: {
  dir: 'watchlist' | 'reports'
  name: string
  content: string
}) {
  return JSON.parse(await writeDocTool.invoke(args))
}

beforeEach(() => {
  resetToolRuntime()
  resetWritePolicy()
})

afterEach(() => {
  resetWritePolicy()
  resetToolRuntime()
  while (created.length > 0) {
    const p = created.pop()!
    try {
      rmSync(p, { recursive: true, force: true })
    } catch {
      // 清理失败不影响用例结论
    }
  }
})

describe('read_doc', () => {
  test('读取 reports/ 文档，asOf = fileMtime', async () => {
    const name = tempName()
    const file = join(REPORTS_DIR, name)
    mkdirSync(REPORTS_DIR, { recursive: true })
    writeFileSync(file, '# 测试报告\n正文内容', 'utf-8')
    track(file)

    const res = JSON.parse(
      await readDocTool.invoke({ dir: 'reports', name })
    )
    expect(res.ok).toBe(true)
    expect(res.data.content).toContain('正文内容')
    expect(res.meta.source).toBe('local-reports')
    expect(res.meta.asOfKind).toBe('fileMtime')
    expect(res.meta.asOf.length).toBeGreaterThan(0)
  })

  test('路径穿越与非法文件名返回 PATH_NOT_ALLOWED', async () => {
    const names = ['../position.md', 'sub/a.md', 'a.txt', 'x..md']
    const results = await Promise.all(
      names.map(async (name) =>
        JSON.parse(await readDocTool.invoke({ name }))
      )
    )
    for (const res of results) {
      expect(res.ok).toBe(false)
      expect(res.error.code).toBe('PATH_NOT_ALLOWED')
    }
  })

  test('符号链接返回 PATH_NOT_ALLOWED，且不出现在列目录中', async () => {
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const link = join(WATCHLIST_DIR, name)
    symlinkSync(join(PROJECT_ROOT, 'position.md'), link)
    track(link)

    const res = JSON.parse(await readDocTool.invoke({ name }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('PATH_NOT_ALLOWED')
    expect(listDocs('watchlist').some((d) => d.name === name)).toBe(false)
  })

  test('超过 30000 字截断并标 truncated', async () => {
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    writeFileSync(file, 'a'.repeat(30005), 'utf-8')
    track(file)

    const res = JSON.parse(await readDocTool.invoke({ name }))
    expect(res.ok).toBe(true)
    expect(res.data.truncated).toBe(true)
    expect(res.data.content.length).toBe(30000)
  })

  test('文件不存在返回 DOC_NOT_FOUND 且 hint 列可用文件', async () => {
    const res = JSON.parse(
      await readDocTool.invoke({ name: '不存在的文件.md' })
    )
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('DOC_NOT_FOUND')
    expect(res.error.hint).toContain('可用')
  })
})

describe('write_doc', () => {
  test('注入 allowWrite 后写 watchlist 成功，原子写且无 .tmp 残留', async () => {
    configureWritePolicy({ allowWrite: true })
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    track(file)

    const res = await callWrite({
      dir: 'watchlist',
      name,
      content: '# 记录\n内容'
    })
    expect(res.ok).toBe(true)
    expect(res.data.path).toBe(`watchlist/${name}`)
    expect(res.data.overwritten).toBe(false)
    expect(res.data.bytes).toBeGreaterThan(0)
    expect(res.meta.source).toBe('local-watchlist')
    expect(readFileSync(file, 'utf-8')).toBe('# 记录\n内容')
    expect(existsSync(`${file}.tmp`)).toBe(false)
  })

  test('越界 / 非法文件名返回 PATH_NOT_ALLOWED', async () => {
    configureWritePolicy({ allowWrite: true })
    const names = [
      '../evil.md',
      'sub/x.md',
      'x.txt',
      'a..md',
      `${'a'.repeat(130)}.md`
    ]
    const results = await Promise.all(
      names.map((name) =>
        callWrite({ dir: 'watchlist', name, content: 'x' })
      )
    )
    for (const res of results) {
      expect(res.ok).toBe(false)
      expect(res.error.code).toBe('PATH_NOT_ALLOWED')
    }
  })

  test('覆盖已有文件：确认拒绝保留原文，确认通过后 overwritten=true', async () => {
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    writeFileSync(file, 'original', 'utf-8')
    track(file)

    configureWritePolicy({ confirm: async () => false })
    const denied = await callWrite({
      dir: 'watchlist',
      name,
      content: 'new'
    })
    expect(denied.ok).toBe(false)
    expect(denied.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(readFileSync(file, 'utf-8')).toBe('original')

    configureWritePolicy({ confirm: async () => true })
    resetToolRuntime() // 拒绝结果已被同参 memo 缓存，换一轮再试
    const allowed = await callWrite({
      dir: 'watchlist',
      name,
      content: 'new'
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.data.overwritten).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('new')
  })

  test('非 TTY 无 --allow-write 新建：CONFIRMATION_REQUIRED，不写文件', async () => {
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    track(file)

    const res = await callWrite({
      dir: 'watchlist',
      name,
      content: 'x'
    })
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(existsSync(file)).toBe(false)
  })

  test('内容超过 100KB 返回 PAYLOAD_TOO_LARGE', async () => {
    configureWritePolicy({ allowWrite: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    track(file)

    const res = await callWrite({
      dir: 'watchlist',
      name,
      content: 'x'.repeat(100 * 1024 + 1)
    })
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('PAYLOAD_TOO_LARGE')
    expect(existsSync(file)).toBe(false)
  })

  test('写 reports/*.md 返回 meta.checks（结构检查已跑）', async () => {
    configureWritePolicy({ allowWrite: true })
    mkdirSync(REPORTS_DIR, { recursive: true })
    const name = tempName()
    const file = join(REPORTS_DIR, name)
    track(file)

    const res = await callWrite({
      dir: 'reports',
      name,
      content: '# 测试报告\n\n## 结论\n- 测试\n'
    })
    expect(res.ok).toBe(true)
    expect(Array.isArray(res.meta.checks)).toBe(true)
    expect(res.meta.checks.length).toBeGreaterThan(0)
    expect(Array.isArray(res.data.checks)).toBe(true)
  })

  test('defer 模式只返回提案不落盘，commitWrite 后才写文件', async () => {
    configureWritePolicy({ defer: true })
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    track(file)

    const res = await callWrite({
      dir: 'watchlist',
      name,
      content: 'pending'
    })
    expect(res.ok).toBe(true)
    expect(res.data.pending).toBe(true)
    expect(res.data.path).toBe(`watchlist/${name}`)
    expect(existsSync(file)).toBe(false)

    const planned = planWrite({ dir: 'watchlist', name, content: 'pending' })
    expect(planned.ok).toBe(true)
    if (planned.ok) {
      const committed = commitWrite(planned.pending)
      expect(committed.ok).toBe(true)
      expect(readFileSync(file, 'utf-8')).toBe('pending')
    }
  })

  test('临时文件写失败：原文件完整，返回 UPSTREAM_ERROR', async () => {
    configureWritePolicy({ allowWrite: true })
    mkdirSync(WATCHLIST_DIR, { recursive: true })
    const name = tempName()
    const file = join(WATCHLIST_DIR, name)
    writeFileSync(file, 'original', 'utf-8')
    const tmpDir = `${file}.tmp`
    mkdirSync(tmpDir)
    track(file)
    track(tmpDir)

    const res = await callWrite({
      dir: 'watchlist',
      name,
      content: 'new'
    })
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('UPSTREAM_ERROR')
    expect(readFileSync(file, 'utf-8')).toBe('original')
  })
})

describe('工具面与系统提示（P3 同步）', () => {
  test('工具账 12 个：包含 read_doc / write_doc，无 read_watchlist', () => {
    expect(agentTools.length).toBe(12)
    const names = agentTools.map((t) => t.name)
    expect(names).toContain('read_doc')
    expect(names).toContain('write_doc')
    expect(names).not.toContain('read_watchlist')
  })

  test('buildSystemPrompt：writeEnabled=false 时省略 write_doc 段落', () => {
    expect(buildSystemPrompt()).toContain('read_doc')
    expect(buildSystemPrompt()).toContain('write_doc')
    expect(buildSystemPrompt({ writeEnabled: false })).not.toContain(
      'write_doc'
    )
  })
})
