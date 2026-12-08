import fs from 'node:fs';
import { Context, Service } from '@deepseek-ai/cordis';
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from '@mariozechner/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context as PiContext,
  type Message as PiMessage,
  type Model,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from '@mariozechner/pi-ai';
import type { ApprovalRequest, ChatImageInput, ChatMessage, HandoverBrief, ImageAttachment, TaskRecord } from '../types.js';
import { estimateMessagesTokens, estimateTokens, extractJson, shortId, todayDateStr } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    sssm: SssmLoopService;
  }
}

export interface BossContextBuildResult {
  messages: ChatMessage[];
  activeTokens: number;
  compacted: boolean;
  recalledMemories: string[];
}

export interface WorkerLoopHooks {
  onUpdate: (patch: Partial<TaskRecord>) => void;
  onApprovalRequested: (req: ApprovalRequest) => void;
  consumeSteerMessages?: () => string[];
  signal: AbortSignal;
}

export interface WorkerRunOutcome {
  verified: boolean;
  reason: string;
  summary: string;
  handover?: HandoverBrief;
}

function buildWorkerSystemPrompt(sandboxDir: string): string {
  return `你是「TimeHeron（时间鹤）」私人助理团队的专职执行引擎（运行在独立隔离沙盒 \`${sandboxDir}\` 中）。
今天是 ${todayDateStr()}（检索近期动态、新闻、论文时请以此真实日期为基准）。

## 核心工作准则（一切以交付真正达标的结果为准）
1. **结果导向与高效收敛**：动脑看清最终要交出什么成品（真实事实、精准答案、还是 Markdown/CSV/HTML 报告构件），常规调研尽量在 **3～6 步内**拿到权威一手资料并立刻整理交付，不要无限深挖次要细节或重复调用同一工具。
2. **善用最快最准的一手工具**：
   - **查最新学术论文**（如英伟达 NVIDIA / 阿里 Qwen / DeepSeek / Meta 等研究论文）：**首选 \`arxiv_search\`**（查特定系列/机构的官方论文优先用标题检索如 \`query: "ti:Qwen"\` 或 \`query: "ti:NVIDIA"\` 避免混入大量第三方测评论文；也可加 \`sortBy: "submittedDate"\`），1 秒即可拿到真实作者、发布日期、arXiv 原文链接与完整摘要！若需官方博客补充再用 \`web_search\` 或 \`browser_browse\`。
   - 查全网新闻与中文/英文资料用 \`web_search\`；需要算数据、处理文件、生成图表或脚本时用沙盒 \`bash\`（支持 python3 / node / shell）。
3. **智能读大文件（按大小与信噪比选最优策略）**：
   - 遇到大于 20KB 的大文件（PDF / 合同 / 长篇小说 / 财报 / 超大日志），**首选 \`doc_inspect\` 毫秒摸底目录与估算 token 数**；
   - **低信噪比查特定信息**：用 \`doc_search_linked\` 毫秒狙击并自动带出术语定义、相邻段和跨章交叉引用条款；
   - **必须通读全篇、找上下半部因果/伏笔/矛盾**：直接调用 \`doc_deep_read\`（系统会根据当前模型上限自动在“大窗口弹性直读”和“带前情账本滚动精读+双向回翻原文”间选最优路线，不消耗你的步数配额！）。
   - 普通中小文件或代码函数直接 \`fs_read\` 一次读完，后台会自动完成软压缩卸货。
4. **必须交付正式构件**：只要任务要求“整理报告 / 对比表 / 文档 / 网页”，务必调用 \`artifact_create\` 保存正式交付物，且严禁重复创建同名构件。报告请写得**凝练有干货（1,500～3,000 字左右，结构清晰、带真实数据与原链接即可，切忌注水冗长拖慢生成速度）**；既可直接传入 \`content\`，也可先用 \`bash\` 用**相对路径**写入当前沙盒目录（如 \`cat << 'EOF' > report.md\`，**严禁写到 \`/tmp/\`**）再调用 \`artifact_create({ title, kind, filename, sourceFile: 'report.md' })\` 提交。
5. **沙盒外本地写入规范**：如任务明确要求创建、修改或写入沙盒之外的本地文件（如桌面、文档目录或 \`/tmp\`），**必须调用 \`fs_write_user\`**（触发哨兵黄灯弹窗请主人点同意），严禁用 \`bash\` 绕过写沙盒外文件。
6. **诚实汇报**：如果确有外部网站封锁或信息缺失导致无法完成，如实说明卡点与已查到的线索，绝不编造链接、标题或假结果。
7. **禁止输出内部格式**：最终直接输出给用户看的清晰中文结果摘要，不要输出《任务交接单》格式。`;
}

function extractPiText(content: string | Array<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');
}

function piMessagesToChatMessages(systemPrompt: string, messages: PiMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt });
  }
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: extractPiText(m.content as any) });
    } else if (m.role === 'assistant') {
      const text = m.content
        .filter((b): b is TextContent => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      const toolCalls = m.content
        .filter((b): b is ToolCall => b.type === 'toolCall')
        .map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments || {}),
        }));
      out.push({
        role: 'assistant',
        content: text,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (m.role === 'toolResult') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        name: m.toolName,
        content: extractPiText(m.content as any),
      });
    }
  }
  return out;
}

