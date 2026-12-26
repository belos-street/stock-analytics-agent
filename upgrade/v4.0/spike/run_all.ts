/**
 * P5 spike 总入口：依次运行 S1 / S2 / S4（同进程）与 S3（两个子进程，经 sqlite checkpointer）。
 * P7 起 S3 改用生产 BunSqliteSaver（bun:sqlite），不再需要 --tsconfig-override 与 better-sqlite3 shim。
 * 用法：bun upgrade/v4.0/spike/run_all.ts
 */

import { resolve } from 'path'
import { runS1 } from './s1_wrap'
import { runS2 } from './s2_stream'
import { runS4 } from './s4_serialize'

const spikeDir = import.meta.dir
const projectRoot = resolve(spikeDir, '../../..')

function runChild(file: string): boolean {
  const proc = Bun.spawnSync(['bun', resolve(spikeDir, file)], {
    cwd: projectRoot,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return proc.exitCode === 0
}

const results: Record<string, boolean> = {}
results.S1 = await runS1()
results.S2 = await runS2()
results['S3-interrupt'] = runChild('s3_interrupt.ts')
results['S3-resume'] = results['S3-interrupt']
  ? runChild('s3_resume.ts')
  : false
results.S4 = await runS4()

console.log('\n=== P5 spike summary ===')
for (const [key, ok] of Object.entries(results)) {
  console.log(`${key}: ${ok ? 'PASS' : 'FAIL'}`)
}
process.exit(Object.values(results).every(Boolean) ? 0 : 1)
