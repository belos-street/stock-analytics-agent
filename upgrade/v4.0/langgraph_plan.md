# v4.0 LangGraph 运行时改造计划：workflow 主干 + 局部 Agentic

> 状态：规划稿（未落码）
> 基线：v3.1.1（11 个工具、57 个测试通过、golden 2 通过）
> 关联：[`upgrade_plan.md`](./upgrade_plan.md) §3 运行时设计（权限模型 / 会话与观测）
> 范围：仅模式 2 自托管 CLI Agent；模式 1（`AGENTS.md` + skills 的 hosted agent）保持不变。

---

## 0. 结论先行

**不推倒重写，也不为了“用 LangGraph”而用 LangGraph。**

- 现有 `createAgent` 工具循环保留，作为 Graph 内的一个 `agent` 节点（“骨架固定 + 局部 agentic”）；外层用 LangGraph `StateGraph` 显式化确定性阶段：路由 / 校验 / 有界修订 / 人工审批 / 落盘。
- 本次只解决 4 件事：
  1. 把现有隐式流程显式化为可观测的状态机：`route → agent → verify → revise → approval → commit → finalize`；
  2. 用 `interrupt` 承接写操作审批（`--out` 落盘、未来 `write_file`），替代自研确认流程；
  3. 用 `checkpointer + thread_id` 承接会话恢复（`--resume`），对应 `upgrade_plan.md` §3.3；
  4. 把步骤 / 预算 / 证据台账 / 校验结果状态化，支撑回放评测与成本治理。
- 明确不做：模式 1 改造、多 Agent 自主编排、交易执行、替换数据层 / 工具契约、重写流式渲染、引入任意 Bash / Write / Edit。

---

## 1. 为什么需要 / 为什么不做全量 agentic

按「步骤可枚举性 × 验证信号」与 agentic 五条判据（下一步谁定 / 能否行动 / 反馈闭环 / 停止条件 / 步数是否预定）对照：

| 维度 | 现状 | 判断 |
|---|---|---|
| 步骤可枚举 | 行情查询、指标计算、skill 加载、报告结构检查基本可枚举 | 适合 workflow 主干 |
| 验证信号 | 计算层（stats / portfolio）、合规词表、report-review 结构检查 | 有可靠确定性 verifier |
| 失败代价 | 个人研究参考，不自动交易、无资金写操作 | 可回滚，适合局部自主 |
| 开放分支 | 选哪个 skill、补哪组数据、多源调研无法完全预枚举 | 交给内层 agentic 循环 |
| 结论 | — | workflow 主干 + 局部 agentic；不需要全自主多 Agent |

因此：当前单 Agent 工具循环已经覆盖“开放分支”的部分；LangGraph 的增量价值在**显式阶段、审批、恢复、状态化评估**，而不是“变得更自主”。

---

## 2. 现状基线

- 入口：`main.ts` → `src/agent/run.ts`（`askOnce` / `chatLoop`）
- Agent：`src/agent/index.ts` `createInvestAgent()` → `createAgent({ model, tools, systemPrompt }).withConfig({ recursionLimit: 12 })`
- 工具：11 个（quotes / market / analytics / portfolio / skill / watchlist / web）
- 确定性护栏：`src/agent/compliance.ts`（合规检测 + 重写）、`saveReport` 调 report-review 脚本、数据层 `src/data/stats.ts`
- 观测：`streamEvents` 捕获工具调用，`trace.ts` 渲染溯源
- 缺口：
  - 阶段边界靠调用顺序约定，没有显式图结构；
  - 合规重写与报告检查未进入统一状态机；
  - 会话恢复 / 写审批仍停留在 v4.0 计划；
  - 只有单测 / golden / 10 题基线，没有图级回放指标（步骤、失败分支、恢复）。

---

## 3. 目标架构

### 3.1 外层 workflow（确定性主干）

```mermaid
flowchart TD
  START --> ROUTE["route：读取问题 / 持仓 / 运行上下文，判定任务类型与预算"]
  ROUTE --> AGENT["agent 节点：createAgent 工具循环（局部 agentic）"]
  AGENT --> VERIFY{"verify：合规 + 结构 + 证据校验"}
  VERIFY -->|通过且无需落盘| FINAL["finalize：输出回答 + trace"]
  VERIFY -->|不通过且 revisionCount < maxReplan| REVISE["revise：注入问题清单"]
  REVISE --> AGENT
  VERIFY -->|通过且需落盘| APPROVAL{"approval：interrupt 人工审批"}
  VERIFY -->|超限 / 预算耗尽| APPROVAL
  APPROVAL -->|approved| COMMIT["commit：唯一写入口（落盘 + 报告检查）"]
  APPROVAL -->|rejected| FINAL
  COMMIT --> FINAL
  FINAL --> END
```

