<div align="center">
  <img src="docs/images/logo.svg" width="88" height="88" alt="TimeHeron 时间鹤 Logo" />
  <h1>TimeHeron · 时间鹤</h1>
  <p><strong>本地优先的私人 AI 助理 · Local-First Personal AI Assistant</strong></p>
  <p>短上下文也能干长活（24K 甜点区实测全栈交付） · 百万字纯本地记忆（毫秒级检索 · 零上传） · 微信一键扫码遥控家里电脑 · 内置持久化浏览器 · MCP / ACP / Skills · 三端安装包双击即用</p>
  <p>
    <a href="README_EN.md"><strong>English README</strong></a> ·
    <a href="#为什么选时间鹤核心优势对比">核心优势</a> ·
    <a href="#实测基准数据">实测基准</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#远程派活免公网穿透优先">微信遥控</a> ·
    <a href="https://github.com/81211860/timeheron/releases">桌面安装包下载</a>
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

## 一句话介绍

**TimeHeron（时间鹤）** 是一款完全开源、本地优先的**私人 AI 助理（Personal AI Assistant）**。
你不用敲代码、不用配复杂服务器，双击安装包就能在自己电脑上养一个 24 小时待命的私人管家：

- **本地小显存 / 小窗口模型友好**：基于 NVIDIA《You Don't Need Long Context》（`arXiv:2611.05306`）思想，**实测只开 24K 轻量窗口就能一口气写完 19 接口全栈网站**，不爆显存、省下大半 Token 账单；
- **聊一百万字都记得，数据 100% 留本地**：纯本地 SQLite 渐进式记忆，零外置向量库，**毫秒级**回忆起你三个月前随口提过的偏好与原话；
- **出门发条微信，遥控家里电脑干活**：软件首页一键扫码直连个人微信（免公网穿透），发句话或发张发票截图，电脑后台查资料、理合同、填网页，办完直接把结果发回你的微信。

---

## 为什么选时间鹤？（核心优势对比）

市面上很多 AI Agent 只是把所有历史记录和网页全文无脑塞进 128K/1M 上下文里，结果聊久了**爆显存、变慢、变贵、还会忘了最初的目标**。时间鹤从架构底层解决了这些痛点：

| 对比维度 | 传统长上下文 AI 助理 | **TimeHeron（时间鹤）私人 AI 助理** |
| :--- | :--- | :--- |
| **本地部署 / 上下文预算** | 动辄吃满 64K–200K 上下文，Ollama / LM Studio 本地小模型极易卡死或降智 | **短窗口干大活**：单出口自校准硬预算闸门 + EoCC / 7 段式 Handover 交接，**24K 甜点区即可稳跑长任务**，专为本地部署与低预算用户优化 |
| **长期记忆与隐私** | 记忆上传云端，或需额外部署 Qdrant / Milvus / Embedding 服务 | **纯本地 SQLite WAL + FTS5**：零外部依赖，**119 万字历史对话毫秒级召回**，每条记忆 1 秒溯源原话，数据 100% 留在你硬盘里 |
| **长任务中途改需求** | 只能点“停止”重来，前面白跑 | **随时插嘴纠偏（Live Steering）**：后台执行中途直接发新要求，实时写入任务锚点，即使触发上下文压缩也绝不丢失目标 |
| **出门远程操控** | 需要公网 IP、域名、云服务器或复杂内网穿透 | **首页 3 秒微信扫码直连**（官方 iLink 协议，免穿透），同时原生支持 QQ 官方 WebSocket、Telegram、飞书、企业微信 |
| **网页自动化** | 无浏览器能力，或每次打开都是空白无登录状态 | **内置持久化浏览器**：自动复用本机 Chrome / Edge，Cookie 永久保留，支持一键弹可见窗口扫码登录 + `[e1]` 精简元素编号点网页填表 |
| **扩展与多 AI 协同** | 封闭生态，换工具或加功能要改源码重启 | **全开放标准 + 自我进化**：原生支持官方 **MCP**、**`SKILL.md`**、**ACP**（直接指挥本机 Claude Code / Codex CLI / Gemini CLI），还能对话自造 Cordis 热插拔插件 |
| **安装与上手门槛** | 命令行装环境、配 Docker、手写 YAML | **macOS / Windows / Linux 三端安装包双击即用**，自带系统托盘后台常驻，关窗照常接微信与跑定时闹钟 |

