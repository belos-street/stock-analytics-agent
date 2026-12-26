/** P5 spike 断言记录器：打印 [Sx] PASS/FAIL 行并汇总 */

export interface CheckResult {
  name: string
  ok: boolean
  detail?: string
}

export function createChecker(id: string) {
  const results: CheckResult[] = []
  return {
    check(name: string, ok: boolean, detail?: string): void {
      results.push({ name, ok, detail })
      const suffix = detail ? ` — ${detail}` : ''
      console.log(`[${id}] ${ok ? 'PASS' : 'FAIL'} ${name}${suffix}`)
    },
    summary(): boolean {
      const passed = results.filter((r) => r.ok).length
      const allOk = passed === results.length
      console.log(
        `[${id}] ${allOk ? 'ALL PASS' : 'HAS FAILURES'} (${passed}/${results.length})`
      )
      return allOk
    }
  }
}
