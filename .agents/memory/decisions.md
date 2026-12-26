# 决策记录（Decisions）

> 追加式决策日志，格式见 `.agents/rules/memory.md`。承接涉及既有约定的任务前先读本文件。

## D1 · 3.0 引入 LangChain.js（而非 Python）

- **结论**：agent 层使用 LangChain.js 1.0+（TypeScript / Bun 技术栈）；skill-kit 的 langchain skill 为 Python 口径不引入，按需核查官方文档 <https://docs.langchain.com/llms.txt>
- **理由**：与现有 Bun/TS 代码栈一致，避免双语言维护
- **日期**：2026-10-16

## D2 · Agent 双模式并存

- **结论**：模式 1 = harness 用法（Codex/WorkBuddy 等直读 `AGENTS.md` + `.agents/skills`，现有工作流不动）；模式 2 = 独立 CLI 用法（langchainjs 对话入口，`.env` 配置 LLM API key）。CLI 能力 + skill 统一封装为 agent tools，两种模式共享 `src/` 数据层
- **理由**：兼顾"download 即用"与"命令行直跑"两类用户；agent 改造不得破坏模式 1
- **日期**：2026-10-16

## D3 · 3.0 优先级：规范与工具链先行

- **结论**：P0 = skill-kit 引入 + business skill + oxclint/oxcfmt 工具链 → P1 = LangChain.js Agent → P2 = skills 全量 review + README + 改名
- **理由**：编码规范与 lint/format 先就位，agent 编码时直接遵循，避免返工
- **日期**：2026-10-16

## D4 · 开发类 skill 放 `.agents/dev/`，不与 business 合并

- **结论**：`.agents/` 三层结构：`skills/`（投资分析技能）+ `business/`（交付生产技能）+ `dev/`（编码规范与开发流程：belos-street、bun、grill-me）
- **理由**：用途与触发场景不同（交付 vs 开发），合并会增加 agent 检索噪音；`AGENTS.md` 已对 business 有明确定义
- **日期**：2026-10-16

## D5 · 项目改名 stock-analytics-agent（全面改名）

- **结论**：GitHub 仓库、本地目录、package.json name 统一改为 `stock-analytics-agent`；bin 名 `stock-analytics` 保留；执行时机放 P2 收尾
- **理由**：3.0 后 agent 是核心定位，"skill" 后缀滞后；保留 analytics 辨识度成本最低
- **日期**：2026-10-16

## D6 · 采纳轻量版 ai-collab 体系

- **结论**：引入 `.agents/rules/`（memory + project_rules）与 `.agents/memory/decisions.md`；不引入 workflows/doc 分层/L6 机器校验闸门等企业级部分
- **理由**：本项目为个人投资工具非企业级；仓库内决策记忆对所有 harness 可见，补足本机 memory 无法跨工具的缺口
- **日期**：2026-10-16

## D7 · oxcfmt 排除 Markdown 研究文档

- **结论**：`.oxfmtrc.jsonc` 的 `ignorePatterns` 加入 `**/*.md`，格式化只覆盖代码文件；研究文档（strategy/watchlist/reports 的 md）由内容作者控制排版
- **理由**：oxfmt 会改动 md 列表空行/换行，churn 污染研究文档 diff 与 review 视线；代码与文档的格式化诉求不同
- **日期**：2026-10-16

## D8 · LLM 走 OpenAI 兼容接口（DeepSeek）

- **结论**：模式 2 agent 的模型接入统一走 **OpenAI 兼容接口**（`@langchain/openai` + 可配 `OPENAI_BASE_URL`），默认接 DeepSeek。`.env.example` 定义 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `DEFAULT_MODEL` 三变量，用户填 `.env` 即可跑。`.env` 必须在 `.gitignore` 中
- **理由**：一套代码通吃 OpenAI / DeepSeek / MoonShot / 月之暗面等兼容端点，无需多 provider 抽象；用户已确认 DeepSeek 为默认
- **日期**：2026-10-19

## D9 · skills 量化口径统一（S1–S4）

