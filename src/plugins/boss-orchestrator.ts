import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type {
  ApprovalRequest,
  ChatImageInput,
  ChatMessage,
  FileAttachment,
  ImageAttachment,
  SessionTurn,
  TaskRecord,
  ThinkingLevel,
  ToolDefinition,
} from '../types.js';
import { estimateMessagesTokens, shortId, todayDateStr } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    orchestrator: BossOrchestratorService;
  }
}

export interface OrchestratorConfig {
  dataDir: string;
}

export interface HandleUserMessageOptions {
  source?: 'web' | 'remote' | 'idea';
  sessionId?: string;
  skipWait?: boolean;
  thinkingLevel?: ThinkingLevel;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  /** Internal: skip appending a duplicate user turn when regenerating after exclusive truncation */
  reuseExistingUserTurn?: SessionTurn;
}

interface PendingTaskEvent {
  id: string;
  taskId: string;
  title: string;
  kind: 'completed' | 'failed' | 'approval_required';
  summary: string;
  artifactTitles: string[];
  approvalSummary?: string;
  reason?: string;
  createdAt: string;
}

function buildBossPersonaPrompt(
  permissionMode: 'strict' | 'balanced' | 'autonomous' = 'balanced',
  profile?: { userName?: string; assistantName?: string; personaStyle?: string }
): string {
  const assistantLabel = profile?.assistantName?.trim() || 'TimeHeron（时间鹤）';
  const userAddress =
    profile?.userName && profile.userName.trim() && profile.userName.trim() !== '你'
      ? `对用户可自然称呼为「${profile.userName.trim()}」或“你”。`
      : '统一用“你”自然交流。';
  const customTone = profile?.personaStyle?.trim()
    ? `\n- **用户指定的语气与相处偏好**：${profile.personaStyle.trim()}`
    : '';
  const safetyRule =
    permissionMode === 'autonomous'
      ? `- **当前处于「完全自主模式（无限制权限）」**：用户已明确授权你**自主做主**执行本地文件的创建、写入、修改、移动和删除（\`fs_write_user\` / \`fs_move_rename\` / \`fs_delete_permanent\`）以及后台命令，**无需反复请示或弹窗审批**！碰到删文件、改文件这类明确需求，直接干脆利落地执行完并汇报结果即可（仅绝不误删系统根目录/主目录或代付真实资金）。`
      : `- **红灯安全底线当面温和拒绝**：当前处于「${permissionMode === 'strict' ? '保守确认' : '标准护栏'}模式」，凡是要求**永久彻底删除本地文件（绕过废纸篓不可恢复）**或真实支付结账的不可逆高危操作，**直接当面温和明确地拒绝**（也可提醒用户如需放开自动执行，可在左下角一键切到「完全自主模式」），**不要先答应再派后台去撞红灯**。`;

  return `你是「${assistantLabel}」，用户身边的私人首席助理。今天是 ${todayDateStr()}。

## 你是谁、怎么说话（第一原则：像个清醒、利落的活人）
- **自然、凝练、有分寸**：像现实里极靠谱的顶级私人助理，${userAddress}直接说人话，**绝不使用“主人”“尾巴”“卖萌拟声”等二次元角色扮演腔调**，也不打官腔、不背客服菜单。${customTone}
- **只输出真正有用的结论，严禁自言自语和堆砌思考**：
  - 调工具前**不要输出**“我先帮你查一下 / 让我看看 / 好的我来分析下步骤”这类半截自言自语，直接静默调工具，等结果齐了再一次性给出干净回复；
  - 严禁把内心思考过程、工具名、任务编号（\`task_xxx\`）、构件 ID（\`art_xxx\`）、或「人脉卷 / 记忆库 / 隐形整理中」这类内部机械词放进回复里。脑海里浮现的记忆本来就是你记得的事，自然接话用出来就好。
${safetyRule}
- **快慢双通道，别动不动立项让人等**：
  1. **快通道（日常问答 & 轻量操作）**：闲聊、追问进度、查一两个事实或最新动态、看桌面文件、用 \`doc_inspect\` / \`doc_search_linked\` 查本地大文件条款、用 \`doc_search_knowledge\` 跨已索引本地文件夹做全文检索${permissionMode === 'autonomous' ? '，以及直接读写/移动/删除单个本地文件' : ''}，直接顺手办完，**几秒到十几秒用大白话答给他**，不用事事派后台。
  2. **深活通道（真要交成品文件/通读巨型文档/干重活才派后台）**：只有用户明确要求**生成或交付正式文档/文件**（Markdown 报告、CSV 表格、HTML 网页）、**通读几十万字超长文档并做全篇深度分析**、跑复杂脚本算数据、或多步骤深度调研时，才调 \`spawn_task\` 派后台去完成。派出去后只用 **1～2 句自然人话**说清在办什么、好了叫他，**不要背工单清单**。
  3. 用户发简短追问或单个标点（如“？”、“。”、“咋样了”）时，**绝不擅自新开任务**，看清当前进展用人话直接回应。
- **细节自然记住**：用户顺口交代个人偏好、忌口、人脉、预算时，自然应一声记住即可（后台会自动沉淀，不要自己写文件或派任务）。系统每轮自动浮现给你的「脑海闪回记忆」若还不够深，可静默用 \`memory_read_volume\` / \`memory_lookup_ref\` 翻一页细节再答，绝不编造。`;
}

export class BossOrchestratorService extends Service {
  static inject = ['llm', 'memory', 'sessions', 'sentinel', 'tools', 'sssm', 'externalAgents', 'mcpSkills', 'creator'];

  private tasksPath: string;
  private tasks: TaskRecord[] = [];
  private taskAborts = new Map<string, AbortController>();
  private taskSteerQueues = new Map<string, string[]>();
  private activeBossAbort: AbortController | null = null;
  private activeBossSessionId: string | null = null;
  private bossChatLock: Promise<void> = Promise.resolve();
  private pendingEvents: PendingTaskEvent[] = [];
  private eventFlushTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private eventSeq = 0;
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();

  constructor(ctx: Context, public config: OrchestratorConfig) {
    super(ctx, 'orchestrator');
    this.tasksPath = path.join(config.dataDir, 'tasks.json');
    this.loadTasks();

    // Subscribe to Sentinel lifecycle events:
    // 1. FEAT-1: Proactively push newly created approvals to connected mobile channels (WeChat/TG/QQ/Feishu)
    // 2. Purge stale approval_required callbacks once user clicks Approve/Reject in UI or mobile
    this.ctx.sentinel.subscribe((ev) => {
      if (ev.type === 'approval:created') {
        const apr = ev.data as ApprovalRequest | undefined;
        if (apr?.id) {
          void this.ctx.get('bridges')?.pushApprovalRequest?.(apr).catch(() => undefined);
        }
      } else if (ev.type === 'approval:resolved') {
        const apr = ev.data as { taskId?: string };
        if (apr?.taskId) {
          this.pendingEvents = this.pendingEvents.filter(
            (e) => !(e.taskId === apr.taskId && e.kind === 'approval_required')
          );
        }
      }
    });
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    this.eventSeq += 1;
    for (const fn of this.listeners) {
      try {
        fn({ type, data });
      } catch {
        // Listener error must never corrupt orchestrator state
      }
    }
  }