- **route**：规则 / 轻量判断；确定 `taskKind`（`qa` / `report` / `portfolio-review` / `watchlist-research`）、`needsWrite`、`maxSteps`、`timeout`。
- **agent**：包装现有 `createInvestAgent`，模型自主选工具；工具调用统一经 gateway 记账（步数 / 耗时 / 字节数 / 失败码 / 证据摘要），保留现有流式渲染。
- **verify**：确定性 verifier：`checkCompliance()` + 报告结构检查（report-review，仅报告类）+ 证据台账非空 / 时点校验；输出 `issues[]`。
- **revise**：有界修订：`revisionCount < maxReplan`（默认 1）才回 agent；超限直接进入 approval 并标 `degraded / uncertain`，不允许无限循环。
- **approval**：需要写操作（`--out`、未来 `write_file`）或 verifier 未通过时用 `interrupt()` 挂起；TTY 等待人工确认；非 TTY 走 `--allow-write` 或默认拒绝（与 `upgrade_plan.md` §3.2 一致）。
- **commit**：唯一写入口；写入后运行报告结构检查；失败不覆盖原文件（沿用原子写约定）。
- **finalize**：输出回答 + 溯源清单 + 状态摘要（steps / 耗时 / 校验结果 / 是否降级）。

### 3.2 Graph State（建议）

| 字段 | 类型 | 说明 |
|---|---|---|
| `threadId` / `taskKind` / `question` | string | 会话与路由 |
| `history` | messages[] / 摘要 | 多轮 REPL；超预算时压缩 |
| `evidence` | 数组（append reducer） | 证据台账：工具名、参数摘要、`asOf`、结果摘要 |
| `draftAnswer` | string | agent 产出 |
| `complianceIssues` / `structureIssues` | string[] | verifier 输出 |
| `revisionCount` / `maxReplan` | number | 有界修订 |
| `stepsUsed` / `maxSteps` / `elapsedMs` / `cost` | number | 预算与观测 |
| `approval` | `{ required, approved?, by?, note? }` | interrupt 恢复载荷 |
| `degraded` / `uncertainty` | boolean / string | 预算耗尽或校验失败兜底 |
| `trace` | 数组（append reducer） | 工具调用与节点流转，供 CLI 溯源渲染 |

- 用 LangGraph `Annotation.Root` + Zod schema 双重约束；
- `evidence` / `trace` 用 append reducer，其余字段 last-value；
- State 内只放可 JSON 序列化数据，不放 SDK 实例 / 函数。

### 3.3 持久化与人工审批

- `checkpointer`：首版内存 checkpointer + `.agent-sessions/<threadId>.json` 落盘快照（目录加入 `.gitignore`），`--resume <id>` 恢复；LangChain 消息转纯 JSON 结构后再入 State。
- 审批：`approvalNode` 内调用 `interrupt({ action, target, summary })`；恢复用 `new Command({ resume: { approved, by, note } })`；审批载荷与结果写入 trace。
- 非交互：`--ask` 非 TTY 且需写文件时，无 `--allow-write` 直接返回 `CONFIRMATION_REQUIRED`，不阻塞等待 stdin。

### 3.4 工具与预算网关

- 复用现有 `agentTools` 与统一信封 `{ ok, data, meta }`，外面包一层 gateway：
  - 风险标签：`read | network | write`（沿 `upgrade_plan.md` §3.2）；
  - 步数上限：`recursionLimit = 12` → 可配 `maxSteps`，超限停止并标记 degraded；
  - 单结果截断阈值：对齐 `upgrade_plan.md` §3.1 的 8,000 字；
  - 同参 memo / 预算检查复用 `src/agent/tools/runtime.ts` 现有逻辑，不另起一套。
- 模型只能看到工具声明，不能绕过 gateway 直连数据源。

---

## 4. 改造阶段

> 前置：先完成 `upgrade_plan.md` 的 P1 目录迁移（`src/agent/runtime/` 就位），避免图代码二次搬家。

| 阶段 | 内容 | 交付 / 出口 |
|---|---|---|
| LG-P0 设计冻结 | 确认范围（仅模式 2）、State schema、审批 / 预算语义、legacy 开关 | 本计划 + 决策记录 |
| LG-P1 图包裹（行为不变） | 外层 StateGraph + `agent` 节点包装现有 `createInvestAgent`；确定性 `route` / `finalize`；流式与 CLI 输出保持 | `bun run check` 全绿；10 题基线不降；输出 diff 可控 |
| LG-P2 verifier + 修订 | compliance / report-check / 证据校验收进 `verify` 节点；有界 `revise`；状态台账 | 图级单测：校验失败→修订→通过 / 超限降级 |
| LG-P3 恢复与审批 | checkpointer + `--resume`；`--out` / `write_file` 走 `interrupt`；非 TTY `--allow-write` 策略 | 中断后可恢复；拒绝不落盘；非 TTY 不挂起 |
| LG-P4 观测与评测 | steps / 耗时 / 成本记录；回放评测集；README 架构图与文档更新 | 评测报告 + 发布候选 |
| LG-P5 发布 | 版本号、Release notes、与 `upgrade_plan.md` P5 合并发布 | v4.0.0 |

