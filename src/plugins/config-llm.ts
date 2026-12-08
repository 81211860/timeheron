import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Context, Service } from '@deepseek-ai/cordis';
import type {
  AppConfig,
  ChatMessage,
  ProviderConfig,
  RoleKey,
  ThinkingLevel,
  ToolCallRecord,
  ToolDefinition,
  UsageMetrics,
} from '../types.js';
import { maskApiKey, stripThinkTags, todayDateStr } from '../utils/tokens.js';
import { ContextBudgetGate } from '../utils/context-budget.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: ConfigLlmService;
  }
}

export interface LlmPluginConfig {
  dataDir: string;
}

export interface StreamChatOptions {
  role: RoleKey;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  thinkingLevel?: ThinkingLevel;
  onToken?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  reasoning: string;
  toolCalls: ToolCallRecord[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  };
  model: string;
  providerId: string;
}

const DEFAULT_CONFIG: AppConfig = {
  version: 1,
  userName: '你',
  assistantName: 'TimeHeron',
  personaStyle: '',
  permissionMode: 'balanced',
  providers: [
    {
      id: 'openai_compat',
      name: 'OpenAI 兼容渠道 (NewAPI / OneAPI / 中转)',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      models: ['gpt-4o', 'gpt-4o-mini'],
      enabled: false,
    },
    {
      id: 'deepseek_official',
      name: 'DeepSeek 官方',
      kind: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      enabled: false,
    },
    {
      id: 'openai_official',
      name: 'OpenAI 官方',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
      enabled: false,
    },
    {
      id: 'anthropic_official',
      name: 'Anthropic (Claude)',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: '',
      models: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022'],
      enabled: false,
    },
    {
      id: 'gemini_official',
      name: 'Google Gemini',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: '',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      enabled: false,
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: '',
      models: ['anthropic/claude-sonnet-4', 'google/gemini-2.5-flash', 'deepseek/deepseek-chat'],
      enabled: false,
    },
    {
      id: 'ollama_local',
      name: 'Ollama 本地离线模型',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      models: ['qwen2.5:14b', 'llama3.1:8b'],
      enabled: false,
    },
  ],
  roles: {
    boss: {
      providerId: 'deepseek_official',
      model: 'deepseek-chat',
      temperature: 0.65,
      maxTokens: 4096,
      thinkingLevel: 'auto',
    },
    worker: {
      providerId: 'deepseek_official',
      model: 'deepseek-chat',
      temperature: 0.3,
      maxTokens: 16384,
      thinkingLevel: 'medium',
    },
    librarian: {
      providerId: 'deepseek_official',
      model: 'deepseek-chat',
      temperature: 0.1,
      maxTokens: 4096,
      thinkingLevel: 'off',
    },
  },
  budgets: {
    bossEoCCMaxTokens: 48000,
    bossKeepRecentTurns: 8,
    workerMaxTokens: 24000,
    hardCeilingTokens: 200000,
    workerCompactEverySteps: 4,
    docReadStrategy: 'auto',
  },
  proactive: {
    enabled: true,
    intervalMinutes: 120,
    watchedTopics: ['AI Agent 最新进展', '本周重要待办与日程'],
    authorizedFolders: [],
  },
  remote: {
    enabled: true,
    inboundToken: '',
    publicBaseUrl: '',
    webAccessPin: '',
    telegram: { enabled: false, transport: 'polling', botToken: '', chatId: '' },
    feishu: {
      enabled: false,
      mode: 'app',
      appId: '',
      appSecret: '',
      encryptKey: '',
      verificationToken: '',
      defaultReceiveId: '',
      defaultReceiveIdType: 'open_id',
      webhookUrl: '',
      signSecret: '',
    },
    qq: {
      enabled: false,
      mode: 'official',
      transport: 'websocket',
      appId: '',
      clientSecret: '',
      sandbox: false,
      defaultOpenid: '',
      onebotApiUrl: 'http://127.0.0.1:3000',
      accessToken: '',
      targetType: 'private',
      targetId: '',
      allowedUserIds: [],
    },
    wechat: {
      enabled: false,
      mode: 'clawbot',
      clawbotBaseUrl: 'https://ilinkai.weixin.qq.com',
      clawbotToken: '',
      clawbotBotId: '',
      clawbotUserId: '',
      clawbotLastContextToken: '',
      corpId: '',
      corpSecret: '',
      agentId: '',
      callbackToken: '',
      encodingAesKey: '',
      defaultToUser: '@all',
      webhookUrl: '',
      token: '',
      allowedSenders: [],
    },
    openclaw: { enabled: false, webhookUrl: '', secret: '' },
  },
  externalAgents: [],
  mcpServers: [],
};