function estimatePiMessagesTokens(messages: AgentMessage[]): number {
  let total = 0;
  for (const m of messages as PiMessage[]) {
    if (m.role === 'user') {
      total += 6 + estimateTokens(extractPiText(m.content as any));
    } else if (m.role === 'assistant') {
      const txt = m.content
        .map((b) => (b.type === 'text' ? b.text : b.type === 'toolCall' ? JSON.stringify(b.arguments) : ''))
        .join('');
      total += 8 + estimateTokens(txt);
    } else if (m.role === 'toolResult') {
      total += 6 + estimateTokens(extractPiText(m.content as any));
    }
  }
  return total;
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export class SssmLoopService extends Service {
  static inject = ['llm', 'memory', 'sessions', 'tools'];

  constructor(ctx: Context) {
    super(ctx, 'sssm');
  }

  /**
   * Build Boss context with:
   * 1. Living user sketch + compact entity directory (<= 700 tokens)
   * 2. Ephemeral per-turn associative auto-recall (zero LLM latency, never bloats history!)
   * 3. Persistent SQLite EoCC compaction checkpoint (never advances cursor on failure!)
   */
  async buildBossContext(
    employeeStatusBoardMarkdown: string,
    bossSystemPrompt: string,
    currentUserMessage?: string
  ): Promise<BossContextBuildResult> {
    const cfg = this.ctx.llm.getConfig();
    const cp = this.ctx.memory.getCheckpoint('boss');
    let compactedSeq = cp.compactedSeq;
    const living = this.ctx.memory.getLivingUserContext();
    const recap = this.ctx.memory.readRecap();
    const allBossTurns = this.ctx.sessions.readAll('boss');

    const uncompacted = allBossTurns.filter((t) => t.seq > compactedSeq);
    const recentTailForRecall = uncompacted
      .slice(-4)
      .filter((t) => t.role === 'user')
      .map((t) => t.content)
      .join(' ');
    const recallQuery = (currentUserMessage || uncompacted[uncompacted.length - 1]?.content || '').trim();
    const recallBudget = Math.min(1400, Math.max(400, Math.floor(cfg.budgets.bossEoCCMaxTokens * 0.14)));
    const recalled = recallQuery
      ? this.ctx.memory.autoRecallForTurn(recallQuery, recentTailForRecall, recallBudget)
      : { markdown: '', matchedFacts: [], matchedRawRefs: [], tokensUsed: 0, elapsedMs: 0 };

    const stableSystem = `${bossSystemPrompt}

---
## 你对他的了解
${living.sketch}
${living.entityDirectory ? `\n### 你平时记在心里的线索轮廓\n${living.entityDirectory}` : ''}`;

    const buildDynamicMsg = (recapText: string) => {
      const parts: string[] = [];
      if (employeeStatusBoardMarkdown) {
        parts.push(`## 当前手头在办的事\n${employeeStatusBoardMarkdown}`);
      }
      if (recalled.markdown) {
        parts.push(
          `## 此刻脑海自然浮现的相关记忆（直接自然用出来，绝对不要说“我查了记忆库/检索到”）\n${recalled.markdown}`
        );
      }
      if (recapText && !recapText.includes('暂无已压缩的早期对话阶段')) {
        parts.push(`## 更早对话的简短记忆脉络（如需逐字核对可按门牌号调档）\n${recapText.slice(0, 1800)}`);
      }
      return parts.join('\n\n---\n\n') || '（当前没有正在跑的后台事务）';
    };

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

    const toChatMsgs = (turns: typeof uncompacted): ChatMessage[] => {
      const filtered = turns.filter(
        (t) => t.role === 'user' || t.role === 'assistant' || t.role === 'system_notice'
      );
      // Hydrate raw vision bytes only for the 2 most recent turns that carry images (keeps context lean!)
      const imageTurnSeqs = new Set(
        filtered
          .filter((t) => t.images && t.images.length > 0)
          .slice(-2)
          .map((t) => t.seq)
      );
      return filtered.map((t) => {
        const baseText = t.role === 'system_notice' ? `[后台系统同步] ${t.content}` : t.content;
        const hasImgs = t.images && t.images.length > 0;
        const imgNote =
          hasImgs && !baseText.includes('本地路径：')
            ? `\n[附带 ${t.images!.length} 张图片：${t.images!.map((i) => `${i.name}${i.filePath ? `（本地路径：${i.filePath}）` : ''}`).join('、')}]`
            : '';
        const hydrated = hasImgs && imageTurnSeqs.has(t.seq) ? hydrateTurnImages(t.images) : undefined;
        return {
          role: (t.role === 'system_notice' ? 'user' : t.role) as ChatMessage['role'],
          content: `${baseText}${imgNote}`.trim(),
          ...(hydrated ? { images: hydrated } : {}),
        };
      });
    };

    let assembled: ChatMessage[] = [
      { role: 'system', content: stableSystem },
      { role: 'system', content: buildDynamicMsg(recap) },
      ...toChatMsgs(uncompacted),
    ];

    let activeTokens = estimateMessagesTokens(assembled);
    let compacted = false;
    // Trigger EoCC soft compaction at 62% of boss hard limit so working memory stays light & never crowds out tools
    const softCompactTrigger = Math.max(3000, Math.floor(cfg.budgets.bossEoCCMaxTokens * 0.62));

    if (activeTokens > softCompactTrigger && uncompacted.length > cfg.budgets.bossKeepRecentTurns) {
      const splitIdx = uncompacted.length - cfg.budgets.bossKeepRecentTurns;
      const toArchive = uncompacted.slice(0, splitIdx);
      const lastArchived = toArchive[toArchive.length - 1];

      const snippetText = toArchive
        .map((t) => `[boss#${t.turnId}] ${t.role}: ${t.content.slice(0, 600)}`)
        .join('\n');

      const recapPrompt = `你是大总管的记忆归档助手（EoCC 压缩器）。请将下面这段较早的对话压缩成一段保留情绪、决策背景和门牌号的「情节回忆录」，并与现有回忆录合并（总长度控制在 900 字以内）。
规则：每条重要决定或经历末尾必须保留 \`[ref: boss#turn_XXXX]\` 坐标，以便未来需要时一秒调回原话。

## 现有回忆录
${recap.slice(0, 1200)}

## 待归档对话
${snippetText.slice(-9000)}`;

      try {
        const res = await this.ctx.llm.streamChat({
          role: 'librarian',
          messages: [{ role: 'user', content: recapPrompt }],
          temperature: 0.1,
          maxTokens: 1800,
        });
        if (res.content.trim().length >= 40) {
          const nextRecap = `# 近期情节回忆录 (Boss EoCC Recap)\n\n${res.content.trim()}\n`;
          this.ctx.memory.saveBossCompactionCheckpoint(lastArchived.seq, nextRecap);
          compactedSeq = lastArchived.seq;
          const saved = Math.max(0, estimateTokens(snippetText) - estimateTokens(res.content));
          this.ctx.llm.recordCompactionSavings(saved);
          compacted = true;
        }
      } catch (err) {
        // CRITICAL: Never advance compactedSeq on failure — BudgetGate protects the hard ceiling while preserving retry!
        console.warn('[Boss EoCC] compaction failed, preserving cursor:', err instanceof Error ? err.message : err);
      }

      if (compacted) {
        await this.ctx.memory.flushLibrarian();
        const keptTurns = allBossTurns.filter((t) => t.seq > compactedSeq);
        assembled = [
          { role: 'system', content: stableSystem },
          { role: 'system', content: buildDynamicMsg(this.ctx.memory.readRecap()) },
          ...toChatMsgs(keptTurns),
        ];
        activeTokens = estimateMessagesTokens(assembled);
      }
    }

    const recalledMemories = Array.from(
      new Set(recalled.matchedFacts.map((f) => f.subject).filter(Boolean))
    ).slice(0, 4);

    return { messages: assembled, activeTokens, compacted, recalledMemories };
  }

  /**
   * Bridge Pi's StreamFn directly to our ctx.llm streaming provider router.
   */
  private createPiStreamFn(
    task: TaskRecord,
    onUpdate: (patch: Partial<TaskRecord>) => void,
    externalAbort: AbortSignal
  ): StreamFn {
    return (model, context: PiContext, options) => {
      const stream = createAssistantMessageEventStream();

      void (async () => {
        const now = Date.now();
        const partial: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyUsage(),
          stopReason: 'stop',
          timestamp: now,
        };

        stream.push({ type: 'start', partial });

        try {
          const messages = piMessagesToChatMessages(context.systemPrompt || '', context.messages);
          const tools = (context.tools || []).map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters as Record<string, unknown>,
            },
          }));

          const combinedSignal = options?.signal
            ? AbortSignal.any([options.signal, externalAbort])
            : externalAbort;

          let textIndex = -1;
          let thinkingIndex = -1;

          const res = await this.ctx.llm.streamChat({
            role: 'worker',
            messages,
            tools,
            signal: combinedSignal,
            onReasoning: (delta) => {
              if (thinkingIndex === -1) {
                thinkingIndex = partial.content.length;
                partial.content.push({ type: 'thinking', thinking: '' });
                stream.push({ type: 'thinking_start', contentIndex: thinkingIndex, partial });
              }
              const blk = partial.content[thinkingIndex] as ThinkingContent;
              blk.thinking += delta;
              stream.push({ type: 'thinking_delta', contentIndex: thinkingIndex, delta, partial });
            },
            onToken: (delta) => {
              if (textIndex === -1) {
                textIndex = partial.content.length;
                partial.content.push({ type: 'text', text: '' });
                stream.push({ type: 'text_start', contentIndex: textIndex, partial });
              }
              const blk = partial.content[textIndex] as TextContent;
              blk.text += delta;
              stream.push({ type: 'text_delta', contentIndex: textIndex, delta, partial });
            },
          });

          if (thinkingIndex !== -1) {
            const blk = partial.content[thinkingIndex] as ThinkingContent;
            stream.push({ type: 'thinking_end', contentIndex: thinkingIndex, content: blk.thinking, partial });
          }
          if (textIndex !== -1) {
            const blk = partial.content[textIndex] as TextContent;
            // Ensure proxy-stripped final text
            blk.text = res.content;
            stream.push({ type: 'text_end', contentIndex: textIndex, content: res.content, partial });
          } else if (res.content) {
            textIndex = partial.content.length;
            partial.content.push({ type: 'text', text: res.content });
          }

          for (const tc of res.toolCalls) {
            let parsedArgs: Record<string, any> = {};
            try {
              parsedArgs = JSON.parse(tc.arguments || '{}') as Record<string, any>;
            } catch {
              parsedArgs = {
                __parseError: `工具 ${tc.name} 的参数 JSON 因输出过长被截断或格式不合法，请缩短单次传入内容；若是保存报告，请先用 bash 将报告写入沙盒文件，再调用 artifact_create({ title, kind, filename, sourceFile }) 提交。`,
              };
            }
            const tcBlock: ToolCall = {
              type: 'toolCall',
              id: tc.id,
              name: tc.name,
              arguments: parsedArgs,
            };
            const idx = partial.content.length;
            partial.content.push(tcBlock);
            stream.push({ type: 'toolcall_start', contentIndex: idx, partial });
            stream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: tcBlock, partial });
          }

          partial.usage = {
            input: res.usage.promptTokens,
            output: res.usage.completionTokens,
            cacheRead: res.usage.cachedTokens,
            cacheWrite: 0,
            totalTokens: res.usage.promptTokens + res.usage.completionTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
          partial.stopReason = res.toolCalls.length > 0 ? 'toolUse' : 'stop';

          onUpdate({
            totalPromptTokens: (task.totalPromptTokens += res.usage.promptTokens),
            totalCompletionTokens: (task.totalCompletionTokens += res.usage.completionTokens),
          });

          stream.push({
            type: 'done',
            reason: res.toolCalls.length > 0 ? 'toolUse' : 'stop',
            message: partial,
          });
        } catch (err) {
          const aborted = externalAbort.aborted || Boolean(options?.signal?.aborted);
          partial.stopReason = aborted ? 'aborted' : 'error';
          partial.errorMessage = err instanceof Error ? err.message : String(err);
          stream.push({
            type: 'error',
            reason: aborted ? 'aborted' : 'error',
            error: partial,
          });
        } finally {
          stream.end();
        }
      })();

      return stream;
    };
  }

  /**
   * Worker Execution Engine powered by real @mariozechner/pi-agent-core `Agent`
   * + Elastic Soft Compaction (allow burst up to hardCeilingTokens to read & understand full functions/docs,
   *   then soft-compact AFTER digestion) + Goal Delivery Verification Gate.
   */
  async runWorkerTask(task: TaskRecord, hooks: WorkerLoopHooks): Promise<WorkerRunOutcome> {
    const cfg = this.ctx.llm.getConfig();
    const softThreshold = cfg.budgets.workerMaxTokens;
    const hardCeiling = cfg.budgets.hardCeilingTokens || 200000;
    const route = this.ctx.llm.getRoleRouteInfo('worker');

    const sandboxDir = this.ctx.tools.getTaskSandboxDir(task.id);
    const rootSnippet = this.ctx.memory.readRoot().slice(0, 1800);
    const prefsSnippet = this.ctx.memory.readVolume('preferences').slice(0, 1500);
    const systemPrompt = `${buildWorkerSystemPrompt(sandboxDir)}\n\n## 个人背景与偏好参考\n${rootSnippet}\n${prefsSnippet}`;

    const piTools: AgentTool<any>[] = this.ctx.tools.buildPiWorkerTools(
      task.id,
      task.title,
      (req) => {
        hooks.onUpdate({ status: 'waiting_approval', currentAction: `等待确认：${req.actionSummary}` });
        hooks.onApprovalRequested(req);
      }
    );

    const piModel: Model<any> = {
      id: route.model,
      name: route.model,
      api: 'openai-completions',
      provider: route.provider.id,
      baseUrl: route.provider.baseUrl,
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: hardCeiling,
      maxTokens: route.maxTokens,
    };

    let currentStep = task.currentStep;
    let effectiveMaxSteps = task.maxSteps;
    let peakTokens = task.peakContextTokens || 0;
    let compactionCount = task.compactionCount || 0;
    let tokensSaved = task.tokensSavedEstimate || 0;
    let currentHandover = task.latestHandover;
    let awaitingDigestion = false;
    let lastBurstToolId = '';

    // Scale wall-clock budget with maxSteps so normal research stays snappy (3m) while multi-file coding runs have room (7m)
    const taskStartedAt = Date.now();
    const MAX_SEARCH_CALLS = 4;
    const MAX_FETCH_CALLS = 4;
    const MAX_WALL_MS = effectiveMaxSteps >= 12 ? 420_000 : 180_000;
    let searchCallsUsed = 0;
    let fetchCallsUsed = 0;
    const seenSearchKeys = new Set<string>();
    const seenFetchUrls = new Set<string>();

    const hardTrimIfNearCeiling = (msgs: AgentMessage[]): AgentMessage[] => {
      const est = estimatePiMessagesTokens(msgs);
      if (est <= Math.floor(hardCeiling * 0.85)) return msgs;
      const trimmed = [...msgs];
      // Trim oldest toolResults first, then even latest oversized toolResult if it physically exceeds hardCeiling!
      for (let pass = 0; pass < 2 && estimatePiMessagesTokens(trimmed) > Math.floor(hardCeiling * 0.82); pass++) {
        const limit = pass === 0 ? trimmed.length - 1 : trimmed.length;
        for (let i = 0; i < limit; i++) {
          const msg = trimmed[i] as PiMessage;
          if (msg.role === 'toolResult') {
            const raw = extractPiText(msg.content as any);
            if (raw.length > 4000) {
              const detailFile = this.ctx.memory.writeDetail(
                `${task.id}_step${currentStep}_${shortId('hard')}.txt`,
                raw
              );
              const keep = pass === 0 ? 1800 : Math.max(3000, Math.floor(raw.length * 0.45));
              trimmed[i] = {
                ...msg,
                content: [
                  {
                    type: 'text',
                    text: `${raw.slice(0, keep)}\n...[内容触及模型硬窗口上限，完整无损原文已存档至 file:${detailFile}，可用 fs_read 分段查阅]`,
                  },
                ],
              };
            }
          }
          if (estimatePiMessagesTokens(trimmed) <= Math.floor(hardCeiling * 0.8)) break;
        }
      }
      return trimmed;
    };

    const agent = new Agent({
      initialState: {
        systemPrompt,
        model: piModel,
        thinkingLevel: 'off',
        tools: piTools,
        messages: [],
      },
      streamFn: this.createPiStreamFn(task, hooks.onUpdate, hooks.signal),
      /**
       * True In-Place Elastic Soft Compaction inside Pi's pre-LLM hook (`transformContext`):
       * - Pi awaits `transformContext(currentContext.messages)` before EVERY LLM turn.
       * - Mutating `messages` in-place via `.splice(...)` genuinely compacts the live loop transcript.
       * - Step A (Elastic Burst): when a fresh oversized toolResult just arrived and hasn't been read by LLM yet,
       *   allow it through untouched up to hardCeiling so the model understands full functions/docs without truncation.
       * - Step B (Post-Digestion Unload): on the NEXT turn after the model has digested it (or when history > softThreshold),
       *   compact earlier turns into a Handover Brief, archive L2 details, and keep only the latest assistant+tool pair intact.
       */
      transformContext: async (messages) => {
        // Live Steering: inject any mid-flight user corrections before the next LLM step!
        const steers = hooks.consumeSteerMessages?.() || [];
        if (steers.length > 0) {
          const steerBlock = `[用户中途补充/纠偏指示 — 请立即优先遵循并调整接下来的步骤方向]\n${steers.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}`;
          messages.push({
            role: 'user',
            content: [{ type: 'text', text: steerBlock }],
            timestamp: Date.now(),
          } as PiMessage);
          void this.ctx.sessions.appendTurn(task.id, {
            role: 'user',
            content: `[中途纠偏] ${steers.join(' / ')}`,
          });
          hooks.onUpdate({ currentAction: `已收到中途纠偏：${steers[steers.length - 1].slice(0, 40)}` });
        }

        const est = estimatePiMessagesTokens(messages);
        peakTokens = Math.max(peakTokens, est);
        hooks.onUpdate({ activeContextTokens: est, peakContextTokens: peakTokens });

        // Inspect trailing unread toolResults after the last assistant message
        const piMsgs = messages as PiMessage[];
        let lastAssistantIdx = -1;
        for (let i = piMsgs.length - 1; i >= 0; i--) {
          if (piMsgs[i].role === 'assistant') {
            lastAssistantIdx = i;
            break;
          }
        }
        const trailingTools =
          lastAssistantIdx >= 0
            ? piMsgs.slice(lastAssistantIdx + 1).filter((m) => m.role === 'toolResult')
            : [];
        const latestToolId =
          trailingTools.length > 0 ? String((trailingTools[trailingTools.length - 1] as any).toolCallId || '') : '';
        const freshToolTokens = estimatePiMessagesTokens(trailingTools);

        // Step A: Fresh oversized payload just arrived -> DO NOT compact yet; let LLM digest it full-context!
        if (
          trailingTools.length > 0 &&
          freshToolTokens > Math.floor(softThreshold * 0.5) &&
          latestToolId !== lastBurstToolId
        ) {
          lastBurstToolId = latestToolId;
          awaitingDigestion = true;
          hooks.onUpdate({
            peakContextTokens: peakTokens,
            currentAction: `已读取大块内容 (${(est / 1000).toFixed(1)}K tokens)，弹性放行供模型完整理解…`,
          });
          return hardTrimIfNearCeiling(messages);
        }

        // Step B: Compact earlier history once oversized payload was digested OR accumulated turns exceed softThreshold
        const hasHistoryToCompact = piMsgs.length >= 3;
        if (est > softThreshold && hasHistoryToCompact && (awaitingDigestion || est > softThreshold)) {
          awaitingDigestion = false;
          hooks.onUpdate({
            currentAction: `已消化大块内容（峰值 ${(peakTokens / 1000).toFixed(1)}K > 软水位 ${(softThreshold / 1000).toFixed(0)}K），正在软压缩卸货…`,
          });

          // Preserve trailing protocol-valid block: either [lastAssistant, ...trailingTools] or trailing [user]
          let keepTailCount = 0;
          if (lastAssistantIdx >= 0 && trailingTools.length > 0 && est - freshToolTokens > 1200) {
            keepTailCount = piMsgs.length - lastAssistantIdx;
          } else if (piMsgs[piMsgs.length - 1]?.role === 'user') {
            keepTailCount = 1;
          }
          const compactPart = piMsgs.slice(0, piMsgs.length - keepTailCount);
          const tailPart = keepTailCount > 0 ? piMsgs.slice(piMsgs.length - keepTailCount) : [];

          if (compactPart.length >= 2) {
            const brief = await this.compactPiMessagesToHandover(
              task,
              currentStep,
              compactionCount + 1,
              compactPart,
              currentHandover
            );
            if (brief) {
              currentHandover = brief;
              const steeringAnchor =
                task.steeringLog && task.steeringLog.length > 0
                  ? `\n\n## 用户中途补充/纠偏要求（同样严禁遗忘）\n${task.steeringLog.map((s, idx) => `${idx + 1}. ${s.text}`).join('\n')}`
                  : '';
              const resetUserMsg: PiMessage = {
                role: 'user',
                content: `## 原始任务目标（严禁擅自更改）\n${task.goal}${steeringAnchor}\n\n## 当前进度：第 ${currentStep}/${effectiveMaxSteps} 步\n## 软压缩交接状态 (v${brief.version}，前面已消化的冗长过程已卸货归档)\n${brief.rawMarkdown}\n\n请基于以上已核实的结论与坐标继续完成任务；若核心目标已全部完成，请立即调用 artifact_create（如任务需要）并给出最终用户答复。`,
                timestamp: Date.now(),
              };
              const compactedSlice: PiMessage[] =
                tailPart.length > 0 && tailPart[0].role !== 'user'
                  ? [resetUserMsg, ...tailPart]
                  : tailPart.length > 0
                    ? [
                        {
                          ...tailPart[0],
                          content: [
                            {
                              type: 'text',
                              text: `${resetUserMsg.content}\n\n---\n${extractPiText((tailPart[0] as any).content)}`,
                            },
                          ],
                        } as PiMessage,
                        ...tailPart.slice(1),
                      ]
                    : [resetUserMsg];

              // Mutate live `currentContext.messages` array in place AND sync agent.state.messages!
              messages.splice(0, messages.length, ...compactedSlice);
              agent.state.messages = [...compactedSlice];

              const afterTokens = estimatePiMessagesTokens(compactedSlice);
              const deltaSaved = Math.max(0, est - afterTokens);
              compactionCount += 1;
              tokensSaved += deltaSaved;
              this.ctx.llm.recordCompactionSavings(deltaSaved);
              hooks.onUpdate({
                compactionCount,
                tokensSavedEstimate: tokensSaved,
                activeContextTokens: afterTokens,
                peakContextTokens: peakTokens,
                latestHandover: brief,
                currentAction: `软压缩完成，第 ${currentStep} 步继续推进中…`,
                handoverHistory: [...task.handoverHistory, `v${compactionCount} (step ${currentStep}): ${est}→${afterTokens} tokens`],
              });
            }
          }
        }

        return hardTrimIfNearCeiling(messages);
      },
      beforeToolCall: async ({ toolCall, args }) => {
        if (hooks.signal.aborted) {
          return { block: true, reason: '任务已取消' };
        }
        const tName = toolCall.name;
        const isSearch = tName === 'web_search' || tName === 'arxiv_search';
        const isFetch = tName === 'web_fetch' || tName === 'browser_browse';
        const elapsed = Date.now() - taskStartedAt;
        const inClosingPhase = currentStep >= effectiveMaxSteps - 1 || elapsed > MAX_WALL_MS * 0.65;

        if ((isSearch || isFetch) && inClosingPhase) {
          return {
            block: true,
            reason: '已进入收尾交付阶段，禁止继续发起新的网络检索/抓取。请立刻基于当前已核验材料调用 artifact_create（如任务需要）并直接输出最终中文汇报！',
          };
        }

        if (isSearch) {
          const qKey = `${tName}:${String((args as any)?.query || '').trim().toLowerCase()}`;
          if (seenSearchKeys.has(qKey)) {
            return {
              block: true,
              reason: `已执行过相同检索「${String((args as any)?.query || '')}」，请直接利用已有结果或收尾交付，不要重复搜索。`,
            };
          }
          if (searchCallsUsed >= MAX_SEARCH_CALLS) {
            return {
              block: true,
              reason: `本任务检索配额（${MAX_SEARCH_CALLS} 次）已用满，请立即整理已有材料并调用 artifact_create 交付成品。`,
            };
          }
          seenSearchKeys.add(qKey);
          searchCallsUsed += 1;
        }

        if (isFetch) {
          const urlKey = String((args as any)?.url || '').trim().replace(/\/+$/, '').toLowerCase();
          if (urlKey && seenFetchUrls.has(urlKey)) {
            return {
              block: true,
              reason: `已抓取过该页面 ${urlKey}，请直接复用已有信息并收尾交付。`,
            };
          }
          if (fetchCallsUsed >= MAX_FETCH_CALLS) {
            return {
              block: true,
              reason: `本任务网页抓取配额（${MAX_FETCH_CALLS} 次）已用满，请立即整理已有材料并调用 artifact_create 交付成品。`,
            };
          }
          if (urlKey) seenFetchUrls.add(urlKey);
          fetchCallsUsed += 1;
        }

        return undefined;
      },
      afterToolCall: async () => {
        if (hooks.signal.aborted || currentStep >= effectiveMaxSteps) {
          return { terminate: true };
        }
        return undefined;
      },
    });

    const onAbort = () => agent.abort();
    hooks.signal.addEventListener('abort', onAbort, { once: true });

    const unsub = agent.subscribe(async (ev) => {
      if (ev.type === 'turn_start') {
        currentStep += 1;
        const activeEst = estimatePiMessagesTokens(agent.state.messages);
        peakTokens = Math.max(peakTokens, activeEst);
        hooks.onUpdate({
          currentStep,
          activeContextTokens: activeEst,
          peakContextTokens: peakTokens,
          currentAction: awaitingDigestion
            ? `第 ${currentStep} 步：弹性深潜完整通读中…`
            : `第 ${currentStep} 步分析执行中…`,
        });
      } else if (ev.type === 'tool_execution_start') {
        hooks.onUpdate({ currentAction: `正在调用 ${ev.toolName}…` });
      } else if (ev.type === 'tool_execution_end') {
        hooks.onUpdate({ status: 'running' });
        const resultText = extractPiText((ev.result?.content || []) as any);
        await this.ctx.sessions.appendTurn(task.id, {
          role: 'tool',
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          content: resultText,
        });
      } else if (ev.type === 'turn_end') {
        const msg = ev.message as AssistantMessage;
        if (msg && msg.role === 'assistant') {
          const text = msg.content
            .filter((b): b is TextContent => b.type === 'text')
            .map((b) => b.text)
            .join('\n');
          const toolCalls = msg.content
            .filter((b): b is ToolCall => b.type === 'toolCall')
            .map((tc) => ({ id: tc.id, name: tc.name, arguments: JSON.stringify(tc.arguments) }));
          await this.ctx.sessions.appendTurn(task.id, {
            role: 'assistant',
            content: text,
            toolCalls,
          });
        }

        const hasToolFollowup = Boolean(ev.toolResults && ev.toolResults.length > 0);

        // Step-budget convergence steering: when only 2 steps remain in budget, steer the Worker to wrap up cleanly!
        if (hasToolFollowup && currentStep === Math.max(2, effectiveMaxSteps - 2)) {
          agent.steer({
            role: 'user',
            content: `⚠️ 步数提醒：当前已进行到第 ${currentStep}/${effectiveMaxSteps} 步，仅剩最后 2 步预算！请立即停止继续发散检索；若某条次要线索找不到就按要求剔除说明，立刻用已经核验的真实材料调用 \`artifact_create\` 生成正式报告（如任务需要）并给出最终中文汇报。`,
            timestamp: Date.now(),
          });
        }
      }
    });

    try {
      const initialPrompt = task.latestHandover
        ? `## 原始任务目标\n${task.goal}\n\n## 上次任务交接单 (v${task.latestHandover.version})\n${task.latestHandover.rawMarkdown}\n\n请继续完成任务。`
        : `## 任务目标\n${task.goal}\n\n请开始执行，务必要交付真实、完整且经过验证的最终结果。`;

      await agent.prompt(initialPrompt);
      await agent.waitForIdle();

      if (hooks.signal.aborted) {
        throw new Error('任务已被取消');
      }

      // Extract last assistant text from Pi state
      let candidateAnswer = this.extractLastAssistantText(agent.state.messages as PiMessage[]);
      const hitMaxStepsWithoutStop =
        currentStep >= effectiveMaxSteps && !candidateAnswer;

      // Refresh artifact list from disk
      task.artifacts = this.ctx.tools.listArtifacts(task.id);

      // Delivery Verification Gate
      hooks.onUpdate({ currentAction: '正在对照目标验收交付质量…' });
      let verdict = await this.verifyTaskDelivery(task, candidateAnswer, hitMaxStepsWithoutStop);

      // Automatic repair (up to 2 passes if stopped on short transition text, transient stream error, or missing artifact)
      for (let repairPass = 0; repairPass < 2 && !verdict.verified && !hooks.signal.aborted; repairPass++) {
        effectiveMaxSteps = currentStep + 3;
        hooks.onUpdate({ currentAction: `验收未通过（${verdict.reason}），正在自动补齐…` });
        const lastMsg = agent.state.messages[agent.state.messages.length - 1] as AssistantMessage | undefined;
        const hitStreamError = lastMsg?.role === 'assistant' && lastMsg.stopReason === 'error';
        const onlyMissingArtifact =
          verdict.reason.includes('artifact_create') && candidateAnswer.trim().length >= 200;
        const repairMsg = hitStreamError
          ? `[系统恢复] 上一步流式生成被中断（${lastMsg?.errorMessage || '连接波动'}），你收集的材料仍在上下文或交接单中。请立刻继续完成交付：若需保存长报告，建议先用 \`bash\` 写入当前沙盒相对路径 \`report.md\` 再调用 \`artifact_create({ title, kind: 'markdown', filename, sourceFile: 'report.md' })\`，然后直接输出干净的最终中文汇报。`
          : onlyMissingArtifact
            ? `[总管验收打回] 你已经完成了调研与内容整理，但尚未调用 \`artifact_create\` 保存正式报告构件。\n请立刻调用一次 \`artifact_create\` 把你刚才整理的内容存为正式交付构件，然后直接面向用户输出完整干净的最终中文汇报（**不要再重新搜索**，也不要提及内部打回/上一轮错误等字眼）。`
            : `[总管验收打回] 当前产出尚未达到用户的原始要求。\n未达标原因：${verdict.reason}\n\n请基于已有线索立刻针对性补齐缺口（切勿只回复“准备成稿/立即交付”而不调用工具！如需保存报告请直接调用 \`artifact_create\` 或先写当前目录 \`report.md\` 再传 \`sourceFile\`），完成后输出干净的最终中文汇报（不要输出交接单，也不要提及内部打回/上一轮错误）。`;
        await agent.prompt(repairMsg);
        await agent.waitForIdle();
        candidateAnswer = this.extractLastAssistantText(agent.state.messages as PiMessage[]);
        task.artifacts = this.ctx.tools.listArtifacts(task.id);
        verdict = await this.verifyTaskDelivery(task, candidateAnswer, false);
      }

      // Archive final handover silently into L2 for future Selective Reading (NOT shown to user)
      const finalBrief = await this.compactPiMessagesToHandover(
        task,
        currentStep,
        compactionCount + 1,
        agent.state.messages as PiMessage[],
        currentHandover,
        `最终验收状态: ${verdict.verified ? '通过' : '未达标 (' + verdict.reason + ')'}`
      );

      if (finalBrief) {
        hooks.onUpdate({ latestHandover: finalBrief });
      }

      const rawSummary = verdict.userFacingSummary || candidateAnswer || '';
      const helpfulSummary =
        !verdict.verified && rawSummary.trim().length < 80 && finalBrief?.verifiedFacts
          ? `目前已核查到的主要线索：\n${finalBrief.verifiedFacts.slice(0, 800)}`
          : rawSummary || verdict.reason;

      return {
        verified: verdict.verified,
        reason: verdict.reason,
        summary: helpfulSummary,
        handover: finalBrief || currentHandover,
      };
    } finally {
      unsub();
      hooks.signal.removeEventListener('abort', onAbort);
    }
  }

  private extractLastAssistantText(messages: PiMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'assistant') {
        const txt = m.content
          .filter((b): b is TextContent => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (txt) return txt;
      }
    }
    return '';
  }

  private async verifyTaskDelivery(
    task: TaskRecord,
    candidateAnswer: string,
    hitMaxStepsWithoutStop: boolean
  ): Promise<{ verified: boolean; reason: string; userFacingSummary: string }> {
    if (hitMaxStepsWithoutStop) {
      return {
        verified: false,
        reason: '执行步数耗尽时仍未给出最终答复',
        userFacingSummary: candidateAnswer || '执行步数已达上限，尚未整理出最终完整结果。',
      };
    }

    const trimmed = candidateAnswer.trim();
    if (!trimmed) {
      return {
        verified: false,
        reason: '模型未输出最终中文答复',
        userFacingSummary: '',
      };
    }

    if (trimmed.startsWith('**《任务交接单》**') || trimmed.includes('1. **原始目标与硬约束**')) {
      return {
        verified: false,
        reason: '输出了内部交接单草稿，而非给用户看的正式成果',
        userFacingSummary: trimmed,
      };
    }

    const explicitlyNoArtifact = /(?:无需|不用|不需要|不必|不要).{0,10}(?:报告|构件|文档|artifact)/i.test(task.goal);
    const asksArtifact =
      !explicitlyNoArtifact &&
      /(?:生成|整理|输出|保存|制作|撰写|产出|做成|写一份).{0,18}(?:报告|表格|对比|markdown|csv|html|网页|构件)/i.test(task.goal);
    if (asksArtifact && task.artifacts.length === 0) {
      return {
        verified: false,
        reason: '任务要求生成报告/表格/文档构件，但尚未调用 artifact_create 保存正式构件',
        userFacingSummary: trimmed,
      };
    }

    // Verify actual artifact content on disk (never just trust metadata!)
    let artifactPreviewForVerifier = '无';
    if (task.artifacts.length > 0) {
      const checks: string[] = [];
      for (const a of task.artifacts) {
        const detail = this.ctx.tools.getArtifact(a.id);
        if (!detail || (a.kind !== 'image' && detail.content.trim().length < 200)) {
          return {
            verified: false,
            reason: `交付构件「${a.title}」正文过短或为空，请补充完整实质内容后重新保存`,
            userFacingSummary: trimmed,
          };
        }
        checks.push(`- ${a.title} (${a.kind}, ${detail.content.length}字): ${detail.content.slice(0, 600).replace(/\s+/g, ' ')}`);
      }
      artifactPreviewForVerifier = checks.join('\n');
    }

    // LLM semantic goal check (inject real runtime version & current date so verifier never falsely flags newer Node versions/dates as hallucinated!)
    const prompt = `你是 TimeHeron 的交付质检员。请严格对照「任务原始目标」检验「待交付答案」和「已生成构件内容」是否真正达标。
当前真实宿主机环境：Node.js ${process.version}（${process.platform}），当前日期：${todayDateStr()}（严禁凭训练语料旧日期误判当前年份或本机 Node 版本为虚构！）。

## 任务原始目标
${task.goal}

## 已生成构件与正文摘录
${artifactPreviewForVerifier}

## 待交付答案
${trimmed.slice(0, 3500)}

## 判定规则
- 必须真正回答了核心问题，不能只说“我查不到/通道失败/材料已足够准备成稿”或空喊口号。
- 如果用户明确要近期/最新信息，答案或构件里必须给出真实查到的具体条目/内容。
- 如果答案合格，\`verified\` 为 \`true\`；不合格则为 \`false\` 并简述具体缺口。

只输出 JSON：
{ "verified": true/false, "reason": "简短判定理由" }`;

    try {
      const res = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 1024,
      });
      const parsed = extractJson<{ verified?: boolean; reason?: string }>(res.content);
      if (parsed && typeof parsed.verified === 'boolean') {
        return {
          verified: parsed.verified,
          reason: parsed.reason || (parsed.verified ? '验收通过' : '未满足目标'),
          userFacingSummary: trimmed,
        };
      }
    } catch {
      // Never fail-open blindly when verifier LLM errors: require strict structural quality!
    }

    const structurallySubstantial =
      trimmed.length >= 120 &&
      !/材料已足够|准备成稿|立即成稿|通道失败|无法访问/.test(trimmed) &&
      (!asksArtifact || task.artifacts.length > 0);
    return {
      verified: structurallySubstantial,
      reason: structurallySubstantial ? '结构化质量校验通过' : '交付校验未通过（质检模型不可用且正文未达标）',
      userFacingSummary: trimmed,
    };
  }

  /**
   * Soft compaction helper with strict non-empty validation guard:
   * NEVER overwrites valid progress with an empty or truncated string.
   */
  private async compactPiMessagesToHandover(
    task: TaskRecord,
    step: number,
    version: number,
    messages: PiMessage[],
    previousHandover?: HandoverBrief,
    extraNote?: string
  ): Promise<HandoverBrief | null> {
    const trace = messages
      .map((m) => {
        if (m.role === 'user') return `[USER]: ${extractPiText(m.content as any).slice(0, 1500)}`;
        if (m.role === 'toolResult') {
          const raw = extractPiText(m.content as any);
          if (raw.length > 6000) {
            const detailPath = this.ctx.memory.writeDetail(
              `${task.id}_step${step}_${m.toolName}_${shortId('tr')}.txt`,
              raw
            );
            return `[TOOL ${m.toolName}]: ${raw.slice(0, 2200)}\n...(超长原文已无损保存至 file:${detailPath})`;
          }
          return `[TOOL ${m.toolName}]: ${raw}`;
        }
        if (m.role === 'assistant') {
          const txt = m.content
            .filter((b): b is TextContent => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
            .slice(0, 1800);
          const tcs = m.content
            .filter((b): b is ToolCall => b.type === 'toolCall')
            .map((c) => `${c.name}(${JSON.stringify(c.arguments).slice(0, 160)})`)
            .join('; ');
          return `[ASSISTANT]: ${txt}${tcs ? `\nCalls: ${tcs}` : ''}`;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');

    const prompt = `你是英伟达《You don't need long context》SSSM 软压缩引擎。
请把下面已经消化完的阶段轨迹浓缩成一份高密度《任务交接单》（控制在 900 字以内），保留所有关键数字、精准结论、跨文件导出符号/接口契约、文件路径与 URL 坐标。
当前进度：第 ${step}/${task.maxSteps} 步。注意：第 1 条“原始目标与硬约束”必须忠实保留下方原始任务目标及用户中途补充要求，不可擅自扩写或遗漏约束。

必须包含以下 7 个小标题：
1. **原始目标与硬约束**（含用户中途追加的纠偏要求）
2. **已验证的事实与数据**（保留精确数值、坐标、文件名、URL）
3. **当前进度与已完成子项**
4. **已生成/修改的文件与导出符号契约**（每个代码文件务必列出关键 export 名称、类名与接口路由，避免后续修改破坏跨文件 import）
5. **校验结果**
6. **踩过的坑与失败路线**
7. **下一步明确动作**

## 原始任务目标
${task.goal}
${task.steeringLog && task.steeringLog.length > 0 ? `\n## 用户中途补充/纠偏要求\n${task.steeringLog.map((s, i) => `${i + 1}. ${s.text}`).join('\n')}` : ''}

${extraNote ? `补充状态：${extraNote}\n` : ''}
## 已成功保存的正式构件（严禁重复创建）
${task.artifacts.map((a) => `- ${a.title} (${a.relativePath})`).join('\n') || '暂无'}

${previousHandover ? `## 上一版交接单（注意保留仍有效的事实）\n${previousHandover.rawMarkdown.slice(0, 1500)}\n` : ''}
## 本阶段轨迹
${trace.slice(-16000)}`;

    let rawMarkdown = '';
    try {
      const res = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 4096,
      });
      rawMarkdown = res.content.trim();
    } catch {
      rawMarkdown = '';
    }

    // Strict non-empty & structural completeness guard: never overwrite valid handover with truncated/partial text!
    const hasCoreSections = rawMarkdown.length >= 220 && /(?:^|\n)(?:#+\s*)?\*{0,2}2\.\s/.test(rawMarkdown);
    if (!hasCoreSections) {
      if (previousHandover) return previousHandover;
      rawMarkdown = `1. **原始目标与硬约束**：${task.goal}\n2. **已验证的事实与数据**：见 L3 日志 ${task.id}\n3. **当前进度与已完成子项**：已完成第 ${step} 步\n4. **已生成/修改的文件与构件**：${task.artifacts.map((a) => a.relativePath).join(', ') || '暂无'}\n5. **校验结果**：待核验\n6. **踩过的坑与失败路线**：无\n7. **下一步明确动作**：继续完成任务目标`;
    }

    const extractSection = (num: number): string => {
      const re = new RegExp(
        `(?:^|\\n)(?:#+\\s*)?\\*{0,2}${num}\\.\\s*[^\\n]+\\*{0,2}[：:]?\\s*([\\s\\S]*?)(?=\\n(?:#+\\s*)?\\*{0,2}${num + 1}\\.\\s|$)`
      );
      const m = rawMarkdown.match(re);
      return m && m[1] ? m[1].trim() : '';
    };

    const brief: HandoverBrief = {
      version,
      timestamp: new Date().toISOString(),
      stepAt: step,
      goalAndConstraints: extractSection(1) || task.goal,
      verifiedFacts: extractSection(2),
      progressAndSubtasks: extractSection(3),
      changedFilesAndArtifacts: extractSection(4),
      verificationResults: extractSection(5),
      failedApproaches: extractSection(6),
      nextAction: extractSection(7),
      rawMarkdown,
    };

    this.ctx.memory.writeDetail(
      `${task.id}_handover_v${version}.md`,
      `# ${task.title} — 交接单 v${version} (Step ${step})\n\n生成时间：${brief.timestamp}\n\n${rawMarkdown}\n`
    );

    return brief;
  }
}