- **结论**：25 个投资 skill 量化口径统一——① 阈值按**标的自身**历史分位/区间校准（禁全市场一刀切绝对阈值），附校准注释（DPS 口径、阈值调整原因、DPS 增长→价格锚上/下移）；② 估值分位 = 近 10 年**月频**收盘 PE-TTM（整体法，负 PE 剔除）分位，标数据基准日，"年内最高价/回撤"用 monthly 完整周期；③ 股息率统一标 `yield_basis`（默认近 12 个月 DPS 年度化；单期×4 须显式注明，警惕第三方单期分红失真）；④ 各 skill 附「数据获取与口径」小节（CLI 优先 + 官方口径优先 + 禁止编造 + 基准日）
- **理由**：回撤大≠估值低、单期股息率失真、局部窗口漏年内最高价等教训表明口径不统一会误导决策；统一口径 + 基准日使输出可核验
- **日期**：2026-10-20
- **来源**：`upgrade/v3.0/skills_review.md` S1–S4

## D10 · 投资输出合规口径（空方 + 仓位 + 红线）

- **结论**：① 输出必填「空方论点 / 看空情景 / 证伪条件」+ 估值陷阱检查（低 PE=盈利顶部、回撤大≠估值低、概念辨真伪、高股息可持续性、增长质量）；② 仓位三层约束：单只个股 ≤ 总资金 10%、单只高风险/行业 ETF ≤ 总资金 5%、高弹性组合避免同一成长风格重复暴露（三者为不同层级约束，分别校验）；③ 红线措辞禁令：禁收益承诺 / 盈利概率 / 无口径精确预测 / 买卖指令，边界声明统一为「预期差方向 + 正反双方论点 + 配置参考」
- **理由**：多 skill 单边多头、收益承诺（如"盈利概率>99%、年化12-15%"）与边界自相矛盾；须客观中立、可证伪、不误导下单
- **日期**：2026-10-20
- **来源**：`upgrade/v3.0/skills_review.md` S5–S6 + 红线措辞

## D11 · 关键事实口径基准（防再错）

- **结论**：review 中确立的事实基准，后续分析/修订须对齐——① 债券收益率曲线：牛平=长端下更多（利差收窄）、熊陡=长端上更多（利差走阔）、熊平=短端上更多（利差收窄）；② 公募 REITs 强制分红 = 年度**可供分配金额**的 90%（非"收入"）；③ 港股最小价格变动按 HKEX《附表二 價位表》分档；④ 中证A500 基日 2004-12-31，短样本分位须标注；⑤ 社融/信贷为月度发布
- **理由**：这些事实此前在 skill 中写错（曲线释义反向、REITs 收入口径、价位表、信贷频率），会直接误导做陡做平/分红测算/下单
- **日期**：2026-10-20
- **来源**：`upgrade/v3.0/skills_review.md` P0-a 事实硬伤（外部事实已回主源核验）

## D22 · 模式 2 开放 `watchlist/` 只读（D21 例外）

- **结论**：新增第 11 个工具 `read_watchlist`，不传 `name` 返回 `watchlist/` 文件清单（名称/大小/修改时间），传 `name` 返回正文（上限 30000 字，超出标 `truncated`）。仅允许 `watchlist/` 下的 `.md` / `.html`，拒绝路径分隔符与 `..`；`asOf` 取文件 mtime（`asOfKind: fileMtime`）
- **理由**：模式 2 无法读取历史调查记录，做“watchlist 调查报告”类任务时只能拒绝或编造；D21 的通用 `read_file` 禁令不变，仅扩这一条只读白名单
- **日期**：2026-11-03
- **备注**：编号沿用 `upgrade/v3.1/agent_quality_optimization.md` 的 D 序号（D12–D21 记于该文档）

## D23 · 搜索默认走 DeepSeek Search API

- **结论**：`web_search` 新增 `deepseek` provider，端点 `POST https://api.deepseek.com/v1/tools/search`，鉴权复用 `OPENAI_API_KEY`（可用 `SEARCH_API_KEY` 覆盖），`SEARCH_BASE_URL` 可改端点；响应优先取 `summary`（600-800 字，面向模型）而非 `snippet`（100-200 字），`need_content=false`
- **理由**：DeepSeek 已提供官方 Search/Fetch API，与 LLM 同一把 key，不必再申请 Tavily/Serper；按成功请求计费 $0.75/千次，空结果与失败不计费。Responses API 的内置 `web_search` 仅 `deepseek-v4-pro` 支持且本项目用 chat-completions + LangChain agent，故走独立 Search API 而非切换协议
- **日期**：2026-11-04

## D24 · 工具面收敛为受限原语，不开放任意读写与 Bash/Edit