function generateRemoteToken(): string {
  return `th_${crypto.randomBytes(12).toString('hex')}`;
}

function emptyMetrics(): UsageMetrics {
  return {
    totalRequests: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedTokens: 0,
    totalCompactions: 0,
    estimatedTokensSaved: 0,
    estimatedCostUsd: 0,
    byRole: {
      boss: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
      worker: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
      librarian: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
    },
    daily: {},
  };
}

export class ConfigLlmService extends Service {
  private configPath: string;
  private metricsPath: string;
  private configCache: AppConfig;
  private metricsCache: UsageMetrics;
  public readonly budgetGate = new ContextBudgetGate();

  constructor(ctx: Context, public pluginConfig: LlmPluginConfig) {
    super(ctx, 'llm');
    fs.mkdirSync(pluginConfig.dataDir, { recursive: true });
    this.configPath = path.join(pluginConfig.dataDir, 'config.json');
    this.metricsPath = path.join(pluginConfig.dataDir, 'metrics.json');
    this.configCache = this.loadOrInitConfig();
    this.metricsCache = this.loadOrInitMetrics();
  }

  private loadOrInitConfig(): AppConfig {
    if (!fs.existsSync(this.configPath)) {
      const cloned = structuredClone(DEFAULT_CONFIG);
      cloned.remote.inboundToken = generateRemoteToken();
      this.writeSecureFile(this.configPath, JSON.stringify(cloned, null, 2));
      return cloned;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<AppConfig>;
      const def = structuredClone(DEFAULT_CONFIG);
      const mergedRemote = {
        ...def.remote,
        ...(raw.remote || {}),
        telegram: { ...def.remote.telegram, ...(raw.remote?.telegram || {}) },
        feishu: { ...def.remote.feishu, ...(raw.remote?.feishu || {}) },
        qq: { ...def.remote.qq, ...(raw.remote?.qq || {}) },
        wechat: { ...def.remote.wechat, ...(raw.remote?.wechat || {}) },
        openclaw: { ...def.remote.openclaw, ...(raw.remote?.openclaw || {}) },
      };
      let migrated = false;
      if (!mergedRemote.inboundToken) {
        mergedRemote.inboundToken = generateRemoteToken();
        migrated = true;
      }
      const merged: AppConfig = {
        ...def,
        ...raw,
        roles: { ...def.roles, ...(raw.roles || {}) },
        budgets: { ...def.budgets, ...(raw.budgets || {}) },
        proactive: { ...def.proactive, ...(raw.proactive || {}) },
        remote: mergedRemote,
        providers: raw.providers && raw.providers.length > 0 ? raw.providers : def.providers,
      };
      if ((merged.roles.worker?.maxTokens || 0) < 8192) {
        merged.roles.worker.maxTokens = 16384;
        migrated = true;
      }
      if (migrated) {
        this.writeSecureFile(this.configPath, JSON.stringify(merged, null, 2));
      }
      return merged;
    } catch {
      const cloned = structuredClone(DEFAULT_CONFIG);
      cloned.remote.inboundToken = generateRemoteToken();
      this.writeSecureFile(this.configPath, JSON.stringify(cloned, null, 2));
      return cloned;
    }
  }

