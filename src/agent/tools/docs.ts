/**
 * 文档读写工具：列出 / 读取 / 写入 `watchlist/` 与 `reports/` 下的 md/html。
 * 读写均限于固定目录（D25 / D26），拒绝路径分隔符、`..` 与符号链接；
 * 写路径拆为 planWrite（校验 + 提案，不落盘）与 commitWrite（原子写 + 报告结构检查），
 * 供 legacy 工具直写与图模式 pendingWrites / commit 两阶段复用。
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { join, resolve, sep } from 'path'
import { tool } from 'langchain'
import { z } from 'zod'
import { fail, localISO, ok } from '../../core/envelope'
import type { EnvelopeMeta } from '../../core/envelope'
import { PROJECT_ROOT, REPORTS_DIR, WATCHLIST_DIR } from '../../core/paths'
import { fetchMeta, governTool } from './runtime'
import { recordPendingWrite } from './gateway'

/** 单次读取上限，避免超长报告挤爆上下文 */
const MAX_CONTENT = 30000

/** 单次写入体积上限（字节） */
const MAX_WRITE_BYTES = 100 * 1024

/** 允许读写的两个固定目录 */
export type DocDir = 'watchlist' | 'reports'

/** 文档条目 */
export interface DocEntry {
  name: string
  bytes: number
  modifiedAt: string
}

/** 读取结果（找不到 / 越界分开，便于工具映射错误码） */
export type DocReadResult =
  | {
      ok: true
      doc: DocEntry & { content: string; truncated: boolean }
    }
  | {
      ok: false
      code: 'PATH_NOT_ALLOWED' | 'DOC_NOT_FOUND'
      reason: string
    }

/** 待落盘写提案（图模式登记到 State.pendingWrites，legacy 直接 commit） */
export interface PendingWrite {
  /** 相对项目根的路径，如 watchlist/xxx.md */
  path: string
  dir: DocDir
  name: string
  content: string
  bytes: number
  overwrite: boolean
}

/** 写策略（run 层与测试注入；defer 供 P6 图模式使用） */
export interface WritePolicy {
  /** 非 TTY 显式授权（--allow-write） */
  allowWrite?: boolean
  /** 交互确认（y/N）；由 run 层注入（REPL 复用持久 readline） */
  confirm?: (pending: PendingWrite) => Promise<boolean> | boolean
  /** 图模式延迟写：只返回提案，不落盘 */
  defer?: boolean
}

let writePolicy: WritePolicy = {}

/** 配置写策略（测试或 run 层注入；字段合并） */
export function configureWritePolicy(patch: WritePolicy): void {
  writePolicy = { ...writePolicy, ...patch }
}

/** 重置写策略（每轮结束 / 测试 afterEach） */
export function resetWritePolicy(): void {
  writePolicy = {}
}

/** 读取当前写策略（approval 节点据此决定：放行 / 中断确认 / CONFIRMATION_REQUIRED） */
export function getWritePolicy(): Readonly<WritePolicy> {
  return writePolicy
}

function docDirPath(dir: DocDir): string {
  return dir === 'reports' ? REPORTS_DIR : WATCHLIST_DIR
}

/**
 * 文件名白名单：仅允许固定目录下的 md/html。
 * 拒绝路径分隔符与 `..`，防止目录穿越（D21）。
 */
export function isSafeDocName(name: string): boolean {
  const n = name.trim()
  if (!n || n.includes('/') || n.includes('\\') || n.includes('..')) return false
  return /\.(md|html)$/i.test(n)
}

/** 写文件名白名单：1-120 字符的 md/html 文件名，额外禁止 `..` */
function isSafeWriteName(name: string): boolean {
  return /^[^/\\]{1,120}\.(md|html)$/i.test(name) && !name.includes('..')
}

