<div align="center">
  <img src="docs/images/logo.svg" width="88" height="88" alt="TimeHeron Logo" />
  <h1>TimeHeron (时间鹤)</h1>
  <p><strong>Local-First Personal AI Assistant · 24K Short-Context Long-Horizon Agent · 1M-Char Local SQLite Memory · Multi-Channel Remote Control</strong></p>
  <p>
    <a href="README.md"><strong>中文文档</strong></a> ·
    <a href="#why-timeheron">Why TimeHeron</a> ·
    <a href="#verified-benchmarks">Benchmarks</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#remote-dispatch-zero-tunnel-first">Remote Control</a> ·
    <a href="https://github.com/81211860/timeheron/releases">Downloads</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/macOS_%7C_Windows_%7C_Linux-Desktop_App-C2613A?style=flat-square" alt="Cross Platform Desktop App" />
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-1C1A17?style=flat-square" alt="Node >= 22.13" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-5F7A61?style=flat-square" alt="SQLite WAL + FTS5" />
    <img src="https://img.shields.io/badge/MCP_%7C_ACP_%7C_Skills-Supported-2F6F4E?style=flat-square" alt="MCP ACP Skills" />
    <img src="https://img.shields.io/badge/License-MIT-7A736B?style=flat-square" alt="MIT License" />
  </p>
</div>

---

## Why TimeHeron?

Most personal AI assistants keep stuffing entire chat histories and raw tool outputs into massive 128K–1M prompts — blowing up local VRAM, slowing down responses, draining API budgets, and degrading reasoning over long tasks.

**TimeHeron (时间鹤)** takes a first-principles approach inspired by **NVIDIA's *You Don't Need Long Context* (`arXiv:2611.05306`)** and **AOCI 4-layer progressive memory**:

| Capability | Typical Long-Context AI Assistants | **TimeHeron Personal AI Assistant** |
| :--- | :--- | :--- |
| **Local LLM & Budget Efficiency** | Quickly saturates 64K–200K context; local 32K Ollama / LM Studio models stall or OOM | **Short-context long-horizon execution**: Single-exit `ContextBudgetGate` + structured 7-part Worker handovers keep active context in a **24K sweet spot** with 0 goal loss |
| **Long-Term Memory & Privacy** | Cloud-hosted memory or heavy Qdrant / Milvus + Embedding pipelines | **100% local `node:sqlite` WAL + FTS5**: Zero external DB; recalls buried needles across **1.19M+ chars** in milliseconds with 1-click verbatim source traceability |
| **Mid-Flight Task Changes** | Cancel the entire run and start over | **Live Steering**: Inject new instructions mid-run; anchored across compactions so new requirements are never dropped |
| **Mobile Remote Control** | Requires public IP, domain, VPS, or complex tunneling | **Zero-tunnel remote bots**: 1-click WeChat QR login (official iLink), QQ official WebSocket, Telegram long-polling, Feishu / WeCom, plus PIN-locked web access |
| **Web Automation** | No browser or stateless headless sessions that lose logins | **Built-in persistent browser**: Auto-detects local Chrome/Edge, retains login cookies, pops a visible window for manual QR login, and automates via compact `[e1]/[e2]` element refs |
| **Extensibility & Multi-Agent** | Closed plugin ecosystem requiring restarts | **Official MCP + ACP + `SKILL.md` + Cordis Hot-Plug**: Orchestrate local Claude Code / Codex CLI / Gemini CLI, import `mcpServers` JSON, or self-author hot-plug plugins & Cron schedules from chat |
| **Installation** | CLI setup, Docker Compose, manual YAML | **Double-click desktop installers** for macOS (`.dmg`), Windows (`.exe`), and Linux (`.AppImage`) with background system tray persistence |

---

## UI Preview

<p align="center">
  <img src="docs/images/ui-light.png" alt="TimeHeron Light Theme" width="100%" />
</p>

<p align="center">
  <img src="docs/images/ui-dark.png" alt="TimeHeron Dark Theme" width="49%" />
  <img src="docs/images/memory-studio.png" alt="TimeHeron Local Memory Studio" width="49%" />
