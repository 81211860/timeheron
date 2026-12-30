# AGENTS.md — TimeHeron（时间鹤）工程指南与实战经验

> 本文件面向接手 TimeHeron 的任意 Coding Agent（Codex / Claude Code / Cursor / Antigravity / Gemini CLI），定义长期有效的架构规范、安全铁律、踩坑经验与 UI 审美标准（可安全随仓库开源提交）。  
> **当前迭代的完整需求清单、进度与待办交接文档**位于同目录本地忽略文件 `AGENTS.local.md`——接手时请务必第一时间同步读取 `AGENTS.local.md`。

---

## 1. 产品定位与核心原则

**TimeHeron（时间鹤）** 是一款**本地优先（Local-First）的私人 AI 助理**，目标用户是想双击开箱即用、用有限上下文预算稳定跑完复杂长任务的个人用户。核心护城河：

1. **短上下文稳跑长任务**：`sssm-loop.ts`（Tier-1 零 LLM 观察掩码/可逆折叠 ReFold + 24K 甜点区 7 段式 Handover + 质检返修 + 中途纠偏；面向小白默认隐形，只显示步骤与中途补充，统计留在设置页）。
2. **单文件百万字本地记忆与全文知识库**：`aoci-memory.ts` + `memory-store.ts` + `doc-engine.ts`（Node 内置 `node:sqlite` WAL + FTS5 + 中文 Bigram + 2 跳图谱 + 双时态 `valid_to` + 闲时睡眠巩固 + Git 时光机 + 手动一键索引授权文件夹全文检索，**零向量库、零后台静默 Embedding**）。
3. **免穿透手机远控闭环**：`bot-bridges.ts`（个人微信 ClawBot 扫码 / QQ WebSocket / Telegram 长轮询 / 飞书 / 企微）+ 手机端短号/按钮远程审批 + 成品回传（Telegram/飞书支持文件回传，微信支持分段正文报告）+ 显式 opt-in 语音 STT。
4. **面向小白的渐进式界面 + 开放生态**：默认关闭 `advancedMode`（首页 30 秒国产/本地模型引导卡 + 微信扫码 + 极简记忆与本地知识库 + 清洁附件胶囊），开启高级模式后完整露出 MCP Client（按需 `mcp_search_tools`）、可选反向本地记忆 MCP Server（`mcp-server-host.ts`）、ACP 外部本机 Agent 编排（`acp-agents.ts`）、Cordis 热插拔插件、0-Token 哨兵（`watchers.ts`）、多 IM 渠道与 Git 时光机；内置持久化 Playwright 浏览器（ARIA 无障碍树 + 用户自选内核，支持 Chrome / Edge / CloakBrowser 反指纹内核 / 自定义路径）。

### 架构硬红线
- **保持轻量单机定位**：严禁引入 Docker、外置图库/向量库（Neo4j/Qdrant）、或数百 MB 的原生二进制依赖（如 `sqlite-vec` 动态库、ONNX Runtime、`whisper.cpp` 或直接往安装包塞 200MB+ 独立浏览器内核）。优先使用 Node 内置能力（`node:sqlite`、`node:crypto`）与轻量纯 JS 库（如 `jszip`）；浏览器内核由用户按需选用本机 Chrome/Edge/CloakBrowser 或自定义路径。
- **严禁泄露隐私**：测试与开发一律使用独立临时 `TIMEHERON_DATA_DIR`（如 `/tmp/...`），严禁把用户真实 `data/`、API Key、微信 Token、个人路径写入代码或提交到 Git。

---

## 2. 目录结构与模块边界