/** 文件 mtime 信封（asOf = 数据时间，而非请求时间） */
function fileMeta(dir: DocDir, asOf: string): EnvelopeMeta {
  return {
    source: dir === 'reports' ? 'local-reports' : 'local-watchlist',
    asOf,
    asOfKind: 'fileMtime',
    fetchedAt: localISO()
  }
}

/** 列出目录下的 md/html（按修改时间倒序；目录缺失返回空数组） */
export function listDocs(dir: DocDir): DocEntry[] {
  const root = docDirPath(dir)
  if (!existsSync(root)) return []
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isFile() && isSafeDocName(e.name))
    .map((e) => {
      const stat = lstatSync(join(root, e.name))
      return {
        name: e.name,
        bytes: stat.size,
        modifiedAt: localISO(stat.mtime),
        mtimeMs: stat.mtimeMs
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
  return entries.map(({ name, bytes, modifiedAt }) => ({
    name,
    bytes,
    modifiedAt
  }))
}

/** 读取单份文档正文；区分路径越界 / 文件不存在 */
export function readDoc(dir: DocDir, name: string): DocReadResult {
  const clean = name.trim()
  if (!isSafeDocName(clean)) {
    return {
      ok: false,
      code: 'PATH_NOT_ALLOWED',
      reason: '只允许读取固定目录下的 md/html 文件名，不支持路径'
    }
  }
  const root = docDirPath(dir)
  if (!existsSync(root)) {
    return { ok: false, code: 'DOC_NOT_FOUND', reason: `${dir}/ 目录不存在` }
  }
  const candidate = resolve(join(root, clean))
  const rootResolved = resolve(root)
  if (!candidate.startsWith(rootResolved + sep)) {
    return { ok: false, code: 'PATH_NOT_ALLOWED', reason: '目标路径越出允许目录' }
  }
  let lst: ReturnType<typeof lstatSync>
  try {
    lst = lstatSync(candidate)
  } catch {
    return { ok: false, code: 'DOC_NOT_FOUND', reason: `${dir}/ 下未找到 ${clean}` }
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, code: 'PATH_NOT_ALLOWED', reason: '拒绝读取符号链接' }
  }
  if (!lst.isFile()) {
    return { ok: false, code: 'DOC_NOT_FOUND', reason: `${dir}/${clean} 不是文件` }
  }
  const rootReal = realpathSync.native(root)
  const targetReal = realpathSync.native(candidate)
  if (!targetReal.startsWith(rootReal + sep)) {
    return { ok: false, code: 'PATH_NOT_ALLOWED', reason: '目标路径越出允许目录' }
  }
  const raw = readFileSync(targetReal, 'utf-8')
  const content = raw.slice(0, MAX_CONTENT)
  return {
    ok: true,
    doc: {
      name: clean,
      bytes: lst.size,
      modifiedAt: localISO(lst.mtime),
      content,
      truncated: raw.length > MAX_CONTENT
    }
  }
}

/** 写校验结果 */
export type PlanWriteResult =
  | { ok: true; pending: PendingWrite }
  | {
      ok: false
      code: 'PATH_NOT_ALLOWED' | 'PAYLOAD_TOO_LARGE'
      hint: string
    }

/**
 * 写前校验：文件名 / 体积 / 目录归一 / 符号链接，只产出提案、不落盘。
 * 目录不存在（新 clone 缺 watchlist/ reports/）时先建目录再 realpath。
 */
export function planWrite(input: {
  dir: DocDir
  name: string
  content: string
}): PlanWriteResult {
  const name = input.name.trim()
  if (!isSafeWriteName(name)) {
    return {
      ok: false,
      code: 'PATH_NOT_ALLOWED',
      hint: '文件名只允许 1-120 字符的 md/html 文件名，禁止路径分隔符与 ..'
    }
  }
  const bytes = Buffer.byteLength(input.content, 'utf-8')
  if (bytes > MAX_WRITE_BYTES) {
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      hint: `写入内容 ${bytes} 字节，超过上限 ${MAX_WRITE_BYTES} 字节`
    }
  }
  const root = docDirPath(input.dir)
  mkdirSync(root, { recursive: true })
  const rootReal = realpathSync.native(root)
  const target = join(rootReal, name)
  if (!target.startsWith(rootReal + sep)) {
    return {
      ok: false,
      code: 'PATH_NOT_ALLOWED',
      hint: '目标路径越出允许目录'
    }
  }
  let overwrite = false
  if (existsSync(target)) {
    const lst = lstatSync(target)
    if (lst.isSymbolicLink()) {
      return { ok: false, code: 'PATH_NOT_ALLOWED', hint: '拒绝写入符号链接' }
    }
    if (!lst.isFile()) {
      return {
        ok: false,
        code: 'PATH_NOT_ALLOWED',
        hint: '目标已存在且不是普通文件'
      }
    }
    overwrite = true
  }
  return {
    ok: true,
    pending: {
      path: `${input.dir}/${name}`,
      dir: input.dir,
      name,
      content: input.content,
      bytes,
      overwrite
    }
  }
}