</p>

---

## Verified Benchmarks

| Benchmark | Workload & Hard Constraint | Verified Result |
| :--- | :--- | :--- |
| **24K Short-Context Full-Stack Delivery** | Full **RealWorld Conduit** spec (19 official REST APIs + 6 SQLite tables + Frontend SPA + mid-flight Live Steering `?q=` search), **24K sweet spot** | **19/19 APIs passing**, **20/20** worker tests + **16/16** independent conformance checks; **2 live compactions** (`30.2K→10.3K`, `25.0K→4.3K`), **40,590 tokens saved**, **0 goal loss** |
| **1M+ Char Haystack Memory Recall** | 1,191,856 chars (4,200 turns) + 1,200 structured facts (25.25 MB SQLite), strict 10K cap | **7/7 needles recalled**, **7.0 ms** avg end-to-end latency, **0 budget violations** |
| **Noisy Large-Doc Linked Search** | 591 KB contract (98% noise + 2-hop cross-referenced clauses) | **42.7 ms**, 98% noise pruned, **3/3** cross-referenced clauses accurate |
| **Long Narrative Full-Book Read** | 548 KB / 260K-token 20-chapter novel under 128K ceiling | 8 rolling ledger windows + 4 verbatim back-flips connecting Ch.1 / Ch.10 / Ch.20 |

Reproduce the local SQLite million-character recall benchmark locally:

```bash
node benchmarks/haystack-1m.mjs
```

---

## Quick Start

### Option 1: Out-of-the-Box Desktop Installer (No Node.js Required)

Download the installer for your OS from [**GitHub Releases**](https://github.com/81211860/timeheron/releases) — double-click to launch with built-in system tray background persistence:
- **macOS**: `TimeHeron-*-arm64.dmg` (Apple Silicon) / `TimeHeron-*-x64.dmg` (Intel)
- **Windows**: `TimeHeron-Setup-*-x64.exe`
- **Linux**: `TimeHeron-*-x86_64.AppImage`

Build desktop installers from source: `npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`.

### Option 2: Run from Source

Requires **Node.js ≥ 22.13** (uses native `node:sqlite`, zero native C++ build steps).

```bash
git clone https://github.com/81211860/timeheron.git
cd timeheron
npm run setup
npm run build
npm start
```

Open **`http://127.0.0.1:3800`** and configure any LLM provider in **Settings** (DeepSeek, OpenAI, Claude, Gemini, OpenRouter, NewAPI, or local **Ollama / LM Studio**).

---

## Remote Dispatch (Zero-Tunnel First)

Configure remote access inside the **Remote & Patrol** tab (strictly following official platform specs):
- **Personal WeChat ClawBot (Zero-Tunnel QR Login)**: 1-click QR scan right inside the UI via Tencent's official iLink Bot protocol (`get_bot_qrcode` + `getupdates` long-polling + `sendmessage` with `context_token`). Also supports WeCom Self-Built App (`WXBizMsgCrypt` XML+AES).
- **QQ Official Bot API v2 (Zero-Tunnel WebSocket + Webhook)**: Paste `AppID` & `ClientSecret` to connect directly via official `/gateway/bot` WebSocket (no public IP needed), or switch to official Ed25519 `op: 13` Webhook / OneBot v11.
- **Telegram Official Bot API (Zero-Tunnel Long Polling)**: Paste BotFather token to start `getUpdates` long-polling immediately, or use `setWebhook`.
- **Feishu / Lark Self-Built App**: Official `Encrypt Key` AES-256-CBC decryption + `url_verification` + `tenant_access_token` + `im/v1/messages/:id/reply` + HMAC-SHA256 group webhook.
- **Mobile Web Remote + PIN Lock**: Expose `http://127.0.0.1:3800` via Cloudflare Tunnel / Tailscale / frp with automatic PIN lock screen over public tunnels.

---

## License

Released under the [MIT License](LICENSE). Stars, issues, and PRs are warmly welcome!