---

## 5. 验收标准

### 5.1 回归与兼容（必须全绿）

- `bun run check`：现有 57 测试 + 新增图级测试全通过；`bun run test:golden` 2 条通过。
- 10 题基线复测 ≥ 18/20（与 `upgrade_plan.md` §5.2 同一口径）。
- 模式 1 零影响：`.agents/`、`AGENTS.md`、skills 与数据 CLI 契约不变。
- 现有命令兼容：`--ask` / `--agent` / `--out` / `-s` / `-f` 参数与输出格式不变；stdout 只保留回答（trace / 提示走 stderr）。
- 探针题仍与 `compute_series_stats` 逐项一致；工具失败仍返回统一信封，不抛异常。

### 5.2 图与状态机验收

| 场景 | 期望 |
|---|---|
| 普通单轮问答（无需落盘） | `route → agent → verify → finalize`；不触发 `approval` / `commit` |
| 报告类 `--out` | `verify` 通过后进入 `approval`；TTY 确认后 `commit` 写文件 + 结构检查 |
| 审批拒绝 | 不写文件；输出草稿 + 标记未落盘 |
| 非 TTY `--out` 无 `--allow-write` | 返回 `CONFIRMATION_REQUIRED`，不阻塞 |
| `verify` 首次失败 | 进入 `revise`（`revisionCount=1`），回 `agent` 修订后再 `verify` |
| `verify` 二次失败 | 停止修订，标记 `degraded / uncertain`，转 `approval` 或 `finalize` |
| 审批前中断 + `--resume` | 从 `approval` 节点恢复，不重复已完成的工具调用与取证 |
| 工具调用超 `maxSteps` / 超时 | 停止循环，输出已有证据 + `degraded` 标记 + trace |
| 工具上游失败（行情 / 搜索 / 文件） | 按现有信封降级，不伪造数据；`verify` 可标记证据不足 |

### 5.3 评估与观测（建议指标，基线实测后回填）

- 评测集：现有 10 题 + 新增 6 题（多步报告、修订成功、二次失败降级、审批拒绝、resume、预算耗尽）。
- 指标：任务成功率、verifier 通过率、平均步数、工具失败率、修订成功率、平均 / P95 耗时、token / 成本、resume 成功率。
- 门槛：基线任务成功率不下降；报告类结构检查通过率 100%；平均步数相对基线增幅 ≤ 10%（超过需说明原因）。
- 所有门槛数字在 LG-P1 / LG-P4 实测基线后回填，不提前写虚高目标。

---

## 6. 影响文件（预估）

- 新增：`src/agent/runtime/graph/state.ts`、`nodes/{route,agent,verify,revise,approval,commit,finalize}.ts`、`graph.ts`（按 `upgrade_plan.md` §4.1 目标结构）
- 修改：`src/agent/runtime/run.ts`（接入 graph / `--resume`）、`src/cli/program.ts`（`--resume`、`--allow-write`）、`package.json`（显式声明 `@langchain/langgraph`，版本与现有 `langchain` / `@langchain/core` 对齐锁定）
- 测试：`test/agent/graph*.test.ts`（mock LLM + fixture 工具结果）
- 文档：`README.md` / `README.en.md` 架构图与模式 2 说明；`upgrade/v4.0/upgrade_plan.md` §3 关联本方案

---

## 7. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 图化改造引入回答回归 | LG-P1 仅包裹不改行为；10 题基线 + `bun run check` 门禁；特性开关 `--runtime=legacy\|graph` 默认 legacy，评测通过后切换 |
| interrupt / checkpointer 序列化问题 | State 纯 JSON 化；恢复路径做集成测试；不把 SDK 实例放进 State |
| 非 TTY 挂起 | `approval` 节点先判交互性；非交互走 `--allow-write` 或直接拒绝 |
| 状态 / 上下文膨胀 | 沿用 `upgrade_plan.md` §3.1 截断与摘要；`evidence` 只存摘要与引用 |
| 范围蔓延成多 Agent | 冻结节点列表；本轮不新增工具、不加子 Agent |
| 依赖兼容 | 锁定版本；保持 `createAgent` 调用面不变，出问题可切回 legacy |

---

## 8. 待写入决策记录（编号续 `.agents/memory/decisions.md` 当前最大号 D23 之后）

- **LangGraph 范围**：仅模式 2 的 runtime 显式化，模式 1 不变；不重写现有工具循环。
- **图结构**：外层确定性 `StateGraph` + 内层现有 `createAgent` 作为 `agent` 节点（骨架固定 + 局部 agentic）。
- **审批与恢复**：写操作统一走 `interrupt`；会话恢复走 `thread_id` + checkpointer，落盘 `.agent-sessions/`（ignored）。
- **有界修订**：`maxReplan` 默认 1；超限降级为 `uncertain` 并输出 trace，不无限循环。
