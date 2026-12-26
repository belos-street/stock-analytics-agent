# v4.0 升级计划：工具面、运行时与目录结构

> 状态：P0–P8 已完成（v4.0.0；D24–D39 已落 `.agents/memory/decisions.md`；测试门禁已拆分；`src/core/paths.ts` 单一根锚点；目录迁移到 `core / domain / data / cli / agent.runtime / agent.tools`；`read_doc` / `write_doc` 与 `--allow-write` / `--no-write` 已上线，工具 12 个；`TOOL_BUDGET` 12 / `recursionLimit` 26、REPL 上下文压缩、trace 耗时/字节诊断已上线；P5 spike 四条判据通过，见 [spike_langgraph.md](./spike_langgraph.md)；P6 图运行时上线（route → agent → verify → revise → approval/commit → finalize、write_doc 延迟写入 pendingWrites）；P7 审批走 `interrupt` + `confirmWrite`、`bun:sqlite` 极简 `BunSqliteSaver`（D38 修订 D35）、`--resume <threadId>` 跨进程恢复、`.agent-sessions/` 入 ignore；P8 `--runtime` 默认切 graph、版本 4.0.0、两份 README 同步、评估题面 [eval_seed.md](./eval_seed.md) 入库、16 题真实模型复测 16/16 通过）
> 基线：v3.1.1（11 个工具；离线用例 52 通过 / 0 失败，golden 2 通过，网络用例 7 条单列）
> 范围：模式 2 自托管 CLI Agent（`main.ts` + `src/agent/`）；模式 1（`AGENTS.md` + skills 的 hosted agent）不变
> 修订：本稿替代初版，并合并原 v4.1 LangGraph 方案（不拆版本）。初版问题逐条处理见 [附录 A](#附录-a--初版评审处理对照)；二轮评审处理见 [附录 B](#附录-b--二轮评审处理对照)。

---

## 0. 结论先行

v4.0 做四块：

1. **目录**：把契约、领域、运行时分层；**先立单一根路径锚点，再搬文件**；
2. **工具面**：读能力收敛为 `read_doc`（`watchlist/` + `reports/`），新增 `write_doc`（原子写 + 确认），工具数 11 → **12**；
3. **上下文预算与观测**：输出上限按工具设定，多轮在 REPL 层压缩，trace 补耗时 / 字节 / 错误码；
4. **运行时图化**：外层确定性 `StateGraph` + 内层现有 agent 循环（骨架固定 + 局部 agentic），承接审批、恢复与有界修订。

第 4 块以 **P5 spike** 为门：四条判据不通过就不做图化，本轮只交付前 3 块（见 §5.2）。不做版本拆分——图化是否有价值由 spike 回答，而不是靠另开一个版本号拖延。

明确不做（连理由一起冻结，避免下一轮重开讨论）：

| 不做 | 理由 |
|---|---|
| 通用 `read_file` / `write_file`（任意路径） | 读：`position.md`、`.agents/skills/**`、`agent_brief.md` 已被系统提示注入与 `load_skill` 覆盖，`watchlist/` 已由 `read_watchlist` 覆盖，真正缺的只有 `reports/` 历史报告。读写一律收敛为固定目录的 `read_doc` / `write_doc` |
| 任意 Bash / Edit / Glob / Grep | D21 不变（不开放通用读写） |
| `web_fetch` / `read_document` | 项目零 HTML 解析依赖，PDF 还依赖外部 `pdftotext`；读网页继续走 `web_search` 的 summary。若出现“必须读公告全文”的刚需，先做 spike（3 个公告页 + 1 个 PDF 能稳定出正文）再立项，不占本期 12 个名额 |
| `run_check` | 无消费者：它只在 agent 能改代码时有意义，而 Edit / Write 明确不做 |
| `ask_user` | REPL 里用户本来就在对话，工具再问一遍是二次交互噪音；非 TTY 又只能返回 `NOT_INTERACTIVE` |
| `todo_write` | 步骤进度已在 stderr 流式展示，且不落盘，无持久价值 |
| 读取 `.agents/memory/` | D21：工程决策注入会污染投顾回答 |
| 新建 `docs/` | README 已是稳定入口，再加一套必然双写漂移；当前 398 行，阈值定 450 行（本期增量预算 ≤50 行），超 450 行再拆 |
| 多 Agent 自主编排 | 步骤可枚举 + 有确定性验证信号，workflow 主干足够（§5.1） |

---

## 1. 基线（实测）

### 1.1 工具（11 个）

| # | 工具 | 类型 | v4.0 处置 |
|---|------|------|-----------|
| 1 | `get_stock_quote` | 行情 | 保留 |
| 2 | `get_fund_quote` | 基金 | 保留 |
| 3 | `get_dividend_yield` | 股息 | 保留 |
| 4 | `get_kline` | K线 | 保留 |
| 5 | `search_stock` | 代码检索 | 保留 |
| 6 | `load_skill` | 方法论 | 保留 |
| 7 | `compute_series_stats` | 计算 | 保留 |
| 8 | `get_market_overview` | 复合 | 保留 |
| 9 | `get_portfolio_snapshot` | 复合 | 保留 |
| 10 | `read_watchlist` | 本地只读 | **更名 `read_doc` 并扩 `reports/`** |
| 11 | `web_search` | 外部搜索 | 保留 |

### 1.2 测试现状（`bun test` 实测 2026-12-21）

| 类别 | 条数 | 结果 | 是否进门禁 |
|---|---|---|---|
| 离线用例（config / position / skills / stats / agent-tools） | 52 | 全通过 | 是 |
| golden（`test:golden`，需 `RUN_GOLDEN=1`，默认 skip） | 2 | 全通过 | 是 |
| 网络用例（`test/sdk.test.ts`） | 7 | 6 通过 / 1 失败（K线用例 5s 超时） | **否** |

合计 61 条。初版写“57 测试通过”与实测不符；更关键的是 `bun run check` 把网络用例算进了门禁，行情接口一次抖动就会让“测试全绿”这个出口条件失效。处置见 §6.1。

### 1.3 目录现状与真实痛点

```text
src/
├── cli/            # program / query / render
├── data/           # sdk / dividend / stats
├── agent/          # config / index / run / skills / position / trace
│   ├── envelope.ts # 信封 + 时间归一（158 行）
│   ├── compliance.ts
│   ├── tools.ts    # barrel
│   └── tools/      # quotes / market / analytics / portfolio / runtime / skill / watchlist / web
├── types.ts / types/marked-terminal.d.ts
├── format.ts       # 展示层，却在 src 根
└── index.ts
```

问题不止“文件放错层”。`src/agent` 里有 4 处用 `import.meta.url` 的相对深度反推项目根，**搬家即断，而且断得静默**：

| 文件 | 当前锚点 | 依赖深度 | 迁移后 | 失败表现 |
|---|---|---|---|---|
| [index.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/index.ts#L19-L26) | `RULES_FILE` | `src/agent` → 2 级 | `agent/runtime` → 3 级 | 读不到 `agent_brief.md`，返回兜底文案，**不报错** |
| [skills.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/skills.ts#L31-L34) | `SKILLS_DIR` | 2 级 | 3 级 | 目录变成空，系统提示写“无可用 skill”，**不报错** |
| [position.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/position.ts#L15-L18) | `POSITION_FILE` | 2 级 | `src/data` 仍 2 级 | 侥幸无事 |
| [tools/watchlist.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/tools/watchlist.ts#L16-L24) | `PROJECT_ROOT` | 3 级 | `src/agent/tools` 不变 | 侥幸无事 |

`agent_brief.md` 这条**没有任何测试覆盖**：迁移后测试照样全绿，口径与红线静默消失——正好是 v3.1 花力气建起来的东西。`re-export` barrel 只能让 import 路径兼容，改不了 `import.meta.url` 的深度，所以 §4.1 是 P1 的第一步，不是可选项。

---

## 2. 工具面设计

### 2.1 目标工具集（12 个，冻结）

| # | 工具 | 状态 | 说明 |
|---|------|------|------|
| 1-9 | 现有取数 / 计算 / 复合工具 | 保留 | 金融口径不变 |
| 10 | `read_doc` | 更名 + 扩展 | 原 `read_watchlist`；读 `watchlist/` 与 `reports/` 下 md/html |
| 11 | `web_search` | 保留 | 口径不变 |
| 12 | `write_doc` | 新增 | 仅 `watchlist/`、`reports/`；原子写；默认需确认 |

### 2.2 `read_doc`

- 入参：`dir`（`watchlist` | `reports`，默认 `watchlist`）、`name`（可选）；
- 不传 `name`：列目录（文件名 / 大小 / 修改时间），按 mtime 倒序；空目录返回 `NO_DATA`；
- 传 `name`：返回正文，上限 30,000 字，超出 `truncated: true`（沿用现网口径）；
- 文件名白名单：正则拒绝 `/`、`\`、`..`，仅 `*.md` / `*.html`；
- 符号链接：目标用 `lstatSync` 判类型，符号链接一律 `PATH_NOT_ALLOWED`；根与目标都过 `realpathSync.native` 归一后比前缀（`resolve()` 不解析链接，现实现靠它挡不住逃逸）；
- 目录缺失：`watchlist/`、`reports/` 都在 `.gitignore` 里，新克隆没有这两个目录——列目录前先 `existsSync`，缺失返回 `NO_DATA`（不抛异常）；根 `realpath` 仅在目录存在时计算；
- `asOf = fileMtime`，`source = local-watchlist | local-reports`。

> 顺带修 [readWatchlistDoc](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/tools/watchlist.ts#L63-L86)：现用 `existsSync` / `statSync`（跟随链接）+ `resolve`（不解析链接），改名后一并换成 `lstat` + `realpath`，否则 §6.2 那条“符号链接逃逸”用例照现有写法必然过不了。目录排序改为 mtime 倒序，现有用例 #14（`test/agent-tools.test.ts`）同步改断言。

### 2.3 `write_doc`

- 入参：`dir`（`watchlist` | `reports`）、`name`、`content`；
- 文件名：`^[^/\\]{1,120}\.(md|html)$`，禁 `..`；
- 目录校验：两个目录都在 `.gitignore` 里，新克隆不存在——先 `mkdirSync(dir, { recursive: true })` 再 `realpathSync.native` 归一（不能直接对不存在目录 realpath），目标用 `lstat` 拒符号链接，与 §2.2 同口径；
- 体积上限 100KB，超出 `PAYLOAD_TOO_LARGE`；
- 拆成两个函数，供两条通道复用：
  - `planWrite(args)`：校验路径 / 体积 / 是否覆盖，返回 `PendingWrite`（`path` / `dir` / `name` / `bytes` / `overwrite`）或信封错误，**不落盘**；
  - `commitWrite(pending)`：同目录写 `.tmp` 再 `rename`（失败保留原文件、返回 `UPSTREAM_ERROR`）；**`reports/*.md` 写成功后必跑 `runReportCheck(path)`**（从 [saveReport](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/run.ts#L178-L199) 抽出、放 `tools/docs.ts` 导出共用：失败保留文件、不阻断），结果放 `meta.checks`；否则模型自发写报告会绕过 AGENTS.md 的“报告必审”约定；
- 确认策略统一见 §2.4 矩阵，本节不再重复条件；
- 工具两种模式：
  - **legacy（P3 起；`--runtime=legacy` 默认）**：`planWrite` → `confirmWrite` → `commitWrite`；
  - **图模式（P6 起）**：只调 `planWrite` 并把提案记进 State 的 `pendingWrites`，工具不落盘、不弹确认，由 `approval` 确认后 `commit` 节点调 `commitWrite`（§5.3、§5.7）；
  - 模式由 run 层注入的写策略决定，不在工具内部猜；
- 返回：legacy `{ path, bytes, mtime, overwritten, checks? }`；图模式 `{ pending: true, path, bytes, overwritten }`。

### 2.4 写权限边界（本计划最关键的一条）

| 通道 | 谁发起 | 路径范围 | 确认 | 报告结构检查 |
|---|---|---|---|---|
| `--out <path>` | 用户（CLI 参数） | 任意用户指定路径 | **免确认**（用户已显式授权） | 跑 |
| `write_doc`（legacy） | 模型 | 仅 `watchlist/`、`reports/` | 见下方确认矩阵 | `reports/` 跑 |
| `write_doc`（图模式） | 模型 | 同上 | `approval` 节点 + 确认矩阵 | `reports/` 跑（commit 内） |

初版把 `--out` 也塞进审批，与它自己“`--out` 参数与输出格式不变”的承诺直接冲突：[README.md](file:///Users/belos/code/personal/stock-analytics-skill/README.md#L48) 的标准用法就是 `--ask "..." --out reports/xxx.md` 这种无交互调用，加审批后非 TTY 只会拿到 `CONFIRMATION_REQUIRED`，文档命令和既有脚本一起断。**用户指定的路径属于用户授权，模型自选的路径才需要审批。**

**确认矩阵（唯一口径，§2.3 / §6.2 / §8 都以此为准）**：

| 场景 | TTY | 非 TTY 无 `--allow-write` | 非 TTY 有 `--allow-write` |
|---|---|---|---|
| 模型自发写，新建文件 | `confirmWrite()` 提示 y/N | `CONFIRMATION_REQUIRED` | 放行 |
| 模型自发写，覆盖已有文件 | 提示中显式标「覆盖」 | `CONFIRMATION_REQUIRED` | 放行（flag 即授权覆盖） |
| 用户 `--out` | 免确认 | 免确认 | 免确认 |

- 即：**模型自发的 `write_doc` 一律需要授权**（D26）；TTY 走交互，非 TTY 走 `--allow-write`；覆盖在提示或审批载荷里显式标 `overwrite: true`，不单设“覆盖才确认”的分支；
- 图模式（P7）不弹工具内确认：`planWrite` 提案进 `pendingWrites`，`approval` 的 `interrupt({ action, target, bytes, overwrite })` 带 `overwrite`，恢复后由 `commit` 调 `commitWrite`；非 TTY 且无 `--allow-write` 直接 `CONFIRMATION_REQUIRED`，不阻塞 stdin。**两次确认不会串联**：图模式下工具不再调用 `confirmWrite`，`approval` 节点在 `interrupt()` 里调用同一个函数；
- **`confirmWrite()` 是唯一的确认原语**（TTY 提示 y/N；非 TTY 读 `--allow-write`）。legacy 模式由 `write_doc` 直接调用；P7 由 `approval` 节点调用，不写第二套确认逻辑；
- **注入点**：`configureWritePolicy({ allowWrite, confirm, defer })`（放 `src/agent/tools/docs.ts`，与 `resetToolRuntime` 同风格）——run 层在进入 `--ask` / REPL 前注入 `--allow-write` / `--no-write` 与确认函数；REPL 的确认函数复用 [chatLoop](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/run.ts#L248-L253) 已有的持久 readline 实例（不能另开 `createInterface` 抢 stdin），提示前先停 spinner、输出走 stderr；单元测试注入假 confirm / `allowWrite`，不依赖真实 TTY；
- `--no-write` 在 `createInvestAgent` 里从工具数组过滤掉 `write_doc`（`agentTools` 是模块级常量，不能在原位改），系统提示的写文件段落同步省略；
- 对应 CLI 增量（[program.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/cli/program.ts)）：`--allow-write`（非 TTY 下放行模型自发写）、`--no-write`（本轮禁用 `write_doc`，用于回归对比）。两个都不改变 `--out` 语义。

### 2.5 错误码（封闭集）

本期只新增：`CONFIRMATION_REQUIRED`、`PAYLOAD_TOO_LARGE`。已有码沿用：`PATH_NOT_ALLOWED` / `DOC_NOT_FOUND` / `NO_DATA` / `TOOL_BUDGET_EXCEEDED` / `UPSTREAM_ERROR` / `TOOL_UNAVAILABLE`。

### 2.6 冻结数修订

D20 的“冻结 10 个” → **冻结 12 个**（D22 的 11 是过渡态）。新增仍须先说明“为什么现有工具不能复用”；超过 12 时先合并或删除一个。`web_fetch` 若要重启，按同一规则申请名额并单记决策。

### 2.7 单轮工具预算

[TOOL_BUDGET](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/tools/runtime.ts#L138-L147) 8 → 12。理由：报告类任务典型链路 = `load_skill` + `get_portfolio_snapshot` + `get_stock_quote` + `get_kline` + `compute_series_stats` + `read_doc` + `web_search` + `write_doc` 已占满 8 次，没有余量做一次重试。memo 命中仍计入次数（现状不变），预算按“调用次数”而非“实际取数次数”。

**必须联动 [index.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/index.ts#L129) 的 `recursionLimit`**：`createAgent` 内部是 ReactAgent（model + tools 两节点，一次工具轮 ≈ 2 个 superstep），当前 `recursionLimit: 12` 实际只够约 6 轮单调用——预算 8 今天就触不到，调 12 只会先撞 `GraphRecursionError`。改为 `2 × TOOL_BUDGET + 2 = 26`。现有用例 #2“第 9 次超预算”同步改第 13 次。

预算记账边界：legacy 按 `askOnce` / REPL 单轮重置（现状）；图模式按**一次图运行**重置，`revise` 回 `agent` 不重置（§5.7）。

---

## 3. 上下文预算与观测

### 3.1 单工具输出上限（按工具设，不做统一截断）

| 工具 | 上限 | 处理 |
|---|---|---|
| `read_doc` | 30,000 字 | `truncated: true` |
| `get_kline` | 已有降级 | >120 条只回最近 20 条 + summary |
| `web_search` | 已有 | 单条 800 字 |
| 其他取数 / 计算 | 不设 | 输出本就是结构化小对象 |

初版“工具结果超 8,000 字统一截断”废弃：它会把 monthly K 线、长报告切碎，且与 `read_doc` 的 30,000 自相矛盾。**单工具上限**与**注入上下文预算**是两件事，后者在多轮层处理（§3.2）。

### 3.2 多轮（REPL）压缩

- 触发：`history` 累计 > 30,000 字（中文按 1 字 ≈ 1 token 粗算）；
- 动作：模型生成 ≤600 字摘要，替换除最近 2 轮（1 轮 = 一对 user+assistant 消息）以外的历史；系统提示与持仓上下文始终保留原文；
- 摘要生成用**不带 tools 的独立 `ChatOpenAI` 调用**，不走 `agent.invoke`（避免触发工具循环 / 计入 TOOL_BUDGET / 污染 memo）；
- 摘要回显到 stderr（可核验），不落盘；
- 实现：新建 `src/agent/runtime/compact.ts`（`estimateChars` + `compactHistory` 两个函数），不改变任何工具输出；
- P7 之后，图 State 里存摘要（`historySummary`）而非全量消息，复用同一函数。

### 3.3 trace 扩展

现有 [trace.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/agent/trace.ts) 只记工具名与入参（只监听 `on_tool_start`）。本期：

- 数据来源：`runWithProgress` 补监听 `on_tool_end` / `on_tool_error`，`ms` 由起止事件时间差得出，`bytes` 取工具输出字节数，`errorCode` / `cached` 从输出信封里读（见下条）；
- 信封增量（`EnvelopeMeta` 加两个可选字段，改在 `core/envelope.ts`）：`cached?: boolean`（`governTool` memo 命中时置 true，仅命中时出现）与 `checks?: string[]`（`write_doc` 报告检查结果，§2.3）；
- P6 起再补节点流转事件。只走 stderr，stdout 仍只有回答。

---

## 4. 目录结构改造

### 4.1 第一步：单一根锚点（P1，必须先于任何搬家）

新增 `src/core/paths.ts`，把项目根算一次：

```ts
// src/core/paths.ts
export const PROJECT_ROOT = ...            // 唯一锚点，仅此一处依赖 import.meta.url 深度
export const POSITION_FILE = join(PROJECT_ROOT, 'position.md')
export const SKILLS_DIR = join(PROJECT_ROOT, '.agents', 'skills')
export const RULES_FILE = join(PROJECT_ROOT, '.agents', 'rules', 'agent_brief.md')
export const WATCHLIST_DIR = join(PROJECT_ROOT, 'watchlist')
export const REPORTS_DIR = join(PROJECT_ROOT, 'reports')
```

配套测试 `test/core/paths.test.ts`：

| 断言 | 目的 |
|---|---|
| 跟踪型锚点存在且类型正确（`POSITION_FILE` / `RULES_FILE` 是文件、`SKILLS_DIR` 是目录）；`WATCHLIST_DIR` / `REPORTS_DIR` 是 `PROJECT_ROOT` 直接子目录（被 `.gitignore` 忽略，新 clone 可缺失，不校验存在性） | 防止深度算错，且不因新 clone 缺目录而挂 |
| `renderRulesBrief()` 不返回兜底文案 | 补上目前完全没有的覆盖 |
| `listSkills()` 非空且数量等于 `.agents/skills/` 下含 `SKILL.md` 的目录数 | 防 `SKILLS_DIR` 指向空目录；不硬编码 25（用户可能自加 skill） |
| `loadPositionBrief()` 非空 | 已有测试，迁到 `test/data/position.test.ts` 复跑 |

这一步单独一个 PR，测试全绿后再开始搬文件。**没有这一步，搬家后的 `import.meta.url` 深度失效不会被 `typecheck` 捕获（它不是静态 import，只是字符串拼接）。**

### 4.2 目标结构

```text
src/
├── core/                # 跨层契约（唯一依赖方向：所有层可依赖 core）
│   ├── paths.ts         # 新增：单一根锚点
│   ├── types.ts         # ← src/types.ts
│   └── envelope.ts      # ← src/agent/envelope.ts（含时间归一，不拆 time.ts）
├── data/                # 外部适配（IO 适配层）
│   ├── sdk.ts
│   ├── dividend.ts
│   └── position.ts      # ← src/agent/position.ts（读 position.md，有文件 IO）
├── domain/              # 纯领域，无 IO
│   ├── stats.ts         # ← src/data/stats.ts
│   └── compliance.ts    # ← src/agent/compliance.ts
├── agent/
│   ├── runtime/
│   │   ├── config.ts    # ← src/agent/config.ts
│   │   ├── agent.ts     # ← src/agent/index.ts（只留 createInvestAgent）
│   │   ├── prompt.ts    # 新增：buildSystemPrompt 抽出
│   │   ├── run.ts       # ← src/agent/run.ts
│   │   ├── compact.ts   # 新增：§3.2
│   │   ├── skills.ts    # ← src/agent/skills.ts
│   │   ├── trace.ts     # ← src/agent/trace.ts
│   │   └── graph/       # 新增（P6）：state.ts / graph.ts / nodes/*
│   ├── tools/
│   │   ├── quotes.ts / market.ts / analytics.ts / portfolio.ts / skill.ts / web.ts
│   │   ├── runtime.ts   # 不动（gateway 语义在 P6 外面包一层，不重写）
│   │   └── docs.ts      # ← watchlist.ts（更名 + 扩写）
│   └── tools.ts         # barrel（不动）
├── cli/
│   ├── program.ts / query.ts / render.ts
│   ├── format.ts        # ← src/format.ts
│   └── marked-terminal.d.ts  # ← src/types/marked-terminal.d.ts（仅 render.ts 使用）
└── index.ts             # 公共 API barrel（位置不变；./format 导入改 ./cli/format）

test/
├── core/                # paths（新增）
├── domain/              # stats / stats.golden
├── agent/               # tools（原 agent-tools）/ skills / config / graph（P6）
├── data/                # position / sdk（网络用例）
└── fixtures/            # golden_20261030.json（路径不动）
```

### 4.3 完整映射表（闭合，无凭空新增模块）

| 现路径 | 目标路径 |
|---|---|
| `src/types.ts` | `src/core/types.ts` |
| `src/agent/envelope.ts` | `src/core/envelope.ts` |
| `src/data/stats.ts` | `src/domain/stats.ts` |
| `src/agent/position.ts` | `src/data/position.ts` |
| `src/agent/compliance.ts` | `src/domain/compliance.ts` |
| `src/format.ts` | `src/cli/format.ts` |
| `src/types/marked-terminal.d.ts` | `src/cli/marked-terminal.d.ts` |
| `src/agent/config.ts` | `src/agent/runtime/config.ts` |
| `src/agent/index.ts` | `src/agent/runtime/agent.ts` + `runtime/prompt.ts` |
| `src/agent/run.ts` | `src/agent/runtime/run.ts` |
| `src/agent/skills.ts` | `src/agent/runtime/skills.ts` |
| `src/agent/trace.ts` | `src/agent/runtime/trace.ts` |
| `src/agent/tools/watchlist.ts` | `src/agent/tools/docs.ts` |
| `src/data/sdk.ts` / `dividend.ts` | 不变 |
| `src/agent/tools/{quotes,market,analytics,portfolio,skill,web,runtime}.ts` | 不变 |
| `src/agent/tools.ts` / `src/cli/{program,query,render}.ts` / `main.ts` | 位置不变（`main.ts` 的动态 import 改指 `src/agent/runtime/run`） |
| `src/index.ts` | 位置不变、导出面不变，但 `./format` 改 `./cli/format`（[index.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/index.ts#L21-L37)），会产生 diff |

初版映射表里有 5 个目标模块找不到来源（`core/time.ts`、`core/units.ts`、`runtime/governance.ts`、`data/documents.ts`、`data/web.ts`）；本稿一律不建：`envelope.ts` 已含时间归一且只有 158 行，单位表本就属于行情工具，`governTool` 留在 `tools/runtime.ts`。

### 4.4 迁移顺序与门禁

1. **P1**：`core/paths.ts` + 锚点测试（§4.1），单独 PR；
2. 按层搬，一次一层：`core` → `domain` → `data` → `cli` → `agent/runtime` → `agent/tools`；
3. 每层跑 `bun run check`（拆分后版本，§6.1）+ `bun run test:golden`；
4. 不加临时 re-export barrel：静态 import 断裂由 `typecheck` 直接捕获；唯一静默风险是 `import.meta.url` 锚点，已由 P1 消除。每层提交内完成搬移与全部 import 更新；
5. 测试与源码同层搬：`test/agent-tools.test.ts` → `test/agent/tools.test.ts`、`test/stats*.test.ts` → `test/domain/`、`test/sdk.test.ts` / `test/position.test.ts` → `test/data/`、`test/fixtures/` 不动（golden 快照路径冻结）；同步改 `package.json` 的 `test:offline` / `test:net` / **`test:golden`** 路径，以及 golden 测试到 fixture 的相对路径；
6. 全程不改工具行为与返回契约；`git diff` 只应有路径与 import 变化（`src/index.ts` 的 `./format` → `./cli/format` 属预期 diff）。

---

## 5. 运行时图化（工作流主干 + 局部 Agentic）

### 5.1 为什么是 workflow 主干而不是全自主

按「步骤可枚举性 × 验证信号」与 agentic 五条判据（下一步谁定 / 能否行动 / 反馈闭环 / 停止条件 / 步数是否预定）对照：

| 维度 | 现状 | 判断 |
|---|---|---|
| 步骤可枚举 | 行情查询、指标计算、skill 加载、报告结构检查基本可枚举 | 适合 workflow 主干 |
| 验证信号 | 计算层（stats / portfolio）、合规词表、report-review 结构检查 | 有可靠确定性 verifier |
| 失败代价 | 个人研究参考，不自动交易、无资金写操作 | 可回滚，适合局部自主 |
| 开放分支 | 选哪个 skill、补哪组数据、多源调研无法完全预枚举 | 交给内层 agentic 循环 |
| 结论 | — | workflow 主干 + 局部 agentic；不需要全自主多 Agent |

图化的增量价值只有三块：**显式阶段（可观测 / 可回放）、审批与恢复、有界修订**。现有单 Agent 工具循环已经覆盖“开放分支”那部分，图化的目的不是“更自主”。

### 5.2 spike 门（P5，先验证再落码）

在写完整图之前，用一次 spike 回答四个问题，产出 `upgrade/v4.0/spike_langgraph.md`。任一条不通过则**跳过 P6–P7**，本轮只交付 P0–P4 + P8，图化留到下一轮重新评估（验收口径：v4.0 仍可发布）。

| # | 判据 | 通过标准 | 失败则 |
|---|---|---|---|
| S1 | 包裹 | 用固定 mock / 回放模型（真实 LLM 在 temperature≈0 下也不保证确定性），`StateGraph` + `agent` 节点包住 `createInvestAgent` 后，事件序列与终态（answer、trace、落盘内容）与现版本结构等价 | 放弃图化 |
| S2 | 嵌套流式 | `graph.streamEvents(..., {version:'v2'})` 能按 `metadata.langgraph_node === 'agent'` 过滤出 `on_chat_model_stream`，块流式渲染不乱序、不重复（P5 实测：嵌套事件 `langgraph_node` 被内层节点覆盖，改按 `metadata.langgraph_checkpoint_ns` 以 `agent:` 开头过滤） | 先解决流式，不进入 P6 |
| S3 | 中断恢复 | `approval` 节点 `interrupt()` → 进程退出 → `--resume` 从审批处继续，**不重复已完成的工具调用** | 降级为“只支持进程内审批”，`--resume` 移出本期 |
| S4 | 序列化 | State 全 JSON 可序列化；LangChain 消息转纯结构后往返不失真（工具调用 / tool 结果） | 缩小 State 字段，或放弃 checkpointer |

S3 还要求：恢复后的证据台账（`evidence`）与恢复前一致，且 `trace` 能看出这是恢复轮。

> 依赖现状（实测）：`@langchain/langgraph@1.5.1` 与 `@langchain/langgraph-checkpoint@1.2.0` 已是 `langchain@1.5.18` 的传递依赖（`createAgent` 本身即 `ReactAgent(StateGraph)`），spike 无需额外安装；正式引入时提为直接依赖并锁同版本（`bun pm ls` 确认单实例），`checkpoint-sqlite` 对齐 `checkpoint@1.2.x`。

### 5.3 图结构与节点职责

![v4.0 运行时图：外层 StateGraph + 内层 ReactAgent](./graph.svg)

> 矢量源文件：[graph.svg](./graph.svg)。上半部分为外层 `StateGraph`（route → agent → verify → approval / commit → finalize），下半部分为 `agent` 节点内部展开（沿用 `createInvestAgent`）；实线 = 正常流转，虚线 = 降级 / 超时 / 延迟写，橙色 = agentic（模型自主）。

- **route**：规则 / 轻量判断；确定 `taskKind`（`qa` / `report` / `portfolio-review` / `watchlist-research`）、`maxSteps`、`timeout`。
- **agent**：包装现有 `createInvestAgent`，模型自主选工具；工具调用统一经 gateway 记账，保留现有流式渲染；图模式下 `write_doc` 经 gateway 只登记 `pendingWrites`，不落盘（§5.7）。
- **verify**：确定性 verifier：`checkCompliance()` + 报告结构检查（仅报告类）+ 证据台账时点校验；evidence 非空仅对 `report` / `portfolio-review` / 含数据结论的 `qa` 要求，纯方法论 `qa` 不要求；输出 `issues[]`。
- **revise**：有界修订，`revisionCount < maxReplan`（默认 1）才回 `agent`；超限转 `finalize` 并标 `degraded / uncertain`（不进审批）。
- **approval**：**只管模型自发的待写**——`pendingWrites`（含覆盖已有文件，载荷带 `overwrite`）。`--out` 是用户显式授权，不进图也不进审批（§2.4）；确认动作调 `confirmWrite()`。
- **commit**：唯一写入口，消费 `pendingWrites` 调 `commitWrite()`（原子写 + 报告结构检查），不新增写路径。
- **finalize**：回答 + 溯源清单 + 状态摘要（steps / 耗时 / 校验结果 / 是否降级）。

### 5.4 verify 不门禁 stdout

现状是边生成边渲染，合规命中后补打 `[合规修订]`。若把 `verify` 前置为“通过才输出”，就必须先缓冲全文，首字延迟从秒级变成十秒级，且与 §6.3 的“流式渲染保持”冲突。

因此明确：

- `verify` 只门禁**落盘**与**最终标记**，不门禁 stdout；
- 合规命中走 `revise` 重写并按现有行为补打修订版，已输出的流不回滚；
- `finalize` 的状态摘要如实标注“已修订 / 已降级”。

### 5.5 Graph State

| 字段 | 类型 | 说明 |
|---|---|---|
| `threadId` / `taskKind` / `question` | string | 会话与路由 |
| `historySummary` | string | 早期轮次摘要（§3.2 产出），不放全量消息 |
| `evidence` | 数组（append reducer） | 工具名、参数摘要、`asOf`、结果摘要 |
| `pendingWrites` | 数组（append reducer） | 模型发起的写提案：`path` / `dir` / `name` / `bytes` / `overwrite`（`commit` 时落盘） |
| `draftAnswer` | string | agent 产出 |
| `complianceIssues` / `structureIssues` | string[] | verifier 输出 |
| `revisionCount` / `maxReplan` | number | 有界修订 |
| `stepsUsed` / `maxSteps` / `elapsedMs` | number | 预算与观测 |
| `cost` | number \| null | 模型回调不返回 usage 时记 `null`，不估算 |
| `approvalResult` | `{ required, approved?, by?, note? }` | interrupt 恢复载荷（节点名 `approval` 不能与 State 字段同名，故字段名用 `approvalResult`） |
| `degraded` / `uncertainty` | boolean / string | 预算耗尽或校验失败兜底 |
| `trace` | 数组（append reducer） | 工具调用与节点流转 |

`Annotation.Root` + Zod 双重约束；`evidence` / `trace` / `pendingWrites` 用 append reducer，其余 last-value；State 内只放可 JSON 序列化数据，不放 SDK 实例 / 函数 / 完整消息链。

### 5.6 持久化与审批

- **checkpointer**：优先官方 `@langchain/langgraph-checkpoint-sqlite`（落 `.agent-sessions/`），**不自写 `BaseCheckpointSaver`**——`channels` / `pendingWrites` / `parentCheckpointId` 自己序列化是这套方案最脆的部分；（P5 实测 Bun 不支持其 `better-sqlite3` 依赖，P7 按 D38 修订 D35：改用 `bun:sqlite` 实现极简 `BunSqliteSaver`，表结构与官方对齐、serde 复用 `JsonPlusSerializer`）
- 若只有内存 checkpointer：明确限定“仅支持 approval 处中断恢复，不支持工具调用中途恢复”，并写进 `--resume` 的帮助文本；
- `.agent-sessions/` 加入 `.gitignore`；
- 审批：`approvalNode` 内 `interrupt({ action, target, bytes, overwrite, summary })`（逐条 pending 逐条审批），恢复用 `new Command({ resume: { approved, by, note } })`；载荷与结果写入 trace；
- 非交互：非 TTY 且需写文件时，无 `--allow-write` 直接返回 `CONFIRMATION_REQUIRED`，不阻塞 stdin。

### 5.7 工具与预算网关

- 复用 `agent/tools/runtime.ts` 的 `governTool`（预算已调 12，`recursionLimit` 联动见 §2.7），外面包一层记账，**不另起一套预算**；预算按**一次图运行**重置，`revise` 不重置；
- 风险标签 `read | network | write` 挂在工具声明上；`write` 类在图模式下被 gateway 阻断落盘——写策略设为 `defer`，`write_doc` 只返回 `planWrite` 提案并入 `pendingWrites`，由 `commit` 执行（legacy 模式同一工具走 `confirmWrite` + `commitWrite`，§2.3）；
- 单结果上限沿用 §3.1 的按工具设定，不做一刀切；
- 模型只能看到工具声明，不能绕过 gateway 直连数据源。

### 5.8 图化验收

| 场景 | 期望 |
|---|---|
| 普通单轮问答（无需落盘） | `route → agent → verify → finalize`；不触发 `approval` |
| 纯方法论问答（不取数） | 不要求 evidence，不进 revise，直接 `finalize` |
| 报告类 `--out` | **不进审批**，直接 `finalize` + 落盘（用户已授权） |
| 模型自发 `write_doc` | `agent` 阶段只登记 `pendingWrites` 不落盘；`verify` 通过后进 `approval`；TTY 确认后 `commit` 落盘 |
| 审批拒绝 | 不写文件；输出草稿 + 标记未落盘 |
| 非 TTY 自发写、无 `--allow-write` | `CONFIRMATION_REQUIRED`，不阻塞 |
| `verify` 首次失败 | 进 `revise`（`revisionCount=1`），回 `agent` 修订后再 `verify` |
| `verify` 二次失败 | 停止修订，标 `degraded / uncertain`，转 `finalize` |
| 审批前中断 + `--resume` | 从 `approval` 恢复，不重复已完成的工具调用与取证 |
| 工具调用超 `maxSteps` / 超时 | 停止循环，输出已有证据 + `degraded` + trace |
| 上游失败（行情 / 搜索 / 文件） | 按现有信封降级，不伪造数据；`verify` 可标证据不足 |

---

## 6. 评估与验收

### 6.1 测试拆分（先做，否则后面所有门禁都不可靠）

```jsonc
// package.json scripts 调整
"test": "bun test --timeout 15000",
"test:offline": "bun test test/config.test.ts test/position.test.ts test/skills.test.ts test/stats.test.ts test/agent-tools.test.ts",
"test:net": "bun test test/sdk.test.ts",
"test:golden": "RUN_GOLDEN=1 bun test test/stats.golden.test.ts",
"check": "bun run typecheck && bun run test:offline && bun run test:golden && bun run lint"
```

- 门禁只认离线用例（基线 52）+ golden（2）；
- 网络用例（7 条）不进 `check`，在 PR 说明里贴一次运行结果即可；
- 新增用例并入 `test:offline` 清单；
- 上面是不搬家前的路径；P2 迁移时按 §4.4 第 5 步同步改成 `test/{core,domain,agent,data}/...`。

### 6.2 工具用例

| 用例 | 期望 |
|---|---|
| `read_doc` 读 `reports/xxx.md` | 成功，`asOf = fileMtime` |
| `read_doc` 读 `../.env` / 含 `/` 的名字 | `PATH_NOT_ALLOWED` |
| `read_doc` 目标是符号链接 | `PATH_NOT_ALLOWED` |
| `read_doc` 超 30,000 字 | `truncated: true`，`content` 截断 |
| `read_doc` 目录为空 / 文件不存在 | `NO_DATA` / `DOC_NOT_FOUND`（hint 列可用文件） |
| `read_doc` 目录本身不存在（新 clone 无 `reports/`） | `NO_DATA`，不抛异常 |
| `write_doc` 写 `watchlist/test.md`（测试注入 `allowWrite` 或假 confirm） | 成功，原子写，返回 `bytes` / `mtime` |
| `write_doc` 写 `src/` / 带 `..` | `PATH_NOT_ALLOWED` |
| `write_doc` 覆盖已有文件（未确认：假 confirm 拒绝 / 非 TTY 无 `--allow-write`） | `CONFIRMATION_REQUIRED`，原文件不变 |
| `write_doc` 非 TTY 无 `--allow-write`（新建） | `CONFIRMATION_REQUIRED`，不阻塞 stdin |
| `write_doc` 目标目录不存在（新 clone） | 自动建目录后成功 |
| `write_doc` 内容 > 100KB | `PAYLOAD_TOO_LARGE` |
| `write_doc` 写 `reports/*.md` | 返回 `meta.checks`，结构检查已跑 |
| 图模式 `write_doc`（defer） | 只返回 `pending: true`，磁盘无文件；`commit` 后才落盘 |
| 失败路径（临时文件写失败） | 原文件完整，返回 `UPSTREAM_ERROR` |

### 6.3 回归与口径

- 离线用例 + 新增用例全绿；golden 2 通过；`bun run lint` / `typecheck` 无新增告警；
- 所有工具仍返回统一信封 `{ ok, data, meta }` / `{ ok: false, error }`，失败不抛异常；
- 探针题仍与 `compute_series_stats` 逐项一致；
- 现有命令兼容：`--ask` / `--agent` / `--out` / `-s` / `-f` 参数与输出格式不变，**`--out` 仍免确认**；stdout 只有回答（trace / 提示走 stderr）；
- 系统提示同步更新（`read_doc` / `write_doc` 使用纪律、报告写后仍需 `report-review`），两份 README 的“11 个工具”改 12。

### 6.4 评估基线

初版的“10 题复测 ≥ 18/20”既没有题面也没有打分口径，`eval/` 为空且被忽略，不可复现。改为：

- 题面入库 `upgrade/v4.0/eval_seed.md`，每题附 3 条可观察判据，不含答案与个人持仓数据；
- 实测记录仍留 `eval/`（忽略）；
- 门槛：**通过题数 ≥ 9/10**；图化落地后追加 6 题（多步报告、修订成功、二次失败降级、审批拒绝、resume、预算耗尽），门槛 ≥ 13/16。

### 6.5 图化指标（基线实测后回填，不写虚高目标）

- 指标：任务成功率、verifier 通过率、平均步数、工具失败率、修订成功率、平均 / P95 耗时、token / 成本（无 usage 记 null）、resume 成功率；
- 门槛：任务成功率不低于非图基线；报告类结构检查通过率 100%；平均步数增幅 ≤ 10%（超出需说明原因）。

---

## 7. 阶段划分

| 阶段 | 内容 | 出口 |
|---|---|---|
| **P0 决策与门禁** | 工具账 12 个、`--out` 免确认、冻结数修订、编号段 D24–D37；**测试拆分 `test:offline` / `test:net`**（后续所有门禁都依赖它） | 本计划 + 决策记录 + 拆分后的 `check` 在基线上全绿 |
| **P1 路径锚点** | `src/core/paths.ts` + 锚点测试 | 测试全绿；`agent_brief` / skills 非空断言就位 |
| **P2 目录迁移** | core → domain → data → cli → agent/runtime → agent/tools | 纯搬家 PR，行为零变化 |
| **P3 读写工具** | `read_doc`（更名 + 扩 reports）、`write_doc`（`planWrite` / `commitWrite` 拆分、`confirmWrite()`、`configureWritePolicy` 注入点、`runReportCheck` 共用）、CLI `--allow-write` / `--no-write`、系统提示同步、用例 #2 / #14 更新 | 工具 12 个 + §6.2 用例 |
| **P4 预算与观测** | 单工具上限、REPL 压缩、trace 扩展、`TOOL_BUDGET` 12 + `recursionLimit` 26 | 长会话不爆上下文；trace 含耗时/字节 |
| **P5 图化 spike** | §5.2 四条判据 | `spike_langgraph.md`；不通过则跳过 P6–P7 |
| **P6 图包裹 + 校验** | `StateGraph` + `agent` 节点、`verify` / `revise`、`write_doc` 经 gateway 改 deferred（`pendingWrites`）、`--runtime=legacy\|graph`（默认 legacy） | 行为与现版本一致；图级单测覆盖“失败→修订→通过 / 超限降级” |
| **P7 审批与恢复** | `approval` 走 `interrupt` + `confirmWrite()`；`commit` 消费 `pendingWrites`；checkpointer + `--resume`；`.agent-sessions/` 入 ignore | 中断可恢复；拒绝不落盘；非 TTY 不挂起 |
| **P8 评估发布** | `eval_seed.md`、10 题复测（图化后 16 题）、README 两份同步、版本号 `3.1.1 → 4.0.0`、`--runtime` 默认切 graph | v4.0.0 |

发布 checklist（容易被漏）：

- `package.json` version、[program.ts](file:///Users/belos/code/personal/stock-analytics-skill/src/cli/program.ts#L29-L32) 的 `.version('3.1.1')` 与 `description('… V3.1')`；
- `README.md` / `README.en.md` 的工具表（11 → 12）、目录树、架构图；
- `.gitignore` 增加 `.agent-sessions/`（P7 落地时）。

---

## 8. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 目录迁移打断路径锚点 | P1 先立 `core/paths.ts` + 锚点断言；每层单独 PR；`agent_brief` 有专门用例 |
| 写工具越权 | 路径 + 扩展名白名单、`lstat` 拒符号链接、`realpath` 双端归一、原子写；确认矩阵唯一口径见 §2.4 |
| 模型自发写报告绕过审查 | `reports/*.md` 写后强制 `check-report`，结果进 `meta.checks` |
| 覆盖用户已有报告 | 覆盖一律明示确认（TTY 提示 / 审批载荷标 `overwrite`；非 TTY 需 `--allow-write`）；临时文件 + rename，失败不损坏原文件 |
| 图模式写时序（verify/approval 在 agent 之后，文件已落盘） | `write_doc` 图模式只 `planWrite` 进 `pendingWrites`，`commit` 是唯一落盘入口 |
| 预算上调与 recursionLimit 不匹配（先撞 GraphRecursionError） | `TOOL_BUDGET` 12 联动 `recursionLimit` 26（§2.7）；预算按图运行重置，`revise` 不重置 |
| REPL 确认与持久 readline 抢 stdin | 确认函数复用 `chatLoop` 的 readline 实例；提示前停 spinner；单测注入假 confirm |
| 新克隆缺 `reports/` `watchlist/` 目录 | 写前 `mkdir` 再 realpath；读前 `existsSync` 返回 `NO_DATA` |
| 上下文压缩丢信息 | 保留系统提示 + 持仓 + 最近 2 轮原文；摘要回显 stderr 可核验 |
| 工具数膨胀 | 冻结 12；§0 的“不做”清单逐条写明理由 |
| 网络用例污染门禁 | `test:offline` / `test:net` 拆分，`check` 只跑离线 |
| 新工具出问题需回滚 | 从 `agentTools` 摘掉一行 + 回退 prompt 段落；另加 CLI `--no-write` 供对比运行 |
| 图化引入回答回归 | P6 只包裹不改行为；10 题门禁；`--runtime=legacy` 默认，评测达标后在 P8 切换 |
| 嵌套流式错乱 | spike S2 先验证过滤方式；不通过不进 P6 |
| interrupt / checkpointer 序列化 | State 纯 JSON；不自写 saver；恢复路径做集成测试 |
| 非 TTY 挂起 | `approval` 先判交互性；非交互走 `--allow-write` 或直接拒绝 |
| 图化范围蔓延成多 Agent | 冻结节点列表与工具数（12）；本轮不加子 Agent |
| 依赖兼容 | `@langchain/langgraph@1.5.1` / `checkpoint@1.2.0` 已是 `langchain@1.5.18` 传递依赖；提为直接依赖锁同版本（`bun pm ls` 确认单实例），`checkpoint-sqlite` 对齐 `checkpoint@1.2.x`；`createAgent` 调用面不变 |

---

## 9. 决策记录（待写入 `.agents/memory/decisions.md`）

> 编号说明：初版误用 D22–D27，但 D22（`read_watchlist`）、D23（DeepSeek Search）已被占用，见 [decisions.md](file:///Users/belos/code/personal/stock-analytics-skill/.agents/memory/decisions.md#L74-L85)。本版占用 **D24–D37**。

**工具与目录**

- **D24**：采用受限通用原语，不引入任意 Bash / Edit / Glob / Grep，不开放任意路径的 `read_file` / `write_file`。
- **D25**：读能力收敛为单个 `read_doc`（`watchlist/` + `reports/`），`read_watchlist` 更名并入；不新增第三个读工具。
- **D26**：写边界二分——`--out` 属用户显式授权，免确认且不限路径；模型自发的 `write_doc` 仅限 `watchlist/`、`reports/`，且一律需授权（TTY 交互 / 非 TTY 需 `--allow-write`，矩阵见 §2.4）；`confirmWrite()` 是唯一确认原语，图化后复用不重写。
- **D27**：工具冻结数由 10 修订为 **12**（D20 修订，D22 的 11 为过渡态）；`web_fetch` / `read_document` 本期不做，重启需先 spike 再按同一规则申请名额。
- **D28**：废除“工具结果统一 8,000 字截断”，改为按工具设上限 + 多轮在 REPL 层压缩。
- **D29**：目录迁移先立 `core/paths.ts` 单一根锚点并加断言测试，再按 core → domain → data → cli → agent/runtime 顺序搬；re-export barrel 不能替代该步骤。
- **D30**：不新建 `docs/`，README 作为稳定入口；阈值 450 行（当前 398 行），超 450 行再拆。

**运行时图化**

- **D31**：图化范围仅模式 2 的 runtime 显式化，模式 1 不变；不重写现有工具循环。
- **D32**：图结构为外层确定性 `StateGraph` + 内层现有 `createAgent` 作为 `agent` 节点（骨架固定 + 局部 agentic）。
- **D33**：`verify` 只门禁落盘与最终标记，不门禁 stdout 流式输出。
- **D34**：审批只覆盖模型自发的写——图模式下 `write_doc` 仅登记 `pendingWrites` 不落盘，`approval` 确认后由 `commit` 调 `commitWrite`（唯一写入口）；`--out` 保持免确认。
- **D35**：会话恢复走 `thread_id` + 官方 checkpointer（优先 sqlite），不自写 `BaseCheckpointSaver`；`maxReplan` 默认 1，超限降级为 `uncertain` 并输出 trace。
- **D36**：图化以 P5 spike 为门——四条判据不通过则本轮只交付 P0–P4 + P8，版本照常发布。
- **D37**：预算与递归上限联动——`TOOL_BUDGET` 12 对应 `recursionLimit` 26（一次工具轮 ≈ 2 superstep）；图模式预算按一次图运行重置，`revise` 不重置。

---

## 附录 A · 初版评审处理对照

| 初版问题 | 处置 |
|---|---|
| §8 用 D22–D27，与既有 D22 / D23 撞号 | 改 D24–D37（§9） |
| “57 测试通过”与实测不符；`check` 含网络用例 | 实测为 52 离线 + 2 golden + 7 网络；拆 `test:offline` / `test:net`（§1.2、§6.1） |
| P2 写“13 个”、P4 写“14 个”，但 P4 列了 4 个工具（实际 17） | 工具账重算为 12；冻结数同步改为 12（§2.1、§2.6） |
| `--out` 进审批，与“命令兼容”承诺冲突 | `--out` 免确认；审批只覆盖模型自发写（§2.4） |
| 迁移会静默打断 4 处 `import.meta.url` 锚点，barrel 挡不住 | `core/paths.ts` 前置为 P1，加锚点断言（§4.1） |
| 30,000 字与 8,000 字两套截断阈值互斥 | 按工具设上限，多轮压缩下沉 REPL（§3.1、§3.2） |
| “拒绝符号链接”按现有 `statSync` + `resolve` 写法过不了 | 改 `lstat` + `realpathSync.native`，并修既有实现（§2.2） |
| 系统提示未列入交付物 | P3 出口包含系统提示同步（§6.3） |
| `write_doc` 写 reports 会绕过 `check-report` | 写后强制结构检查（§2.3） |
| 10 题基线不可复现、18/20 无口径 | 题面入库 + 逐题判据 + ≥9/10（§6.4） |
| `run_check` / `ask_user` / `todo_write` 无真实消费者 | 列入“不做”并写明理由（§0） |
| 映射表有 5 个目标模块无来源 | 全部不建，映射表闭合（§4.3） |
| 两份计划阶段重叠（写确认 / 会话恢复） | 合并为一个版本、一套阶段号（P0–P8）与一个确认原语（§2.4、§7） |

## 附录 B · 二轮评审处理对照

| 评审问题 | 处置 |
|---|---|
| 图化后 verify/approval 在 agent 之后，P3 的 `write_doc` 已提前落盘；`commit` 二次写 | `write_doc` 拆 `planWrite` / `commitWrite`；图模式只登记 `pendingWrites`，`commit` 唯一落盘（§2.3、§5.3、§5.5、§5.7） |
| `TOOL_BUDGET` 12 与 `recursionLimit: 12` 冲突，预算触不到先撞递归上限 | 联动 `recursionLimit` 26；预算按图运行重置，`revise` 不重置（§2.7、§5.7、D37） |
| 确认策略四处矛盾（§2.3 / §2.4 / §8 / §6.2），且无测试注入点 | 统一确认矩阵（新建/覆盖 × TTY/非 TTY × allow-write）；`configureWritePolicy` 注入（§2.4、§6.2） |
| `verify` 证据台账对纯方法论 qa 过严 | 按 taskKind：仅 report / portfolio-review / 含数据结论的 qa 要求 evidence（§5.3、§5.8） |
| 流程图与验收表不一致（超限走 APPROVAL vs finalize） | 图改为超限 → finalize；`approval` 只接 `pendingWrites`（§5.3） |
| S1「逐字节一致」不可判定（temperature 0.3） | 改为固定 mock / 回放模型下的结构等价（§5.2） |
| §4.3「`src/index.ts` 不变」错（导出 `./format`） | 映射表注明导入路径变化（§4.3） |
| `domain` 声明无 IO 但 `position.ts` 有文件 IO | `position.ts` 移到 `src/data/`（§4.2、§4.3） |
| 新 clone 无 `reports/` `watchlist/`，`realpath` 对不存在目录抛错 | 写前 `mkdir` 再 realpath；读前 `existsSync` 返回 `NO_DATA`（§2.2、§2.3、§6.2） |
| `confirmWrite` 与 `chatLoop` 持久 readline 抢 stdin | 复用同一 readline 实例，提示前停 spinner；单测注入假 confirm（§2.4） |
| REPL 摘要若走 agent 会触发工具 / 预算 | 用不带 tools 的独立 `ChatOpenAI` 调用（§3.2） |
| trace 新字段无数据来源；`EnvelopeMeta` 缺 `checks` / `cached` | 补 `on_tool_end` / `on_tool_error`；信封加可选 `cached` / `checks`（§3.3、§2.3） |
| README 已 398 行，本期必破 400 | 阈值改 450，增量预算 ≤50 行（§0、D30） |
| barrel 表述自相矛盾（同提交删 vs 先加后删） | 去掉临时 barrel：静态断裂 `typecheck` 可抓，静默风险已由 P1 消除（§4.4） |
| 迁移遗漏 `test:golden` 路径 / 用例 #2、#14 | §4.4 第 5 步补 `test:golden`；§2.2 / §2.7 注明用例更新 |
| `listSkills().length === 25` 硬编码 | 改为与实际目录数一致且非空（§4.1） |
| `check-report` 逻辑两处实现 | 抽出 `runReportCheck` 放 `tools/docs.ts` 共用（§2.3） |
| langgraph 已是传递依赖 | §5.2 / §8 注明版本、单实例与 sqlite 对齐要求 |