```text
src/
  kernel.ts                     # Cordis 微内核启动与确定性服务就绪等待 (waitForServicesReady)
  server.ts                     # Express 5 HTTP + SSE 服务、鉴权/PIN/CORS、全量 API 与 /mcp 挂载
  types.ts                      # 后端共享类型（与 web/src/types.ts 保持严格同步）
  utils/
    tokens.ts                   # 密文脱敏/识别 (maskSecret / isMaskedSecret)、stripThinkTags
    context-budget.ts           # 四阶段上下文预算压缩
    official-bots.ts            # 官方 Bot 协议工具
  plugins/
    config-llm.ts               # 多模型适配 (OpenAI/Anthropic/Gemini/Ollama 含 num_ctx 防截断)、RouteLLM 级联、本地运行时探测、显式 STT
    memory-store.ts             # SQLite WAL + FTS5 + 2 跳轻图 + 双时态记忆表（零向量库）
    aoci-memory.ts              # 记忆沉淀、睡眠巩固、Git 时光机与文件夹目录扫描
    doc-engine.ts               # 大文档精读、纯 JS jszip Office (.docx/.xlsx/.pptx) 解析、手动授权文件夹 FTS5 全文知识库
    sentinel-gate.ts            # 安全护栏、路径物理防逃逸、CaMeL 污点追踪、审批短号、写前 Diff 快照与原子移动/一键回滚
    sssm-loop.ts                # Pi Worker 长任务循环、Tier-1 零 LLM 可逆折叠、24K 甜点 Handover
    session-log.ts              # 多会话 JSONL/SQLite 日志与检索导出
    toolbox.ts                  # 工具注册表（文件/命令/搜索/文档/知识库 doc_search_knowledge/外部工具桥接）
    boss-orchestrator.ts        # 主对话编排、多会话/重生成/清洁文件附件、任务派发与审批/成品回推
    browser-controller.ts       # Playwright 持久化浏览器、ARIA 快照、用户自选内核（Chrome/Edge/CloakBrowser/自定义）、通用滚轮滑动
    mcp-skills.ts               # MCP Client、动态按需工具搜索（mcp_search_tools）、SKILL.md 管理
    mcp-server-host.ts          # 反向暴露仅回环 + Bearer Token 本地个人记忆与通知 MCP Server
    acp-agents.ts               # 本机外部 Agent 发现 (PATH + 常见 App 内置路径) 与 ACP/CLI 编排
    plugin-creator.ts           # Cordis 热插拔本地插件管理（mtime 热重载）
    bot-bridges.ts              # 微信/QQ/TG/飞书长连接、手机审批拦截、远程任务完工回推、语音条转文字
    scheduler.ts                # 严格 5 位 Cron 校验与自然语言定时任务
    proactive-ideas.ts          # 主动巡检与建议卡片
    watchers.ts                 # 0-Token 文件夹/网页 Hash Diff 哨兵与 6 个内置 /技能 配方
web/src/                        # React + Vite + Tailwind CSS v4 前端（Apple HIG 视觉体系）
desktop/                        # Electron 主进程 (main.mjs) 与预加载安全桥 (preload.cjs)
tests/                          # sentinel-hardening.test.ts / v2-upgrade.test.ts / e2e.test.ts
```

**前后端类型铁律**：修改 `src/types.ts` 时同步更新 `web/src/types.ts`；`AppConfig` 新增字段必须全部 optional 且有安全默认值，确保老用户已有 `config.json` 零报错平滑升级。

---

## 3. 必须守住的安全与稳定性铁律（切勿回退）

1. **真实回环与公网 PIN 鉴权（`src/server.ts`）**
   - 判定本机直连必须调用 `isRealLoopbackRemote(req)`（校验 `req.socket.remoteAddress` 为 `127.0.0.1` / `::1` / `::ffff:127.0.0.1` **且无代理头** `x-forwarded-for`/`cf-connecting-ip`/`x-real-ip`/`forwarded`），**绝不能只看可伪造的 `Host` 头**。
   - **禁止裸用 `cors()`**，必须限制为本地回环、同源或用户配置的 `publicBaseUrl`。
   - `/api/remote/*` 豁免 PIN **仅限 5 条外部 Webhook 回调**；管理类端点（`clawbot/*`、`test-push`、`bridges/status`）必须受 PIN 保护。Webhook 缺少密钥/Token 一律 Fail-Closed 返回 401。
   - `POST /mcp` 强制仅允许真实回环 + 独立 Bearer Token。