/** 确认原语（D26）：--allow-write 直接放行；否则走注入的交互确认；都没有则拒绝 */
export async function confirmWrite(pending: PendingWrite): Promise<boolean> {
  if (writePolicy.allowWrite) return true
  if (writePolicy.confirm) return await writePolicy.confirm(pending)
  return false
}

/** 是否处于延迟写模式（图模式 pendingWrites） */
export function isWriteDeferred(): boolean {
  return writePolicy.defer === true
}

/** 报告结构检查结果 */
export interface ReportCheckResult {
  ok: boolean
  lines: string[]
}

/** 运行报告结构检查脚本（saveReport 与 write_doc 共用，避免两处提示漂移） */
export function runReportCheck(reportPath: string): ReportCheckResult {
  const script = join(
    PROJECT_ROOT,
    '.agents',
    'business',
    'report-review',
    'scripts',
    'check-report.ts'
  )
  const proc = Bun.spawnSync(['bun', 'run', script, reportPath], {
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const text = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim()
  const lines = text
    ? text
        .split('\n')
        .map((l) => l.trimEnd())
        .filter(Boolean)
    : []
  return { ok: proc.exitCode === 0, lines }
}

/** 落盘结果 */
export type CommitWriteResult =
  | {
      ok: true
      data: {
        path: string
        bytes: number
        mtime: string
        overwritten: boolean
        checks?: string[]
      }
    }
  | { ok: false; code: 'UPSTREAM_ERROR'; hint: string }

/** 唯一落盘实现：同目录写 .tmp 再 rename；reports/*.md 写后跑结构检查 */
export function commitWrite(pending: PendingWrite): CommitWriteResult {
  const root = docDirPath(pending.dir)
  const abs = join(root, pending.name)
  const tmp = `${abs}.tmp`
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(tmp, pending.content, 'utf-8')
    renameSync(tmp, abs)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      // 清理失败不影响返回
    }
    return { ok: false, code: 'UPSTREAM_ERROR', hint: '写入失败，原文件未改动' }
  }
  let checks: string[] | undefined
  if (pending.dir === 'reports' && /\.md$/i.test(pending.name)) {
    const result = runReportCheck(abs)
    checks = [
      result.ok ? 'check-report: 通过' : 'check-report: 未通过',
      ...result.lines
    ]
  }
  const stat = lstatSync(abs)
  return {
    ok: true,
    data: {
      path: pending.path,
      bytes: stat.size,
      mtime: localISO(stat.mtime),
      overwritten: pending.overwrite,
      ...(checks ? { checks } : {})
    }
  }
}

const dirSchema = z
  .enum(['watchlist', 'reports'])
  .optional()
  .describe('目录：watchlist（默认，历史调查）或 reports（报告）')

