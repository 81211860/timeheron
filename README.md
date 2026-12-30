<div align="center">
  <img src="docs/images/logo.svg" width="88" height="88" alt="TimeHeron 时间鹤 Logo" />
  <h1>TimeHeron · 时间鹤</h1>
  <p><strong>本地优先的私人 AI 助理 · Local-First Personal AI Assistant</strong></p>
  <p>24K 甜点区稳跑长任务 · 纯本地 SQLite 记忆与全文文件夹搜索（无向量库） · 写前 Diff 与一键回滚 · 微信扫码遥控与手机审批 · 0-Token 哨兵 · MCP / ACP / Skills · 三端安装包双击即用</p>
  <p>
    <a href="README_EN.md"><strong>English README</strong></a> ·
    <a href="#v120-核心亮点">v1.2.0 亮点</a> ·
    <a href="#为什么选时间鹤核心优势对比">核心优势</a> ·
    <a href="#实测基准数据">实测基准</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="https://github.com/81211860/timeheron/releases">桌面安装包下载</a>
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

## 一句话介绍

**TimeHeron（时间鹤）** 是一款完全开源、本地优先的**私人 AI 助理（Personal AI Assistant）**。
不用配服务器、不用装 Docker，双击桌面安装包就能在自己电脑上养一个 24 小时在线的私人管家：

- **小窗口 / 低预算模型友好**：基于 NVIDIA《You Don't Need Long Context》（`arXiv:2611.05306`）思想，默认软压缩水位在 **24K 甜点区**附近（自动折叠与结构化交接），**实测 24K 甜点区即可稳跑 19 接口全栈项目**，省下大半 Token 账单；
- **数据本地存储，支持纯离线运行**：基于 Node 原生 `node:sqlite`（WAL + FTS5 + 中文 Bigram + 2 跳图谱 + 时效过期），**零外置向量库、零后台偷传 Embedding**；配合本机 Ollama / LM Studio 可完全断网运行；
- **出门发条微信，遥控家里电脑干活 + 手机审批**：首页一键扫码连微信（免公网穿透），发句话或发张图，电脑读本地 Word / Excel / PPT、查网页、做报告，敏感操作弹出手机审批，文件修改自带写前 Diff 与一键撤回。

---

## v1.2.0 核心亮点

1. **面向纯小白的 30 秒开箱引导 + 渐进式高级模式**：首次打开直接提供国产主流预设（DeepSeek / 硅基流动 / 通义千问 / 智谱 GLM / Kimi，附官方获取 Key 直达链接），并**自动探测本机已运行的 Ollama / LM Studio 一键免费启用**；MCP / ACP / 插件 / 多渠道 IM / Cron / Git 时光机等开发者能力默认收进「高级 / 开发者模式」开关，小白零门槛、极客一键全开。
2. **隐形短上下文长任务 + 清洁文件附件**：后台长任务在对话底部直接展示紧凑进度条（「正在处理第 X 步」+「中途补充」输入框），把短上下文自动瘦身与接力完全藏在幕后、用结果说话；同时修复 Ollama 默认 2K/4K `num_ctx` 静默截断暗坑，本地小模型也能稳跑几十步长活。拖入 Word / Excel / PPT / PDF 以清洁文件胶囊展示，告别乱路径。
3. **内置浏览器支持用户自选内核（含指纹浏览器 & 自定义路径）**：安装包维持轻量（~148 MB），默认自动复用本机 Chrome / Edge；同时可在设置或浏览器弹窗中自由切换本机其他内核、选用开源反指纹内核（如适合外贸/多账号隔离的 **CloakBrowser**），或自定义任意 Chromium 系内核路径。
4. **纯本地文件夹全文知识库 + 免装 Office 解析**：内置纯 JS 解析器直读 `.docx` / `.xlsx` / `.pptx` / `.pdf`；在「记忆 → 本地文件」一键建立本地 FTS5 全文索引，**无需向量数据库**即可在对话里跨整个文件夹秒搜文档。
5. **文件安全网（写前 Diff + 任务级一键回滚）& 手机审批**：写入前可预览 Unified Diff，支持微信短号（`批准 #xxxx`）与 Telegram 按钮审批。改写或删除前，单个文件或目录 ≤ 25 MB 才保存内容快照；撤销移动或重命名时，通过原子重命名将文件移回原位。删除优先进系统废纸篓，移入失败则中止。
6. **0-Token 文件夹 / 网页哨兵监控 & Apple 质感桌面端**：浅色 / 深色双主题、全局快捷浮窗（`⌘/Ctrl + Shift + Space`）、6 套 `/` 日常效率配方；文件夹/网页指纹不变就不调用模型（0 Token）。

