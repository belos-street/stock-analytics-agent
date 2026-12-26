# P5 图化 spike 结论（LangGraph 1.5.1）

> 结论：**S1–S4 全部通过**（S2 过滤条件按实测修订为 `langgraph_checkpoint_ns` 前缀；S3 依赖 Bun 下的 sqlite 适配 shim，落地方式待 P7 前决策）→ **可以进入 P6**。
> 复现：`bun upgrade/v4.0/spike/run_all.ts`（S3 自动用 `--tsconfig-override` 起两个子进程）
> 脚本目录：`upgrade/v4.0/spike/`（12 个文件，纯 spike 产物，不改 `src/` 行为）

---

## 1. 环境与依赖实测

| 项 | 实测 |
|---|---|
| `@langchain/langgraph` | `1.5.1`，`langchain@1.5.18` 传递依赖，`node_modules` 单实例；`StateGraph` / `Annotation` / `interrupt` / `Command` / `MemorySaver` / `START` / `END` 均可导入 |
| `@langchain/langgraph-checkpoint` | `1.2.0`，单实例 |
| `@langchain/langgraph-checkpoint-sqlite` | spike 时临时装 `1.1.1`（peer `checkpoint ^1.2.0` 匹配）；依赖 `better-sqlite3@^12.10.0`。**P7 已按 D38 移除**，改用 `src/agent/runtime/graph/checkpointer.ts` 的 `BunSqliteSaver`（`bun:sqlite` 实现 `BaseCheckpointSaver`） |
| `better-sqlite3` × Bun | **不可用**：Bun 1.4.2 报 `'better-sqlite3' is not yet supported in Bun`（`ERR_DLOPEN_FAILED`）。Node v24.20.0 下可用，但生产运行时是 Bun |
| spike 当时绕过方式 | `sqlite_shim.ts` 用 `bun:sqlite` 补齐差异（`.get()` null→undefined；补 `.pragma()`），经 `--tsconfig-override` paths 注入；不改 `node_modules` / `src`。P7 采用 D38 方案后，spike S3 已改直接用生产 `BunSqliteSaver`，shim 与 tsconfig.spike.json 已删除 |
| 已知噪音 | `--tsconfig-override` 下 Bun 曾打印一行 `Internal error: directory mismatch ...`（已随 override 移除而消失），不影响执行结果 |
| 回放模型 | `@langchain/core/utils/testing` 有 `FakeListChatModel`，但 `createInvestAgent` 内建 `ChatOpenAI`；spike 改用本地 OpenAI 兼容回放服务器 `replay_llm.ts`（SSE 流式 + tool_calls），走真实 `ChatOpenAI` 请求链路，无需改 `src` |

---

## 2. 方法

- `replay_llm.ts`（P6 起移至 `test/helpers/replay_llm.ts`，spike 与图级单测共用）：`Bun.serve` 启随机端口，脚本化回放 `/chat/completions`（支持 `stream:true` SSE 与 `tool_calls`）；`useReplayEnv()` 把 `OPENAI_BASE_URL` 指到本地服务，`createInvestAgent` 原样使用。
- `spike_harness.ts`：baseline 复刻 `runWithProgress` 的事件收集（`calls` / `answer` / 流式分片 / stderr 诊断行）；graph 用 `graph.streamEvents` 同口径投影。
- `spike_graph.ts`：按计划 §5.3 / §5.5 简化的外层图 `route → agent → verify → revise / approval → commit → finalize`，State 19 个字段；`agent` 节点包装真实 `createInvestAgent`（S1/S2/S4），S3 用确定性 `agent` 节点（真实 `load_skill` + `planWrite`）。
- 每个判据独立脚本：`s1_wrap.ts`、`s2_stream.ts`、`s3_interrupt.ts` + `s3_resume.ts`、`s4_serialize.ts`；`run_all.ts` 汇总。

---

## 3. 判据结果

| # | 判据 | 结果 | 关键证据 |
|---|---|---|---|
| S1 | 包裹等价 | **PASS**（9/9） | 回放场景 `load_skill → write_doc → 文本`：工具调用序列、流式分片（9 vs 9）、终态 answer、trace 投影（name/input/bytes/status）、stderr 诊断行（忽略耗时）、落盘内容（25 字节）、`State.evidence` 与现版本 calls 全部一致；节点序列 `route → agent → verify → finalize`；无待写提案不进 approval |
| S2 | 嵌套流式 | **PASS**（5/5，判据修订） | 按 `checkpoint_ns` 前缀过滤的 7 个 chunk 与基线逐片一致（顺序 + 无重复），文本非空；图中所有 `chat_model_stream` 都落在 `agent:` 命名空间。**计划原文 `metadata.langgraph_node === 'agent'` 对嵌套事件命中 0 个**（见 §4.1） |
| S3 | 中断恢复 | **PASS**（interrupt 6/6 + resume 10/10） | 进程 1：`invoke` 返回 `__interrupt__`（载荷 `{action:'write', writes:[{path,bytes,overwrite}]}`），`getState.next=['approval']`，磁盘无文件，agent 节点执行 1 次。进程 2（新进程）：`Command({resume:{approved:true,by:'spike'}})` 从 approval 继续；agent 节点计数仍为 1（不重复工具调用）；`evidence` / `pendingWrites` 与中断前 deepEqual；trace 节点序列 `route → agent → verify → approval:resumed → commit:written → finalize:done`；commit 落盘内容正确 |
| S4 | 序列化 | **PASS**（8/8） | State 19 字段全纯 JSON，JSON 往返 deepEqual，无函数/类实例/undefined；消息链 `human / ai(tool_calls) / tool / ai` 经 `toDict()` 转纯结构后 JSON 往返 deepEqual（去掉 undefined 值键后）；`tool_calls` 的 id/name/args、ToolMessage 的 `tool_call_id`/name/content 均保留 |

