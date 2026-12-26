/** S3 共享路径与参数（进程 1 中断、进程 2 恢复共用） */

import { tmpdir } from 'os'
import { join } from 'path'

export const S3_DIR = join(tmpdir(), 'p5-spike-s3')
export const S3_DB = join(S3_DIR, 'checkpoints.sqlite')
export const S3_COUNTER = join(S3_DIR, 'agent-runs.log')
export const S3_BEFORE = join(S3_DIR, 'before.json')
export const S3_THREAD = 'p5-s3-thread'
export const S3_REPORT_NAME = 'spike_s3_approval.md'
export const S3_REPORT_CONTENT =
  '# P5 S3 审批测试报告\n\n中断恢复后写入的内容。\n'
export const S3_QUESTION = '请写一份 S3 审批测试报告'