---

## 界面预览

<p align="center">
  <img src="docs/images/ui-light.png" alt="TimeHeron 时间鹤 - Apple 风格浅色模式" width="100%" />
</p>

<p align="center">
  <img src="docs/images/ui-dark.png" alt="TimeHeron 时间鹤 - 深色模式" width="49%" />
  <img src="docs/images/memory-studio.png" alt="TimeHeron 时间鹤 - 本地记忆档案与全文知识库" width="49%" />
</p>

---

## 为什么选时间鹤？（核心优势对比）

市面上很多 AI Agent 只是把所有历史记录和网页全文无脑塞进 128K/1M 上下文里，结果聊久了**爆显存、变慢、变贵、还会忘了最初的目标**。时间鹤从架构底层解决了这些痛点：

| 对比维度 | 传统长上下文 AI 助理 | **TimeHeron（时间鹤）私人 AI 助理** |
| :--- | :--- | :--- |
| **本地部署 / 上下文预算** | 动辄吃满 64K–200K 上下文，Ollama / LM Studio 本地小模型极易卡死或降智 | **短窗口干大活**：单出口自校准硬预算闸门 + 零模型观测折叠 + 7 段式 Handover 交接，**24K 甜点压缩水位即可稳跑长任务**，专为本地部署与低预算用户优化 |
| **长期记忆与本地知识库** | 记忆上传云端，或需额外部署 Qdrant / Milvus / Embedding 服务 | **纯本地 SQLite WAL + FTS5**：零外置向量库、零静默云端 Embedding，**119 万字对话毫秒级召回** + 授权文件夹跨文档全文搜索 + 记忆条目可视化增删改与 Git 时光机回滚 |
| **文件修改安全性** | 改坏本地文件难以追责恢复 | **写前 Diff + 任务级一键回滚**：内容快照限单个文件或目录 ≤ 25 MB，移动或重命名可原子还原到原路径，回滚时检查后续人工编辑 |
| **长任务中途改需求** | 只能点“停止”重来，前面白跑 | **随时插嘴纠偏（Live Steering）**：后台执行中途直接发新要求，实时写入任务锚点，即使触发上下文压缩也绝不丢失目标 |
| **出门远程操控与审批** | 需要公网 IP、域名、云服务器或复杂内网穿透 | **首页一键微信扫码直连**（官方 iLink 协议，免穿透），同时支持 QQ 官方 WebSocket、Telegram（支持按钮审批与文件回传）、飞书、企业微信 |
| **网页自动化** | 无浏览器能力，或每次打开都是空白无登录状态 | **内置持久化浏览器**：自动复用本机 Chrome / Edge，Cookie 永久保留，Playwright 原生 ARIA 无障碍树精简操作，支持一键弹可见窗口手动扫码登录 |
| **扩展与多 AI 协同** | 封闭生态，换工具或加功能要改源码重启 | **全开放标准 + 自我进化**：官方 **MCP 客户端（含按需工具检索）** + **本机记忆 MCP Server** + **`SKILL.md`** + **ACP**（调度本机 Claude Code / Codex / Gemini CLI）+ Cordis 热插拔插件 |
| **安装与上手门槛** | 命令行装环境、配 Docker、手写 YAML | **macOS / Windows / Linux 三端安装包双击即用**，自带系统托盘常驻与全局快捷浮窗 |

---

## 实测基准数据

所有数据均来自真实模型与本地环境跑通的端到端测试（非模拟占位）：

