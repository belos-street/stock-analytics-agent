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

```mermaid
graph TB
    subgraph Agent["🤖 Agent layer · two runtimes"]
        direction LR
        M1["Mode 1 · hosted agent<br/>Trae/Cursor/Codex<br/>reads AGENTS.md + skills + position.md"]
        M2["Mode 2 · self-hosted CLI<br/>--ask / --agent<br/>LangChain.js + .env LLM"]
    end

    subgraph Skill["📚 Skill layer · .agents/"]
        S1["25 investment skills<br/>stock-deep-analysis, etc."]
        S2["3 business skills<br/>html-report / report-review"]
        S3["3 dev skills<br/>belos-street / bun / grill-me"]
    end

    subgraph Data["⚙️ Data layer · src/"]
        CLI["main.ts<br/>cli / domain / data / agent"]
        STATS["stats.ts<br/>returns / drawdown / vol / corr / beta"]
        SDK["quotes / funds / kline / dividends"]
    end

    Market["Eastmoney / Tiantian Fund<br/>A-shares · HK · US · funds"]

    M1 -->|"load_skill + call CLI"| Skill
    M2 -->|"12 tools + load_skill"| Skill
    M1 --> Data
    M2 --> Data
    CLI --> STATS
    CLI --> SDK
    SDK --> Market
```

- **Agent layer** — decides who runs the LLM loop: a hosted IDE agent or the self-hosted runtime
- **Skill layer** — the investment methodology (conventions, bear-case discipline, valuation frameworks), loaded progressively to keep context small
- **Data layer** — `main.ts` → `src/` → market data, shared by both modes; the stats module owns returns, drawdown, volatility, and correlation

## Skills

- **25 investment skills** (`.agents/skills/`) — 8 market-analysis, 8 ETF/fund, 9 stock & valuation
- **3 business skills** (`.agents/business/`) — HTML report generation, delivery review, skill quality review
- **3 dev skills** (`.agents/dev/`) — coding conventions, Bun runtime, requirement clarification

> Full skill list and usage scenarios: see the [Chinese README](README.md#skill-技能清单).

## Disclaimer

For personal learning and technical research only. Not investment advice. Data comes from public third-party endpoints and belongs to the respective platforms. Markets carry risk; invest with caution.

## License

MIT
