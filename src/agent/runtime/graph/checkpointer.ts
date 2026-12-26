/**
 * 极简 SQLite checkpointer（P7 · D38 修订 D35）：基于 bun:sqlite 实现 BaseCheckpointSaver。
 * 背景：官方 @langchain/langgraph-checkpoint-sqlite 依赖 better-sqlite3，Bun 不支持其原生绑定（P5 spike 实测）；
 * 表结构与官方对齐（checkpoints / writes），serde 复用 langgraph 默认 JsonPlusSerializer。
 * 只实现 5 个抽象方法：getTuple / list / put / putWrites / deleteThread。
 */

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import type { RunnableConfig } from '@langchain/core/runnables'
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  writesSortKey,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol
} from '@langchain/langgraph-checkpoint'

interface CheckpointRow {
  thread_id: string
  checkpoint_ns: string
  checkpoint_id: string
  parent_checkpoint_id: string | null
  type: string | null
  checkpoint: Uint8Array | string
  metadata: Uint8Array | string
  pending_writes: string | null
}

interface PendingWriteColumn {
  task_id: string
  channel: string
  type: string | null
  value: string | null
  task_path: string
  idx: number
}

/** 与官方 SqliteSaver 同口径：pending writes 按 writesSortKey(task_path, task_id, idx) 排序 */
function sortPendingWriteColumns(
  columns: PendingWriteColumn[]
): PendingWriteColumn[] {
  const keyed = columns.map((column) => ({
    key: writesSortKey(column.task_path ?? '', column.task_id, column.idx ?? 0),
    column
  }))
  keyed.sort((a, b) => compareWritesSortKeys(a.key, b.key))
  return keyed.map(({ column }) => column)
}

const CHECKPOINT_SELECT = `
  SELECT
    thread_id,
    checkpoint_ns,
    checkpoint_id,
    parent_checkpoint_id,
    type,
    checkpoint,
    metadata,
    (
      SELECT json_group_array(json_object(
        'task_id', pw.task_id,
        'channel', pw.channel,
        'type', pw.type,
        'value', CAST(pw.value AS TEXT),
        'task_path', pw.task_path,
        'idx', pw.idx
      ))
      FROM writes AS pw
      WHERE pw.thread_id = checkpoints.thread_id
        AND pw.checkpoint_ns = checkpoints.checkpoint_ns
        AND pw.checkpoint_id = checkpoints.checkpoint_id
    ) AS pending_writes
  FROM checkpoints
`

export class BunSqliteSaver extends BaseCheckpointSaver {
  private readonly db: Database
  private isSetup = false

  constructor(path: string, serde?: SerializerProtocol) {
    super(serde)
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
  }

  private setup(): void {
    if (this.isSetup) return
    this.db.exec(`
CREATE TABLE IF NOT EXISTS checkpoints (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  type TEXT,
  checkpoint BLOB,
  metadata BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);`)
    this.db.exec(`
CREATE TABLE IF NOT EXISTS writes (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_path TEXT NOT NULL DEFAULT '',
  idx INTEGER NOT NULL,
  channel TEXT NOT NULL,
  type TEXT,
  value BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);`)
    this.isSetup = true
  }