| 压测项目 | 数据规模与约束 | 实测结果 |
| :--- | :--- | :--- |
| **24K 甜点区全栈长任务交付** | 真实需求 **RealWorld Conduit**（19 个官方 REST API + 6 张 SQLite 表 + 前端 SPA + 运行中途插嘴追加 `?q=` 全文搜索），压缩甜点水位设 **24K** | **19/19 官方接口全通**，Worker 自测 **20/20** + 独立盲测 **16/16 全过**；全程触发 **2 次真实压缩**（`30.2K→10.3K`、`25.0K→4.3K`），净省 **40,590 Tokens**，目标与中途改需求 **0 丢失** |
| **百万字大海捞针记忆检索** | 1,191,856 字符（4,200 轮对话）+ 1,200 条结构化事实（25.25 MB SQLite），单轮 10K 总上限（脚本检索预算 1,200 tokens） | **7/7 针全召回**，FTS5 毫秒级检索（全链路平均 **7.0 ms**），**0 次超预算违约** |
| **高噪声巨型合同关联狙击** | 591 KB 合同文件（98% 噪声条款 + 跨条款 2 跳引用） | **42.7 ms** 精准过滤 98% 噪声，自动追踪跨条款引用，**3/3 关联条款全答对** |
| **超长连续叙事文档通读** | 548 KB / 260K Token 二十章长文（128K 窗口限制） | 8 轮滚动账本 + 4 段原文活体回翻，完整串联第 1 / 10 / 20 章伏笔，**0 违约** |

你可以直接运行仓库自带的离线脚本，在自己电脑上复现百万字本地记忆检索速度（需先构建 `dist/`）：

```bash
npm run build && node benchmarks/haystack-1m.mjs
```

---

## 核心架构

内核基于 `@deepseek-ai/cordis` 插件微内核，后台多步执行引擎基于 `@mariozechner/pi-agent-core`：

```mermaid
flowchart LR
  User["用户（桌面端 / 全局浮窗 / 微信扫码 / QQ / Telegram / 飞书）"] --> Boss["大总管 Boss<br/>多会话快通道 · 拆解派活 · 记忆闪回"]
  Boss -->|"本地文件 / 知识库检索 / 浏览器 / MCP / ACP"| Tools["本地与开放协议工具箱<br/>写前 Diff 快照 · 一键回滚"]
  Boss -->|"重调研 / 全栈写代码 / 读巨型文档"| Worker["后台员工 Worker (pi-agent-core)<br/>24K 甜点压缩 · 7 段 Handover · 中途插嘴"]
  Boss -.->|"异步无感沉淀"| Lib["隐形管理员 Librarian<br/>五卷结构化记忆 · 2 跳图谱 · 时效过期"]
  Worker --> DocEngine["本地文档与知识库引擎<br/>纯 JS Office 解析 · SQLite FTS5 跨文档搜索"]
  Boss & Worker & Lib --> Gate["单出口自校准预算闸门<br/>ContextBudgetGate"]
  Gate --> LLM["全模型自由路由<br/>本地 Ollama / LM Studio · DeepSeek · OpenAI · Claude · Gemini"]
  Lib & DocEngine --> DB[("纯本地 SQLite WAL + FTS5<br/>data/")]
```

---

## 快速开始

### 方式一：开箱即用桌面安装包（推荐，无需安装 Node.js）