---

## 六大核心能力

### 1. 短上下文长任务引擎（专为本地小模型与低成本 API 优化）
结合 **NVIDIA `arXiv:2611.05306`（You Don't Need Long Context）** 的情节压缩与结构化交接理念，采用「**大总管 Boss + 后台员工 Worker + 隐形管理员 Librarian**」三角色协作：
- **单出口硬预算闸门（`ContextBudgetGate`）**：每次调用模型前实时校准真实 Token 消耗，彻底杜绝超限报错；
- **边干活边记笔记、清空桌面轻装继续**：后台员工接近甜点水位时自动提炼目标、导出符号契约、测试进展与用户中途插嘴记录（`steeringLog`），清空冗余工具输出后继续冲刺，目标与细节零丢失；
- **自适应大文档认知**：根据模型窗口（32K / 128K / 200K / 1M）自动切换「高噪声关联狙击」「弹性全文直读」「滚动账本 + 原文活体回翻」，再长的合同或代码库也不漏读。

### 2. 百万字纯本地渐进式记忆（AOCI 四层记忆架构）
基于 Node 原生内置 `node:sqlite`（WAL + FTS5 + IDF 加权），**零外部向量库、零云端同步**：
- 日常聊天自动静默沉淀你的饮食忌口、差旅预算、称呼习惯、项目偏好与关键事实；
- 实测 119 万字历史对话 + 1,200 条结构化事实中 **7/7 针全召回**，支持在「记忆档案」里直接检索、编辑、删除并一键跳转溯源原话。

### 3. 全场景免穿透远程派活（微信 / QQ / Telegram / 飞书 / 企微）
- **个人微信一键扫码直连**：首页点击「扫码连微信」（官方 iLink 协议，免公网穿透），出门发文字或发截图，家里电脑自动读本地文件、查资料、干完直接回传微信；
- **多渠道原生支持**：QQ 官方 WebSocket 免穿透直连、Telegram 长轮询、飞书自建应用（AES + 1v1 双向）、企业微信自建应用，以及带公网 PIN 锁屏的手机网页穿透控制。

### 4. 内置持久化浏览器控制中心
- 自动识别 macOS / Windows / Linux 本机 Chrome / Edge / Chromium，持久化保存 Cookie 与登录态；
- 遇到需要登录的网站可**一键弹出可见浏览器窗口手动扫码**，之后切回后台使用 `[e1] / [e2]` 精简元素编号自动点击、填表、抓数据，并在控制面板实时查看画面。

### 5. 开放协议生态 + 自我进化 + 定时闹钟 + 中途插嘴
- **官方 MCP 客户端**（`@modelcontextprotocol/sdk`）：支持 `stdio` / `Streamable HTTP` / `SSE`，一键粘贴导入标准 `mcpServers` JSON；
- **官方 ACP 客户端**（`@agentclientprotocol/sdk`）：自动发现并统一调度你电脑里装好的 **Claude Code、Codex CLI、Gemini CLI (`--acp`)、OpenCode、Goose**；
- **`SKILL.md` 渐进技能 + Cordis 热插拔插件（轻量 Creator Mode）**：一句话让助理现场自己写新技能或本地 `.mjs` 插件，免重启热加载、停用零残留；
- **自然语言定时闹钟（Cron）**：说一句“每天早上 8 点半汇总 AI 要闻发我微信”，到点自动执行并推送；
- **多模态原生支持**：支持 `Cmd+V` 贴截图、拖拽上传图片、微信发图识图，以及浏览器语音输入与 5 档思考强度调节。

### 6. 透明可控的安全护栏
- **保守确认 / 标准护栏（默认）/ 完全自主无限制** 三档权限一键切换；
- 即使在完全自主模式下，底层仍强制拦截删除系统根目录 / 用户主目录与真实资金支付，且敏感操作全程写入本地审计日志；配置文件 `config.json` 默认 `0600` 权限，仅存在你的电脑本地。

---

## 界面预览

<p align="center">
  <img src="docs/images/ui-light.png" alt="TimeHeron 时间鹤 - 暖宣纸日间模式" width="100%" />
</p>

<p align="center">
  <img src="docs/images/ui-dark.png" alt="TimeHeron 时间鹤 - 深夜暖炭模式" width="49%" />
  <img src="docs/images/memory-studio.png" alt="TimeHeron 时间鹤 - 本地百万字记忆档案馆" width="49%" />