- **结论**：不引入任意 Bash / Edit / Glob / Grep，不开放任意路径的 `read_file` / `write_file`；读写一律收敛为固定目录的 `read_doc` / `write_doc`
- **理由**：模式 2 的系统提示注入已覆盖 `position.md`、`.agents/skills/**`、`agent_brief.md`，`watchlist/` 已有读工具；真正缺的只有 `reports/` 历史报告。开放通用文件工具会让 `.agents/memory/` 等工程文件污染投顾回答（D21）
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D25 · 读能力收敛为单个 `read_doc`

- **结论**：`read_watchlist` 更名并入 `read_doc`，读 `watchlist/` 与 `reports/` 下的 md/html；不传 `name` 列目录（mtime 倒序），传 `name` 返回正文（上限 30,000 字，超出 `truncated`）；`lstat` 拒符号链接 + `realpath` 双端归一
- **理由**：不新增第三个读工具，避免工具面膨胀（冻结数见 D27）
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D26 · 写边界二分与唯一确认原语

- **结论**：`--out` 属用户显式授权，免确认且不限路径；模型自发的 `write_doc` 仅限 `watchlist/`、`reports/`，且一律需授权（TTY 交互 / 非 TTY 需 `--allow-write`，确认矩阵见计划 §2.4）；`confirmWrite()` 是唯一确认原语，图化后复用不重写
- **理由**：`--out` 加审批会打断 README 记录的无交互用法与既有脚本；用户指定路径属用户授权，模型自选路径才需审批
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D27 · 工具冻结数 10 → 12（D20 修订）

- **结论**：工具冻结数由 10 修订为 **12**（D22 的 11 为过渡态）；`web_fetch` / `read_document` 本期不做，重启需先 spike 再按同一规则申请名额
- **理由**：新增 `write_doc` 后工具面为 12；工具数膨胀风险用“冻结数 + 不做清单逐条理由”约束
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D28 · 上下文预算按工具设上限 + REPL 层压缩（不做统一 8,000 字截断）

- **结论**：不采用“工具结果统一 8,000 字截断”，改为按工具设上限（`read_doc` 30,000 字 / `get_kline` 已有降级 / `web_search` 单条 800 字）+ 多轮在 REPL 层压缩（history 累计 > 30,000 字触发，保留最近 2 轮）
- **理由**：统一截断会切碎 monthly K 线长结果，且与 `read_doc` 30,000 字自相矛盾；单工具上限与上下文预算应分层处理
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D29 · 目录迁移先立单一根锚点 `core/paths.ts`

- **结论**：先新增 `src/core/paths.ts` 作为唯一 `import.meta.url` 锚点并加断言测试，再按 core → domain → data → cli → agent/runtime → agent/tools 顺序迁移；re-export barrel 不能替代该步骤
- **理由**：`src/agent` 有 4 处用 `import.meta.url` 相对深度反推项目根，搬家即静默失效（`agent_brief.md` / skills 读空不报错）；静态 import 断裂 typecheck 可抓，只有锚点深度不行
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D30 · 不新建 `docs/`，README 阈值 450 行

- **结论**：不新建 `docs/`，README 作为稳定入口；阈值 450 行（当前 398 行），超 450 行再拆
- **理由**：再建一套文档必然双写漂移；当前行数已接近 400，本期工具表与目录树增量预算 ≤50 行
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D31 · 图化仅模式 2 runtime 显式化

- **结论**：图化范围仅模式 2 的 runtime 显式化，模式 1 不变；不重写现有工具循环
- **理由**：模式 1 由 harness 驱动（D2），工具循环已有测试与流式渲染稳定，重写成本高收益低
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D32 · 外层确定性 StateGraph + 内层既有 agent

- **结论**：图结构为外层确定性 `StateGraph` + 内层现有 `createAgent` 作为 `agent` 节点（骨架固定 + 局部 agentic）
- **理由**：步骤可枚举且有确定性验证信号（stats / compliance / report-review 结构检查），适合 workflow 主干；开放分支交给内层 agentic 循环
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D33 · `verify` 只门禁落盘与最终标记

- **结论**：`verify` 只门禁落盘与最终标记，不门禁 stdout 流式输出；合规命中走 `revise` 重写并补打修订版，已输出流不回滚；`finalize` 如实标注已修订 / 已降级
- **理由**：前置门禁需缓冲全文，首字延迟从秒级变十秒级，且与流式渲染保持冲突
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D34 · 审批只覆盖模型自发的写

