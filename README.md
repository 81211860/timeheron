<div align="center">
  <img src="docs/images/logo.svg" width="84" height="84" alt="TimeHeron Logo" />
  <h1>TimeHeron · 时间鹤</h1>
  <p><strong>本地优先的个人 AI 助理：小工作上下文 · 百万字渐进式记忆 · 自适应大文档认知 · 多渠道远程派活</strong></p>
  <p>
    <a href="README_EN.md">English</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#核心架构">核心架构</a> ·
    <a href="#实测基准数据">实测基准</a> ·
    <a href="#远程派活与内网穿透">远程派活</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-1C1A17?style=flat-square" alt="Node >= 22.13" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-C2613A?style=flat-square" alt="TypeScript" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-5F7A61?style=flat-square" alt="SQLite WAL + FTS5" />
    <img src="https://img.shields.io/badge/License-MIT-7A736B?style=flat-square" alt="MIT License" />
  </p>
</div>

---

## 为什么做 TimeHeron（时间鹤）？

市面上大多数个人 AI 助理都在做「无限往上下文里硬塞」，结果聊久了变贵、变慢、变笨（长上下文降智）。

**TimeHeron（时间鹤）** 从第一性原理出发，结合 **NVIDIA《You Don't Need Long Context》（`arXiv:2611.05306`）的 EoCC/Handover 上下文压缩思想** 与 **AOCI 四层渐进式个人记忆架构**，天生适配**本地小窗口部署模型（Ollama / LM Studio / MLX 32K 显存友好、零爆显存）**与云端大模型，让你在极小的工作窗口下，体感上拥有「**记住一切、读懂巨型文档、后台替你把活干完、还能通过 ACP 指挥电脑里其他专业 Agent**」的长期私人助理：

- **小工作窗口，专为本地部署与低成本长任务优化**：单出口自校准硬预算闸门（Hard Context Budget Gate），主厅大总管（EoCC 情节压缩）与后台执行员工（软水位 7 段式 Handover 交接）严格守住上下文水位，32K 本地模型照样稳跑多步长任务。
- **百万字本地渐进式记忆**：基于 Node 内置 `node:sqlite`（WAL + FTS5 + IDF 加权），零外部向量库依赖，纯本地隐私存储；在 110 万字历史对话与 1200 条结构化事实中毫秒级精准捞针。
- **自适应大文档认知引擎**：根据你配置的模型最大上下文（32K / 128K / 200K / 1M）与策略，自动在「关联狙击检索」「弹性全文直读」「滚动账本 + 活体回翻」三种模式间切换——再大的合同、代码库或长篇小说也不会出现「只看下半部西游记」的断层遗忘。
- **内置官方 ACP 客户端 + MCP 工具扩展 + `SKILL.md` 技能系统**：
  - **ACP**（`@agentclientprotocol/sdk`）：自动发现并直接唤起本机 **Gemini CLI (`--acp`)、Claude Code、Codex CLI、OpenCode、Goose** 或自定义 ACP 智能体；
  - **MCP**（`@modelcontextprotocol/sdk`）：原生支持 `stdio` / `Streamable HTTP` / `SSE` MCP Server，一键粘贴导入标准 `mcpServers` JSON，工具自动同步给大总管、后台员工与 ACP 会话；
  - **Skills**：自动发现 `skills/*/SKILL.md` 与 `data/skills/*/SKILL.md` 技能包，按需渐进读取，不膨胀基础上下文。
- **三档自主权限 + 全渠道思考等级 + 原生多模态**：支持「保守确认 / 标准护栏 / 完全自主无限制」一键切换；支持 5 档思考强度与折叠思考链；原生支持**图片视觉理解（上传 / `Cmd+V` 贴截图 / 拖拽 / 微信发图）、浏览器语音输入**。
- **内置持久化浏览器控制中心**：自动识别 macOS / Windows / Linux 本机 Chrome / Edge / Chromium，保留 Cookie 与登录态，支持一键弹出可见桌面窗口扫码登录 + `[e1]/[e2]` 精简元素编号多步操控与实时画面预览。
- **轻量版 Creator Mode + Cordis 热插拔插件 + 定时闹钟 + 中途纠偏**：可在对话中让助理自造 `SKILL.md` 技能与 `.mjs` 本地插件免重启热挂载（停用零残留）；支持自然语言一次性提醒与 5 位 Cron 周期任务并推送到微信；支持后台任务运行中随时「插嘴纠偏」。
- **全场景免穿透远程派活**：首页一键 **个人微信 ClawBot 扫码直连（官方 iLink 协议，免公网穿透）**，同时支持 **QQ 官方 WebSocket 免穿透直连**、**Telegram 长轮询**、**飞书自建应用（AES + 1v1 双向）**、**企业微信自建应用** 与手机网页穿透 PIN 锁屏。

