<div align="center">
  <img src="docs/images/logo.svg" width="88" height="88" alt="TimeHeron Logo" />
  <h1>TimeHeron (时间鹤)</h1>
  <p><strong>Local-First Personal AI Assistant · 24K Sweet-Spot Long-Horizon Agent · Local SQLite Memory & Full-Text Knowledge Search · Pre-Write Diff & Rollback · Mobile Remote Approval</strong></p>
  <p>
    <a href="README.md"><strong>中文文档</strong></a> ·
    <a href="#whats-new-in-v120">v1.2.0 Highlights</a> ·
    <a href="#why-timeheron">Why TimeHeron</a> ·
    <a href="#verified-benchmarks">Benchmarks</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="https://github.com/81211860/timeheron/releases">Downloads</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Version-v1.2.0-0071E3?style=flat-square" alt="Version v1.2.0" />
    <img src="https://img.shields.io/badge/macOS_%7C_Windows_%7C_Linux-Desktop_App-1D1D1F?style=flat-square" alt="Cross Platform Desktop App" />
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-3A3A3C?style=flat-square" alt="Node >= 22.13" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-1D7A43?style=flat-square" alt="SQLite WAL + FTS5" />
    <img src="https://img.shields.io/badge/MCP_%7C_ACP_%7C_Skills-Supported-0071E3?style=flat-square" alt="MCP ACP Skills" />
    <img src="https://img.shields.io/badge/License-MIT-6E6E73?style=flat-square" alt="MIT License" />
  </p>
</div>

---

## What's New in v1.2.0

1. **30-Second Beginner Onboarding & Progressive Advanced Mode**: First-run setup card with domestic/global presets plus **1-click auto-detection of local Ollama & LM Studio**; developer controls (MCP, ACP, local plugins, multi-IM bridges, raw Cron, Git time machine, budget sliders) stay cleanly tucked behind an optional `Advanced / Developer Mode` toggle (off by default).
2. **Invisible Short-Context Long Tasks & Clean Document Chips**: Running background tasks surface a quiet inline progress & live-steering bar right above the chat composer without technical token/handover clutter, while explicit Ollama `options.num_ctx` sizing prevents silent 2K/4K truncation on local models. Dragging `.docx` / `.xlsx` / `.pptx` / `.pdf` files shows clean removable attachment chips instead of raw paths.
3. **User-Selectable Built-In Browser Kernels**: Keeps desktop installers lightweight (~148 MB) by reusing system Chrome/Edge by default, while letting users switch between detected browsers, anti-detect Chromium kernels such as **CloakBrowser** (for multi-account / cross-border isolation), or any custom executable / `.app` path.
4. **Pure-Local Folder Full-Text Knowledge Search + Pure-JS Office Parser**: Parse `.docx`, `.xlsx`, `.pptx`, and `.pdf` without installing Office; manually index authorized local folders into `node:sqlite` FTS5 for instant cross-document search with **zero external vector database and zero background cloud embeddings**.
5. **File Safety Net (Pre-Write Diff + 1-Click Rollback) & Mobile Approvals**: Preview a unified diff before writing and approve changes via WeChat short codes (`批准 #xxxx`) or Telegram buttons. Before edits or deletions, TimeHeron saves content snapshots only for files or directories up to 25 MB each. Rollback undoes moves and renames by atomically renaming the item back to its original path. Deletions go to the OS Trash and stop if the transfer fails.
6. **0-Token Folder & Webpage Watchers + Apple HIG Desktop UI**: Light/dark themes, Global Quick Bar (`⌘/Ctrl + Shift + Space`), 6 built-in `/` recipes, and hash-diff watchers that make **zero LLM calls when nothing changed**.

---

## UI Preview

<p align="center">
  <img src="docs/images/ui-light.png" alt="TimeHeron Light Theme" width="100%" />
</p>

<p align="center">
  <img src="docs/images/ui-dark.png" alt="TimeHeron Dark Theme" width="49%" />
  <img src="docs/images/memory-studio.png" alt="TimeHeron Local Memory Studio & Knowledge Index" width="49%" />
</p>

---

## Why TimeHeron?

Most personal AI assistants keep stuffing entire chat histories and raw tool outputs into massive 128K–1M prompts — blowing up local VRAM, slowing down responses, draining API budgets, and degrading reasoning over long tasks.

**TimeHeron (时间鹤)** takes a first-principles approach inspired by **NVIDIA's *You Don't Need Long Context* (`arXiv:2611.05306`)** and **AOCI 4-layer progressive memory**:

