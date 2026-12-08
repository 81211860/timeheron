<div align="center">
  <img src="docs/images/logo.svg" width="84" height="84" alt="TimeHeron Logo" />
  <h1>TimeHeron</h1>
  <p><strong>Local-first personal AI assistant with small working context, million-character progressive memory, adaptive large-document cognition, and multi-channel remote dispatch.</strong></p>
  <p>
    <a href="README.md">中文文档</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#benchmarks">Benchmarks</a> ·
    <a href="#remote-dispatch">Remote Dispatch</a>
  </p>
</div>

---

## Highlights

- **Small Working Context — Built for Local LLMs (`arXiv:2611.05306`)**: Inspired by NVIDIA's *You Don't Need Long Context* and AOCI 4-layer progressive memory. A single-exit self-calibrating `ContextBudgetGate` enforces strict token ceilings while Boss EoCC recaps and Worker 7-part structured handovers let 32K local models (Ollama / LM Studio / MLX) handle long-horizon tasks without blowing VRAM.
- **Million-Character Local Memory (`node:sqlite` WAL + FTS5)**: Zero external vector databases. Recalls buried needles across 1.1M+ characters + 1,200 structured facts in milliseconds.
- **Adaptive Large-Document Cognition Engine**: Dynamically picks between Linked Sniper Search, Elastic Direct Full Read, or Stateful Rolling Ledger + Live Back-Flip based on your model's configured max context window (32K – 1M).
- **Official ACP Client + Official MCP Client + Progressive `SKILL.md` Skills**:
  - **ACP (`@agentclientprotocol/sdk`)**: Automatically discovers and launches local agents (**Gemini CLI `--acp`**, **Claude Code**, **Codex CLI**, **OpenCode**, **Goose**, or custom ACP agents);
  - **MCP (`@modelcontextprotocol/sdk`)**: Supports `stdio`, `Streamable HTTP`, and `SSE` MCP servers with 1-click standard `mcpServers` JSON import, automatically exposing MCP tools to Boss, Worker, and ACP sessions;
  - **Skills**: Auto-discovers `skills/*/SKILL.md` & `data/skills/*/SKILL.md` with progressive on-demand loading (`read_skill`).
- **3-Tier Autonomy & 5-Level Thinking Effort**: One-click toggle between `strict` / `balanced` / `autonomous` permissions and `auto` / `off` / `low` / `medium` / `high` reasoning effort across OpenAI/NewAPI, Anthropic, Google Gemini, and Ollama, with collapsible thought traces.
- **Native Multimodal Input + Built-in Persistent Browser Controller**: Upload/paste (`Cmd+V`)/drag images across OpenAI, Claude, Gemini, Ollama, WeChat & Telegram + browser voice-to-text. Built-in cross-platform Chrome/Edge/Chromium persistent controller preserves login cookies, supports visible-window QR login, live viewport previews, and compact `[e1]/[e2]` element-ref automation.
- **DSH-Inspired Cordis Hot-Plug Plugins, Creator Mode, Cron Scheduler & Live Steering**: Create `SKILL.md` skills and hot-plug `.mjs` Cordis plugins directly from chat with zero-residue disposal, set natural-language one-shot reminders / 5-field Cron jobs with remote push, and steer running background Workers mid-flight without cancelling.
- **Multi-Channel Zero-Tunnel Remote Control**: 1-click **Personal WeChat ClawBot QR connect**, **QQ Official WebSocket**, **Telegram Long-Polling**, **Feishu / WeCom**, and PIN-locked mobile web access.

---

## Quick Start

### Option 1: Out-of-the-Box Desktop Installer (No Node.js Required)

Download the installer for your OS from **GitHub Releases** — double-click to launch with built-in system tray background persistence:
- **macOS**: `TimeHeron-*-arm64.dmg` (Apple Silicon) / `TimeHeron-*-x64.dmg` (Intel)
- **Windows**: `TimeHeron-Setup-*-x64.exe`
- **Linux**: `TimeHeron-*-x86_64.AppImage`

Build desktop installers locally: `npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`.

### Option 2: Run from Source

Requires **Node.js ≥ 22.13** (uses built-in `node:sqlite`).

```bash
git clone https://github.com/your-username/timeheron.git
cd timeheron
npm run setup
npm run build
npm start
```

Open **`http://127.0.0.1:3800`** and configure any LLM API key (DeepSeek, OpenAI, Claude, Gemini, OpenRouter, NewAPI, or local Ollama) in **Settings**.

---

## Benchmarks

| Benchmark | Workload & Constraint | Verified Result |
| :--- | :--- | :--- |
| **1M+ Char Haystack Memory Recall** | 1,191,856 chars (4,200 turns) + 1,200 facts (25.25 MB SQLite), strict 10K cap | **7/7 needles recalled**, **7.0 ms** avg latency, **0 hard violations** |
| **Noisy Large-Doc Linked Search** | 591 KB contract (98% noise + cross-referenced clauses) | **42.7 ms**, 98% noise pruned, 3/3 cross-referenced clauses accurate |
| **Long Narrative Full-Book Read** | 548 KB / 260K-token 20-chapter novel under 128K ceiling | 8 rolling ledger windows + 4 verbatim back-flips connecting Ch.1 / Ch.10 / Ch.20 |

Reproduce the local SQLite million-character recall benchmark:

```bash
node benchmarks/haystack-1m.mjs
```

---

## Remote Dispatch (Zero-Tunnel First)

Configure remote access inside the **Remote & Patrol** tab (strictly following official platform specs):
- **Personal WeChat ClawBot (Zero-Tunnel QR Login)**: 1-click QR scan right inside the web UI via Tencent's official iLink Bot protocol (`ilinkai.weixin.qq.com`, matching `@tencent-weixin/openclaw-weixin` — `get_bot_qrcode` + `getupdates` long-polling + `sendmessage` with `context_token`). Also supports WeCom Official Self-Built App (`WXBizMsgCrypt` XML+AES).
- **QQ Official Bot API v2 (Zero-Tunnel WebSocket + Webhook)**: Paste `AppID` & `ClientSecret` to connect directly via official `/gateway/bot` WebSocket (no public IP needed), or switch to official Ed25519 `op: 13` Webhook / OneBot v11.
- **Telegram Official Bot API (Zero-Tunnel Long Polling)**: Paste BotFather token to start `getUpdates` long-polling immediately, or use `setWebhook`.
- **Feishu / Lark Self-Built App**: Official `Encrypt Key` AES-256-CBC decryption + `url_verification` + `tenant_access_token` + `im/v1/messages/:id/reply` + HMAC-SHA256 group webhook.
- **Mobile Web Remote + PIN Lock**: Expose `http://127.0.0.1:3800` via Cloudflare Tunnel / Tailscale / frp with automatic PIN lock screen over public tunnels.

## License

[MIT](LICENSE)
