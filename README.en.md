# Stock Analytics Agent

[简体中文](README.md) | English

> 🚀 **V4.0** (Dec 2026) — Graph runtime (route → agent → verify → revise → approval → commit → finalize) with deterministic checks and bounded revision; `write_doc` deferred writes with `interrupt` approval + `--resume` recovery; 12 built-in tools (`read_doc` / `write_doc`); context budget, REPL compaction, and trace diagnostics.

An LLM-powered investment analysis agent for individual investors. It combines a modular **skill pack**, a local **market-data CLI**, and **two runtime modes** to support market analysis, portfolio review, and asset allocation.

## Highlights

- **🤖 Dual runtime** — one set of skill assets, two ways to run: **declarative hosting** (`AGENTS.md` + skills + data CLI as an Agent Skill Pack, loaded directly by an IDE agent that supplies the LLM) and **imperative self-hosting** (a standalone LangChain.js CLI agent with its own model and tool loop)
- **📊 Multi-market coverage** — A-shares, Hong Kong, US stocks, bonds, ETFs, and mutual funds
- **🎯 Portfolio-aware** — reads `position.md` and routes to the matching analysis skill automatically
- **🧮 Computed metrics** — returns, drawdown, volatility, correlation, and beta are computed by tools, never by mental math
- **🔍 Verifiable conventions** — valuation percentiles, dividend yield, and drawdown windows are explicitly labelled; answers ship with a traceability list
- **⚖️ Balanced by design** — bear-case arguments and valuation-trap checks are mandatory; no return promises
- **📤 Report output** — `--out` writes Markdown, runs structure checks, and prompts for a delivery review
- **📈 Long-horizon investing** — built for patient compounding, not short-term speculation

## Two modes

> Pick per scenario and switch freely. Both share the skill content and data layer; orchestration differs — mode 1 routes via `AGENTS.md`, mode 2 routes via its system prompt and tools.

| | Mode 1 · Hosted agent (skill pack) | Mode 2 · Self-hosted CLI agent |
|---|---|---|
| **Works with** | Trae / Cursor / Codex and other IDE agents | Any terminal, no IDE required |
| **LLM** | Provided by the host IDE agent | Configure API key / model in `.env` |
| **Start** | Point the agent at `AGENTS.md` | `bun run main.ts --ask "..."` |
| **Data access** | Agent calls the data CLI | Agent uses 12 built-in tools (graph runtime by default; `--runtime legacy` to fall back) |
| **Best for** | Ad-hoc analysis inside the IDE | Scripts, multi-turn REPL, pipelines |

**Mode 2 usage**

```bash
# Single question
bun run main.ts --ask "Analyze China Merchants Bank fundamentals"

# Single question with report output (structure-checked)
bun run main.ts --ask "Generate today's portfolio report" --out reports/daily.md

# Multi-turn conversation (REPL, type exit to quit)
bun run main.ts --agent
```

## Quick start

```bash
# 1. Install Bun (skip if already installed) and dependencies
curl -fsSL https://bun.sh/install | bash
bun --version
bun install

# 2. Configure your portfolio
cp position.example.md position.md   # fill in holdings, target weights, rules

# 3. Configure the model (mode 2 only, any OpenAI-compatible endpoint)
cp .env.example .env

# 4. Smoke test
bun run main.ts -s sh600519 --pretty   # Kweichow Moutai quote means you're ready
bun run check                          # typecheck + unit tests + golden + lint
```

## Architecture

![v4.0 runtime graph: outer StateGraph + inner ReactAgent](upgrade/v4.0/graph.svg)

> Vector source: [upgrade/v4.0/graph.svg](upgrade/v4.0/graph.svg); design & spike notes: [upgrade/v4.0/upgrade_plan.md](upgrade/v4.0/upgrade_plan.md), [upgrade/v4.0/spike_langgraph.md](upgrade/v4.0/spike_langgraph.md).

- **Agent layer** — two modes: mode 1 is a hosted IDE agent reading `AGENTS.md` + skills; mode 2 is the self-hosted CLI agent whose default graph runtime runs `route → agent → verify → revise → approval → commit → finalize` (the `agent` node wraps `createInvestAgent`'s tool loop; `--runtime legacy` falls back)
- **Approval & recovery** — model-initiated `write_doc` is deferred into `pendingWrites`, approved via `interrupt()` + `confirmWrite()`, and committed by the single `commit` node; `bun:sqlite` checkpoints live in `.agent-sessions/`, enabling `--resume <threadId>` across processes
- **Skill layer** — the investment methodology (conventions, bear-case discipline, valuation frameworks), loaded progressively to keep context small
- **Data layer** — `main.ts` → `src/` (`core` / `domain` / `data` / `cli` / `agent.runtime` / `agent.tools`) → market data, shared by both modes; the stats module owns returns, drawdown, volatility, and correlation

## Skills

- **25 investment skills** (`.agents/skills/`) — 8 market-analysis, 8 ETF/fund, 9 stock & valuation
- **3 business skills** (`.agents/business/`) — HTML report generation, delivery review, skill quality review
- **3 dev skills** (`.agents/dev/`) — coding conventions, Bun runtime, requirement clarification

> Full skill list and usage scenarios: see the [Chinese README](README.md#skill-技能清单).

## Disclaimer

For personal learning and technical research only. Not investment advice. Data comes from public third-party endpoints and belongs to the respective platforms. Markets carry risk; invest with caution.

## License

MIT