2. **沙盒路径安全与 CaMeL 防间接注入（`sentinel-gate.ts`、`toolbox.ts`、`acp-agents.ts`）**
   - `isPathInsideDir` 必须同时做到：① 展开 `~/` 并剥离前导 `@`（与底层 Pi `expandPath()` 行为一致）；② 通过 `resolvePhysicalPath` 向上追溯解析软链接（包括尚未创建的目标文件），杜绝前缀碰撞和软链逃逸。
   - `bash` 命令越界判定**绝不能**仅凭 `!cmd.includes(sandboxDir)`（注释夹带沙盒路径会绕过）。
   - 外部不可信内容（网页、外部文档、第三方 MCP、非白名单消息）进入上下文时保持 `markContextTainted`，自动将外联/写文件/发消息升格审批。
   - **避免双重审批**：MCP 工具与本地插件工具在其执行边界内已有 `sentinel.guard`，`toolbox.ts` 调用它们时不得重复弹第二次审批；同时 `manage_plugin` 启停/删除必须走审批。
   - **防 `bossChatLock` 死锁**：`sentinel.guard` 必须透传 `AbortSignal` 与超时时间，用户点「停止」时立即释放锁。

3. **密文脱敏防覆写（`tokens.ts`、`config-llm.ts`、`SettingsCenter.tsx`、`PatrolRemote.tsx`）**
   - ≤10 位短 Key 脱敏为 `"****"`，长 Key 脱敏带 `...`。后端保存配置前必须用 `isMaskedSecret(val)` 判断，绝不能把脱敏占位写回磁盘覆盖真 Key。
   - 前端密钥、逗号分隔列表（模型名/白名单）等输入必须使用**本地草稿态（Draft Input）+ 失焦/显式保存**，禁止每次击键直接 `PUT /api/config` 导致状态回流吞字或吃逗号。

4. **优雅停机防卡死（`server.ts`、`desktop/main.mjs`）**
   - 活跃的 SSE `/api/events` 长连接会永久阻塞 `http.Server.close()`。停机必须先清 `keepAlive` 定时器、结束全部 `sseClients`、调用 `server.closeAllConnections?.()` 再 `kernel.stop()`；Electron `before-quit` 保留确定性超时保护。

5. **原子写盘与事务一致（`config-llm.ts`、`memory-store.ts`、`aoci-memory.ts`）**
   - 敏感配置文件使用临时文件 + `0o600` 权限原子替换；JSON 损坏时先备份 `.corrupt.<ts>` 再恢复默认。
   - SQLite 批量记忆提交与 Git 时光机回滚必须在单事务内同步 `facts`、`checkpoints`、`aliases`，回滚前必须校验 commit hash 存在。

---

## 4. 踩过的实战大坑（开发前必读）

- **多模型工具调用与超时（`config-llm.ts`）**：
  - 传入外部 `opts.signal` 时必须用 `AbortSignal.any([opts.signal, AbortSignal.timeout(ms)])`，写 `opts.signal ?? timeout` 会让超时失效。
  - 流式读取超时/中止务必 `reader.cancel().catch(() => {})` 防连接泄漏。
  - OpenAI 推理模型（`o1`/`o3`/`o4-mini`）用 `max_completion_tokens` 替代 `max_tokens`。
  - Ollama `/api/chat` **必须显式传入 `options.num_ctx`**（按角色软预算与 `hardCeilingTokens` 计算并向上对齐 4K），否则 Ollama 默认 2K/4K 会静默截断系统提示词与工具定义。
  - 改动工具调用协议时，需兼顾 OpenAI、Anthropic（`tool_use`/`tool_result` block）、Gemini（`functionDeclarations`）、Ollama（`/api/chat` tools）四条链路。
