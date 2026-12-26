/**
 * P5 spike：better-sqlite3 → bun:sqlite 最小适配。
 * 官方 @langchain/langgraph-checkpoint-sqlite 依赖 better-sqlite3，而 Bun 不支持其原生绑定；
 * 这里仅补齐 SqliteSaver 实际用到的差异：
 * - .get() 无行时 better-sqlite3 返回 undefined，bun:sqlite 返回 null
 * - Database.pragma()（bun:sqlite 无此方法）
 * 通过 --tsconfig-override 的 paths 把 `better-sqlite3` 指到本文件（不改 node_modules）。
 */

import {
  Database as BunDatabase,
  type Statement as BunStatement
} from 'bun:sqlite'

class Statement {
  constructor(private readonly inner: BunStatement) {}

  get(...params: unknown[]): unknown {
    return this.inner.get(...(params as never[])) ?? undefined
  }

  all(...params: unknown[]): unknown[] {
    return this.inner.all(...(params as never[]))
  }

  run(...params: unknown[]) {
    return this.inner.run(...(params as never[]))
  }

  iterate(...params: unknown[]) {
    return this.inner.iterate(...(params as never[]))
  }
}

export default class Database {
  readonly #db: BunDatabase

  constructor(path: string) {
    this.#db = new BunDatabase(path)
  }

  prepare(sql: string): Statement {
    return new Statement(this.#db.prepare(sql))
  }

  exec(sql: string): void {
    this.#db.exec(sql)
  }

  pragma(sql: string): unknown[] {
    return this.#db.query(`PRAGMA ${sql}`).all()
  }

  transaction<A extends unknown[], R>(
    fn: (...args: A) => R
  ): (...args: A) => R {
    return this.#db.transaction(fn)
  }

  close(): void {
    this.#db.close()
  }
}