| Capability | Typical Long-Context AI Assistants | **TimeHeron Personal AI Assistant** |
| :--- | :--- | :--- |
| **Local LLM & Budget Efficiency** | Quickly saturates 64K–200K context; local 32K Ollama / LM Studio models stall or OOM | **Short-context long-horizon execution**: Single-exit `ContextBudgetGate` + zero-LLM observation folding + 7-part Worker handovers keep active context around a **24K compaction sweet spot** with 0 goal loss |
| **Local Storage & Offline Ready** | Cloud-hosted memory or heavy Qdrant / Milvus + cloud Embedding pipelines | **100% local `node:sqlite` WAL + FTS5**: Zero vector DB, zero silent cloud embeddings; pairs with local **Ollama / LM Studio** for fully offline execution |
| **File Safety Net** | Accidental file overwrites or deletions are hard to undo | **Pre-write diff + 1-click task rollback**: Content snapshots up to 25 MB per file or directory, atomic reversal of moves and renames, and checks for subsequent manual edits |
| **Mid-Flight Task Changes** | Cancel the entire run and start over | **Live Steering**: Inject new instructions mid-run; anchored across compactions so new requirements are never dropped |
| **Mobile Remote Control** | Requires public IP, domain, VPS, or complex tunneling | **Zero-tunnel remote bots**: 1-click WeChat QR login (official iLink), QQ official WebSocket, Telegram long-polling (with button approvals & file delivery), Feishu / WeCom |
| **Web Automation** | No browser or stateless headless sessions that lose logins | **Built-in persistent browser**: Auto-detects local Chrome/Edge, retains login cookies, uses Playwright native ARIA accessibility snapshots, and pops a visible window for manual QR login |
| **Extensibility & Multi-Agent** | Closed plugin ecosystem requiring restarts | **Official MCP Client (with progressive tool search) + Local Memory MCP Server + ACP + `SKILL.md` + Cordis Hot-Plug** |
| **Installation** | CLI setup, Docker Compose, manual YAML | **Double-click desktop installers** for macOS (`arm64` & `x64`), Windows (`.exe`), and Linux (`.AppImage`) with system tray & Global Quick Bar |

---

## Verified Benchmarks

| Benchmark | Workload & Constraint | Verified Result |
| :--- | :--- | :--- |
| **24K Sweet-Spot Full-Stack Delivery** | Full **RealWorld Conduit** spec (19 official REST APIs + 6 SQLite tables + Frontend SPA + mid-flight Live Steering `?q=` search), **24K soft compaction watermark** | **19/19 APIs passing**, **20/20** worker tests + **16/16** independent conformance checks; **2 live compactions** (`30.2K→10.3K`, `25.0K→4.3K`), **40,590 tokens saved**, **0 goal loss** |
| **1M+ Char Haystack Memory Recall** | 1,191,856 chars (4,200 turns) + 1,200 structured facts (25.25 MB SQLite); 10K turn cap (benchmark recall budget: 1,200 tokens) | **7/7 needles recalled**, **7.0 ms** avg end-to-end latency, **0 budget violations** |
| **Noisy Large-Doc Linked Search** | 591 KB contract (98% noise + 2-hop cross-referenced clauses) | **42.7 ms**, 98% noise pruned, **3/3** cross-referenced clauses accurate |
| **Long Narrative Full-Book Read** | 548 KB / 260K-token 20-chapter novel under 128K ceiling | 8 rolling ledger windows + 4 verbatim back-flips connecting Ch.1 / Ch.10 / Ch.20 |

Build first, then reproduce the local SQLite million-character recall benchmark on your machine:

```bash
npm run build && node benchmarks/haystack-1m.mjs
```

---

## Quick Start

### Option 1: Out-of-the-Box Desktop Installer (No Node.js Required)

Download the installer for your OS from [**GitHub Releases**](https://github.com/81211860/timeheron/releases) — double-click to launch with system tray persistence:
- **macOS (Apple Silicon M1/M2/M3/M4)**: `TimeHeron-*-arm64.dmg`
- **macOS (Intel)**: `TimeHeron-*-x64.dmg`
- **Windows (64-bit)**: `TimeHeron-Setup-*-x64.exe`
- **Linux (x86_64)**: `TimeHeron-*-x86_64.AppImage`

> **First-Launch OS Notice**:
> - **macOS**: The open-source release is unsigned; if Gatekeeper blocks first launch, run `xattr -cr /Applications/TimeHeron.app` once (or Right-Click → Open).
> - **Windows**: If SmartScreen prompts, click **More info → Run anyway**.
> - Build installers from source: `npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`.

### Option 2: Run from Source

Requires **Node.js ≥ 22.13** (uses native `node:sqlite`, zero native C++ build steps).

```bash
git clone https://github.com/81211860/timeheron.git
cd timeheron
npm run setup
npm run build
npm start
```

Open **`http://127.0.0.1:3800`** and enable any LLM provider in **Settings → API Channels** (DeepSeek, OpenAI, Claude, Gemini, OpenRouter, NewAPI, or local **Ollama / LM Studio**).

---

## Remote Dispatch (Zero-Tunnel First)

Configure remote access inside the **Remote** tab:
- **Personal WeChat ClawBot (Zero-Tunnel QR Login)**: 1-click QR scan via Tencent's official iLink Bot protocol; supports text short-code approvals (`批准 #xxxx` / `驳回 #xxxx`) and segmented full reports. Also supports WeCom Self-Built App.
- **Telegram Official Bot API (Zero-Tunnel Long Polling)**: Paste BotFather token to start `getUpdates` long-polling immediately with inline approval buttons and direct artifact file delivery.
- **Feishu / Lark Self-Built App**: Official `Encrypt Key` AES-256-CBC decryption, 1-on-1 & group messaging, and direct file/image delivery in App mode.
- **QQ Official Bot API v2 (Zero-Tunnel WebSocket + Webhook)**: Connect directly via official `/gateway/bot` WebSocket (no public IP needed) or Ed25519 Webhook / OneBot v11.
- **Mobile Web Remote + Optional PIN Lock**: Expose `http://127.0.0.1:3800` via Cloudflare Tunnel / Tailscale / frp, and set a **Web Access PIN** in Remote settings to require unlock on non-loopback requests (local loopback access remains passwordless).

---

## License

Released under the [MIT License](LICENSE). Stars, issues, and PRs are warmly welcome!