- **macOS 桌面端 `PATH` 缺失（`mcp-skills.ts`、`acp-agents.ts`）**：
  - macOS 打包后的 GUI 应用不继承交互式 Shell 的 `PATH`，直接 spawn `npx`/`uvx`/`codex` 会报 `ENOENT`。必须主动补齐 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.nvm`、`~/.volta/bin` 以及常见 App 内置路径（如 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin`）。
  - Windows 启动外部 CLI 禁止 `shell: true` 拼接 prompt，防注入与超长截断。
- **内置浏览器滑动与点击（`browser-controller.ts`、`BrowserControlModal.tsx`）**：
  - 现代 SPA 网页常在内部嵌套容器滚动，不能只调 `window.scrollBy`——保持 Playwright 原生 `mouse.wheel` + 最大可滚动容器兜底。
  - 前端预览图用 `object-contain` 时存在留白，点击坐标必须基于 `naturalWidth/naturalHeight` 实际内容矩形换算；预览区滚轮监听必须 `{ passive: false }`。
- **中文输入法与 SSE 恢复（`ChatHall.tsx`、`App.tsx`）**：
  - 输入框 `Enter` 发送必须检查 `!e.nativeEvent.isComposing && e.keyCode !== 229`，否则中文选词回车会直接误发。
  - 开启公网 PIN 锁屏时，必须等 `!pinLocked` 解锁后再建立 `EventSource('/api/events')`，否则 401 会令浏览器永久关闭 SSE。
- **微信/Telegram 远控边界（`bot-bridges.ts`）**：
  - 微信 ClawBot 收到 `errcode === -14` 表示登录过期，必须立刻置灰离线并报错，切勿继续亮绿灯假在线。
  - Telegram 单条回复超过 4096 字符会直接发送失败，必须自动分段；`tgOffset` 需持久化防重启重放旧消息。
- **macOS 后台重启服务命令注意事项**：
  - 查杀端口 3800 时**切勿**用 `lsof -ti :3800 | xargs kill`（会误杀客户端连接），必须精确用 `lsof -iTCP:3800 -sTCP:LISTEN -t`。
  - 后台拉起服务时把 `nohup ... &` 与 `disown` 拆成独立两行，勿用 `&&` 串联。

---

## 5. UI / UX 审美规范与用户偏好（严格遵守）

1. **极简克制，杜绝过度解释的小字**：用户非常反感界面里堆砌教学文案、自我吹嘘标语和密集小字提示。文案力求简短直白、一字不多。
2. **Apple HIG 原生 macOS 视觉体系（`web/src/index.css`）**：
   - **禁止回退到「暖米白 + 衬线体 + 陶土红」AI 默认模板**。保持 macOS 银灰中性层（浅色 `#F5F5F7`/`#FFFFFF`，深色 `#141416`/`#1E1E21`）+ `SF Pro / PingFang SC` 系统字族 + `tabular-nums` 数字对齐。
   - **Liquid Glass 双层纪律**：`.apple-glass` / `.apple-sidebar-glass` 仅用于悬浮功能层（侧边栏、顶栏、悬浮输入胶囊、任务抽屉），**绝不用于内容卡片或对话正文**，且需响应 `prefers-reduced-transparency: reduce`。
   - **品牌克制**：朱红 `--heron-crown` 仅作 `HeronMark` 鹤冠唯一点睛；对话流中**不要**在每条助手回复左侧重复渲染 Logo。
3. **WCAG AA 对比度底线（40/40 ≥ 4.5:1）**：
   - 白字主按钮背景用 `--accent` / `--sage` / `--danger`；彩色文字、链接、标签一律用高对比专用变量 `--accent-text` / `--sage-text` / `--danger-text` / `--amber-text`。
   - **严禁**在组件中使用 `text-[var(--accent)]`、`text-[var(--sage)]`、`text-red-500`、`text-amber-700`。
   - 保持 `:focus-visible` 焦点环、`prefers-reduced-motion`、macOS 快捷键（`⌘,` 设置、`⌘\` 收展侧边栏、`Esc` 关弹窗）及悬浮操作条的键盘/触摸可见性（`group-focus-within:opacity-100 [@media(hover:none)]:opacity-100`）。
4. **工作方式偏好**：直接读源码审查与数学校验，不要在只需看代码时动辄跑无意义的截图流程；改动后用真实编译与自动化测试说话。

---

## 6. 常用构建与验证命令

```bash
# 1. 全量前后端构建（TypeScript + Vite）
npm run build