  private async rowToTuple(
    row: CheckpointRow,
    baseConfig?: RunnableConfig
  ): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(
      row.type ?? 'json',
      row.checkpoint
    )) as Checkpoint
    const metadata = (await this.serde.loadsTyped(
      row.type ?? 'json',
      row.metadata
    )) as CheckpointMetadata
    const rawWrites = JSON.parse(
      row.pending_writes ?? '[]'
    ) as PendingWriteColumn[]
    const pendingWrites = await Promise.all(
      sortPendingWriteColumns(rawWrites).map(
        async (write) =>
          [
            write.task_id,
            write.channel,
            await this.serde.loadsTyped(write.type ?? 'json', write.value ?? '')
          ] as CheckpointPendingWrite
      )
    )
    return {
      checkpoint,
      config: {
        configurable: {
          ...(baseConfig?.configurable ?? {}),
          thread_id: row.thread_id,
          checkpoint_ns: row.checkpoint_ns,
          checkpoint_id: row.checkpoint_id
        }
      },
      metadata,
      parentConfig: row.parent_checkpoint_id
        ? {
            configurable: {
              thread_id: row.thread_id,
              checkpoint_ns: row.checkpoint_ns,
              checkpoint_id: row.parent_checkpoint_id
            }
          }
        : undefined,
      pendingWrites
    }
  }

  override async getTuple(
    config: RunnableConfig
  ): Promise<CheckpointTuple | undefined> {
    this.setup()
    const cfg = config.configurable ?? {}
    const threadId = cfg.thread_id
    if (typeof threadId !== 'string' || !threadId) {
      throw new Error('Missing "thread_id" field in config.configurable')
    }
    const checkpointNs =
      typeof cfg.checkpoint_ns === 'string' ? cfg.checkpoint_ns : ''
    const checkpointId = cfg.checkpoint_id
    const args: string[] = [threadId, checkpointNs]
    let sql = `${CHECKPOINT_SELECT} WHERE thread_id = ? AND checkpoint_ns = ?`
    if (typeof checkpointId === 'string' && checkpointId) {
      sql += ' AND checkpoint_id = ?'
      args.push(checkpointId)
    } else {
      sql += ' ORDER BY checkpoint_id DESC LIMIT 1'
    }
    const row = this.db.prepare(sql).get(...args) as CheckpointRow | null
    if (!row) return undefined
    return await this.rowToTuple(row, config)
  }

  override async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions
  ): AsyncGenerator<CheckpointTuple> {
    this.setup()
    const { limit, before, filter } = options ?? {}
    const threadId = config.configurable?.thread_id
    const checkpointNs = config.configurable?.checkpoint_ns
    const where: string[] = []
    const args: string[] = []
    if (typeof threadId === 'string') {
      where.push('thread_id = ?')
      args.push(threadId)
    }
    if (typeof checkpointNs === 'string') {
      where.push('checkpoint_ns = ?')
      args.push(checkpointNs)
    }
    const beforeId = before?.configurable?.checkpoint_id
    if (typeof beforeId === 'string') {
      where.push('checkpoint_id < ?')
      args.push(beforeId)
    }
    let sql = CHECKPOINT_SELECT
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
    sql += ' ORDER BY checkpoint_id DESC'
    if (limit) sql += ` LIMIT ${Math.trunc(limit)}`
    const rows = this.db.prepare(sql).all(...args) as CheckpointRow[]
    const tuples = await Promise.all(rows.map((row) => this.rowToTuple(row)))
    for (const tuple of tuples) {
      if (filter) {
        const meta = (tuple.metadata ?? {}) as Record<string, unknown>
        const matched = Object.entries(filter).every(
          ([key, value]) => value === undefined || meta[key] === value
        )
        if (!matched) continue
      }
      yield tuple
    }
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata
  ): Promise<RunnableConfig> {
    this.setup()
    const cfg = config.configurable
    if (!cfg) throw new Error('Empty configuration supplied.')
    const threadId = cfg.thread_id
    if (typeof threadId !== 'string' || !threadId) {
      throw new Error('Missing "thread_id" field in config.configurable')
    }
    const checkpointNs =
      typeof cfg.checkpoint_ns === 'string' ? cfg.checkpoint_ns : ''
    const parentId =
      typeof cfg.checkpoint_id === 'string' ? cfg.checkpoint_id : null
    const prepared = copyCheckpoint(checkpoint)
    const [[type1, serializedCheckpoint], [type2, serializedMetadata]] =
      await Promise.all([
        this.serde.dumpsTyped(prepared),
        this.serde.dumpsTyped(metadata)
      ])
    if (type1 !== type2) {
      throw new Error(
        'Failed to serialize checkpoint and metadata to the same type.'
      )
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO checkpoints
         (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        threadId,
        checkpointNs,
        checkpoint.id,
        parentId,
        type1,
        serializedCheckpoint,
        serializedMetadata
      )
    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id
      }
    }
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath?: string
  ): Promise<void> {
    this.setup()
    const cfg = config.configurable
    if (!cfg) throw new Error('Empty configuration supplied.')
    const threadId = cfg.thread_id
    const checkpointId = cfg.checkpoint_id
    if (typeof threadId !== 'string' || !threadId) {
      throw new Error('Missing thread_id field in config.configurable.')
    }
    if (typeof checkpointId !== 'string' || !checkpointId) {
      throw new Error('Missing checkpoint_id field in config.configurable.')
    }
    const checkpointNs =
      typeof cfg.checkpoint_ns === 'string' ? cfg.checkpoint_ns : ''
    const conflict = writes.every(([channel]) => channel in WRITES_IDX_MAP)
      ? 'OR REPLACE'
      : 'OR IGNORE'
    const stmt = this.db.prepare(
      `INSERT ${conflict} INTO writes
       (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const rows = await Promise.all(
      writes.map(async (write, idx) => {
        const [type, serializedWrite] = await this.serde.dumpsTyped(write[1])
        return [
          threadId,
          checkpointNs,
          checkpointId,
          taskId,
          taskPath ?? '',
          WRITES_IDX_MAP[write[0]] ?? idx,
          write[0],
          type,
          serializedWrite
        ] as Array<string | number | Uint8Array>
      })
    )
    const insertAll = this.db.transaction(
      (items: Array<Array<string | number | Uint8Array>>) => {
        for (const item of items) stmt.run(...item)
      }
    )
    insertAll(rows)
  }

  override async deleteThread(threadId: string): Promise<void> {
    this.setup()
    const deleteAll = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM checkpoints WHERE thread_id = ?')
        .run(threadId)
      this.db.prepare('DELETE FROM writes WHERE thread_id = ?').run(threadId)
    })
    deleteAll()
  }

  /** 关闭数据库连接（测试 / 进程收尾用） */
  close(): void {
    this.db.close()
  }
}