---

## 界面预览

<p align="center">
  <img src="docs/images/ui-light.png" alt="TimeHeron 暖纸日间模式" width="100%" />
</p>

<p align="center">
  <img src="docs/images/ui-dark.png" alt="TimeHeron 深夜暖炭模式" width="49%" />
  <img src="docs/images/memory-studio.png" alt="TimeHeron 个人记忆档案馆" width="49%" />
</p>

---

## 核心架构

内核基于 `@deepseek-ai/cordis` 插件微内核，后台多步执行引擎基于 `@mariozechner/pi-agent-core`，采用「**大总管 + 干活员工 + 隐形管理员**」三角色协作：

```mermaid
flowchart LR
  User["用户（桌面网页 / 手机穿透 / QQ / 微信 / 飞书 / Telegram）"] --> Boss["大总管 Boss<br/>快通道自然对话 · 拆解派活 · 记忆轻语"]
  Boss -->|"轻量查询 / 自主读写"| Tools["本地与联网工具箱"]
  Boss -->|"重调研 / 写报告 / 读巨型文档"| Worker["后台员工 Worker (pi-agent-core)<br/>沙盒执行 · 软水位 Handover 交接"]
  Boss -.->|"异步无感沉淀"| Lib["隐形管理员 Librarian<br/>AOCI 四层记忆 · EoCC 滚动压缩"]
  Worker --> DocEngine["自适应大文档引擎<br/>狙击关联 / 弹性直读 / 滚动账本+活体回翻"]
  Boss & Worker & Lib --> Gate["单出口自校准硬预算闸门<br/>ContextBudgetGate (0 硬违约)"]
  Gate --> LLM["多渠道模型路由<br/>OpenAI/NewAPI · Claude · Gemini · Ollama"]
  Lib --> DB[("纯本地 SQLite WAL + FTS5<br/>data/")]
```

---

## 实测基准数据

| 压测项目 | 数据规模与约束 | 实测结果 |
| :--- | :--- | :--- |
| **百万字大海捞针记忆检索** | 1,191,856 字符（4,200 轮对话）+ 1,200 条结构化事实（25.25 MB SQLite），10K 严格封顶 | **7/7 针全召回**，平均检索 **7.0 ms**（峰值 17.8 ms），**0 次超预算违约** |
| **高噪声巨型合同关联狙击** | 591 KB 文件（98% 噪声条款 + 跨条款引用） | **42.7 ms** 精准过滤 98% 噪声，自动追踪 2 跳交叉引用，3/3 关联条款全答对 |
| **超长连续叙事文档通读** | 548 KB / 260K Token 二十章长文（128K 窗口限制） | 8 轮滚动账本 + 4 段原文活体回翻，完整串联第 1 / 10 / 20 章伏笔，**0 违约** |

你可以直接运行仓库内的离线基准脚本复现百万字 SQLite 记忆检索速度：

```bash
node benchmarks/haystack-1m.mjs
```

---

## 快速开始

### 方式一：开箱即用桌面安装包（推荐，无需安装 Node.js）

直接前往 **GitHub Releases** 下载对应系统的桌面安装包，双击安装即可运行（内置完整引擎与系统托盘后台常驻，关窗后微信消息与定时任务仍持续在线）：

- **macOS**：`TimeHeron-*-arm64.dmg`（Apple Silicon M 系列）或 `TimeHeron-*-x64.dmg`（Intel）
- **Windows**：`TimeHeron-Setup-*-x64.exe`（一键向导安装，支持中文界面）
- **Linux**：`TimeHeron-*-x86_64.AppImage`（双击即用）

> 从源码自己打包桌面安装包：`npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`