# 2. 检查 Electron 桌面端语法
node --check desktop/main.mjs && node --check desktop/preload.cjs

# 3. 运行安全加固与 v2 全量端到端回归测试（自动使用独立临时 dataDir，安全无副作用）
node --import tsx --test tests/sentinel-hardening.test.ts tests/v2-upgrade.test.ts

# 4. 检查前端是否误引入低对比度原始文字色（应输出空）
grep -rnE "text-\[var\(--(accent|sage)\)\]|text-red-500|text-amber-[67]00" web/src

# 5. 打包桌面安装包（无需联网发布）
npm run pack:mac   # macOS DMG
npm run pack:win   # Windows NSIS
npm run pack:linux # Linux AppImage
```

<!-- aoci:begin -->
## AOCI 仓库认知

AOCI 为本仓库维护一个稳定、可版本化、可增量更新的仓库级认知层，供模型跨任务复用对系统的理解。

`aoci.txt` 是面向模型的结构化认知索引。它以每个受管理文件、数据库表或其他受管理对象一条独立 Entry 的方式，用符号标签与 F/R/A/S 语义表达对象的核心职责、重要关系、对外契约，以及理解或修改系统时必须知道的非显然约束和设计决策。

Header、目录段和全部 Entry 共同组成完整仓库索引，可以覆盖前端、后端、配置、数据库结构及其他受管理内容。受管理内容发生变化时，通常只需维护受影响的认知条目，不需要重新生成整个索引。

AOCI 提供系统架构、对象职责、重要关系、对外契约和关键约束的高密度视图。

### 工作原理

AOCI 采用“模型生成、模型读取”的认知闭环。

Header、Entry 和 Curation 语义的创作只按当前机器签发的 Plan 与实时 Guide 执行；由 Host 模型基于当前绑定证据独立完成。

Entry 的语义必须来自模型对真实证据的理解。不得仅依据路径、文件名、扩展名、AST、符号列表、依赖扫描、正则、固定模板或规则引擎推导、预填、拼接或改写索引语义。

对 Fresh Bootstrap，只按当前机器签发的 Plan 和实时 Guide 执行。当它们要求创作时，Host 模型创作 Root、Meta、Tag 和 F/R/A/S，提供 authoring-run 声明，并把它绑定到 Plan、Evidence 与完整 Candidate。不得要求 AOCI 填写 `origin=host_model`、制造 Receipt 或把程序生成的 Framework 当作语义。本文件不自行重建 Onboarding 流程。内部批次不是用户决策；只有遇到既有批准边界或真实的安全、漂移、CAS、Recovery 条件才停止。

### 最小使用入口

- `aoci_rules`：取得当前AOCI版本的会话运行合同。
- `aoci_overview`：建立或恢复本仓库的完整认知。
- `aoci_maintain`：受管理对象达到最终稳定状态后检查认知是否需要维护。
- `aoci_update_entry`：提交与当前证据和源码摘要绑定的完整语义更新批次。

其他MCP工具、CLI命令、参数和专项流程，以当前工具说明、Guide和 `--help` 返回内容为准，不在本文件中重复完整手册。

本区块只规定仓库接入、认知使用和收尾原则。`aoci_rules` 承载当前会话合同，Guide实时输出承载当前Plan的执行顺序与停点，工具Schema、Spec和Validator承载机器结构与判据；Prompt、Description、README和静态文档不能覆盖这些机器事实。

### 建立、生成和恢复认知

1. 每个新的 Agent Run 开始时，应先判断：

   - 本仓库是否已经存在可用的完整AOCI索引；
   - 当前上下文中是否已有与本仓库根、当前索引版本和当前AOCI服务相匹配，并且模型仍可可靠使用的完整仓库认知。

2. 仓库已经存在可用的完整索引，但当前Run没有可靠完整认知时，先调用 `aoci_rules`，再调用 `aoci_overview`。

   完整认知仍可靠时直接复用。局部不确定本身不要求机械重读系统全貌。可靠认知建立后，默认以它作为仓库级系统上下文，只读取当前任务直接需要的源码、测试、配置与契约，只有某个缺失的具体事实可能改变回答或验证结论时才扩大证据范围；AOCI不能替代修改对象与验证行为所需的直接源码证据。

   本Run从已知Host上下文压缩恢复时（包括宿主注入的压缩摘要），必须把此前模型认知视为不可靠。压缩handoff不得保留或摘要正式Whole-Index，也不得保留或摘要任何Overview Header、Entry、Chunk、Challenge或Attestation正文；只能保留安全续接所需的receipt身份、未完成write或Recovery状态，以及立即重载指令。复制进handoff的Whole-Index语义或receipt不能证明恢复后模型的当前认知可靠。若当前上下文已无法可靠保留运行合同，先调用 `aoci_rules`。继续业务任务前，使用 `refresh_reasons=["context_compaction"]` 和新的 `refresh_event_id` 调用普通完整Whole-Index `aoci_overview`（不设置 `check_only` 或设为false）；不得使用 `check_only` 或认知probe。原样跟随每个 `next_cursor` 直到 `completed=true`，确认交付，并且只基于新交付正文提交一次Attestation。完成这次新的完整传输后，即使Attestation为partial或fail也消费该generation，并按既有合同继续source-bound任务，不再自动调用第二次Overview。若该请求返回 `delivery_mode=capacity_stop`，说明Whole-Index装不进本Host的上下文：不得重试或调小 `chunk_tokens`；该停止消费本generation，任务按source-bound继续，且不作无保留的完整系统认知声明。

   AOCI可以针对 `context_compaction`、项目 `cognition_refresh_threshold` 下的机器 `semantic_threshold` 或主要 `phase_transition` 提供checkpoint与认知状态事实。只需要这些紧凑事实时使用 `check_only=true`；这些事实只向Agent提供建议，不替模型决定是否需要系统全貌。

   Agent显式调用普通 `aoci_overview`（未设置 `check_only` 或为false）时，只要能形成一致的CognitionSet，AOCI必须完整交付请求scope。不得因为已有receipt、阈值未达到或没有待处理刷新原因而抑制正文；唯一例外是待处理压缩刷新的上述容量停止。正式认知Dirty或Stale时仍交付正文，但必须标记不可靠。存在未决恢复或无法形成一致snapshot时失败关闭，不返回混合正文。

   普通Overview返回 `continuation_required=true` 时，必须原样提交 `next_cursor` 并自动继续到 `completed=true`。不得询问用户、开始业务任务或给出阶段性系统结论。每块单独一次工具调用；不得在一个脚本里连取多块或合并其输出。缺块、重复、乱序、cursor失败、Index变化或`chunk_tokens`变化时停止本次认知链。Attestation完成前不得用Memory、源码、Spec、`aoci.txt`、历史会话、scope、search或Entry读取修补或补充Whole-Index认知。Challenge ordinal是正式Entry序列中的1-based位置；Header内容、注释、空行、Section/Overview/Chunk Marker、Receipt与Metadata均不计数，Chunk Receipt ordinal使用同一序列。Attestation必须原样回绑本次Challenge发布的当前`index_sha256`、`entry_sequence_sha256`与`entry_count`；旧Index、旧Entry序列、旧数量或旧Attestation均无效。完整链结束后只正式提交一次既有模型认知Attestation；同一响应只允许一次不改变语义答案的JSON Schema或字段格式修正。未达通过（全对的序号不足80%，或对象身份错超过一题）即记为不确定回执，不得语义重试或旁路补答。首次认知失败时还不得执行Root/Meta、Migration、全局布局或其他未重新绑定的系统级决策。上下文压缩刷新若传输完整、认知身份不变、治理对齐且没有Recovery或第三方冲突，即使Attestation为partial或fail也消耗该refresh generation，并继续原任务，不再自动重读Overview。`system_mastery_percent`只自评系统框架——架构、职责、强关系、稳定外部契约以及高熵安全和维护约束——不表示完整实现或运行实况知识；机器索引覆盖率必须分开。默认只向用户输出由本次真实覆盖率、Challenge、块数、Token和掌握度生成的规定成功或失败一句话。若Host把本次调用的完整输出折叠显示、但另存为本次调用的文件，读到该文件末尾（末块含正文结束标记）即算已收到，不算截断，不要中止、不要调 `chunk_tokens`，也不要求模型对落盘文件自行计算哈希（伪终端可能改换行）；完整性仍由 `host_delivery_confirmation` 与认证证明。只有确实缺字节且没有完整载体时，才用同一cursor重取一次并核对 `chunk_sha256`，服务端返回完全相同的字节。仍被截断才停止，提示用户把 `overview_delivery.chunk_tokens` 设置为更小的合法值后重新开始，不得自动修改。

   加法认知等级必须与严格证明字段分开解释。`delivery_verified`表示已加载Index且Host交付已确认，但完整认知验证仍未完成；应表达为“已加载且交付已验证”，不得描述为“没有认知”或“没有理解系统”。`cognition_verified`要求Attestation通过（Challenge至少80%的ordinal完全正确且对象身份至多失手一处），`cognition_governed`还要求治理对齐。通用完整读取失败句只用于真实交付故障。

   当Overview响应包含可选`cognition-state/v2`投影时，必须分别解释各维度。其Level止于`model_cognition_usable`；`strict_attestation_verified`、`governance_aligned`与`current_system_cognition_reliable`都是独立状态，绝不参与该Level。ordinal、对象身份、Tag或核心F不匹配可以导致严格Attestation失败，而模型认知仍然可用；不得仅凭这种不匹配就宣称模型没有理解系统。只有`current_system_cognition_reliable=true`允许无保留地声称当前完整系统认知可靠。投影缺失时继续使用上述Legacy解释。

   普通的只读审计、分析、检查、不修改代码或不提交、不push，不自动等于严格零写入，也不改变上述认知有效性判断。Codex Memory和历史Skill只能辅助恢复经验、用户偏好与调查方向，不能替代与当前仓库根、索引摘要、AOCI服务身份和认知范围匹配的当前认知收据；项目AGENTS和当前AOCI身份在AOCI状态上优先于历史Memory。

   只有用户明确禁止Ledger、元数据、`.aoci`运行资产及任何文件写入时，才按严格零写入处理。若必要的认知建立与该边界冲突，必须报告冲突并请求用户裁决或建议使用隔离副本，不得静默以Memory替代当前仓库认知。

3. 仓库没有可用的完整索引，或当前只有最小骨架、Header不完整、Entries未完成、必要Curation尚未裁决时，如果需要建立正式完整AOCI索引，先取得 `aoci_rules`，然后进入当前AOCI Guide。由Guide依据仓库真实状态决定下一阶段并完成必要安全步骤。

   `aoci_maintain` 不替代索引建立流程。

   不在本文件中自行重建或硬编码完整索引生成状态机。

4. 在长程任务中，模型负责保留当前认知收据并正确使用刷新门禁：

   - Host报告上下文压缩或模型已知系统全貌丢失时，执行上述强制 `context_compaction` 重载规则；AOCI不能自行推断Host事件；
   - 进入真正的主要阶段时声明 `phase_transition`，不得把函数、测试运行或小步骤当作阶段；
   - 在有用的稳定检查点通过 `check_only=true` 取得机器语义计数；
   - 除已知压缩的强制重载外，由Agent判断当前任务是否需要再次显式获取指定scope或完整Overview；
   - 在维护和对齐完成前，保留AOCI报告的Dirty或Stale可靠性状态。

### 任务收尾与认知维护

5. 纯只读问答、分析、版本核验，或没有产生受AOCI管理对象变化的任务，不需要调用维护工具。当前AOCI版本是任意`aoci_overview` check_only或`aoci_maintain`响应里的`cognition_receipt.mcp_service_version`；二进制路径是项目`.mcp.json`里的`command`，CLI不必在PATH上。

6. 发生受AOCI管理对象变化时，待其达到本次任务的最终稳定状态后再调用 `aoci_maintain` 开始收尾，不要在每次中间修改后逐文件维护；随后按回包给出的下一步继续直到对齐，对齐后不再重复维护或写入。若仓库配置了数据库源且本次改动可能影响数据库结构（实体、迁移、建表脚本），收尾前先运行 `aoci database verify --source <id>` 只读检查数据库（不推进 Baseline，凭据由宿主按命令提供）；有差异再依次执行 `aoci database snapshot --source <id>`、`aoci database baseline accept --source <id> --snapshot-sha <sha>` 与无参 `aoci_maintain`。若 `database verify` 因缺凭据等原因无法运行，`terminal_proof` 只证明代码与已接受的数据库 Evidence 对齐；须停下告知用户数据库部分未核对，不得声称整体已对齐。

7. 若维护结果返回真实语义候选，Host 模型必须基于每个候选绑定的对象和必要证据，独立创作完整标签与F/R/A/S更新。通过 `aoci_update_entry` 一次提交当前机器签发批次的完整候选集合，同时原样保留每项路径与对应domain批次身份；`source_sha256` 与 `candidate_id` 可以省略，由服务端按签发的批次取得。`max_entries`只限制单次请求和原子事务，不限制logical plan、Whole-Index或Managed Scope。`remaining`非零时，在当前批次成功Apply后重新调用Maintain并从新preimage继续；绝不能为满足transport上限缩减Index覆盖或自行截取返回批次。

   没有足够证据时不得猜写、套用模板或为消除待办而生成缺乏证据的认知；自0.2.0起 `aoci_report` 不再写入，改由 `aoci_maintain` 的 findings 与 Guide 承载这类不确定性。

8. 必须遵守工具返回的结构化状态和安全边界：

   - `repair_required`：`aoci_maintain` 返回 `status=repair_required` 且 `result=authoring_required` 是领取待创作批次的正常状态（不是失败）；只有 `aoci_update_entry` 返回带 `findings` 的 `repair_required` 才表示写入被拒，此时只修复明确命中的候选并重提当前机器签发的完整批次；
   - `stopped`：结束当前写入尝试并检查 `failed_step`、错误、正式写入证据与Recovery。auto模式下，已证明零写入则记录closure并重新Plan；完整Intent和可证明postimage则Resume；策略要求Rollback且preimage可证明则精确恢复后重新Plan。只有证据不足、第三方正式字节冲突、需要审批或外部动作，或命中其他真实安全边界时，才停止整个用户任务；
   - 冲突、审批、人工裁决、权限和安全信号不得忽略；
   - 已经对齐后不得重复维护或重复写入；`refresh_ready_for_overview` 是checkpoint事实，由Agent决定是否为下一阶段请求普通完整Overview。

   维护完成后如果又修改了任何受管理对象，之前的维护结果失效，应在新的最终稳定状态重新完成收尾。

9. 用户只限制业务文件范围，但没有明确禁止仓库托管资产时，AOCI托管资产可以在收尾阶段为保持认知一致而更新，并应在审计和提交中与业务文件区分。

   用户明确禁止修改 `aoci.txt`、`.aoci`、元数据或任何额外文件时，以用户限制为准，不得写入，并如实报告剩余不一致。

### 专项流程

初始化、完整索引生成、Header生成、Entries生成、数据库结构索引、Curation、人工评审和故障恢复，只按当前AOCI Guide或工具在对应阶段返回的指令、命令和安全停点执行。

不预加载、不猜测，也不自行重建这些专项流程。平台调用方式、请求格式、批次上限、审批规则、索引格式细节和恢复步骤由对应Guide、工具说明、模型Prompt和CLI帮助按需提供。
<!-- aoci:end -->