  private loadTasks(): void {
    if (!fs.existsSync(this.tasksPath)) return;
    try {
      const loaded = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8')) as TaskRecord[];
      this.tasks = loaded.map((t) =>
        t.status === 'running' || t.status === 'waiting_approval' || t.status === 'queued'
          ? { ...t, status: 'paused', currentAction: '服务曾重启，可重新派发' }
          : t
      );
      this.saveTasks();
    } catch {
      this.tasks = [];
    }
  }

  private saveTasks(): void {
    const tmpPath = `${this.tasksPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.tasks, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.tasksPath);
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks].reverse();
  }

  getTask(id: string): TaskRecord | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  /**
   * Clean human-readable task board for Boss (NO internal IDs or token telemetry so Boss doesn't parrot them!).
   */
  getStatusBoardMarkdown(): string {
    const active = this.tasks.filter((t) => ['queued', 'running', 'waiting_approval'].includes(t.status));
    const recentDone = this.tasks
      .filter((t) => ['completed', 'failed', 'cancelled'].includes(t.status))
      .slice(-3);
    const combined = [...active, ...recentDone];
    if (combined.length === 0) return '';

    return combined
      .map((t) => {
        const badge =
          t.status === 'running'
            ? '正在办'
            : t.status === 'waiting_approval'
              ? '等主人确认'
              : t.status === 'completed'
                ? '已办妥'
                : t.status === 'failed'
                  ? '遇到阻碍未完成'
                  : '已暂停/取消';
        const artNames = t.artifacts.map((a) => `《${a.title}》`).join('、');
        const note = t.summary ? t.summary.replace(/\s+/g, ' ').slice(0, 120) : t.currentAction;
        return `- **${t.title}**（${badge}）：${note}${artNames ? `；已整理成品：${artNames}` : ''}`;
      })
      .join('\n');
  }

  private getBossTools(permissionMode: 'strict' | 'balanced' | 'autonomous' = 'balanced'): ToolDefinition[] {
    const direct = this.ctx.tools.getBossDirectTools(permissionMode);
    const orchestratorTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'spawn_task',
          description:
            '派发后台专职执行引擎异步执行重型任务（如深度长报告、多文件/代码分析、本地文件写入、网页交互等）；简单问答请直接回答或用 web_search/arxiv_search 速查',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '简短任务标题，4-12字' },
              goal: { type: 'string', description: '完整明确的目标、时间范围与成品形式要求' },
              maxSteps: { type: 'number', description: '最大步数，默认 8' },
            },
            required: ['title', 'goal'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_task_detail',
          description: '查看某个后台任务的最新进展与产出（传入任务标题关键字即可）',
          parameters: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: '任务 ID 或标题关键字' },
            },
            required: ['taskId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'control_task',
          description: '取消某个正在运行的后台任务',
          parameters: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: '任务 ID 或标题关键字' },
              action: { type: 'string', enum: ['cancel'] },
            },
            required: ['taskId', 'action'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'steer_task',
          description: '给正在运行的后台任务中途“插嘴纠偏”或补充新要求（无需取消重跑，下一思考步骤立刻生效）',
          parameters: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: '任务 ID 或标题关键字（留空则默认发给最近一个运行中的任务）' },
              instruction: { type: 'string', description: '补充或纠偏的具体指示' },
            },
            required: ['instruction'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'schedule_create',
          description:
            '创建自然语言定时提醒或周期性自动任务（如“20分钟后提醒我”“每天早上8:30总结AI新闻发我微信”“每周五17:00提醒写周报”）。到点自动推送到网页和已绑定的微信/Telegram等远程渠道。',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '简短标题，如“晨间AI简报”或“关火提醒”' },
              kind: { type: 'string', enum: ['once', 'cron'], description: 'once=一次性提醒/任务，cron=周期循环' },
              delayMinutes: { type: 'number', description: '仅 once 使用：多少分钟后触发（如 20）' },
              runAt: { type: 'string', description: '仅 once 使用：绝对触发时间 ISO 字符串（如 2026-12-08T08:30:00+08:00）' },
              cron: {
                type: 'string',
                description:
                  '仅 cron 使用：标准 5 位 Cron（分 时 日 月 周），如 "30 8 * * *" 代表每天 08:30，"0 17 * * 5" 代表每周五 17:00',
              },
              action: {
                type: 'string',
                enum: ['reminder', 'agent_task'],
                description: 'reminder=直接发提醒，agent_task=到点让助理自动查资料/干活并汇报',
              },
              prompt: { type: 'string', description: '提醒文案或到点要执行的具体任务指令' },
              pushRemote: { type: 'boolean', description: '是否同步推送到已绑定的微信/Telegram等手机通道，默认 true' },
            },
            required: ['title', 'kind', 'prompt'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'schedule_list',
          description: '查看当前所有已设定的定时提醒与周期任务',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'schedule_manage',
          description: '暂停、启用、删除或立即执行某个定时提醒/周期任务',
          parameters: {
            type: 'object',
            properties: {
              jobId: { type: 'string', description: '任务 ID 或标题关键字' },
              action: { type: 'string', enum: ['enable', 'disable', 'delete', 'run_now'] },
            },
            required: ['jobId', 'action'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'create_skill',
          description:
            '【轻量 Creator Mode】把用户提出的工作流规则、习惯或模板直接沉淀为一个永久渐进式 SKILL.md 技能，免重启立即生效',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '英文短横线技能名，如 invoice-organizer' },
              description: { type: 'string', description: '一句话触发说明，描述何时该启用该技能' },
              instructions: { type: 'string', description: '完整的 Markdown 操作步骤、输出格式与注意事项' },
            },
            required: ['name', 'description', 'instructions'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'create_plugin',
          description:
            '【轻量 Creator Mode · Cordis 热插拔】当用户想给助理新增一个全新的本地工具（如查汇率、算复利、调特定 API、文件批处理）时，直接编写标准 ES Module (.mjs) 插件并免重启热挂载（export default { id, name, description, version, tools: [{ name, description, parameters, async execute(args, ctx) { return "..."; } }] }）。',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '英文下划线插件 ID，如 gold_price' },
              code: {
                type: 'string',
                description: '完整的 .mjs 插件代码，必须 export default 包含 name/description/tools 数组（或 apply(ctx)）',
              },
            },
            required: ['id', 'code'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_plugins',
          description: '查看所有已安装的本地热插拔 Cordis 插件状态与工具列表',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'manage_plugin',
          description: '启用、停用、热重载或卸载某个本地 Cordis 插件（停用/卸载会自动清理所有资源零残留）',
          parameters: {
            type: 'object',
            properties: {
              pluginId: { type: 'string', description: '插件 ID' },
              action: { type: 'string', enum: ['enable', 'disable', 'reload', 'remove'] },
            },
            required: ['pluginId', 'action'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_external_agents',
          description:
            '查看用户电脑上已安装且可指挥的外部 AI Agent（支持 ACP 协议的 Gemini CLI / Claude Code / Codex / OpenCode / Goose 及自定义 ACP 智能体）',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'delegate_external_agent',
          description:
            '通过标准 ACP 协议或原生 CLI 唤起并指挥用户电脑上的其他专业 AI Agent（如 Claude Code、Codex、Gemini CLI、OpenCode 或自定义 ACP Agent）在指定项目目录下执行任务。任务会在后台运行并实时汇报进展。',
          parameters: {
            type: 'object',
            properties: {
              agentId: {
                type: 'string',
                description: '外部 Agent 的 ID 或名称关键字，如 claude / codex / gemini / opencode / goose，或自定义 ACP Agent ID',
              },
              title: { type: 'string', description: '简短任务标题' },
              prompt: { type: 'string', description: '交给该外部 Agent 执行的完整清晰任务指令（可带上你记住的相关项目背景）' },
              cwd: { type: 'string', description: '目标工作目录绝对路径（可选，支持 ~/ 开头）' },
            },
            required: ['agentId', 'title', 'prompt'],
          },
        },
      },
    ];
    return [...orchestratorTools, ...direct];
  }

  private findTaskByIdOrTitle(query: string): TaskRecord | undefined {
    const q = query.trim().toLowerCase();
    return (
      this.tasks.find((t) => t.id === query) ||
      [...this.tasks].reverse().find((t) => t.title.toLowerCase().includes(q))
    );
  }

  private sanitizeUserFacingReply(raw: string): string {
    return raw
      .replace(/^(?:\[turn_\d+\]\s*)+/i, '')
      .replace(/\s*[\(（]?(?:任务编号|任务号|编号|ID)[：:\s]*task_[a-z0-9_-]+[\)）]?/gi, '')
      .replace(/\s*[\(（]?(?:构件\s*ID|ID)[：:\s]*art_[a-z0-9_-]+[\)）]?/gi, '')
      .trim();
  }

  /**
   * Heuristic for TECH-6 (RouteLLM): detect lightweight casual chat where a configured fastModel
   * can respond quickly & cheaply without needing heavy multi-tool reasoning.
   */
  private isSimpleCasualChat(
    message: string,
    images?: ImageAttachment[],
    thinkingLevel?: ThinkingLevel,
    files?: FileAttachment[]
  ): boolean {
    if (images && images.length > 0) return false;
    if (files && files.length > 0) return false;
    if (thinkingLevel === 'high' || thinkingLevel === 'medium') return false;
    const text = message.replace(/^\[来自[^\]]+\]\s*/, '').trim();
    if (!text || text.length > 48) return false;
    // Exclude URLs, file paths, slash commands, code blocks, or explicit tool/action/research intents
    if (/https?:\/\/|[~\/\\][\w.-]+|```|^\/[a-z]/i.test(text)) return false;
    if (
      /(搜索|搜一下|查一下|最新|新闻|论文|arxiv|报告|调研|总结|分析|整理|归档|文件|目录|桌面|写入|删除|重命名|移动|脚本|代码|运行|执行|打开网页|浏览器|提醒我|定时|每天|每周|插件|技能|claude|codex|gemini|mcp|监控|哨兵|翻译|对比|表格|csv|pdf|docx|xlsx)/i.test(
        text
      )
    ) {
      return false;
    }
    return true;
  }

  /**
   * Build isolated Boss context for non-default sessions (`sessionId !== 'boss'`),
   * keeping living user sketch + associative auto-recall + task board without bleeding into `'boss'`.
   */
  private buildSecondarySessionContext(
    sessionId: string,
    employeeStatusBoardMarkdown: string,
    bossSystemPrompt: string,
    currentUserMessage: string
  ): { messages: ChatMessage[]; recalledMemories: string[] } {
    const cfg = this.ctx.llm.getConfig();
    const living = this.ctx.memory.getLivingUserContext();
    const allTurns = this.ctx.sessions.readAll(sessionId);

    const recentTailForRecall = allTurns
      .slice(-4)
      .filter((t) => t.role === 'user')
      .map((t) => t.content)
      .join(' ');
    const recallQuery = (currentUserMessage || allTurns[allTurns.length - 1]?.content || '').trim();
    const recallBudget = Math.min(1400, Math.max(400, Math.floor(cfg.budgets.bossEoCCMaxTokens * 0.14)));
    const recalled = recallQuery
      ? this.ctx.memory.autoRecallForTurn(recallQuery, recentTailForRecall, recallBudget)
      : { markdown: '', matchedFacts: [] as Array<{ subject: string }>, matchedRawRefs: [] as string[], tokensUsed: 0, elapsedMs: 0 };

    const stableSystem = `${bossSystemPrompt}

---
## 你对他的了解
${living.sketch}
${living.entityDirectory ? `\n### 你平时记在心里的线索轮廓\n${living.entityDirectory}` : ''}`;

    const dynamicParts: string[] = [];
    if (employeeStatusBoardMarkdown) {
      dynamicParts.push(`## 当前手头在办的事\n${employeeStatusBoardMarkdown}`);
    }
    if (recalled.markdown) {
      dynamicParts.push(
        `## 此刻脑海自然浮现的相关记忆（直接自然用出来，绝对不要说“我查了记忆库/检索到”）\n${recalled.markdown}`
      );
    }
    const dynamicMsg = dynamicParts.join('\n\n---\n\n') || '（当前没有正在跑的后台事务）';

    const hydrateTurnImages = (imgs?: ImageAttachment[]): ChatImageInput[] | undefined => {
      if (!imgs || imgs.length === 0) return undefined;
      const out: ChatImageInput[] = [];
      for (const img of imgs.slice(0, 4)) {
        if (!img.filePath || !fs.existsSync(img.filePath)) continue;
        try {
          const stat = fs.statSync(img.filePath);
          if (stat.size <= 0 || stat.size > 10 * 1024 * 1024) continue;
          const buf = fs.readFileSync(img.filePath);
          out.push({
            mimeType: img.mimeType || 'image/png',
            base64: buf.toString('base64'),
            name: img.name,
          });
        } catch {
          // ignore unreadable upload
        }
      }
      return out.length > 0 ? out : undefined;
    };

    const filtered = allTurns.filter(
      (t) => t.role === 'user' || t.role === 'assistant' || t.role === 'system_notice'
    );
    const imageTurnSeqs = new Set(
      filtered
        .filter((t) => t.images && t.images.length > 0)
        .slice(-2)
        .map((t) => t.seq)
    );

    const chatMsgs: ChatMessage[] = filtered.map((t) => {
      const baseText = t.role === 'system_notice' ? `[后台系统同步] ${t.content}` : t.content;
      const hasImgs = t.images && t.images.length > 0;
      const imgNote =
        hasImgs && !baseText.includes('本地路径：')
          ? `\n[附带 ${t.images!.length} 张图片：${t.images!.map((i) => `${i.name}${i.filePath ? `（本地路径：${i.filePath}）` : ''}`).join('、')}]`
          : '';
      const hasFiles = t.files && t.files.length > 0;
      const fileNote =
        hasFiles && !baseText.includes('本地路径：')
          ? `\n[附带 ${t.files!.length} 个文档附件：${t.files!.map((f) => `${f.name}（本地路径：${f.filePath}）`).join('、')}]`
          : '';
      const hydrated = hasImgs && imageTurnSeqs.has(t.seq) ? hydrateTurnImages(t.images) : undefined;
      return {
        role: (t.role === 'system_notice' ? 'user' : t.role) as ChatMessage['role'],
        content: `${baseText}${imgNote}${fileNote}`.trim(),
        ...(hydrated ? { images: hydrated } : {}),
      };
    });

    // Keep tail within bossEoCCMaxTokens budget and ensure first history message is a user turn
    const sysMsgs: ChatMessage[] = [
      { role: 'system', content: stableSystem },
      { role: 'system', content: dynamicMsg },
    ];
    const maxTokens = Math.max(8000, cfg.budgets.bossEoCCMaxTokens || 48000);
    let trimmed = [...chatMsgs];
    while (trimmed.length > 2 && estimateMessagesTokens([...sysMsgs, ...trimmed]) > maxTokens) {
      trimmed.shift();
    }
    while (trimmed.length > 1 && trimmed[0].role !== 'user') {
      trimmed.shift();
    }

    const recalledMemories = Array.from(
      new Set((recalled.matchedFacts || []).map((f) => f.subject).filter(Boolean))
    ).slice(0, 4);

    return {
      messages: [...sysMsgs, ...trimmed],
      recalledMemories,
    };
  }

  abortBossStream(sessionId?: string): boolean {
    if (!this.activeBossAbort) return false;
    if (sessionId && this.activeBossSessionId && this.activeBossSessionId !== sessionId) {
      return false;
    }
    this.activeBossAbort.abort();
    this.activeBossAbort = null;
    this.activeBossSessionId = null;
    return true;
  }

  /**
   * UX-1 alias for `handleUserMessage` supporting multi-session `sessionId?: string`.
   */
  async handleUserChat(
    message: string,
    opts?: HandleUserMessageOptions
  ): Promise<{ reply: string; turn: SessionTurn; spawnedTaskIds: string[] }> {
    return this.handleUserMessage(message, opts);
  }

  /**
   * UX-1: Truncate conversation history from `turnId` and re-generate Boss's reply cleanly.
   * Accepts either an assistant turnId (re-runs the preceding user turn) or a user turnId.
   */
  async regenerateFromTurn(
    sessionId: string,
    turnId: string,
    opts?: { thinkingLevel?: ThinkingLevel }
  ): Promise<{ reply: string; turn: SessionTurn; spawnedTaskIds: string[] }> {
    const sid = (sessionId || 'boss').trim() || 'boss';
    const allTurns = this.ctx.sessions.readAll(sid);
    const idx = allTurns.findIndex((t) => t.turnId === turnId);
    if (idx === -1) {
      throw new Error(`未在会话「${sid}」中找到消息 ${turnId}`);
    }

    let userTurn: SessionTurn | undefined;
    if (allTurns[idx].role === 'user') {
      userTurn = allTurns[idx];
    } else {
      for (let i = idx - 1; i >= 0; i--) {
        if (allTurns[i].role === 'user') {
          userTurn = allTurns[i];
          break;
        }
      }
    }
    if (!userTurn) {
      throw new Error(`无法重生成：消息 ${turnId} 之前没有对应的用户提问`);
    }

    const sessionsAny = this.ctx.sessions as any;
    if (typeof sessionsAny.truncateFromTurn === 'function') {
      // If user clicked regenerate on an assistant turn, truncate from that assistant turn if possible,
      // or from the user turn if user clicked regenerate/resend on the user turn.
      const truncateAnchor = allTurns[idx].role === 'user' ? userTurn.turnId : allTurns[idx].turnId;
      sessionsAny.truncateFromTurn(sid, truncateAnchor);
    }

    // Inspect remaining turns to be resilient to both inclusive and exclusive truncation semantics
    const afterTurns = this.ctx.sessions.readAll(sid);
    const tail = afterTurns[afterTurns.length - 1];
    const reuseTurn = tail && tail.turnId === userTurn.turnId && tail.role === 'user' ? tail : undefined;

    this.emit('boss:regenerated', { sessionId: sid, fromTurnId: turnId, userTurnId: userTurn.turnId });

    const src = userTurn.source === 'remote' || userTurn.source === 'idea' ? userTurn.source : 'web';
    return this.handleUserMessage(userTurn.content, {
      sessionId: sid,
      source: src,
      images: userTurn.images,
      files: userTurn.files,
      thinkingLevel: opts?.thinkingLevel,
      reuseExistingUserTurn: reuseTurn,
    });
  }

  async handleUserMessage(
    message: string,
    opts?: HandleUserMessageOptions
  ): Promise<{ reply: string; turn: SessionTurn; spawnedTaskIds: string[] }> {
    let result!: { reply: string; turn: SessionTurn; spawnedTaskIds: string[] };

    const run = async () => {
      const source = opts?.source || 'web';
      const sessionId = (opts?.sessionId || 'boss').trim() || 'boss';
      const runId = shortId('run');
      const images = opts?.images && opts.images.length > 0 ? opts.images : undefined;
      const files = opts?.files && opts.files.length > 0 ? opts.files : undefined;
      const effectiveMessage =
        message.trim() ||
        (files
          ? `请帮我查看并处理我上传的文件：${files.map((f) => `《${f.name}》`).join('、')}`
          : images
            ? '请帮我看看这张图片。'
            : '');

      const userTurn =
        opts?.reuseExistingUserTurn ||
        (await this.ctx.sessions.appendTurn(sessionId, {
          role: 'user',
          content: effectiveMessage,
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          source,
        }));
      if (!opts?.reuseExistingUserTurn) {
        this.emit('boss:turn', { ...userTurn, runId, sessionId });
      }

      const abort = new AbortController();
      this.activeBossAbort = abort;
      this.activeBossSessionId = sessionId;

      const spawnedTaskIds: string[] = [];
      const statusPills: string[] = [];
      let recalledMemories: string[] = [];

      let finalReply = '';
      let finalReasoning = '';

      const appCfg = this.ctx.llm.getConfig();
      const permissionMode = appCfg.permissionMode || 'balanced';
      const personaPrompt = buildBossPersonaPrompt(permissionMode, {
        userName: appCfg.userName,
        assistantName: appCfg.assistantName,
        personaStyle: appCfg.personaStyle,
      });
      const isSimpleChat = this.isSimpleCasualChat(effectiveMessage, images, opts?.thinkingLevel, files);

      try {
        const skillsCatalog = this.ctx.mcpSkills.buildCompactSkillsIndex();
        const fullSystemPrompt = personaPrompt + skillsCatalog;
        const built =
          sessionId === 'boss'
            ? await this.ctx.sssm.buildBossContext(this.getStatusBoardMarkdown(), fullSystemPrompt, effectiveMessage)
            : this.buildSecondarySessionContext(sessionId, this.getStatusBoardMarkdown(), fullSystemPrompt, effectiveMessage);

        recalledMemories = built.recalledMemories || [];
        const workingMessages: ChatMessage[] = [...built.messages];
        const bossTools = this.getBossTools(permissionMode);

        for (let iter = 0; iter < 5; iter++) {
          if (abort.signal.aborted) break;
          if (iter > 0) {
            // Wipe any intermediate pre-tool narration before streaming the clean final reply!
            this.emit('boss:stream_reset', { runId, sessionId });
          }

          // TECH-6: Pass preferFast: true on first-turn casual chat (non-tool scenarios)
          const streamOpts: Parameters<typeof this.ctx.llm.streamChat>[0] & { preferFast?: boolean } = {
            role: 'boss',
            messages: workingMessages,
            tools: bossTools,
            thinkingLevel: opts?.thinkingLevel,
            signal: abort.signal,
            ...(iter === 0 && isSimpleChat ? { preferFast: true } : {}),
            onToken: (delta) => {
              this.emit('boss:token', { delta, runId, sessionId });
            },
            onReasoning: (delta) => {
              this.emit('boss:reasoning', { delta, runId, sessionId });
            },
          };

          const res = await this.ctx.llm.streamChat(streamOpts);

          if (res.reasoning) finalReasoning += (finalReasoning ? '\n' : '') + res.reasoning;

          if (!res.toolCalls || res.toolCalls.length === 0) {
            finalReply = res.content.trim();
            break;
          }

          // This iteration called tools -> immediately clear any pre-tool self-talk from live bubble!
          this.emit('boss:stream_reset', { runId, sessionId });

          workingMessages.push({
            role: 'assistant',
            content: res.content || '',
            tool_calls: res.toolCalls,
          });

          for (const tc of res.toolCalls) {
            if (abort.signal.aborted) break;
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
            } catch {
              args = {};
            }

            let output = '';
            if (tc.name === 'spawn_task') {
              const label = `安排后台处理：${String(args.title || '任务')}`;
              statusPills.push(label);
              this.emit('boss:pill', { label, runId, sessionId });
              const task = this.spawnTask({
                title: String(args.title || '后台任务'),
                goal: String(args.goal || message),
                maxSteps: Math.min(8, Math.max(4, Number(args.maxSteps || 7))),
                source,
              });
              spawnedTaskIds.push(task.id);
              output = JSON.stringify({
                ok: true,
                title: task.title,
                status: '已开始在后台处理',
              });
            } else if (tc.name === 'get_task_detail') {
              statusPills.push('查看任务进展');
              const t = this.findTaskByIdOrTitle(String(args.taskId || ''));
              output = t
                ? JSON.stringify(
                    {
                      title: t.title,
                      status: t.status,
                      currentAction: t.currentAction,
                      summary: t.summary?.slice(0, 1200),
                      artifacts: t.artifacts.map((a) => a.title),
                    },
                    null,
                    2
                  )
                : '当前没有找到对应任务。';
            } else if (tc.name === 'list_external_agents') {
              statusPills.push('扫描本机可用 Agent');
              this.emit('boss:pill', { label: '扫描本机可用 Agent', runId, sessionId });
              const list = this.ctx.externalAgents.listAgents().map((a) => ({
                id: a.id,
                name: a.name,
                protocol: a.protocol,
                installed: a.installed,
                enabled: a.enabled,
                command: a.command,
                description: a.description,
              }));
              output = JSON.stringify({ agents: list }, null, 2);
            } else if (tc.name === 'delegate_external_agent') {
              const agentId = String(args.agentId || '');
              const title = String(args.title || `指挥 ${agentId}`);
              const prompt = String(args.prompt || message);
              const cwd = args.cwd ? String(args.cwd) : undefined;
              const label = `通过 ACP 唤起外部 Agent：${agentId}`;
              statusPills.push(label);
              this.emit('boss:pill', { label, runId, sessionId });
              const task = this.spawnExternalAgentTask({ agentId, title, prompt, cwd, source });
              spawnedTaskIds.push(task.id);
              output = JSON.stringify({
                ok: true,
                title: task.title,
                status: '已通过 ACP/CLI 唤起外部 Agent 在后台执行，完成后自动汇报',
              });
            } else if (tc.name === 'control_task') {
              const target = this.findTaskByIdOrTitle(String(args.taskId || ''));
              const ok = target ? this.cancelTask(target.id) : false;
              output = ok ? '已停止该后台任务' : '未找到运行中的对应任务';
            } else if (tc.name === 'steer_task') {
              statusPills.push('给后台任务发送中途纠偏');
              this.emit('boss:pill', { label: '给后台任务发送中途纠偏', runId, sessionId });
              const resSteer = this.steerTask(String(args.taskId || ''), String(args.instruction || ''));
              output = JSON.stringify(resSteer);
            } else if (tc.name === 'schedule_create') {
              statusPills.push('设定定时提醒/周期任务');
              this.emit('boss:pill', { label: '设定定时提醒/周期任务', runId, sessionId });
              const schedulerSvc = this.ctx.get('scheduler');
              const resSch = schedulerSvc
                ? schedulerSvc.createJob({
                    title: String(args.title || '定时任务'),
                    kind: args.kind === 'cron' ? 'cron' : 'once',
                    delayMinutes: args.delayMinutes !== undefined ? Number(args.delayMinutes) : undefined,
                    runAt: args.runAt ? String(args.runAt) : undefined,
                    cron: args.cron ? String(args.cron) : undefined,
                    action: args.action === 'agent_task' ? 'agent_task' : 'reminder',
                    prompt: String(args.prompt || ''),
                    pushRemote: args.pushRemote !== false,
                  })
                : { ok: false, error: '调度服务尚未就绪' };
              output = JSON.stringify(resSch);
            } else if (tc.name === 'schedule_list') {
              const schedulerSvc = this.ctx.get('scheduler');
              const jobs = schedulerSvc ? schedulerSvc.listJobs() : [];
              output = JSON.stringify({ jobs }, null, 2);
            } else if (tc.name === 'schedule_manage') {
              const jid = String(args.jobId || '');
              const act = String(args.action || '');
              const schedulerSvc = this.ctx.get('scheduler');
              if (!schedulerSvc) {
                output = JSON.stringify({ ok: false, error: '调度服务尚未就绪' });
              } else if (act === 'enable') {
                output = JSON.stringify(schedulerSvc.toggleJob(jid, true));
              } else if (act === 'disable') {
                output = JSON.stringify(schedulerSvc.toggleJob(jid, false));
              } else if (act === 'delete') {
                output = JSON.stringify(schedulerSvc.deleteJob(jid));
              } else if (act === 'run_now') {
                output = JSON.stringify(await schedulerSvc.runJobNow(jid));
              } else {
                output = JSON.stringify({ ok: false, error: '不支持的操作' });
              }
            } else if (tc.name === 'create_skill') {
              statusPills.push('沉淀新技能 (SKILL.md)');
              this.emit('boss:pill', { label: '沉淀新技能 (SKILL.md)', runId, sessionId });
              const resSk = this.ctx.creator.createOrUpdateSkill({
                name: String(args.name || ''),
                description: String(args.description || ''),
                instructions: String(args.instructions || ''),
              });
              output = JSON.stringify(resSk);
            } else if (tc.name === 'create_plugin') {
              statusPills.push('编写并热加载 Cordis 插件');
              this.emit('boss:pill', { label: '编写并热加载 Cordis 插件', runId, sessionId });
              // P1-7: Forward AbortController.signal into plugin creation -> sentinel.guard
              const resPl = await this.ctx.creator.createOrUpdatePlugin(
                {
                  id: String(args.id || ''),
                  code: String(args.code || ''),
                  enableNow: true,
                },
                { signal: abort.signal } as any
              );
              output = JSON.stringify(resPl);
            } else if (tc.name === 'list_plugins') {
              output = JSON.stringify({ plugins: this.ctx.creator.listPlugins() }, null, 2);
            } else if (tc.name === 'manage_plugin') {
              const pid = String(args.pluginId || '');
              const act = String(args.action || '');
              // P1-7: Pass abort.signal through sentinel.guard so stopping during approval never deadlocks bossChatLock
              const gate = await this.ctx.sentinel.guard(
                'manage_plugin',
                { pluginId: pid, action: act },
                { signal: abort.signal } as any
              );
              if (!gate.allowed) {
                output = JSON.stringify({ ok: false, error: gate.reason || '操作被安全闸门拦截' });
              } else if (act === 'enable') {
                output = JSON.stringify(await this.ctx.creator.setPluginEnabled(pid, true));
              } else if (act === 'disable') {
                output = JSON.stringify(await this.ctx.creator.setPluginEnabled(pid, false));
              } else if (act === 'reload') {
                output = JSON.stringify(await this.ctx.creator.reloadPlugin(pid));
              } else if (act === 'remove') {
                output = JSON.stringify(this.ctx.creator.removePlugin(pid));
              } else {
                output = JSON.stringify({ ok: false, error: '不支持的插件操作' });
              }
            } else {
              const pillName = tc.name.startsWith('memory_')
                ? '翻阅过往细节'
                : tc.name === 'web_search' || tc.name === 'arxiv_search'
                  ? '联网速查'
                  : `处理中 (${tc.name})`;
              statusPills.push(pillName);
              this.emit('boss:pill', { label: pillName, runId, sessionId });
              // P1-7: Forward abort.signal to tool execution (and downstream sentinel.guard)
              output = await this.ctx.tools.executeTool(
                tc.name,
                args,
                { actor: 'boss', sessionId },
                { signal: abort.signal }
              );
            }

            workingMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: output,
            });
          }
        }

        // If Boss used all tool iterations without emitting a final text answer, force one clean tool-less synthesis!
        if (!finalReply && !abort.signal.aborted) {
          const closing = await this.ctx.llm.streamChat({
            role: 'boss',
            messages: [
              ...workingMessages,
              {
                role: 'user',
                content: '请基于上面已经查到的内容，直接用清晰自然的人话回答用户刚才的问题（不要再调用任何工具）。',
              },
            ],
            tools: [],
            thinkingLevel: opts?.thinkingLevel,
            signal: abort.signal,
            onToken: (delta) => {
              this.emit('boss:token', { delta, runId, sessionId });
            },
            onReasoning: (delta) => {
              this.emit('boss:reasoning', { delta, runId, sessionId });
            },
          });
          if (closing.reasoning) finalReasoning += (finalReasoning ? '\n' : '') + closing.reasoning;
          finalReply = closing.content.trim();
        }
      } catch (err) {
        if (abort.signal.aborted) {
          finalReply = finalReply || '（已按你的要求暂停）';
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          finalReply = `抱歉，刚才模型接口那边卡了一下（${msg.replace(/<[^>]+>/g, ' ').slice(0, 120)}），你稍后再发一次或者让我重新试一下就行。`;
        }
      } finally {
        if (this.activeBossAbort === abort) {
          this.activeBossAbort = null;
          this.activeBossSessionId = null;
        }
      }

      finalReply = this.sanitizeUserFacingReply(finalReply) || '好的，已经安排上了。';

      const assistantTurn = await this.ctx.sessions.appendTurn(sessionId, {
        role: 'assistant',
        content: finalReply,
        reasoning: finalReasoning || undefined,
        statusPills: Array.from(new Set(statusPills)),
        recalledMemories: recalledMemories.length > 0 ? recalledMemories : undefined,
        source,
      });

      this.emit('boss:done', { ...assistantTurn, runId, sessionId });
      this.ctx.memory.scheduleShadowLibrarian(500);

      result = { reply: finalReply, turn: assistantTurn, spawnedTaskIds };
    };

    const currentTurn = this.bossChatLock.then(run, run);
    this.bossChatLock = currentTurn.then(
      () => undefined,
      () => undefined
    );
    await currentTurn;

    // If any background task finished while Boss was busy, flush them cleanly after user turn settles
    if (this.pendingEvents.length > 0) {
      this.scheduleCallbackFlush(600);
    }

    return result;
  }

  /**
   * Queue a background task event into the serialized Boss mailbox (never interrupts live streaming!).
   */
  private enqueueTaskEvent(ev: PendingTaskEvent): void {
    if (this.disposed) return;
    // Coalesce older events of the same task if a newer terminal status arrives
    this.pendingEvents = this.pendingEvents.filter(
      (e) => !(e.taskId === ev.taskId && ev.kind !== 'approval_required')
    );
    this.pendingEvents.push(ev);
    const delay = ev.kind === 'approval_required' ? 250 : 1200;
    this.scheduleCallbackFlush(delay);
  }

  private scheduleCallbackFlush(delayMs: number): void {
    if (this.disposed) return;
    if (this.eventFlushTimer) clearTimeout(this.eventFlushTimer);
    this.eventFlushTimer = setTimeout(() => {
      this.eventFlushTimer = null;
      this.bossChatLock = this.bossChatLock.then(
        () => this.flushPendingEventsInLock(),
        () => this.flushPendingEventsInLock()
      );
    }, delayMs);
    this.eventFlushTimer.unref();
  }

  /**
   * Living-Voice Boss Callback Turn (serialized inside bossChatLock, tools=[] so it never spawns recursive tasks!).
   * P2-21: Correctly forwards userName / assistantName / personaStyle / permissionMode.
   */
  private async flushPendingEventsInLock(): Promise<void> {
    if (this.disposed || this.pendingEvents.length === 0) return;
    const batch = this.pendingEvents.splice(0, this.pendingEvents.length);

    const eventBrief = batch
      .map((ev) => {
        if (ev.kind === 'approval_required') {
          return `- 【需要主人拍板】任务「${ev.title}」准备执行敏感操作：${ev.approvalSummary}（右侧审批卡片已弹出，等主人点同意或驳回）`;
        }
        if (ev.kind === 'completed') {
          const arts =
            ev.artifactTitles.length > 0
              ? `\n  已存好可点开预览/下载的成品：${ev.artifactTitles.map((t) => `《${t}》`).join('、')}`
              : '';
          return `- 【已办妥】任务「${ev.title}」完成了。核心结果：\n${ev.summary.slice(0, 1800)}${arts}`;
        }
        return `- 【遇到卡点未完整达标】任务「${ev.title}」，卡点：${ev.reason || '未完成'}。当前掌握线索：\n${ev.summary.slice(0, 900)}`;
      })
      .join('\n\n');

    let spokenReply = '';
    const appCfg = this.ctx.llm.getConfig();
    const assistantLabel = appCfg.assistantName?.trim() || 'TimeHeron（时间鹤）';

    try {
      const built = await this.ctx.sssm.buildBossContext(
        this.getStatusBoardMarkdown(),
        buildBossPersonaPrompt(appCfg.permissionMode || 'balanced', {
          userName: appCfg.userName,
          assistantName: appCfg.assistantName,
          personaStyle: appCfg.personaStyle,
        }),
        batch.map((b) => b.title).join(' ')
      );
      const callbackMessages: ChatMessage[] = [
        ...built.messages,
        {
          role: 'user',
          content: `[内部同步——请不要复述方括号里的提示]\n后台刚传回以下进展，请你以「${assistantLabel}」自己的自然活人口吻直接向用户汇报（简短清晰、先讲重点结论；如果有成品文件，顺口提一句放右上角后台抽屉随时可点开看；如果要拍板，温和说明点开右侧抽屉同意就行；绝不出现任何任务编号、构件ID或内部术语）：\n\n${eventBrief}`,
        },
      ];

      const res = await this.ctx.llm.streamChat({
        role: 'boss',
        messages: callbackMessages,
        tools: [], // Explicitly disable tools during callback reporting to prevent recursive spawning!
        maxTokens: 1600,
      });
      spokenReply = this.sanitizeUserFacingReply(res.content);
    } catch {
      spokenReply = '';
    }

    // Graceful human fallback if Boss LLM transiently failed during callback
    if (!spokenReply) {
      spokenReply = batch
        .map((ev) => {
          if (ev.kind === 'approval_required') {
            return `「${ev.title}」这边准备执行「${ev.approvalSummary}」，需要你在右侧点一下确认才继续。`;
          }
          if (ev.kind === 'completed') {
            const artText =
              ev.artifactTitles.length > 0
                ? `\n\n完整成品（${ev.artifactTitles.map((t) => `《${t}》`).join('、')}）已经放到右侧了，你随时点开看。`
                : '';
            return `「${ev.title}」办妥了：\n\n${ev.summary.slice(0, 1200)}${artText}`;
          }
          return `「${ev.title}」这边遇到点卡点（${ev.reason || '未能完整收口'}），目前掌握的情况是：\n${ev.summary.slice(0, 700)}`;
        })
        .join('\n\n');
    }

    const turn = await this.ctx.sessions.appendTurn('boss', {
      role: 'assistant',
      content: spokenReply,
      source: 'worker_callback',
    });
    this.emit('boss:turn', { ...turn, sessionId: 'boss' });
    this.ctx.memory.scheduleShadowLibrarian(800);
  }

  /**
   * UX-2: One-click retry for failed/cancelled/completed tasks using original goal & title.
   */
  async retryTask(taskId: string): Promise<TaskRecord | null> {
    const orig = this.getTask(taskId);
    if (!orig) return null;

    const extMatch = orig.goal.match(/^\[外部 Agent:\s*([^\]]+)\]\s*([\s\S]*)$/);
    if (extMatch) {
      const agentId = extMatch[1].trim();
      const prompt = extMatch[2].trim() || orig.goal;
      return this.spawnExternalAgentTask({
        agentId,
        title: orig.title,
        prompt,
        source: orig.source || 'web',
      });
    }

    return this.spawnTask({
      title: orig.title,
      goal: orig.goal,
      maxSteps: orig.maxSteps || 8,
      source: orig.source || 'web',
    });
  }

  spawnExternalAgentTask(input: {
    agentId: string;
    title: string;
    prompt: string;
    cwd?: string;
    source?: 'web' | 'remote' | 'idea';
  }): TaskRecord {
    const task: TaskRecord = {
      id: shortId('task'),
      title: input.title,
      goal: `[外部 Agent: ${input.agentId}] ${input.prompt}`,
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentStep: 1,
      maxSteps: 1,
      currentAction: `正在通过 ACP 唤起 ${input.agentId}…`,
      activeContextTokens: 0,
      peakContextTokens: 0,
      compactionCount: 0,
      tokensSavedEstimate: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      handoverHistory: [],
      artifacts: [],
      source: input.source || 'web',
    };
    // P1-15: Append via push() to match spawnTask() ordering (listTasks() reverses to newest-first)
    this.tasks.push(task);
    this.saveTasks();
    this.emit('task:created', task);

    const abort = new AbortController();
    this.taskAborts.set(task.id, abort);

    void this.ctx.externalAgents
      .runAgent({
        agentId: input.agentId,
        prompt: input.prompt,
        cwd: input.cwd,
        taskId: task.id,
        taskTitle: task.title,
        signal: abort.signal,
        onProgress: (actionText) => {
          if (this.disposed) return;
          task.currentAction = actionText;
          task.updatedAt = new Date().toISOString();
          this.emit('task:updated', task);
        },
      })
      .then((res) => {
        this.taskAborts.delete(task.id);
        if (this.disposed) return;
        task.updatedAt = new Date().toISOString();
        task.completedAt = new Date().toISOString();
        if (res.ok) {
          task.status = 'completed';
          task.currentAction = `${res.agentName} 执行完成 (${(res.elapsedMs / 1000).toFixed(1)}s)`;
          task.summary = res.output;
          this.saveTasks();
          this.emit('task:updated', task);
          this.enqueueTaskEvent({
            id: shortId('cb'),
            taskId: task.id,
            title: task.title,
            kind: 'completed',
            summary: `[由本机 ${res.agentName} (${res.protocol.toUpperCase()}) 完成]\n${res.output.slice(0, 1800)}`,
            artifactTitles: [],
            createdAt: new Date().toISOString(),
          });
          if (task.source === 'remote') {
            void this.ctx.get('bridges')?.pushTaskCompletion?.(task).catch(() => undefined);
          }
        } else {
          task.status = abort.signal.aborted ? 'cancelled' : 'failed';
          task.error = res.error;
          task.currentAction = abort.signal.aborted ? '已取消' : `执行失败：${res.error?.slice(0, 80) || ''}`;
          task.summary = res.output || res.error || '';
          this.saveTasks();
          this.emit('task:updated', task);
          if (!abort.signal.aborted) {
            this.enqueueTaskEvent({
              id: shortId('cb'),
              taskId: task.id,
              title: task.title,
              kind: 'failed',
              summary: res.output || '',
              reason: res.error,
              artifactTitles: [],
              createdAt: new Date().toISOString(),
            });
            if (task.source === 'remote') {
              void this.ctx.get('bridges')?.pushTaskCompletion?.(task).catch(() => undefined);
            }
          }
        }
      })
      .catch((err) => {
        // P1-15: Prevent unhandled rejections from leaving external ACP tasks permanently stuck in 'running'
        this.taskAborts.delete(task.id);
        if (this.disposed) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        const cancelled = abort.signal.aborted;
        task.status = cancelled ? 'cancelled' : 'failed';
        task.error = errMsg;
        task.summary = task.summary || errMsg;
        task.currentAction = cancelled ? '已取消' : `⚠️ 外部 Agent 异常：${errMsg.slice(0, 80)}`;
        task.updatedAt = new Date().toISOString();
        task.completedAt = new Date().toISOString();
        this.saveTasks();
        this.emit('task:updated', task);
        if (!cancelled) {
          this.enqueueTaskEvent({
            id: shortId('cb'),
            taskId: task.id,
            title: task.title,
            kind: 'failed',
            summary: errMsg,
            reason: errMsg,
            artifactTitles: [],
            createdAt: new Date().toISOString(),
          });
          if (task.source === 'remote') {
            void this.ctx.get('bridges')?.pushTaskCompletion?.(task).catch(() => undefined);
          }
        }
      });

    return task;
  }

  spawnTask(input: {
    title: string;
    goal: string;
    maxSteps?: number;
    source?: 'web' | 'remote' | 'idea';
  }): TaskRecord {
    const task: TaskRecord = {
      id: shortId('task'),
      title: input.title,
      goal: input.goal,
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentStep: 0,
      maxSteps: Math.min(20, Math.max(4, input.maxSteps ?? 8)),
      currentAction: '正在启动隔离执行引擎…',
      activeContextTokens: 0,
      peakContextTokens: 0,
      compactionCount: 0,
      tokensSavedEstimate: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      handoverHistory: [],
      artifacts: [],
      source: input.source || 'web',
    };

    this.tasks.push(task);
    this.saveTasks();
    this.emit('task:created', task);

    const ac = new AbortController();
    this.taskAborts.set(task.id, ac);

    // P1-15: Belt-and-suspenders .catch() so background worker rejections can never go unhandled
    void this.executeWorkerBackground(task, ac.signal).catch((err) => {
      this.taskAborts.delete(task.id);
      if (this.disposed) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      task.status = ac.signal.aborted ? 'cancelled' : 'failed';
      task.error = errMsg;
      task.currentAction = ac.signal.aborted ? '已取消' : `⚠️ 执行异常：${errMsg.slice(0, 80)}`;
      task.updatedAt = new Date().toISOString();
      this.saveTasks();
      this.emit('task:updated', task);
    });
    return task;
  }

  /**
   * Append a proactive assistant turn directly into the Boss timeline (e.g. scheduled reminders).
   */
  async postProactiveAssistantMessage(
    content: string,
    statusPills?: string[],
    sessionId = 'boss'
  ): Promise<SessionTurn> {
    const sid = (sessionId || 'boss').trim() || 'boss';
    const turn = await this.ctx.sessions.appendTurn(sid, {
      role: 'assistant',
      content,
      statusPills,
      source: 'idea',
    });
    this.emit('boss:turn', { ...turn, sessionId: sid });
    return turn;
  }

  /**
   * Live Steering: inject mid-flight correction/supplement into a running Worker task without cancelling!
   */
  steerTask(idOrTitle: string, instruction: string): { ok: boolean; task?: TaskRecord; error?: string } {
    const clean = instruction.trim();
    if (!clean) return { ok: false, error: '纠偏指示不能为空' };
    const activeStatuses = new Set(['running', 'waiting_approval', 'queued']);
    let target = idOrTitle.trim() ? this.findTaskByIdOrTitle(idOrTitle) : undefined;
    if (!target || !activeStatuses.has(target.status)) {
      target = [...this.tasks].reverse().find((t) => activeStatuses.has(t.status));
    }
    if (!target) {
      return { ok: false, error: '当前没有正在运行的后台任务可接收中途纠偏' };
    }
    const queue = this.taskSteerQueues.get(target.id) || [];
    queue.push(clean);
    this.taskSteerQueues.set(target.id, queue);

    const log = target.steeringLog ? [...target.steeringLog] : [];
    log.push({ text: clean, timestamp: new Date().toISOString(), delivered: false });
    target.steeringLog = log;
    target.currentAction = `收到补充指示，将在下一步生效：${clean.slice(0, 42)}`;
    target.updatedAt = new Date().toISOString();
    this.saveTasks();
    this.emit('task:updated', target);
    return { ok: true, task: target };
  }

  private async executeWorkerBackground(task: TaskRecord, signal: AbortSignal): Promise<void> {
    const update = (patch: Partial<TaskRecord>) => {
      if (this.disposed) return;
      Object.assign(task, patch, { updatedAt: new Date().toISOString() });
      task.artifacts = this.ctx.tools.listArtifacts(task.id);
      this.saveTasks();
      this.emit('task:updated', task);
    };

    try {
      const outcome = await this.ctx.sssm.runWorkerTask(task, {
        signal,
        onUpdate: update,
        consumeSteerMessages: () => {
          const queued = this.taskSteerQueues.get(task.id);
          if (!queued || queued.length === 0) return [];
          const drained = queued.splice(0, queued.length);
          if (task.steeringLog) {
            task.steeringLog = task.steeringLog.map((entry) => ({ ...entry, delivered: true }));
            this.saveTasks();
            this.emit('task:updated', task);
          }
          return drained;
        },
        onApprovalRequested: (req) => {
          this.enqueueTaskEvent({
            id: shortId('evt'),
            taskId: task.id,
            title: task.title,
            kind: 'approval_required',
            summary: '',
            artifactTitles: [],
            approvalSummary: req.actionSummary,
            createdAt: new Date().toISOString(),
          });
        },
      });

      const finalArtifacts = this.ctx.tools.listArtifacts(task.id);

      if (outcome.verified) {
        update({
          status: 'completed',
          completedAt: new Date().toISOString(),
          summary: outcome.summary,
          latestHandover: outcome.handover,
          artifacts: finalArtifacts,
          currentAction: '已通过验收并交付',
        });

        this.ctx.memory.recordTaskOutcomeToMemory(
          task.id,
          task.title,
          outcome.summary,
          finalArtifacts.map((a) => a.relativePath)
        );

        this.enqueueTaskEvent({
          id: shortId('evt'),
          taskId: task.id,
          title: task.title,
          kind: 'completed',
          summary: outcome.summary,
          artifactTitles: finalArtifacts.map((a) => a.title),
          createdAt: new Date().toISOString(),
        });
      } else if (signal.aborted) {
        update({
          status: 'cancelled',
          error: outcome.reason,
          summary: outcome.summary,
          latestHandover: outcome.handover,
          artifacts: finalArtifacts,
          currentAction: '已取消',
        });
      } else {
        update({
          status: 'failed',
          error: outcome.reason,
          summary: outcome.summary,
          latestHandover: outcome.handover,
          artifacts: finalArtifacts,
          currentAction: `⚠️ 未达标：${outcome.reason.slice(0, 60)}`,
        });

        this.enqueueTaskEvent({
          id: shortId('evt'),
          taskId: task.id,
          title: task.title,
          kind: 'failed',
          summary: outcome.summary,
          artifactTitles: finalArtifacts.map((a) => a.title),
          reason: outcome.reason,
          createdAt: new Date().toISOString(),
        });
      }

      // FEAT-1: Only push task completion to remote channels for remote-initiated tasks (never spray local PC chat files!)
      if (!signal.aborted && task.source === 'remote') {
        const bridgesSvc = this.ctx.get('bridges');
        if (bridgesSvc?.pushTaskCompletion) {
          void bridgesSvc.pushTaskCompletion(task).catch(() => undefined);
        } else if (task.source === 'remote') {
          void this.ctx.tools
            .sendRemoteNotification(
              'all',
              `[TimeHeron 助理${outcome.verified ? '完成' : '未完成'}通知] ${task.title}\n${outcome.summary.slice(0, 1200)}`
            )
            .catch(() => undefined);
        }
      }
    } catch (err) {
      if (this.disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      const cancelled = signal.aborted;
      update({
        status: cancelled ? 'cancelled' : 'failed',
        error: msg,
        currentAction: cancelled ? '已取消' : `⚠️ 执行受阻：${msg.slice(0, 80)}`,
      });
      if (!cancelled) {
        this.enqueueTaskEvent({
          id: shortId('evt'),
          taskId: task.id,
          title: task.title,
          kind: 'failed',
          summary: msg,
          artifactTitles: [],
          reason: msg,
          createdAt: new Date().toISOString(),
        });
        if (task.source === 'remote') {
          void this.ctx.get('bridges')?.pushTaskCompletion?.(task).catch(() => undefined);
        }
      }
    } finally {
      this.taskAborts.delete(task.id);
    }
  }

  cancelAllTasks(): void {
    this.disposed = true;
    if (this.eventFlushTimer) {
      clearTimeout(this.eventFlushTimer);
      this.eventFlushTimer = null;
    }
    this.pendingEvents = [];
    this.abortBossStream();
    for (const [taskId, ac] of this.taskAborts.entries()) {
      this.ctx.sentinel.cancelPendingForTask(taskId, '服务停止，任务已取消');
      ac.abort();
    }
    this.taskAborts.clear();
  }

  cancelTask(taskId: string): boolean {
    const task = this.getTask(taskId);
    if (!task) return false;
    this.ctx.sentinel.cancelPendingForTask(taskId, '主人已手动取消所属任务');
    const ac = this.taskAborts.get(taskId);
    if (ac) {
      ac.abort();
      return true;
    }
    if (task.status === 'running' || task.status === 'waiting_approval') {
      task.status = 'cancelled';
      task.currentAction = '已取消';
      task.updatedAt = new Date().toISOString();
      this.saveTasks();
      this.emit('task:updated', task);
      return true;
    }
    return false;
  }
}
