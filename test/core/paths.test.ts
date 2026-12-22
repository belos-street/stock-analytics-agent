import { describe, test, expect } from 'bun:test'
import { existsSync, readdirSync, statSync } from 'fs'
import { dirname, join, relative } from 'path'
import {
  POSITION_FILE,
  PROJECT_ROOT,
  REPORTS_DIR,
  RULES_FILE,
  SKILLS_DIR,
  WATCHLIST_DIR
} from '../../src/core/paths'
import { renderRulesBrief } from '../../src/agent/runtime/prompt'
import { listSkills } from '../../src/agent/runtime/skills'
import { loadPositionBrief } from '../../src/data/position'

/**
 * 单一根锚点测试（D29 / 计划 §4.1）。
 * 目的：搬家导致 import.meta.url 深度算错时在这里立刻暴露，
 * 而不是让 agent_brief / skills 静默读空后测试照样全绿。
 */

describe('core/paths 根锚点', () => {
  test('PROJECT_ROOT 指向仓库根（含 package.json 与 .agents）', () => {
    expect(existsSync(join(PROJECT_ROOT, 'package.json'))).toBe(true)
    expect(existsSync(join(PROJECT_ROOT, '.agents'))).toBe(true)
  })

  test('受版本控制的锚点存在且类型正确', () => {
    expect(existsSync(POSITION_FILE)).toBe(true)
    expect(statSync(POSITION_FILE).isFile()).toBe(true)
    expect(existsSync(RULES_FILE)).toBe(true)
    expect(statSync(RULES_FILE).isFile()).toBe(true)
    expect(existsSync(SKILLS_DIR)).toBe(true)
    expect(statSync(SKILLS_DIR).isDirectory()).toBe(true)
  })

  test('watchlist / reports 指向 PROJECT_ROOT 直接子目录', () => {
    // 两目录均被 .gitignore 忽略，新 clone 可缺失；只校验锚点位置，不校验存在性
    expect(dirname(WATCHLIST_DIR)).toBe(PROJECT_ROOT)
    expect(relative(PROJECT_ROOT, WATCHLIST_DIR)).toBe('watchlist')
    expect(dirname(REPORTS_DIR)).toBe(PROJECT_ROOT)
    expect(relative(PROJECT_ROOT, REPORTS_DIR)).toBe('reports')
  })
})

describe('锚点消费方不再静默失效', () => {
  test('renderRulesBrief() 读到 agent_brief.md，而非兜底文案', () => {
    const brief = renderRulesBrief()
    expect(brief.length).toBeGreaterThan(0)
    expect(brief).not.toContain('未找到 .agents/rules/agent_brief.md')
  })

  test('listSkills() 非空且数量等于含 SKILL.md 的目录数', () => {
    const expected = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(
      (e) => e.isDirectory() && existsSync(join(SKILLS_DIR, e.name, 'SKILL.md'))
    ).length
    const skills = listSkills()
    expect(expected).toBeGreaterThan(0)
    expect(skills.length).toBe(expected)
  })

  test('loadPositionBrief() 非空（锚点指向 position.md）', () => {
    // 详细断言见 test/position.test.ts；这里只防锚点深度错导致读空
    expect(loadPositionBrief().length).toBeGreaterThan(0)
  })
})