</p>

---

## 实测基准数据

所有数据均来自真实模型与本地环境跑通的端到端测试（非模拟占位）：

| 压测项目 | 数据规模与硬约束 | 实测结果 |
| :--- | :--- | :--- |
| **24K 短窗口全栈长任务交付** | 真实需求 **RealWorld Conduit**（19 个官方 REST API + 6 张 SQLite 表 + 前端 SPA + 运行中途插嘴追加 `?q=` 全文搜索），甜点区严格设 **24K** | **19/19 官方接口全通**，Worker 自测 **20/20** + 独立盲测 **16/16 全过**；全程触发 **2 次真实压缩**（`30.2K→10.3K`、`25.0K→4.3K`），净省 **40,590 Tokens**，目标与中途改需求 **0 丢失** |
| **百万字大海捞针记忆检索** | 1,191,856 字符（4,200 轮对话）+ 1,200 条结构化事实（25.25 MB SQLite），10K 严格封顶 | **7/7 针全召回**，FTS5 毫秒级检索（全链路平均 **7.0 ms**），**0 次超预算违约** |
| **高噪声巨型合同关联狙击** | 591 KB 合同文件（98% 噪声条款 + 跨条款 2 跳引用） | **42.7 ms** 精准过滤 98% 噪声，自动追踪跨条款引用，**3/3 关联条款全答对** |
| **超长连续叙事文档通读** | 548 KB / 260K Token 二十章长文（128K 窗口限制） | 8 轮滚动账本 + 4 段原文活体回翻，完整串联第 1 / 10 / 20 章伏笔，**0 违约** |

你可以直接运行仓库自带的离线脚本，在自己电脑上复现百万字本地记忆检索速度：

```bash
node benchmarks/haystack-1m.mjs
```

---

## 核心架构

内核基于 `@deepseek-ai/cordis` 插件微内核，后台多步执行引擎基于 `@mariozechner/pi-agent-core`：

```mermaid
flowchart LR
  User["用户（桌面端 / 微信扫码 / QQ / Telegram / 飞书 / 手机穿透）"] --> Boss["大总管 Boss<br/>快通道对话 · 拆解派活 · 记忆轻语"]
  Boss -->|"轻量读写 / 联网 / 浏览器 / MCP / ACP"| Tools["本地与开放协议工具箱"]
  Boss -->|"重调研 / 全栈写代码 / 读巨型文档"| Worker["后台员工 Worker (pi-agent-core)<br/>24K 甜点区 Handover 交接 · 中途插嘴纠偏"]
  Boss -.->|"异步无感沉淀"| Lib["隐形管理员 Librarian<br/>AOCI 四层记忆 · EoCC 情节压缩"]
  Worker --> DocEngine["自适应大文档认知引擎<br/>狙击关联 / 弹性直读 / 滚动账本+活体回翻"]
  Boss & Worker & Lib --> Gate["单出口自校准硬预算闸门<br/>ContextBudgetGate (0 硬违约)"]
  Gate --> LLM["全模型自由路由<br/>Ollama 本地小模型 · DeepSeek · OpenAI · Claude · Gemini"]
  Lib --> DB[("纯本地 SQLite WAL + FTS5<br/>data/")]
```

---

## 快速开始

### 方式一：开箱即用桌面安装包（推荐，无需安装 Node.js）

