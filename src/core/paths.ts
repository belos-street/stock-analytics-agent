/**
 * 项目路径单一锚点（D29）。
 * 全项目只在这里用 import.meta.url 的深度反推项目根；
 * 其他模块一律从这里导入路径常量，搬家时只需保证本文件相对根的深度正确。
 */

import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

/** 当前文件所在目录（src/core） */
const HERE = dirname(fileURLToPath(import.meta.url))

/** 项目根目录（src/core/ → 上两级） */
export const PROJECT_ROOT = join(HERE, '..', '..')

/** 持仓配置文件 */
export const POSITION_FILE = join(PROJECT_ROOT, 'position.md')

/** 投资方法论 skills 目录 */
export const SKILLS_DIR = join(PROJECT_ROOT, '.agents', 'skills')

/** 口径与红线文件（模式 2 读取白名单，D21；不读 .agents/memory/） */
export const RULES_FILE = join(
  PROJECT_ROOT,
  '.agents',
  'rules',
  'agent_brief.md'
)

/** 观察记录目录（新 clone 可缺失，由 .gitignore 忽略） */
export const WATCHLIST_DIR = join(PROJECT_ROOT, 'watchlist')

/** 报告目录（新 clone 可缺失，由 .gitignore 忽略） */
export const REPORTS_DIR = join(PROJECT_ROOT, 'reports')