  private loadOrInitMetrics(): UsageMetrics {
    if (!fs.existsSync(this.metricsPath)) {
      const m = emptyMetrics();
      fs.writeFileSync(this.metricsPath, JSON.stringify(m, null, 2), 'utf8');
      return m;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.metricsPath, 'utf8')) as Partial<UsageMetrics>;
      return {
        ...emptyMetrics(),
        ...raw,
        byRole: { ...emptyMetrics().byRole, ...(raw.byRole || {}) },
        daily: raw.daily || {},
      };
    } catch {
      return emptyMetrics();
    }
  }

  private writeSecureFile(filePath: string, content: string): void {
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore chmod failures on non-posix
    }
  }

  getConfig(): AppConfig {
    return structuredClone(this.configCache);
  }

  getSanitizedConfig(): AppConfig {
    const cfg = this.getConfig();
    cfg.providers = cfg.providers.map((p) => ({
      ...p,
      apiKey: p.apiKey ? maskApiKey(p.apiKey) : '',
    }));
    return cfg;
  }

  updateConfig(patch: Partial<AppConfig>): AppConfig {
    const current = this.configCache;
    // Preserve unmasked API keys if client sends masked strings back
    let nextProviders = current.providers;
    if (patch.providers) {
      nextProviders = patch.providers.map((incoming) => {
        const existing = current.providers.find((p) => p.id === incoming.id);
        const isMasked = incoming.apiKey && incoming.apiKey.includes('...');
        return {
          ...incoming,
          apiKey: isMasked && existing ? existing.apiKey : incoming.apiKey,
        };
      });
    }

    this.configCache = {
      ...current,
      ...patch,
      providers: nextProviders,
      roles: patch.roles ? { ...current.roles, ...patch.roles } : current.roles,
      budgets: patch.budgets ? { ...current.budgets, ...patch.budgets } : current.budgets,
      proactive: patch.proactive ? { ...current.proactive, ...patch.proactive } : current.proactive,
      remote: patch.remote
        ? {
            ...current.remote,
            ...patch.remote,
            telegram: { ...current.remote.telegram, ...(patch.remote.telegram || {}) },
            feishu: { ...current.remote.feishu, ...(patch.remote.feishu || {}) },
            qq: { ...current.remote.qq, ...(patch.remote.qq || {}) },
            wechat: { ...current.remote.wechat, ...(patch.remote.wechat || {}) },
            openclaw: { ...current.remote.openclaw, ...(patch.remote.openclaw || {}) },
          }
        : current.remote,
    };

    this.writeSecureFile(this.configPath, JSON.stringify(this.configCache, null, 2));
    return this.getConfig();
  }

  getMetrics(): UsageMetrics {
    return structuredClone(this.metricsCache);
  }

  getBudgetAudit() {
    return this.budgetGate.getAuditSummary();
  }

  recordCompactionSavings(tokensSaved: number): void {
    const saved = Math.max(0, Math.round(tokensSaved));
    this.metricsCache.totalCompactions += 1;
    this.metricsCache.estimatedTokensSaved += saved;
    const day = todayDateStr();
    if (!this.metricsCache.daily[day]) {
      this.metricsCache.daily[day] = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, tokensSaved: 0 };
    }
    this.metricsCache.daily[day].tokensSaved += saved;
    this.saveMetrics();
  }

  private recordUsage(role: RoleKey, usage: { promptTokens: number; completionTokens: number; cachedTokens: number }): void {
    const m = this.metricsCache;
    m.totalRequests += 1;
    m.totalPromptTokens += usage.promptTokens;
    m.totalCompletionTokens += usage.completionTokens;
    m.totalCachedTokens += usage.cachedTokens;
    const r = m.byRole[role];
    r.requests += 1;
    r.promptTokens += usage.promptTokens;
    r.completionTokens += usage.completionTokens;
    r.cachedTokens += usage.cachedTokens;
    // Rough blended estimate ($0.25/M input, $0.05/M cached, $1.00/M output)
    const uncachedPrompt = Math.max(0, usage.promptTokens - usage.cachedTokens);
    m.estimatedCostUsd +=
      (uncachedPrompt * 0.25 + usage.cachedTokens * 0.05 + usage.completionTokens * 1.0) / 1_000_000;
    const day = todayDateStr();
    if (!m.daily[day]) {
      m.daily[day] = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, tokensSaved: 0 };
    }
    m.daily[day].promptTokens += usage.promptTokens;
    m.daily[day].completionTokens += usage.completionTokens;
    m.daily[day].cachedTokens += usage.cachedTokens;
    this.saveMetrics();
  }

  private saveMetrics(): void {
    if (!fs.existsSync(this.pluginConfig.dataDir)) return;
    fs.writeFileSync(this.metricsPath, JSON.stringify(this.metricsCache, null, 2), 'utf8');
  }

  private resolveProviderAndModel(role: RoleKey): {
    provider: ProviderConfig;
    model: string;
    temperature: number;
    maxTokens: number;
    thinkingLevel: ThinkingLevel;
  } {
    const route = this.configCache.roles[role];
    let provider = this.configCache.providers.find((p) => p.id === route.providerId && p.enabled);
    if (!provider) {
      provider = this.configCache.providers.find((p) => p.enabled && p.apiKey) || this.configCache.providers[0];
    }
    if (!provider) {
      throw new Error('没有找到可用的模型渠道，请先在「模型设置」中配置并启用 API Key。');
    }
    const model = route.model || provider.models[0];
    return {
      provider,
      model,
      temperature: route.temperature,
      maxTokens: route.maxTokens,
      thinkingLevel: route.thinkingLevel ?? (role === 'librarian' ? 'off' : 'auto'),
    };
  }

  getRoleRouteInfo(role: RoleKey) {
    return this.resolveProviderAndModel(role);
  }

  async testProvider(input: { id?: string; kind?: ProviderConfig['kind']; baseUrl?: string; apiKey?: string; model?: string }): Promise<{
    ok: boolean;
    latencyMs: number;
    models: string[];
    reply?: string;
    error?: string;
  }> {
    const start = Date.now();
    const existing = input.id ? this.configCache.providers.find((p) => p.id === input.id) : undefined;
    const kind = input.kind || existing?.kind || 'openai';
    const baseUrl = (input.baseUrl || existing?.baseUrl || '').replace(/\/+$/, '');
    const apiKey = input.apiKey && !input.apiKey.includes('...') ? input.apiKey : (existing?.apiKey || '');
    const model = input.model || existing?.models[0] || '';

    if (!baseUrl) {
      return { ok: false, latencyMs: Date.now() - start, models: [], error: 'Base URL 不能为空' };
    }
    if (kind !== 'ollama' && !apiKey) {
      return { ok: false, latencyMs: Date.now() - start, models: [], error: 'API Key 不能为空' };
    }

    try {
      let discoveredModels: string[] = existing?.models ? [...existing.models] : [];
      if (kind === 'openai') {
        try {
          const mResp = await fetch(`${baseUrl}/models`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(10000),
          });
          if (mResp.ok) {
            const data = (await mResp.json()) as { data?: Array<{ id: string }> };
            if (Array.isArray(data.data) && data.data.length > 0) {
              discoveredModels = data.data.map((x) => x.id);
            }
          }
        } catch {
          // /models optional on some proxies
        }
      }

      const testModel = model || discoveredModels[0];
      if (!testModel) {
        return { ok: false, latencyMs: Date.now() - start, models: discoveredModels, error: '未指定模型且无法自动拉取模型列表' };
      }

      const fakeProvider: ProviderConfig = {
        id: existing?.id || 'test',
        name: existing?.name || 'Test',
        kind,
        baseUrl,
        apiKey,
        models: discoveredModels,
        enabled: true,
      };

      let res: ChatResponse | undefined;
      let lastTestErr: unknown;
      for (let i = 0; i < 2; i++) {
        try {
          res = await this.dispatchStreamChat(fakeProvider, testModel, {
            role: 'librarian',
            messages: [{ role: 'user', content: '请只回复两个字：连通' }],
            temperature: testModel.toLowerCase().includes('kimi') ? 1 : 0,
            maxTokens: 1024,
            signal: AbortSignal.timeout(45000),
          });
          break;
        } catch (e) {
          lastTestErr = e;
          if (i === 0) await new Promise((r) => setTimeout(r, 600));
        }
      }
      if (!res) throw lastTestErr;

      return {
        ok: true,
        latencyMs: Date.now() - start,
        models: discoveredModels.length > 0 ? discoveredModels : [testModel],
        reply: res.content || res.reasoning.slice(0, 40) || 'OK',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private sanitizeHttpError(status: number, raw: string): string {
    const plain = raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    if (status === 502 || status === 503 || status === 504) {
      return `上游模型接口临时不可用 (${status} ${plain || 'Bad Gateway'})`;
    }
    if (status === 429) {
      return `上游模型接口触发限流 (429)`;
    }
    return `模型请求失败 (${status}): ${plain || '未知错误'}`;
  }

  async streamChat(opts: StreamChatOptions): Promise<ChatResponse> {
    const resolved = this.resolveProviderAndModel(opts.role);
    const fallbackModels = (resolved.provider.models || []).filter((m) => m !== resolved.model);
    // Attempt 0: primary model; Attempt 1: retry primary after 1.5s; Attempt 2: try fallback model after 3s
    const attemptModels = [
      resolved.model,
      resolved.model,
      fallbackModels[0] || resolved.model,
    ];
    const backoffMs = [1500, 3200];
    let lastErr: unknown;

    const hardLimitTokens =
      opts.role === 'boss'
        ? this.configCache.budgets.bossEoCCMaxTokens
        : opts.role === 'worker'
          ? this.configCache.budgets.hardCeilingTokens
          : Math.min(96000, this.configCache.budgets.hardCeilingTokens);

    for (let attempt = 0; attempt < attemptModels.length; attempt++) {
      const modelToTry = attemptModels[attempt];
      const attemptStartedAt = Date.now();
      let emittedToken = false;

      // Single-exit Hard Context Budget Gate: runs BEFORE every send, retry, and fallback model!
      const effectiveThinking: ThinkingLevel = opts.thinkingLevel ?? resolved.thinkingLevel ?? 'auto';
      const baseMaxOut = opts.maxTokens ?? resolved.maxTokens;
      const thinkingHeadroom =
        effectiveThinking === 'high' ? Math.max(baseMaxOut, 8192) : effectiveThinking === 'medium' ? Math.max(baseMaxOut, 6144) : baseMaxOut;
      const cappedMaxOut = opts.role === 'worker' ? Math.min(thinkingHeadroom, 12288) : Math.min(thinkingHeadroom, 16384);
      const enforced = this.budgetGate.enforce(opts.messages, opts.tools, {
        role: opts.role,
        model: modelToTry,
        hardLimitTokens,
        requestedMaxOutputTokens: cappedMaxOut,
      });
      const rawEstimatedBeforeSend = this.budgetGate.estimateRawRequestTokens(enforced.messages, opts.tools);

      try {
        const res = await this.dispatchStreamChat(resolved.provider, modelToTry, {
          ...opts,
          messages: enforced.messages,
          temperature: opts.temperature ?? resolved.temperature,
          maxTokens: enforced.effectiveMaxOutputTokens,
          thinkingLevel: effectiveThinking,
          onToken: (d) => {
            emittedToken = true;
            opts.onToken?.(d);
          },
        });
        if (res.usage.promptTokens > 0) {
          this.budgetGate.recordActualPromptUsage(modelToTry, rawEstimatedBeforeSend, res.usage.promptTokens);
        }
        this.recordUsage(opts.role, res.usage);
        return res;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const elapsed = Date.now() - attemptStartedAt;
        const isTimeout = /timeout|aborted due to timeout|idle timeout/i.test(msg);
        const isTransient = /timeout|aborted due to timeout|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR|429|502|503|504|空响应/i.test(msg);
        if (attempt < attemptModels.length - 1 && !emittedToken && !opts.signal?.aborted && isTransient) {
          // If Attempt 0 timed out after >20s, skip retrying the same stalled model and jump straight to fallback!
          if (attempt === 0 && (isTimeout || elapsed > 20000) && fallbackModels[0]) {
            attempt = 1; // loop increment will land on attempt=2 (fallback model)
          }
          await new Promise((r) => setTimeout(r, backoffMs[attempt] ?? 1500));
          continue;
        }
        if (/fetch failed/i.test(msg)) {
          throw new Error('与模型接口网络连接中断（已自动重试 3 次），请检查网络或稍后重试');
        }
        throw err;
      }
    }
    throw lastErr;
  }

  private async dispatchStreamChat(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    if (provider.kind === 'anthropic') {
      return this.callAnthropicStream(provider, model, opts);
    }
    if (provider.kind === 'gemini') {
      return this.callGeminiStream(provider, model, opts);
    }
    if (provider.kind === 'ollama') {
      return this.callOllamaStream(provider, model, opts);
    }
    return this.callOpenAIStream(provider, model, opts);
  }

  /**
   * Always uses `stream: true` per verified NewAPI / proxy behavior (avoids 20s+ blocking timeouts).
   */
  private async callOpenAIStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

    const formattedMessages = opts.messages.map((m) => {
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || '',
          tool_calls: m.tool_calls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        };
      }
      if (m.role === 'tool') {
        return {
          role: 'tool',
          tool_call_id: m.tool_call_id,
          content: m.content,
        };
      }
      if (m.images && m.images.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) {
          parts.push({ type: 'text', text: m.content });
        } else {
          parts.push({ type: 'text', text: '请查看我发送的图片。' });
        }
        for (const img of m.images) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          });
        }
        return { role: m.role, content: parts };
      }
      return { role: m.role, content: m.content };
    });

    const effectiveTemp = model.toLowerCase().includes('kimi') ? 1 : (opts.temperature ?? 0.4);
    const body: Record<string, unknown> = {
      model,
      messages: formattedMessages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: effectiveTemp,
      max_tokens: opts.maxTokens ?? 4096,
    };

    // Map ThinkingLevel to OpenAI / NewAPI / OpenRouter standard `reasoning_effort`
    const tLevel = opts.thinkingLevel ?? 'auto';
    if (tLevel === 'low' || tLevel === 'medium' || tLevel === 'high') {
      body.reasoning_effort = tLevel;
    } else if (tLevel === 'off') {
      body.reasoning_effort = 'none';
    }

    if (opts.tools && opts.tools.length > 0) {
      const seenTools = new Set<string>();
      const dedupedTools = opts.tools.filter((t) => {
        const n = t?.function?.name;
        if (!n || seenTools.has(n)) return false;
        seenTools.add(n);
        return true;
      });
      body.tools = dedupedTools;
      body.tool_choice = 'auto';
    }

    // Separate header-connect timeout (35s) from total active-stream cap (150s) + per-chunk idle watchdog (35s).
    // Prevents stalled upstream turns from hanging for 5 minutes while allowing normal long report streaming.
    const totalCapSignal = AbortSignal.timeout(150000);
    const connectAbort = new AbortController();
    const connectTid = setTimeout(() => connectAbort.abort(new Error('模型接口连接超时 (35s)')), 35000);
    const fetchSignal = opts.signal
      ? AbortSignal.any([opts.signal, totalCapSignal, connectAbort.signal])
      : AbortSignal.any([totalCapSignal, connectAbort.signal]);

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: fetchSignal,
      });
    } finally {
      clearTimeout(connectTid);
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const needsTempFix = resp.status === 400 && /temperature/i.test(errText) && body.temperature !== 1;
      const needsReasoningStrip =
        resp.status === 400 &&
        body.reasoning_effort !== undefined &&
        /reasoning|thinking|effort|unsupported|unknown|invalid|extra/i.test(errText);
      const hasImages = opts.messages.some((m) => m.images && m.images.length > 0);
      const needsVisionFallback =
        (resp.status === 400 || resp.status === 422) &&
        hasImages &&
        /image|vision|multimodal|content.*string|unknown variant|not support/i.test(errText);

      if (needsTempFix || needsReasoningStrip || needsVisionFallback) {
        if (needsTempFix) body.temperature = 1;
        if (needsReasoningStrip) delete body.reasoning_effort;
        if (needsVisionFallback) {
          body.messages = opts.messages.map((m) => {
            if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
              return {
                role: 'assistant',
                content: m.content || '',
                tool_calls: m.tool_calls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              };
            }
            if (m.role === 'tool') {
              return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
            }
            const note =
              m.images && m.images.length > 0
                ? `\n[系统提示：当前主模型 ${model} 为纯文本模型，不支持直接看图。请如实告知用户，并建议在设置中切换支持视觉的模型如 gpt-4o / claude-sonnet / gemini-2.5 / qwen2.5-vl。]`
                : '';
            return { role: m.role, content: `${m.content || ''}${note}` };
          });
        }
        const retrySignal = opts.signal ? AbortSignal.any([opts.signal, totalCapSignal]) : totalCapSignal;
        resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${provider.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: retrySignal,
        });
        if (!resp.ok) {
          const retryErr = await resp.text().catch(() => '');
          throw new Error(this.sanitizeHttpError(resp.status, retryErr));
        }
      } else {
        throw new Error(this.sanitizeHttpError(resp.status, errText));
      }
    }
    if (!resp.body) {
      throw new Error('模型响应体为空');
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoning = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;

    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

    // Live streaming filter: prevents <think>...</think> and proxy prefixes ($$[...]$$ / ko：) from flashing into UI!
    let inThinkTag = false;
    let streamBuf = '';
    let prefixStripped = false;

    const flushVisibleStream = (finalFlush: boolean) => {
      while (streamBuf.length > 0) {
        if (inThinkTag) {
          const closeMatch = streamBuf.match(/<\/think(?:ing)?>/i);
          if (closeMatch && closeMatch.index !== undefined) {
            const thinkChunk = streamBuf.slice(0, closeMatch.index);
            if (thinkChunk) opts.onReasoning?.(thinkChunk);
            streamBuf = streamBuf.slice(closeMatch.index + closeMatch[0].length);
            inThinkTag = false;
            continue;
          }
          if (!finalFlush) {
            const safeLen = Math.max(0, streamBuf.length - 12);
            if (safeLen > 0) {
              opts.onReasoning?.(streamBuf.slice(0, safeLen));
              streamBuf = streamBuf.slice(safeLen);
            }
            break;
          } else {
            opts.onReasoning?.(streamBuf);
            streamBuf = '';
            break;
          }
        } else {
          // Strip leading proxy prefix watermarks (e.g. $$[...]$$ or ko：) before emitting first visible char
          if (!prefixStripped) {
            const trimmedStart = streamBuf.replace(/^\s+/, '');
            if (!finalFlush && trimmedStart.length < 24 && /^(?:\$|k|K|<)/.test(trimmedStart)) {
              // Wait for more bytes to see if it's $$[...]$$, ko:, or <think>
              if (!/^(?:\$\$\[[^\]]+\]\$\$|ko[:：]|<think(?:ing)?>)/i.test(trimmedStart)) {
                break;
              }
            }
            const afterPrefix = streamBuf.replace(/^\s*(?:\$\$\[[^\]]+\]\$\$\s*|ko[:：]\s*)+/i, '');
            streamBuf = afterPrefix;
            if (streamBuf.length > 0 && !/^(?:\$|k|K)/i.test(streamBuf.trimStart())) {
              prefixStripped = true;
            } else if (finalFlush) {
              prefixStripped = true;
            }
          }

          const openMatch = streamBuf.match(/<think(?:ing)?>/i);
          if (openMatch && openMatch.index !== undefined) {
            const visible = streamBuf.slice(0, openMatch.index);
            if (visible) opts.onToken?.(visible);
            streamBuf = streamBuf.slice(openMatch.index + openMatch[0].length);
            inThinkTag = true;
            continue;
          }

          if (!finalFlush) {
            // Keep trailing '<...' slice in case '<think>' spans across SSE chunks
            const lastLt = streamBuf.lastIndexOf('<');
            if (lastLt !== -1 && streamBuf.length - lastLt < 12) {
              const safe = streamBuf.slice(0, lastLt);
              if (safe) opts.onToken?.(safe);
              streamBuf = streamBuf.slice(lastLt);
              break;
            }
            opts.onToken?.(streamBuf);
            streamBuf = '';
            break;
          } else {
            const cleanFinal = streamBuf.replace(/^(?:\$\$\[[^\]]+\]\$\$\s*|ko[:：]\s*)+/i, '');
            if (cleanFinal) opts.onToken?.(cleanFinal);
            streamBuf = '';
            break;
          }
        }
      }
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }

      if (parsed.usage) {
        promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
        completionTokens = parsed.usage.completion_tokens ?? completionTokens;
        cachedTokens =
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          parsed.usage.prompt_cache_hit_tokens ??
          cachedTokens;
      }

      const choice = parsed.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || {};

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        reasoning += delta.reasoning_content;
        opts.onReasoning?.(delta.reasoning_content);
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        streamBuf += delta.content;
        flushVisibleStream(false);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const prev = toolCallMap.get(idx) || {
            id: tc.id || `call_${idx}_${Date.now()}`,
            name: '',
            arguments: '',
          };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') prev.arguments += tc.function.arguments;
          toolCallMap.set(idx, prev);
        }
      }
    };

    while (true) {
      let chunkTid: NodeJS.Timeout | undefined;
      const chunkTimer = new Promise<never>((_, reject) => {
        chunkTid = setTimeout(() => reject(new Error('SSE stream idle timeout (35s)')), 35000);
      });
      let readRes: ReadableStreamReadResult<Uint8Array>;
      try {
        readRes = await Promise.race([reader.read(), chunkTimer]);
      } finally {
        if (chunkTid) clearTimeout(chunkTid);
      }
      const { value, done } = readRes;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const l of lines) processLine(l);
    }
    if (buffer.trim()) processLine(buffer);
    flushVisibleStream(true);

    const { clean, thinking } = stripThinkTags(content);
    const cleanedProxy = clean.replace(/^(?:\$\$\[[^\]]+\]\$\$\s*|ko[:：]\s*)+/i, '').trim();
    const mergedReasoning = [reasoning.trim(), thinking].filter(Boolean).join('\n');
    const toolCalls = Array.from(toolCallMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments || '{}',
      }));

    return {
      content: cleanedProxy,
      reasoning: mergedReasoning,
      toolCalls,
      usage: { promptTokens, completionTokens, cachedTokens },
      model,
      providerId: provider.id,
    };
  }

  private async callAnthropicStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const systemText = opts.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const msgs = opts.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: `[Tool Result ${m.tool_call_id || ''}]\n${m.content}`,
          };
        }
        if (m.images && m.images.length > 0) {
          const blocks: Array<Record<string, unknown>> = m.images.map((img) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: img.base64,
            },
          }));
          blocks.push({ type: 'text', text: m.content || '请查看我发送的图片。' });
          return { role: m.role, content: blocks };
        }
        return { role: m.role, content: m.content };
      });

    const tLevel = opts.thinkingLevel ?? 'auto';
    const anthropicBudget =
      tLevel === 'low' ? 2048 : tLevel === 'medium' ? 6144 : tLevel === 'high' ? 14336 : 0;
    const baseMaxTokens = opts.maxTokens ?? 4096;
    const body: Record<string, unknown> = {
      model,
      max_tokens: anthropicBudget > 0 ? Math.max(baseMaxTokens, anthropicBudget + 2048) : baseMaxTokens,
      stream: true,
      messages: msgs,
    };
    if (anthropicBudget > 0) {
      body.thinking = { type: 'enabled', budget_tokens: anthropicBudget };
    }
    if (systemText) body.system = systemText;
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
    }

    let resp = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(120000),
    });
    if (!resp.ok && resp.status === 400 && body.thinking) {
      delete body.thinking;
      body.max_tokens = baseMaxTokens;
      resp = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': provider.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: opts.signal ?? AbortSignal.timeout(120000),
      });
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`Anthropic 请求失败 (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let reasoning = '';
    const toolCalls: ToolCallRecord[] = [];
    let currentTool: { id: string; name: string; json: string } | null = null;
    let promptTokens = 0;
    let completionTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          if (ev.type === 'message_start' && ev.message?.usage) {
            promptTokens = ev.message.usage.input_tokens || 0;
          } else if (ev.type === 'message_delta' && ev.usage) {
            completionTokens = ev.usage.output_tokens || 0;
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            currentTool = { id: ev.content_block.id, name: ev.content_block.name, json: '' };
          } else if (ev.type === 'content_block_delta') {
            if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
              reasoning += ev.delta.thinking;
              opts.onReasoning?.(ev.delta.thinking);
            } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              content += ev.delta.text;
              opts.onToken?.(ev.delta.text);
            } else if (ev.delta?.type === 'input_json_delta' && currentTool) {
              currentTool.json += ev.delta.partial_json || '';
            }
          } else if (ev.type === 'content_block_stop' && currentTool) {
            toolCalls.push({ id: currentTool.id, name: currentTool.name, arguments: currentTool.json || '{}' });
            currentTool = null;
          }
        } catch {
          // ignore
        }
      }
    }

    return {
      content,
      reasoning,
      toolCalls,
      usage: { promptTokens, completionTokens, cachedTokens: 0 },
      model,
      providerId: provider.id,
    };
  }

  private async callGeminiStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const systemText = opts.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const contents = opts.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        const parts: Array<Record<string, unknown>> = [];
        if (m.images && m.images.length > 0) {
          for (const img of m.images) {
            parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
          }
        }
        parts.push({ text: m.content || (m.images?.length ? '请查看我发送的图片。' : '') });
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts,
        };
      });
    const body: Record<string, unknown> = { contents };
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    const tLevel = opts.thinkingLevel ?? 'auto';
    if (tLevel !== 'auto') {
      const budget = tLevel === 'off' ? 0 : tLevel === 'low' ? 1024 : tLevel === 'medium' ? 4096 : 12288;
      body.generationConfig = { thinkingConfig: { thinkingBudget: budget } };
    }
    let resp = await fetch(`${baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(provider.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(120000),
    });
    if (!resp.ok && resp.status === 400 && body.generationConfig) {
      delete body.generationConfig;
      resp = await fetch(`${baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(provider.apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: opts.signal ?? AbortSignal.timeout(120000),
      });
    }
    if (!resp.ok) throw new Error(`Gemini 请求失败 (${resp.status})`);
    const data = (await resp.json()) as any;
    const parts = (data.candidates?.[0]?.content?.parts || []) as Array<{ text?: string; thought?: boolean }>;
    const reasoning = parts.filter((p) => p.thought).map((p) => p.text || '').join('');
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
    if (reasoning) opts.onReasoning?.(reasoning);
    if (text) opts.onToken?.(text);
    return {
      content: text,
      reasoning,
      toolCalls: [],
      usage: {
        promptTokens: data.usageMetadata?.promptTokenCount || 0,
        completionTokens: data.usageMetadata?.candidatesTokenCount || 0,
        cachedTokens: 0,
      },
      model,
      providerId: provider.id,
    };
  }

  private async callOllamaStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const tLevel = opts.thinkingLevel ?? 'auto';
    const body: Record<string, unknown> = {
      model,
      messages: opts.messages.map((m) => ({
        role: m.role === 'tool' ? 'user' : m.role,
        content: m.content || (m.images?.length ? '请查看我发送的图片。' : ''),
        ...(m.images && m.images.length > 0 ? { images: m.images.map((img) => img.base64) } : {}),
      })),
      stream: true,
    };
    if (tLevel === 'off') body.think = false;
    else if (tLevel === 'low' || tLevel === 'medium' || tLevel === 'high') body.think = true;

    let resp = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(120000),
    });
    if (!resp.ok && resp.status === 400 && body.think !== undefined) {
      delete body.think;
      resp = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: opts.signal ?? AbortSignal.timeout(120000),
      });
    }
    if (!resp.ok || !resp.body) throw new Error(`Ollama 请求失败 (${resp.status})`);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let reasoning = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const j = JSON.parse(l);
          if (j.message?.thinking) {
            reasoning += j.message.thinking;
            opts.onReasoning?.(j.message.thinking);
          }
          if (j.message?.content) {
            content += j.message.content;
            opts.onToken?.(j.message.content);
          }
        } catch {
          // ignore
        }
      }
    }
    return {
      content,
      reasoning,
      toolCalls: [],
      usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
      model,
      providerId: provider.id,
    };
  }
}