前往 [**GitHub Releases**](https://github.com/81211860/timeheron/releases) 下载对应系统的安装包，双击即可使用（内置系统托盘常驻后台，关窗后微信消息与定时闹钟仍持续在线）：

- **macOS**：`TimeHeron-*-arm64.dmg`（Apple Silicon M 系列）或 `TimeHeron-*-x64.dmg`（Intel）
- **Windows**：`TimeHeron-Setup-*-x64.exe`（一键向导安装，支持中文界面）
- **Linux**：`TimeHeron-*-x86_64.AppImage`（赋予执行权限双击即用）

> 从源码打包本机安装包：`npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`

### 方式二：源码启动（开发者 / 本地服务器部署）

- 环境要求：**Node.js ≥ 22.13**（使用 Node 原生内置 `node:sqlite`，无需编译任何 C++ 插件）

```bash
# 1. 克隆仓库
git clone https://github.com/81211860/timeheron.git
cd timeheron

# 2. 一键安装前后端依赖并构建
npm run setup
npm run build

# 3. 启动本地服务（或 npm run desktop:dev 启动桌面客户端窗口）
npm start
```

打开浏览器访问 **`http://127.0.0.1:3800`**，在「设置」中填入任意模型 API（支持 **DeepSeek / OpenAI / Claude / Gemini / OpenRouter / 任意 NewAPI 中转站 / 本地 Ollama / LM Studio**）即可开聊！

---

## 远程派活（免公网穿透优先）

点击左侧栏 **「巡检」** 或首页顶部 **「扫码连微信」** 即可接入：

| 渠道 | 极简免穿透模式（推荐） | 可选进阶模式 |
| :--- | :--- | :--- |
| **个人微信（ClawBot）** | **网页一键扫码绑定**（官方 iLink 协议，免公网 IP / 免穿透） | 企业微信自建应用（`WXBizMsgCrypt` XML+AES）/ 群机器人 |
| **QQ 官方机器人** | **官方 WebSocket 长连接**（填 AppID + ClientSecret 直连） | 官方 Webhook（Ed25519）/ OneBot v11 |
| **Telegram** | **官方 `getUpdates` 长轮询**（填 Bot Token 直连） | 官方 Webhook |
| **飞书 / Lark** | **企业自建应用事件订阅 v2**（1v1 私聊与群 `@` 双向） | 自定义群机器人（HMAC-SHA256） |
| **手机网页远程控制** | 配合 `cloudflared tunnel --url http://127.0.0.1:3800` 或 `tailscale serve 3800` | 内置公网访问 **PIN 锁屏**（本机免输） |

---

## 已完成里程碑与 Roadmap

- [x] **24K 短窗口长任务引擎**（`ContextBudgetGate` + EoCC + 7 段式 Handover + 真实 RealWorld 19 接口全栈压测通过）
- [x] **百万字纯本地 SQLite 渐进式记忆**（WAL + FTS5 + 1 秒原话溯源）
- [x] **全场景免穿透远程派活**（个人微信扫码直连 / QQ / Telegram / 飞书 / 企微 / PIN 锁屏）
- [x] **官方 MCP 客户端 + 官方 ACP 多 Agent 调度 + `SKILL.md` 渐进技能**
- [x] **原生多模态（视觉识图 + 浏览器语音输入）与 5 档思考强度**
- [x] **内置持久化浏览器控制中心**（跨平台 Chrome/Edge + `[e1]` 精简操作 + 实时预览）
- [x] **Cordis 热插拔自造插件 + 自然语言 Cron 闹钟 + 后台任务中途纠偏**
- [x] **macOS / Windows / Linux 三端开箱即用 Electron 桌面安装包与 Release CI**
- [ ] 多会话线程列表与会话归档切换
- [ ] 本地离线 TTS 语音播报与移动端伴侣体验优化
- [ ] 更多社区原生 IM 插件（Discord / Slack / 钉钉）

---

## English Overview

> Full English documentation: **[README_EN.md](README_EN.md)**

**TimeHeron** is an open-source, **local-first Personal AI Assistant** engineered for **short-context long-horizon execution** (inspired by NVIDIA's *You Don't Need Long Context*, `arXiv:2611.05306`), **million-character local SQLite memory**, **zero-tunnel WeChat / QQ / Telegram / Feishu remote control**, **built-in persistent browser automation**, and **official MCP / ACP / `SKILL.md` extensibility**.

- **Run long tasks on small local LLMs (24K–32K sweet spot)**: Verified on the full **RealWorld Conduit** spec (**19/19 REST APIs passing**, **20/20 worker tests**, **16/16 independent conformance checks**) across 2 live compactions at a 24K ceiling, saving **40,590 tokens** with **0 goal loss** even under mid-flight live steering.
- **100% local privacy**: Zero cloud sync and zero external vector DB — built on Node's native `node:sqlite` (WAL + FTS5) with millisecond recall across **1.19M+ characters**.
- **Out-of-the-box installers**: Double-click `.dmg` (macOS), `.exe` (Windows), or `.AppImage` (Linux) with background system tray support.

---

## 开源协议

基于 [MIT License](LICENSE) 完全开源免费。如果觉得对你有帮助，欢迎点一颗 **Star ⭐**，也欢迎提 Issue 和 PR 一起共建！