### 方式二：源码启动（开发者 / 服务器部署）

- 环境要求：**Node.js ≥ 22.13**（使用 Node 原生内置 `node:sqlite`，无需编译 C++ 插件）

```bash
# 1. 克隆仓库
git clone https://github.com/your-username/timeheron.git
cd timeheron

# 2. 一键安装前后端依赖并构建
npm run setup
npm run build

# 3. 启动本地服务（或 npm run desktop:dev 启动桌面窗口）
npm start
```

打开浏览器访问 **`http://127.0.0.1:3800`**，根据顶部首次启动提示进入「设置」，填入任意模型 API Key（支持 DeepSeek / OpenAI / Claude / Gemini / OpenRouter / 任意 NewAPI 中转站 / 本地 Ollama）即可开聊！

> 所有对话、记忆档案与配置均只保存在本地 `data/` 目录（`config.json` 权限为 `0600`），绝不上传任何第三方服务器。

---

## 远程派活与内网穿透

点击左侧栏 **「巡检」** 即可配置以下任意远程方式：

### 1. 手机网页直连（自带公网 PIN 锁屏）
在「巡检 → 手机网页远程控制」中设置一个 **访问口令 PIN**（本机 `127.0.0.1` 免输，通过外网穿透访问时自动锁屏验证），然后用任意内网穿透暴露 `3800` 端口：

```bash
# 方式 A：Cloudflare Tunnel（免费无需公网 IP）
cloudflared tunnel --url http://127.0.0.1:3800

# 方式 B：Tailscale 私有组网（仅自己设备可见）
tailscale serve 3800
```

### 2. 官方开放平台机器人双向接入（免公网穿透优先）

所有机器人协议均严格按各平台官方文档与官方开源协议实现：

| 渠道 | 默认极简模式（免公网 IP / 免穿透） | 可选进阶模式 | 核心机制 |
| :--- | :--- | :--- | :--- |
| **个人微信（ClawBot）** | **网页一键扫码绑定**（官方 iLink 协议 `ilinkai.weixin.qq.com`，同步 `@tencent-weixin/openclaw-weixin`） | 企业微信自建应用（`WXBizMsgCrypt` XML+AES）/ 群机器人 | `get_bot_qrcode` 二维码扫码 + `getupdates` 后台长轮询 + `sendmessage`（自动回传 `context_token`） |
| **QQ 官方机器人** | **官方 WebSocket 长连接**（`api.sgroup.qq.com/gateway/bot`，填 AppID + ClientSecret 直连） | 官方 Webhook（`op: 13` Ed25519）/ OneBot v11 | `getAppAccessToken` 自动缓存 + `C2C` / 群 `@` 原生双向回复 |
| **Telegram** | **官方 `getUpdates` 长轮询**（填 Bot Token 直连） | 官方 Webhook | `X-Telegram-Bot-Api-Secret-Token` + Chat ID 白名单 |
| **飞书 / Lark** | **企业自建应用事件订阅 v2**（支持 1v1 私聊与群 `@` 双向） | 自定义群机器人（HMAC-SHA256） | 官方 `Encrypt Key` AES-256-CBC 解密 + `url_verification` + `im/v1/messages/:id/reply` |
| **OpenClaw / iOS 快捷指令** | `POST /api/remote/inbound` | — | `x-timeheron-token` Header |

---

## 安全与权限模式

- **保守确认**：写改本机文件与执行命令均需弹窗批准，永久删除强制拦截。
- **标准护栏（默认）**：读取与沙盒内操作自动放行，修改沙盒外文件弹窗确认。
- **完全自主 · 无限制**：输入框左下角一键开启，读写/移动/删除指定文件与执行命令零弹窗直出结果（底层仍强制拦截根目录 `/`、用户主目录 `$HOME` 删除与真实资金支付，并全程写入审计日志）。

---

## Roadmap

- [ ] 多会话线程列表与会话归档切换
- [ ] 语音输入与本地 TTS 播报
- [ ] 更多社区原生 IM 插件（Discord / Slack / 钉钉）
- [ ] 一键打包 macOS / Windows 桌面客户端

---

## 开源协议

基于 [MIT License](LICENSE) 开源。欢迎提 Issue、PR 与 Star！