---

## 4. 对 P6 / P7 的实现约束（spike 实测发现）

### 4.1 S2：过滤条件要改成 `langgraph_checkpoint_ns` 前缀

嵌套 `createAgent` 图的事件 metadata 会被**内层节点覆盖**：

- 外层 `agent` 节点自身的 `on_chain_start`：`metadata.langgraph_node === 'agent'`
- 嵌套的 `on_chat_model_stream`：`metadata.langgraph_node === 'model_request'`（工具事件为 `tools`），
  `metadata.langgraph_checkpoint_ns === 'agent:<uuid>|model_request:<uuid>'`

因此 P6 过滤条件应为 `metadata.langgraph_checkpoint_ns` 以 `agent:` 开头（外层节点名 + `:` 前缀），而不是 `langgraph_node === 'agent'`。spike 用该前缀过滤得到与基线逐片一致的 7 个 chunk，无乱序、无重复。

### 4.2 回放 / mock 夹具：每个模型响应必须有唯一 message id

spike 初版 SSE 所有响应共用 `id: 'chatcmpl-spike'`，LangGraph messages reducer 按 id 去重，第二轮的 `AIMessage(tool_calls)` 会**替换**第一轮消息，导致工具调用轮次被吞（现象：`write_doc` 未被调用、answer 为空）。改为 `chatcmpl-spike-${stepIndex}` 后正常。P6 的图级单测夹具必须保证唯一 id。

### 4.3 节点名不能与 State 字段同名

`addNode('approval', ...)` 与 State 字段 `approval` 冲突，LangGraph 直接抛错：`approval is already being used as a state attribute (a.k.a. a channel), cannot also be used as a node name`。spike 把字段改名为 `approvalResult`。P6 需在「改 State 字段名（如 `approvalResult`）」或「改节点名（如 `approve`）」中二选一并写进 §5.5。

### 4.4 恢复语义：`approval` 节点从头重跑

`interrupt()` 首次调用挂起；`Command({resume})` 恢复时该节点**从函数开头重新执行**，`interrupt()` 返回 resume 值（不再抛中断）。因此：

- `interrupt()` 之前的代码必须无副作用（幂等）；
- trace 的「恢复轮」标记（spike 的 `approval:resumed`）来自 `interrupt()` 返回值非空这一事实，P7 可沿用；
- 已完成的 `agent` 节点不会重跑（spike 用计数文件验证 1 → 1）。

### 4.5 State 只放纯 JSON；消息用 `toDict()` 转纯结构

- 原始 `BaseMessage` 直接 `JSON.stringify` 得到的是 lc 信封 `{"lc":1,"type":"constructor",...}`，不是字段本身，**不能直接入 State**；
- `toDict()` 输出接近纯 JSON，但含 `undefined` 值键（如 `additional_kwargs.function_call`、`usage_metadata` 的 token details），JSON 往返会丢弃这些键——语义无丢失；需要严格 deepEqual 时先递归去 `undefined` 键（spike `s4_serialize.ts` 的 `stripUndefined`）。

### 4.6 Bun 下的 sqlite checkpointer（P7 已决策：D38 修订 D35）

官方 `SqliteSaver` 依赖 `better-sqlite3`，Bun 1.4.2 无法加载原生绑定。spike 证明**只要有持久化 checkpointer，S3 的跨进程 interrupt/resume 机制完全可用**。P7 按方案 2 落地：

- 修订 D35（D38）：`src/agent/runtime/graph/checkpointer.ts` 用 `bun:sqlite` 实现极简 `BunSqliteSaver`（`getTuple` / `list` / `put` / `putWrites` / `deleteThread`，表结构与官方 SqliteSaver 对齐，serde 复用 `JsonPlusSerializer`），默认落 `.agent-sessions/checkpoints.sqlite`（已入 `.gitignore`）；
- 移除 `@langchain/langgraph-checkpoint-sqlite` 与 spike 的 `sqlite_shim.ts` / `tsconfig.spike.json`；`@langchain/langgraph@1.5.1`、`@langchain/langgraph-checkpoint@1.2.0` 提为直接依赖并锁版本；
- spike S3 脚本改直接用生产 `BunSqliteSaver`，`run_all.ts` 不再需要 `--tsconfig-override`。

### 4.7 写策略与 pendingWrites 的捕获

- S1 用 `configureWritePolicy({ allowWrite: true })` 让 `write_doc` 直接落盘做等价对比；
- S3 用 `planWrite` 产出完整 `PendingWrite`（含 `content`）进 State，`commit` 节点调 `commitWrite`，验证了 `pendingWrites → approval → commit` 链路。
- 图模式下 `write_doc` 工具经 gateway 捕获 `planWrite` 提案并入 `pendingWrites`（工具返回值不含 content）仍是 P6 的实现任务。

---

## 5. 结论与下一步

1. 四条判据全部通过：**进入 P6 图包裹 + 校验**（P6 已完成）。
2. P6 需按 §4.1 / §4.3 / §4.4 / §4.5 修正实现细节（ns 前缀过滤、字段/节点命名、纯 JSON State、幂等 approval）。
3. P7 的 Bun 下 sqlite checkpointer 已按 §4.6 方案 2 落地（D38：`bun:sqlite` 极简 `BunSqliteSaver`）。
4. spike 范围限制：只验证图化机制，不含 verify 修订回路、预算耗尽降级、审批拒绝、真实 LLM 稳定性（§5.8 其余场景留给 P6/P7 单测与 P8 评测）。
