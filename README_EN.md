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

- **Small Working Context, Zero Context Rot**: Inspired by NVIDIA's *You Don't Need Long Context* and AOCI 4-layer progressive memory. A single-exit self-calibrating `ContextBudgetGate` enforces strict token ceilings while EoCC recaps and structured Worker handovers keep reasoning sharp and affordable.
- **Million-Character Local Memory (`node:sqlite` WAL + FTS5)**: Zero external vector databases. Recalls buried needles across 1.19M characters + 1,200 structured facts in ~7 ms on average.
- **Adaptive Large-Document Cognition Engine**: Dynamically picks between Linked Sniper Search, Elastic Direct Full Read, or Stateful Rolling Ledger + Live Back-Flip based on your model's configured max context window (32K – 1M).
- **3-Tier Autonomy & 5-Level Thinking Effort**: One-click toggle between `strict` / `balanced` / `autonomous` permissions and `auto` / `off` / `low` / `medium` / `high` reasoning effort across OpenAI/NewAPI, Anthropic, Google Gemini, and Ollama, with collapsible thought traces.
- **Multi-Channel Remote Control**: Self-hosted mobile web access with automatic PIN lock over public tunnels (`cloudflared` / `tailscale` / `frp`), plus native bidirectional webhooks for **QQ (OneBot v11 / NapCat)**, **WeChat / WeCom**, **Feishu / Lark**, **Telegram**, and **OpenClaw / iOS Shortcuts**.

---

## Quick Start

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

## Remote Dispatch

Configure remote access inside the **Remote & Patrol** tab (strictly following official platform specs with zero external crypto dependencies):
- **Public Tunnel Web Access**: Set a `webAccessPin` (bypassed on `127.0.0.1`, enforced automatically over Cloudflare Tunnel / Tailscale / frp).
- **QQ Official Bot API v2** (`bots.qq.com`, Ed25519 `op: 13` validation + `X-Signature-Ed25519` + `getAppAccessToken` + `/v2/users|groups/.../messages`, plus optional OneBot v11): `POST /api/remote/qq/webhook`
- **WeCom Official Self-Built App** (`qyapi.weixin.qq.com`, `WXBizMsgCrypt` `GET` URL verify + `POST` XML AES-256-CBC decrypt + `cgi-bin/message/send`, plus group webhook & bridge): `GET/POST /api/remote/wechat/webhook`
- **Feishu / Lark Self-Built App** (`open.feishu.cn`, `Encrypt Key` AES-256-CBC decrypt + `url_verification` + `tenant_access_token` + `im/v1/messages/:id/reply`, plus HMAC-SHA256 group webhook): `POST /api/remote/feishu/events`
- **Telegram Official Bot API**: `POST /api/remote/telegram/webhook`
- **Generic / iOS Shortcuts / OpenClaw**: `POST /api/remote/inbound` (`x-timeheron-token`)

## License

[MIT](LICENSE)