- **结论**：审批只覆盖模型自发的写——图模式下 `write_doc` 仅登记 `pendingWrites` 不落盘，`approval` 确认后由 `commit` 调 `commitWrite`（唯一写入口）；`--out` 保持免确认
- **理由**：避免 verify / approval 在 agent 之后、文件已被工具提前写入的时序矛盾；`commit` 唯一落盘防止二次写
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D35 · 会话恢复走 `thread_id` + 官方 checkpointer

- **结论**：会话恢复走 `thread_id` + 官方 checkpointer（优先 sqlite，落 `.agent-sessions/`），不自写 `BaseCheckpointSaver`；`maxReplan` 默认 1，超限降级为 `uncertain` 并输出 trace
- **理由**：checkpointer 的 channels / pendingWrites / parentCheckpointId 自研序列化最脆；有界修订避免无限重写
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D36 · 图化以 P5 spike 为门

- **结论**：图化以 P5 spike 为门——四条判据（包裹 / 嵌套流式 / 中断恢复 / 序列化）不通过则本轮只交付 P0–P4 + P8，版本照常发布
- **理由**：不确定的图化价值由 spike 回答，不靠另开版本号拖延；验收口径是 v4.0 仍可发布
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D37 · 工具预算与递归上限联动

- **结论**：`TOOL_BUDGET` 12 对应 `recursionLimit` 26（一次工具轮 ≈ 2 superstep）；图模式预算按一次图运行重置，`revise` 不重置
- **理由**：当前 `recursionLimit: 12` 只够约 6 轮单调用，预算 8 今天就触不到，调 12 若不联动只会先撞 `GraphRecursionError`
- **日期**：2026-12-22
- **来源**：`upgrade/v4.0/upgrade_plan.md`

## D38 · 修订 D35：Bun 下改用 `bun:sqlite` 极简 checkpointer

- **结论**：官方 `@langchain/langgraph-checkpoint-sqlite` 依赖 `better-sqlite3`，Bun 1.4.2 无法加载原生绑定（P5 spike 实测 `ERR_DLOPEN_FAILED`）；按方案 2 修订 D35——`src/agent/runtime/graph/checkpointer.ts` 用 `bun:sqlite` 实现极简 `BunSqliteSaver`（`getTuple` / `list` / `put` / `putWrites` / `deleteThread`，表结构与官方 SqliteSaver 对齐，serde 复用 `JsonPlusSerializer`），默认落 `.agent-sessions/checkpoints.sqlite`（入 `.gitignore`）；移除 `@langchain/langgraph-checkpoint-sqlite`，`@langchain/langgraph@1.5.1` / `@langchain/langgraph-checkpoint@1.2.0` 提为直接依赖并锁版本
- **理由**：官方 sqlite saver 在 Bun 运行时不可用；shim + 路径映射（`--tsconfig-override`）是打包与分发 hack；自写仅 5 个方法且已有 S3/S4 序列化证据，避免路径别名与原生依赖
- **日期**：2026-12-26
- **来源**：`upgrade/v4.0/upgrade_plan.md`、`upgrade/v4.0/spike_langgraph.md`

## D39 · 图模式审批走 `interrupt` + `confirmWrite`，`--resume` 跨进程恢复

- **结论**：`approval` 节点按写策略分三条路径——`--allow-write` 直接放行；非 TTY 且无 `--allow-write` 直接返回 `CONFIRMATION_REQUIRED` 不挂起；TTY 注入 confirm 时逐条 `interrupt({ action, target, bytes, overwrite, summary })`，由运行器用 `confirmWrite()`（唯一确认原语）决策后 `Command({ resume })` 恢复，`commit` 为唯一落盘入口；新增 `--resume <threadId>`（仅 `--runtime graph`），从同一 sqlite checkpoint 恢复且不重跑 agent 节点；trace 以 `approval` 条目的 `resumed: true` 标记恢复轮；State 字段用 `approvalResult`（LangGraph 节点名不能与 State 字段同名）
- **理由**：审批只覆盖模型自发的写（D26/D34），跨进程恢复满足 §5.8 验收；恢复时节点从头重跑，approval 在 `interrupt()` 之前必须无副作用
- **日期**：2026-12-26
- **来源**：`upgrade/v4.0/upgrade_plan.md` §2.4 / §5.6 / §5.8