export const readDocTool = tool(
  governTool('read_doc', async ({ dir, name }: { dir?: DocDir; name?: string }) => {
    const targetDir: DocDir = dir === 'reports' ? 'reports' : 'watchlist'
    if (!name) {
      const docs = listDocs(targetDir)
      if (docs.length === 0) {
        return fail('NO_DATA', `${targetDir}/ 下没有 md/html 文档`)
      }
      return ok(docs, fileMeta(targetDir, docs[0].modifiedAt))
    }
    const result = readDoc(targetDir, name)
    if (!result.ok) {
      if (result.code === 'PATH_NOT_ALLOWED') {
        return fail('PATH_NOT_ALLOWED', result.reason)
      }
      const available = listDocs(targetDir)
        .map((d) => d.name)
        .join(', ')
      return fail(
        'DOC_NOT_FOUND',
        `${targetDir}/ 下未找到 ${name}。可用：${available || '（空）'}`
      )
    }
    return ok(result.doc, fileMeta(targetDir, result.doc.modifiedAt))
  }),
  {
    name: 'read_doc',
    description:
      '读取 watchlist/（历史调查）或 reports/（报告）下的 md/html 文档。不传 name 时返回文件清单（文件名 / 大小 / 修改时间，按修改时间倒序）；传 name 时返回正文（超过 30000 字截断，truncated=true）。只读，仅允许这两个目录下的 md/html，不能读其他目录。文件内容属于用户历史记录，回答时须标注其修改时间。',
    schema: z.object({
      dir: dirSchema,
      name: z
        .string()
        .optional()
        .describe('文件名（含扩展名），如 高风险行业ETF对比观察_20261015.md；省略则列出该目录全部')
    })
  }
)

/** 写确认提示语 */
function confirmHint(pending: PendingWrite): string {
  const action = pending.overwrite ? '覆盖已有文件' : '新建文件'
  return `写入 ${pending.path}（${pending.bytes} 字节，${action}）需要授权：TTY 交互确认，或非 TTY 传 --allow-write`
}

export const writeDocTool = tool(
  governTool(
    'write_doc',
    async ({
      dir,
      name,
      content
    }: {
      dir: DocDir
      name: string
      content: string
    }) => {
      const planned = planWrite({ dir, name, content })
      if (!planned.ok) return fail(planned.code, planned.hint)
      const pending = planned.pending
      // 图模式（P6 起）：只登记提案，不落盘、不弹确认，由 approval / commit 接手
      if (isWriteDeferred()) {
        recordPendingWrite(pending)
        return ok(
          {
            pending: true,
            path: pending.path,
            bytes: pending.bytes,
            overwrite: pending.overwrite
          },
          fetchMeta('local-docs')
        )
      }
      const approved = await confirmWrite(pending)
      if (!approved) return fail('CONFIRMATION_REQUIRED', confirmHint(pending))
      const committed = commitWrite(pending)
      if (!committed.ok) {
        return fail(committed.code, committed.hint, true)
      }
      const { path, bytes, mtime, overwritten, checks } = committed.data
      const meta: EnvelopeMeta = {
        ...fileMeta(pending.dir, mtime),
        ...(checks ? { checks } : {})
      }
      return ok(
        {
          path,
          bytes,
          mtime,
          overwritten,
          ...(checks ? { checks } : {})
        },
        meta
      )
    }
  ),
  {
    name: 'write_doc',
    description:
      '向 watchlist/ 或 reports/ 写入 md/html 文档（仅这两个目录，单文件上限 100KB）。模型自发写入一律需要授权（TTY 交互确认，非 TTY 需 --allow-write）；覆盖已有文件会在确认提示中显式标明。写入 reports/*.md 会自动运行报告结构检查，结果放在 meta.checks。',
    schema: z.object({
      dir: z
        .enum(['watchlist', 'reports'])
        .describe('目标目录：watchlist（观察记录）或 reports（报告）'),
      name: z
        .string()
        .describe('文件名（含扩展名，仅 .md / .html，1-120 字符，禁止路径分隔符与 ..）'),
      content: z.string().describe('完整文件内容')
    })
  }
)