前往 [**GitHub Releases**](https://github.com/81211860/timeheron/releases) 下载对应系统的安装包，双击即可使用（内置系统托盘常驻后台，关窗后微信消息、哨兵与定时闹钟仍持续在线）：

- **macOS (Apple Silicon M1/M2/M3/M4)**：`TimeHeron-*-arm64.dmg`
- **macOS (Intel)**：`TimeHeron-*-x64.dmg`
- **Windows (64 位)**：`TimeHeron-Setup-*-x64.exe`
- **Linux (x86_64)**：`TimeHeron-*-x86_64.AppImage`

> **首次打开系统提示说明**：
> - **macOS**：开源版暂未购买 Apple 开发者签名证书，首次打开若提示「无法验证开发者 / 已损坏」，在终端执行一次 `xattr -cr /Applications/TimeHeron.app`（或右键图标 → 打开）即可正常启动。
> - **Windows**：若弹出 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」即可。
> - 从源码打包本机安装包：`npm run pack:mac` / `npm run pack:win` / `npm run pack:linux`。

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

打开浏览器访问 **`http://127.0.0.1:3800`**，在「设置 → API 渠道」启用任意模型渠道（支持 **DeepSeek / OpenAI / Claude / Gemini / OpenRouter / 任意中转站 / 本地 Ollama / LM Studio**）即可开始对话。

---

## 远程派活（免公网穿透优先）

点击左侧栏 **「远程」** 或首页顶部 **「连微信」** 即可接入：

| 渠道 | 极简免穿透模式（推荐） | 审批与成品回传说明 |
| :--- | :--- | :--- |
| **个人微信（ClawBot）** | **网页一键扫码绑定**（官方 iLink 协议，免公网 IP / 免穿透） | 支持回复 `批准 #短号` / `驳回 #短号` 远程放行；回传分段完整报告与成品说明（也支持企业微信自建应用） |
| **Telegram** | **官方 `getUpdates` 长轮询**（填 Bot Token 直连） | 支持交互按钮一键审批 + 直接回传成品文件 / 图片 |
| **飞书 / Lark** | **企业自建应用事件订阅 v2**（1v1 私聊与群 `@` 双向） | 自建应用模式支持直接上传回传成品文件 / 图片 |
| **QQ 官方机器人** | **官方 WebSocket 长连接**（填 AppID + ClientSecret 直连） | 支持官方 Webhook（Ed25519）/ OneBot v11 |
| **手机网页远程控制** | 配合 `cloudflared tunnel --url http://127.0.0.1:3800` 或 `tailscale serve 3800` | 在远程设置中配置访问 **PIN 口令** 后，公网访问自动要求输入 PIN（本机直连免输） |

---

## 已完成里程碑与 Roadmap

- [x] **24K 甜点区短上下文长任务引擎**（`ContextBudgetGate` + Tier-1 零模型折叠 + 7 段 Handover + RealWorld 19 接口实测通过）
- [x] **纯本地 SQLite 渐进式记忆与全文文件夹知识库**（WAL + FTS5 + 2 跳图谱 + 时效过期 + 可视化条目增删改 + Git 时光机回滚）
- [x] **Apple 风格深浅双主题界面 + 多会话完整管理 + `/` 快捷配方 + 全局快捷浮窗**
- [x] **文件安全网（写前 Unified Diff + 废纸篓保护 + 任务级一键回滚）+ 0-Token 哨兵监控**
- [x] **全场景免穿透远程派活与手机审批**（个人微信扫码直连 / Telegram / 飞书 / QQ / 企微）
- [x] **官方 MCP 客户端（含按需工具搜索）+ 可选本机记忆 MCP Server + 官方 ACP + `SKILL.md` + Cordis 热插拔插件**
- [x] **纯 JS 解析 Office（`.docx / .xlsx / .pptx`）+ 内置持久化浏览器（Playwright ARIA 快照）**
- [x] **macOS (arm64 + x64) / Windows / Linux 三端桌面安装包与 Release CI**
- [ ] 更多社区原生 IM 插件（Discord / Slack / 钉钉）
- [ ] 可选本地离线 TTS / STT 一体化插件包

---

## English Overview

> Full English documentation: **[README_EN.md](README_EN.md)**

**TimeHeron** is an open-source, **local-first Personal AI Assistant** engineered for **short-context long-horizon execution** (24K compaction sweet spot), **100% local SQLite memory & manual full-text folder knowledge search (zero vector DB)**, **pre-write Unified Diff & 1-click task rollback**, **0-Token folder/web watchers**, **zero-tunnel WeChat / Telegram / Feishu / QQ remote control & mobile approval**, and **official MCP / ACP / `SKILL.md` extensibility**.

---

## 开源协议

基于 [MIT License](LICENSE) 完全开源免费。如果觉得对你有帮助，欢迎点一颗 **Star ⭐**，也欢迎提 Issue 和 PR 一起共建！
