import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Context, Service } from '@deepseek-ai/cordis';
import type {
  AppConfig,
  ChatMessage,
  LocalRuntimeProbeResult,
  ProviderConfig,
  RoleKey,
  ThinkingLevel,
  ToolCallRecord,
  ToolDefinition,
  UsageMetrics,
} from '../types.js';
import { isMaskedSecret, maskSecret, stripThinkTags, todayDateStr } from '../utils/tokens.js';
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
  preferFast?: boolean;
  useStrongFallback?: boolean;
  onToken?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  signal?: AbortSignal;
}

export type ChatOptions = StreamChatOptions;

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
  advancedMode: false,
  providers: [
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
      id: 'siliconflow',
      name: '硅基流动 (SiliconFlow)',
      kind: 'openai',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: '',
      models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
      enabled: false,
    },
    {
      id: 'dashscope',
      name: '通义千问 (阿里云百炼)',
      kind: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: '',
      models: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
      enabled: false,
    },
    {
      id: 'zhipu',
      name: '智谱 GLM',
      kind: 'openai',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: '',
      models: ['glm-4-plus', 'glm-4-flash'],
      enabled: false,
    },
    {
      id: 'moonshot',
      name: 'Kimi (月之暗面)',
      kind: 'openai',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: '',
      models: ['kimi-k2-0711-preview', 'moonshot-v1-auto'],
      enabled: false,
    },
    {
      id: 'ollama_local',
      name: 'Ollama 本地免费模型',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      models: ['qwen2.5:14b', 'llama3.1:8b'],
      enabled: false,
    },
    {
      id: 'lmstudio_local',
      name: 'LM Studio 本地免费模型',
      kind: 'openai',
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: '',
      models: ['local-model'],
      enabled: false,
    },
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
  voice: {
    sttBaseUrl: '',
    sttApiKey: '',
    sttModel: '',
    ttsMode: 'off',
    ttsVoice: '',
  },
  desktop: {
    launchAtLogin: false,
    quickBarShortcut: 'CommandOrControl+Shift+Space',
    notifyOnTaskDone: true,
    notifyOnApproval: true,
  },
  mcpServer: {
    enabled: false,
    token: '',
  },
  browser: {
    mode: 'auto',
    executablePath: '',
    presetId: 'auto',
  },
  watchers: [],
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

function isOpenAIReasoningModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  const base = m.includes('/') ? m.slice(m.lastIndexOf('/') + 1) : m;
  return /^(?:o1|o3|o4)(?:$|[-_.:])/.test(base);
}

function isProviderUsable(p: ProviderConfig): boolean {
  if (!p.enabled) return false;
  if (p.kind === 'ollama') return true;
  if (p.apiKey && p.apiKey.trim().length > 0) return true;
  // Allow keyless localhost OpenAI-compatible servers (vLLM / LM Studio / Ollama OpenAI gateway)
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(p.baseUrl || '')) return true;
  return false;
}

function preserveSecretIfMasked(incoming: string | undefined, existing: string | undefined): string {
  if (incoming === undefined) return existing || '';
  if (isMaskedSecret(incoming) && existing) return existing;
  return incoming;
}

function dedupeTools(tools?: ToolDefinition[]): ToolDefinition[] {
  if (!tools || tools.length === 0) return [];
  const seen = new Set<string>();
  const out: ToolDefinition[] = [];
  for (const t of tools) {
    const n = t?.function?.name;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(t);
  }
  return out;
}

function safeParseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (Array.isArray(src.type)) {
    const nonNull = src.type.find((t) => t !== 'null');
    out.type = typeof nonNull === 'string' ? nonNull : 'string';
    if (src.type.includes('null')) out.nullable = true;
  } else if (typeof src.type === 'string') {
    out.type = src.type;
  }

  if (typeof src.description === 'string') out.description = src.description;
  if (typeof src.format === 'string') out.format = src.format;
  if (typeof src.nullable === 'boolean') out.nullable = src.nullable;
  if (Array.isArray(src.enum)) out.enum = src.enum.map(String);

  if (src.properties && typeof src.properties === 'object' && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      props[k] = sanitizeGeminiSchema(v);
    }
    out.properties = props;
    if (!out.type) out.type = 'object';
  }
  if (Array.isArray(src.required)) {
    out.required = src.required.map(String);
  }
  if (src.items) {
    out.items = sanitizeGeminiSchema(src.items);
    if (!out.type) out.type = 'array';
  }
  if (!out.type) {
    out.type = 'object';
  }
  return out;
}

function hasMalformedToolCallArgs(toolCalls: ToolCallRecord[]): boolean {
  if (!toolCalls || toolCalls.length === 0) return false;
  for (const tc of toolCalls) {
    if (!tc.name || !tc.name.trim()) return true;
    const raw = (tc.arguments || '').trim();
    if (!raw) continue;
    try {
      JSON.parse(raw);
    } catch {
      return true;
    }
  }
  return false;
}

function isEmptyChatResponse(res: ChatResponse): boolean {
  return !res.content.trim() && res.toolCalls.length === 0;
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  timeoutLabel: string
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let tid: NodeJS.Timeout | undefined;
  const timer = new Promise<never>((_, reject) => {
    tid = setTimeout(() => reject(new Error(timeoutLabel)), idleTimeoutMs);
  });
  try {
    return await Promise.race([reader.read(), timer]);
  } finally {
    if (tid) clearTimeout(tid);
  }
}

export class ConfigLlmService extends Service {
  private configPath: string;
  private metricsPath: string;
  private configCache: AppConfig;
  private metricsCache: UsageMetrics;
  private configListeners = new Set<(cfg: AppConfig) => void>();
  public readonly budgetGate = new ContextBudgetGate();

  constructor(ctx: Context, public pluginConfig: LlmPluginConfig) {
    super(ctx, 'llm');
    fs.mkdirSync(pluginConfig.dataDir, { recursive: true });
    this.configPath = path.join(pluginConfig.dataDir, 'config.json');
    this.metricsPath = path.join(pluginConfig.dataDir, 'metrics.json');
    this.configCache = this.loadOrInitConfig();
    this.metricsCache = this.loadOrInitMetrics();
  }

  onConfigUpdated(fn: (cfg: AppConfig) => void): () => void {
    this.configListeners.add(fn);
    return () => this.configListeners.delete(fn);
  }

  private buildTimeoutSignal(timeoutMs: number, userSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return userSignal ? AbortSignal.any([userSignal, timeoutSignal]) : timeoutSignal;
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
      const normalizedVoice = { ...(def.voice || {}), ...(raw.voice || {}) };
      if ((normalizedVoice.ttsMode as string) === 'edge') {
        normalizedVoice.ttsMode = 'browser';
        migrated = true;
      }
      const merged: AppConfig = {
        ...def,
        ...raw,
        advancedMode: typeof raw.advancedMode === 'boolean' ? raw.advancedMode : false,
        roles: { ...def.roles, ...(raw.roles || {}) },
        budgets: { ...def.budgets, ...(raw.budgets || {}) },
        proactive: { ...def.proactive, ...(raw.proactive || {}) },
        remote: mergedRemote,
        voice: normalizedVoice,
        desktop: { ...(def.desktop || {}), ...(raw.desktop || {}) },
        mcpServer: { ...(def.mcpServer || {}), ...(raw.mcpServer || {}) },
        browser: { ...(def.browser || {}), ...(raw.browser || {}) },
        watchers: Array.isArray(raw.watchers) ? raw.watchers : (def.watchers || []),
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
    } catch (err) {
      // P1-18: Never silently wipe corrupted config.json — always back up first!
      const backupPath = `${this.configPath}.corrupt.${Date.now()}`;
      try {
        fs.copyFileSync(this.configPath, backupPath);
        console.error(
          `[ConfigLlmService] config.json JSON 损坏，已备份至 ${backupPath} 并恢复默认配置:`,
          err instanceof Error ? err.message : err
        );
      } catch (copyErr) {
        console.error('[ConfigLlmService] config.json 损坏且备份失败:', copyErr);
      }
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
      apiKey: p.apiKey ? maskSecret(p.apiKey) : '',
    }));
    if (cfg.voice?.sttApiKey) {
      cfg.voice.sttApiKey = maskSecret(cfg.voice.sttApiKey);
    }
    return cfg;
  }

  updateConfig(patch: Partial<AppConfig>): AppConfig {
    const current = this.configCache;
    // P0-5: Preserve real API keys whenever client submits ANY masked placeholder ("****", "..."),
    // fixing short keys (<= 10 chars) being overwritten with "****".
    let nextProviders = current.providers;
    if (patch.providers) {
      nextProviders = patch.providers.map((incoming) => {
        const existing = current.providers.find((p) => p.id === incoming.id);
        return {
          ...incoming,
          apiKey: preserveSecretIfMasked(incoming.apiKey, existing?.apiKey),
        };
      });
    }

    const nextVoice = patch.voice
      ? {
          ...(current.voice || {}),
          ...patch.voice,
          ttsMode: (patch.voice.ttsMode as string) === 'edge' ? 'browser' : patch.voice.ttsMode ?? current.voice?.ttsMode,
          sttApiKey: preserveSecretIfMasked(patch.voice.sttApiKey, current.voice?.sttApiKey),
        }
      : current.voice;

    const nextDesktop = patch.desktop
      ? { ...(current.desktop || {}), ...patch.desktop }
      : current.desktop;

    const nextMcpServer = patch.mcpServer
      ? {
          ...(current.mcpServer || {}),
          ...patch.mcpServer,
          token: preserveSecretIfMasked(patch.mcpServer.token, current.mcpServer?.token),
        }
      : current.mcpServer;

    const nextBrowser = patch.browser
      ? { ...(current.browser || {}), ...patch.browser }
      : current.browser;

    const nextRemote = patch.remote
      ? {
          ...current.remote,
          ...patch.remote,
          inboundToken: preserveSecretIfMasked(patch.remote.inboundToken, current.remote.inboundToken),
          webAccessPin: preserveSecretIfMasked(patch.remote.webAccessPin, current.remote.webAccessPin),
          telegram: {
            ...current.remote.telegram,
            ...(patch.remote.telegram || {}),
            botToken: preserveSecretIfMasked(patch.remote.telegram?.botToken, current.remote.telegram.botToken),
            webhookSecret: preserveSecretIfMasked(
              patch.remote.telegram?.webhookSecret,
              current.remote.telegram.webhookSecret
            ),
          },
          feishu: {
            ...current.remote.feishu,
            ...(patch.remote.feishu || {}),
            appSecret: preserveSecretIfMasked(patch.remote.feishu?.appSecret, current.remote.feishu.appSecret),
            encryptKey: preserveSecretIfMasked(patch.remote.feishu?.encryptKey, current.remote.feishu.encryptKey),
            signSecret: preserveSecretIfMasked(patch.remote.feishu?.signSecret, current.remote.feishu.signSecret),
          },
          qq: {
            ...current.remote.qq,
            ...(patch.remote.qq || {}),
            clientSecret: preserveSecretIfMasked(patch.remote.qq?.clientSecret, current.remote.qq.clientSecret),
            accessToken: preserveSecretIfMasked(patch.remote.qq?.accessToken, current.remote.qq.accessToken),
            onebotAccessToken: preserveSecretIfMasked(
              patch.remote.qq?.onebotAccessToken,
              current.remote.qq.onebotAccessToken
            ),
          },
          wechat: {
            ...current.remote.wechat,
            ...(patch.remote.wechat || {}),
            clawbotToken: preserveSecretIfMasked(patch.remote.wechat?.clawbotToken, current.remote.wechat.clawbotToken),
            corpSecret: preserveSecretIfMasked(patch.remote.wechat?.corpSecret, current.remote.wechat.corpSecret),
            encodingAesKey: preserveSecretIfMasked(
              patch.remote.wechat?.encodingAesKey,
              current.remote.wechat.encodingAesKey
            ),
            token: preserveSecretIfMasked(patch.remote.wechat?.token, current.remote.wechat.token),
            webhookSecret: preserveSecretIfMasked(
              patch.remote.wechat?.webhookSecret,
              current.remote.wechat.webhookSecret
            ),
          },
          openclaw: {
            ...current.remote.openclaw,
            ...(patch.remote.openclaw || {}),
            secret: preserveSecretIfMasked(patch.remote.openclaw?.secret, current.remote.openclaw.secret),
          },
        }
      : current.remote;

    this.configCache = {
      ...current,
      ...patch,
      providers: nextProviders,
      roles: patch.roles ? { ...current.roles, ...patch.roles } : current.roles,
      budgets: patch.budgets ? { ...current.budgets, ...patch.budgets } : current.budgets,
      proactive: patch.proactive ? { ...current.proactive, ...patch.proactive } : current.proactive,
      remote: nextRemote,
      voice: nextVoice,
      desktop: nextDesktop,
      mcpServer: nextMcpServer,
      browser: nextBrowser,
      watchers: patch.watchers !== undefined ? patch.watchers : current.watchers,
    };

    this.writeSecureFile(this.configPath, JSON.stringify(this.configCache, null, 2));
    const snapshot = this.getConfig();
    for (const fn of this.configListeners) {
      try {
        fn(snapshot);
      } catch {
        // ignore listener errors
      }
    }
    return snapshot;
  }

  /**
   * Fast loopback-only probe for local free LLM runtimes (Ollama on :11434 and LM Studio on :1234).
   * Never makes external network requests.
   */
  async detectLocalRuntimes(): Promise<LocalRuntimeProbeResult[]> {
    const probeOllama = async (): Promise<LocalRuntimeProbeResult> => {
      const baseUrl = 'http://127.0.0.1:11434';
      try {
        const resp = await fetch(`${baseUrl}/api/tags`, {
          signal: AbortSignal.timeout(1200),
        });
        if (!resp.ok) {
          return { id: 'ollama', name: 'Ollama', baseUrl, kind: 'ollama', running: false, models: [] };
        }
        const json = (await resp.json().catch(() => ({}))) as { models?: Array<{ name?: string }> };
        const models = Array.isArray(json.models)
          ? json.models.map((m) => String(m?.name || '').trim()).filter(Boolean)
          : [];
        return { id: 'ollama', name: 'Ollama', baseUrl, kind: 'ollama', running: true, models };
      } catch {
        return { id: 'ollama', name: 'Ollama', baseUrl, kind: 'ollama', running: false, models: [] };
      }
    };

    const probeLmStudio = async (): Promise<LocalRuntimeProbeResult> => {
      const baseUrl = 'http://127.0.0.1:1234/v1';
      try {
        const resp = await fetch(`${baseUrl}/models`, {
          signal: AbortSignal.timeout(1200),
        });
        if (!resp.ok) {
          return { id: 'lmstudio', name: 'LM Studio', baseUrl, kind: 'openai', running: false, models: [] };
        }
        const json = (await resp.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
        const models = Array.isArray(json.data)
          ? json.data.map((m) => String(m?.id || '').trim()).filter(Boolean)
          : [];
        return { id: 'lmstudio', name: 'LM Studio', baseUrl, kind: 'openai', running: true, models };
      } catch {
        return { id: 'lmstudio', name: 'LM Studio', baseUrl, kind: 'openai', running: false, models: [] };
      }
    };

    return Promise.all([probeOllama(), probeLmStudio()]);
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

  private recordUsage(
    role: RoleKey,
    usage: { promptTokens: number; completionTokens: number; cachedTokens: number }
  ): void {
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

  private resolveModelSpec(
    spec: string | undefined,
    defaultProvider: ProviderConfig
  ): { provider: ProviderConfig; model: string } | null {
    const trimmed = (spec || '').trim();
    if (!trimmed) return null;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const maybeProviderId = trimmed.slice(0, colonIdx).trim();
      const maybeModel = trimmed.slice(colonIdx + 1).trim();
      const matched = this.configCache.providers.find(
        (p) => p.id === maybeProviderId && isProviderUsable(p)
      );
      if (matched && maybeModel) {
        return { provider: matched, model: maybeModel };
      }
    }
    return { provider: defaultProvider, model: trimmed };
  }

  private resolveProviderAndModel(role: RoleKey): {
    provider: ProviderConfig;
    model: string;
    temperature: number;
    maxTokens: number;
    thinkingLevel: ThinkingLevel;
    fastModel?: string;
    fallbackStrongModel?: string;
  } {
    const route = this.configCache.roles[role];
    let provider = this.configCache.providers.find(
      (p) => p.id === route.providerId && isProviderUsable(p)
    );
    let fellBackChannel = false;

    if (!provider) {
      // Strictly require a genuinely usable enabled provider (never silently route to disabled defaults!)
      provider = this.configCache.providers.find((p) => isProviderUsable(p));
      fellBackChannel = Boolean(provider && provider.id !== route.providerId);
    }

    if (!provider) {
      throw new Error('尚未启用可用的模型渠道，请先在「设置 → API 渠道」配置并开启一个模型渠道。');
    }

    // P1-11: When falling back to a different provider channel, MUST pick target channel's own model!
    const model = fellBackChannel
      ? (provider.models[0] || route.model)
      : (route.model || provider.models[0]);

    return {
      provider,
      model,
      temperature: route.temperature,
      maxTokens: route.maxTokens,
      thinkingLevel: route.thinkingLevel ?? (role === 'librarian' ? 'off' : 'auto'),
      fastModel: fellBackChannel ? undefined : route.fastModel,
      fallbackStrongModel: route.fallbackStrongModel,
    };
  }

  getRoleRouteInfo(role: RoleKey) {
    return this.resolveProviderAndModel(role);
  }

  async testProvider(input: {
    id?: string;
    kind?: ProviderConfig['kind'];
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  }): Promise<{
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
    const apiKey =
      input.apiKey && !isMaskedSecret(input.apiKey) ? input.apiKey : (existing?.apiKey || '');
    const model = input.model || existing?.models[0] || '';

    if (!baseUrl) {
      return { ok: false, latencyMs: Date.now() - start, models: [], error: 'Base URL 不能为空' };
    }
    const isLocalKeyless =
      kind === 'ollama' || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(baseUrl);
    if (!isLocalKeyless && !apiKey) {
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
      } else if (kind === 'ollama') {
        try {
          const mResp = await fetch(`${baseUrl}/api/tags`, {
            signal: AbortSignal.timeout(6000),
          });
          if (mResp.ok) {
            const data = (await mResp.json()) as { models?: Array<{ name: string }> };
            if (Array.isArray(data.models) && data.models.length > 0) {
              discoveredModels = data.models.map((x) => x.name);
            }
          }
        } catch {
          // ignore tags discovery error
        }
      }

      const testModel = model || discoveredModels[0];
      if (!testModel) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          models: discoveredModels,
          error: '未指定模型且无法自动拉取模型列表',
        };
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

  /**
   * FEAT-5: Speech-to-Text via OpenAI-compatible `/audio/transcriptions` (multipart/form-data).
   * Uses `config.voice.sttBaseUrl/sttApiKey/sttModel` first, else auto-reuses an enabled OpenAI-compatible provider.
   */
  async transcribeAudio(
    audioBuffer: Buffer,
    filename: string,
    mimeType: string
  ): Promise<{ ok: boolean; text?: string; error?: string }> {
    if (!audioBuffer || audioBuffer.length === 0) {
      return { ok: false, error: '音频数据为空' };
    }

    const voice = this.configCache.voice || {};
    const sttBaseUrl = (voice.sttBaseUrl || '').trim();
    const sttApiKey = (voice.sttApiKey || '').trim();
    const sttModel = (voice.sttModel || '').trim() || 'whisper-1';

    if (!sttBaseUrl) {
      return {
        ok: false,
        error: '尚未配置语音转文字（STT）接口地址。为避免私自上传音频，请先在「设置 → 通用与模型 → 语音交互」中填写 STT 地址。',
      };
    }

    const normalizedBase = sttBaseUrl.replace(/\/+$/, '');
    const url = normalizedBase.endsWith('/audio/transcriptions')
      ? normalizedBase
      : `${normalizedBase}/audio/transcriptions`;

    try {
      const form = new FormData();
      const safeFilename = filename && filename.trim() ? filename.trim() : 'audio.webm';
      const blob = new Blob([new Uint8Array(audioBuffer)], {
        type: mimeType || 'audio/webm',
      });
      form.append('file', blob, safeFilename);
      form.append('model', sttModel);

      const headers: Record<string, string> = {};
      if (sttApiKey) {
        headers.Authorization = `Bearer ${sttApiKey}`;
      }

      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(45000),
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return { ok: false, error: this.sanitizeHttpError(resp.status, errText) };
      }

      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = (await resp.json()) as { text?: string };
        return { ok: true, text: String(data.text || '').trim() };
      }
      const rawText = (await resp.text()).trim();
      try {
        const parsed = JSON.parse(rawText) as { text?: string };
        if (typeof parsed.text === 'string') {
          return { ok: true, text: parsed.text.trim() };
        }
      } catch {
        // plain text response
      }
      return { ok: true, text: rawText };
    } catch (err) {
      return {
        ok: false,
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

  async chat(opts: StreamChatOptions): Promise<ChatResponse> {
    return this.streamChat(opts);
  }

  async chatStream(opts: StreamChatOptions): Promise<ChatResponse> {
    return this.streamChat(opts);
  }

  async streamChat(opts: StreamChatOptions): Promise<ChatResponse> {
    const resolved = this.resolveProviderAndModel(opts.role);

    // TECH-6 RouteLLM + Unified Cascading target selection
    const fastTarget = opts.preferFast
      ? this.resolveModelSpec(resolved.fastModel, resolved.provider)
      : null;
    const explicitStrongTarget = this.resolveModelSpec(
      resolved.fallbackStrongModel,
      resolved.provider
    );

    let primaryTarget: { provider: ProviderConfig; model: string } = {
      provider: resolved.provider,
      model: resolved.model,
    };
    if (opts.useStrongFallback && explicitStrongTarget) {
      primaryTarget = explicitStrongTarget;
    } else if (opts.preferFast && fastTarget) {
      primaryTarget = fastTarget;
    }

    // Build strong cascade target for quality-check retry (truncated tool JSON / empty reply)
    let strongCascadeTarget: { provider: ProviderConfig; model: string } | null = null;
    if (
      explicitStrongTarget &&
      (explicitStrongTarget.provider.id !== primaryTarget.provider.id ||
        explicitStrongTarget.model !== primaryTarget.model)
    ) {
      strongCascadeTarget = explicitStrongTarget;
    } else if (
      opts.preferFast &&
      fastTarget &&
      (resolved.provider.id !== primaryTarget.provider.id ||
        resolved.model !== primaryTarget.model)
    ) {
      // Upgrading from fastModel back to primary role model
      strongCascadeTarget = { provider: resolved.provider, model: resolved.model };
    }

    const fallbackModels = (primaryTarget.provider.models || []).filter(
      (m) => m !== primaryTarget.model
    );

    // Attempt 0: primary target; Attempt 1: retry primary; Attempt 2: fallback model / strong cascade target
    const attemptTargets: Array<{ provider: ProviderConfig; model: string }> = [
      primaryTarget,
      primaryTarget,
      strongCascadeTarget ||
        (fallbackModels[0]
          ? { provider: primaryTarget.provider, model: fallbackModels[0] }
          : primaryTarget),
    ];

    const backoffMs = [1500, 3200];
    let lastErr: unknown;

    const hardLimitTokens =
      opts.role === 'boss'
        ? this.configCache.budgets.bossEoCCMaxTokens
        : opts.role === 'worker'
          ? this.configCache.budgets.hardCeilingTokens
          : Math.min(96000, this.configCache.budgets.hardCeilingTokens);

    const executeTarget = async (
      target: { provider: ProviderConfig; model: string },
      callOpts: StreamChatOptions
    ): Promise<ChatResponse> => {
      const effectiveThinking: ThinkingLevel = callOpts.thinkingLevel ?? resolved.thinkingLevel ?? 'auto';
      const baseMaxOut = callOpts.maxTokens ?? resolved.maxTokens;
      const thinkingHeadroom =
        effectiveThinking === 'high'
          ? Math.max(baseMaxOut, 8192)
          : effectiveThinking === 'medium'
            ? Math.max(baseMaxOut, 6144)
            : baseMaxOut;
      const cappedMaxOut =
        callOpts.role === 'worker'
          ? Math.min(thinkingHeadroom, 12288)
          : Math.min(thinkingHeadroom, 16384);

      // Single-exit Hard Context Budget Gate: runs BEFORE every send, retry, and fallback model!
      const enforced = this.budgetGate.enforce(callOpts.messages, callOpts.tools, {
        role: callOpts.role,
        model: target.model,
        hardLimitTokens,
        requestedMaxOutputTokens: cappedMaxOut,
      });
      const rawEstimatedBeforeSend = this.budgetGate.estimateRawRequestTokens(
        enforced.messages,
        callOpts.tools
      );

      const res = await this.dispatchStreamChat(target.provider, target.model, {
        ...callOpts,
        messages: enforced.messages,
        temperature: callOpts.temperature ?? resolved.temperature,
        maxTokens: enforced.effectiveMaxOutputTokens,
        thinkingLevel: effectiveThinking,
      });

      if (res.usage.promptTokens > 0) {
        this.budgetGate.recordActualPromptUsage(
          target.model,
          rawEstimatedBeforeSend,
          res.usage.promptTokens
        );
      }
      this.recordUsage(callOpts.role, res.usage);
      return res;
    };

    for (let attempt = 0; attempt < attemptTargets.length; attempt++) {
      const target = attemptTargets[attempt];
      const attemptStartedAt = Date.now();
      let emittedToken = false;

      try {
        const res = await executeTarget(target, {
          ...opts,
          onToken: (d) => {
            emittedToken = true;
            opts.onToken?.(d);
          },
        });

        // TECH-6 Unified Cascading quality check:
        // Auto-trigger ONE strong-model cascade retry on malformed/truncated tool-call JSON or empty reply!
        const badToolArgs = hasMalformedToolCallArgs(res.toolCalls);
        const emptyReply = isEmptyChatResponse(res);
        if ((badToolArgs || emptyReply) && !opts.signal?.aborted) {
          const cascadeTarget =
            strongCascadeTarget &&
            (strongCascadeTarget.provider.id !== target.provider.id ||
              strongCascadeTarget.model !== target.model)
              ? strongCascadeTarget
              : fallbackModels[0] && fallbackModels[0] !== target.model
                ? { provider: target.provider, model: fallbackModels[0] }
                : strongCascadeTarget || target;

          // Only perform cascade retry if we haven't already emitted visible tokens (or tool JSON is broken)
          if (!emittedToken || badToolArgs) {
            try {
              const cascadeMessages: ChatMessage[] = badToolArgs
                ? [
                    ...opts.messages,
                    {
                      role: 'system',
                      content:
                        '上一轮工具调用参数 JSON 截断或不合法，请确保本次输出完整、严格合法的 JSON 工具参数或完整答复。',
                    },
                  ]
                : opts.messages;
              const cascaded = await executeTarget(cascadeTarget, {
                ...opts,
                messages: cascadeMessages,
                preferFast: false,
                useStrongFallback: true,
              });
              if (!hasMalformedToolCallArgs(cascaded.toolCalls) && !isEmptyChatResponse(cascaded)) {
                return cascaded;
              }
              if (cascaded.content.trim().length > res.content.trim().length) {
                return cascaded;
              }
            } catch (cascadeErr) {
              console.warn(
                '[ConfigLlmService] Strong-model cascade retry failed, keeping initial response:',
                cascadeErr instanceof Error ? cascadeErr.message : cascadeErr
              );
            }
          }
        }

        return res;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const elapsed = Date.now() - attemptStartedAt;
        const isTimeout = /timeout|aborted due to timeout|idle timeout/i.test(msg);
        const isTransient =
          /timeout|aborted due to timeout|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR|429|502|503|504|空响应/i.test(
            msg
          );
        if (attempt < attemptTargets.length - 1 && !emittedToken && !opts.signal?.aborted && isTransient) {
          if (attempt === 0 && (isTimeout || elapsed > 20000) && attemptTargets[2].model !== target.model) {
            attempt = 1; // loop increment lands on attempt=2 (fallback / strong cascade)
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

    const isReasoningSeries = isOpenAIReasoningModel(model);
    const effectiveTemp = model.toLowerCase().includes('kimi') ? 1 : (opts.temperature ?? 0.4);
    const maxOut = opts.maxTokens ?? 4096;
    const body: Record<string, unknown> = {
      model,
      messages: formattedMessages,
      stream: true,
      stream_options: { include_usage: true },
    };

    // P2-21: OpenAI o1/o3/o3-mini/o4-mini require `max_completion_tokens` instead of `max_tokens`
    if (isReasoningSeries) {
      body.max_completion_tokens = maxOut;
    } else {
      body.temperature = effectiveTemp;
      body.max_tokens = maxOut;
    }

    // Map ThinkingLevel to OpenAI / NewAPI / OpenRouter standard `reasoning_effort`
    const tLevel = opts.thinkingLevel ?? 'auto';
    if (tLevel === 'low' || tLevel === 'medium' || tLevel === 'high') {
      body.reasoning_effort = tLevel;
    } else if (tLevel === 'off' && !isReasoningSeries) {
      body.reasoning_effort = 'none';
    }

    const dedupedTools = dedupeTools(opts.tools);
    if (dedupedTools.length > 0) {
      body.tools = dedupedTools;
      body.tool_choice = 'auto';
    }

    const totalCapSignal = AbortSignal.timeout(150000);
    const connectAbort = new AbortController();
    const connectTid = setTimeout(() => connectAbort.abort(new Error('模型接口连接超时 (35s)')), 35000);
    const fetchSignal = opts.signal
      ? AbortSignal.any([opts.signal, totalCapSignal, connectAbort.signal])
      : AbortSignal.any([totalCapSignal, connectAbort.signal]);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: fetchSignal,
      });
    } finally {
      clearTimeout(connectTid);
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const needsTempFix = resp.status === 400 && /temperature/i.test(errText) && body.temperature !== undefined && body.temperature !== 1;
      const needsMaxCompletionTokensFix =
        resp.status === 400 &&
        body.max_tokens !== undefined &&
        /max_completion_tokens/i.test(errText);
      const needsReasoningStrip =
        resp.status === 400 &&
        body.reasoning_effort !== undefined &&
        /reasoning|thinking|effort|unsupported|unknown|invalid|extra/i.test(errText);
      const hasImages = opts.messages.some((m) => m.images && m.images.length > 0);
      const needsVisionFallback =
        (resp.status === 400 || resp.status === 422) &&
        hasImages &&
        /image|vision|multimodal|content.*string|unknown variant|not support/i.test(errText);

      if (needsTempFix || needsMaxCompletionTokensFix || needsReasoningStrip || needsVisionFallback) {
        if (needsTempFix) body.temperature = 1;
        if (needsMaxCompletionTokensFix) {
          body.max_completion_tokens = body.max_tokens;
          delete body.max_tokens;
        }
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
          headers,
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
          if (!prefixStripped) {
            const trimmedStart = streamBuf.replace(/^\s+/, '');
            if (!finalFlush && trimmedStart.length < 24 && /^(?:\$|k|K|<)/.test(trimmedStart)) {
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

    let streamCompleted = false;
    try {
      while (true) {
        const { value, done } = await readChunkWithIdleTimeout(
          reader,
          35000,
          'SSE stream idle timeout (35s)'
        );
        if (done) {
          streamCompleted = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const l of lines) processLine(l);
      }
    } finally {
      if (!streamCompleted) {
        reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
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

  /**
   * P0-3: Full Anthropic Messages API serialization:
   * - Serializes assistant `tool_calls` as `tool_use` content blocks
   * - Serializes `role: 'tool'` messages as `tool_result` blocks inside merged `user` turns
   * - Merges consecutive same-role messages to guarantee Anthropic's strict alternating-role contract
   * - Composite AbortSignal.any timeout + explicit reader.cancel() on abort/timeout
   */
  private async callAnthropicStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const systemText = opts.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter((c) => c && c.trim().length > 0)
      .join('\n\n');

    type AnthropicBlock = Record<string, unknown>;
    const mergedMsgs: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];
    let lastAssistantToolIds = new Set<string>();

    const pushAnthropicMsg = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
      if (blocks.length === 0) return;
      const last = mergedMsgs[mergedMsgs.length - 1];
      if (last && last.role === role) {
        last.content.push(...blocks);
      } else {
        mergedMsgs.push({ role, content: [...blocks] });
      }
    };

    for (const m of opts.messages) {
      if (m.role === 'system') continue;

      if (m.role === 'assistant') {
        const blocks: AnthropicBlock[] = [];
        if (m.content && m.content.trim().length > 0) {
          blocks.push({ type: 'text', text: m.content });
        }
        const newToolIds = new Set<string>();
        if (m.tool_calls && m.tool_calls.length > 0) {
          for (const tc of m.tool_calls) {
            const id = tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`;
            newToolIds.add(id);
            blocks.push({
              type: 'tool_use',
              id,
              name: tc.name,
              input: safeParseToolArgs(tc.arguments),
            });
          }
        }
        if (blocks.length === 0) {
          blocks.push({ type: 'text', text: ' ' });
        }
        pushAnthropicMsg('assistant', blocks);
        lastAssistantToolIds = newToolIds;
        continue;
      }

      if (m.role === 'tool') {
        const callId = (m.tool_call_id || '').trim();
        if (callId && lastAssistantToolIds.has(callId)) {
          pushAnthropicMsg('user', [
            {
              type: 'tool_result',
              tool_use_id: callId,
              content: m.content || '',
            },
          ]);
        } else {
          pushAnthropicMsg('user', [
            {
              type: 'text',
              text: `[Tool Result ${callId || m.name || ''}]\n${m.content || ''}`,
            },
          ]);
        }
        continue;
      }

      // role === 'user'
      const blocks: AnthropicBlock[] = [];
      if (m.images && m.images.length > 0) {
        for (const img of m.images) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: img.base64,
            },
          });
        }
        blocks.push({ type: 'text', text: m.content || '请查看我发送的图片。' });
      } else {
        blocks.push({ type: 'text', text: m.content || ' ' });
      }
      pushAnthropicMsg('user', blocks);
      lastAssistantToolIds = new Set();
    }

    const tLevel = opts.thinkingLevel ?? 'auto';
    const anthropicBudget =
      tLevel === 'low' ? 2048 : tLevel === 'medium' ? 6144 : tLevel === 'high' ? 14336 : 0;
    const baseMaxTokens = opts.maxTokens ?? 4096;
    const body: Record<string, unknown> = {
      model,
      max_tokens: anthropicBudget > 0 ? Math.max(baseMaxTokens, anthropicBudget + 2048) : baseMaxTokens,
      stream: true,
      messages: mergedMsgs,
    };
    if (anthropicBudget > 0) {
      body.thinking = { type: 'enabled', budget_tokens: anthropicBudget };
    } else if (opts.temperature !== undefined) {
      body.temperature = opts.temperature;
    }
    if (systemText) body.system = systemText;

    const dedupedTools = dedupeTools(opts.tools);
    if (dedupedTools.length > 0) {
      body.tools = dedupedTools.map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        input_schema:
          t.function.parameters && typeof t.function.parameters === 'object'
            ? { type: 'object', ...t.function.parameters }
            : { type: 'object', properties: {} },
      }));
    }

    const endpoint = baseUrl.endsWith('/v1/messages')
      ? baseUrl
      : baseUrl.endsWith('/v1')
        ? `${baseUrl}/messages`
        : `${baseUrl}/v1/messages`;

    const signal = this.buildTimeoutSignal(120000, opts.signal);
    let resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok && resp.status === 400 && body.thinking) {
      delete body.thinking;
      body.max_tokens = baseMaxTokens;
      resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': provider.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: this.buildTimeoutSignal(120000, opts.signal),
      });
    }
    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      throw new Error(this.sanitizeHttpError(resp.status, errText));
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let reasoning = '';
    const toolCalls: ToolCallRecord[] = [];
    const toolState: { current: { id: string; name: string; json: string } | null } = {
      current: null,
    };
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;

    const processLine = (raw: string) => {
      const line = raw.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try {
        const ev = JSON.parse(payload);
        if (ev.type === 'message_start' && ev.message?.usage) {
          promptTokens = ev.message.usage.input_tokens || 0;
          cachedTokens = ev.message.usage.cache_read_input_tokens || cachedTokens;
        } else if (ev.type === 'message_delta' && ev.usage) {
          completionTokens = ev.usage.output_tokens || completionTokens;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          toolState.current = {
            id: ev.content_block.id || `toolu_${toolCalls.length}_${Date.now()}`,
            name: ev.content_block.name || '',
            json: '',
          };
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
            reasoning += ev.delta.thinking;
            opts.onReasoning?.(ev.delta.thinking);
          } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
            content += ev.delta.text;
            opts.onToken?.(ev.delta.text);
          } else if (ev.delta?.type === 'input_json_delta' && toolState.current) {
            toolState.current.json += ev.delta.partial_json || '';
          }
        } else if (ev.type === 'content_block_stop' && toolState.current) {
          toolCalls.push({
            id: toolState.current.id,
            name: toolState.current.name,
            arguments: toolState.current.json || '{}',
          });
          toolState.current = null;
        }
      } catch {
        // ignore malformed SSE chunk
      }
    };

    let streamCompleted = false;
    try {
      while (true) {
        const { value, done } = await readChunkWithIdleTimeout(
          reader,
          45000,
          'Anthropic SSE stream idle timeout (45s)'
        );
        if (done) {
          streamCompleted = true;
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const raw of lines) processLine(raw);
      }
    } finally {
      if (!streamCompleted) {
        reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (buf.trim()) processLine(buf);
    if (toolState.current) {
      toolCalls.push({
        id: toolState.current.id,
        name: toolState.current.name,
        arguments: toolState.current.json || '{}',
      });
    }

    return {
      content,
      reasoning,
      toolCalls,
      usage: { promptTokens, completionTokens, cachedTokens },
      model,
      providerId: provider.id,
    };
  }

  /**
   * P0-3: Official Gemini API with:
   * - `tools: [{ functionDeclarations }]` + multi-turn `functionCall` / `functionResponse`
   * - `streamGenerateContent?alt=sse` streaming with smooth fallback to `generateContent`
   * - Accurate usage tracking + composite AbortSignal timeout + reader.cancel() cleanup
   */
  private async callGeminiStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const systemText = opts.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter((c) => c && c.trim().length > 0)
      .join('\n\n');

    const callIdToName = new Map<string, string>();
    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

    const pushContent = (role: 'user' | 'model', parts: Array<Record<string, unknown>>) => {
      if (parts.length === 0) return;
      const last = contents[contents.length - 1];
      if (last && last.role === role) {
        last.parts.push(...parts);
      } else {
        contents.push({ role, parts: [...parts] });
      }
    };

    for (const m of opts.messages) {
      if (m.role === 'system') continue;

      if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content && m.content.trim().length > 0) {
          parts.push({ text: m.content });
        }
        if (m.tool_calls && m.tool_calls.length > 0) {
          for (const tc of m.tool_calls) {
            if (tc.id) callIdToName.set(tc.id, tc.name);
            parts.push({
              functionCall: {
                name: tc.name,
                args: safeParseToolArgs(tc.arguments),
              },
            });
          }
        }
        if (parts.length === 0) parts.push({ text: '' });
        pushContent('model', parts);
        continue;
      }

      if (m.role === 'tool') {
        const toolName =
          (m.tool_call_id ? callIdToName.get(m.tool_call_id) : undefined) ||
          m.name ||
          'tool';
        let responsePayload: Record<string, unknown>;
        try {
          const parsed = JSON.parse(m.content || '');
          responsePayload =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { result: parsed };
        } catch {
          responsePayload = { result: m.content || '' };
        }
        pushContent('user', [
          {
            functionResponse: {
              name: toolName,
              response: responsePayload,
            },
          },
        ]);
        continue;
      }

      const parts: Array<Record<string, unknown>> = [];
      if (m.images && m.images.length > 0) {
        for (const img of m.images) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
        }
      }
      parts.push({ text: m.content || (m.images?.length ? '请查看我发送的图片。' : '') });
      pushContent('user', parts);
    }

    const generationConfig: Record<string, unknown> = {};
    if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
    if (opts.maxTokens !== undefined) generationConfig.maxOutputTokens = opts.maxTokens;
    const tLevel = opts.thinkingLevel ?? 'auto';
    if (tLevel !== 'auto') {
      const budget = tLevel === 'off' ? 0 : tLevel === 'low' ? 1024 : tLevel === 'medium' ? 4096 : 12288;
      generationConfig.thinkingConfig = { thinkingBudget: budget };
    }

    const body: Record<string, unknown> = { contents };
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    const dedupedTools = dedupeTools(opts.tools);
    if (dedupedTools.length > 0) {
      body.tools = [
        {
          functionDeclarations: dedupedTools.map((t) => ({
            name: t.function.name,
            description: t.function.description || '',
            parameters: sanitizeGeminiSchema(t.function.parameters),
          })),
        },
      ];
    }

    const parseGeminiPayload = (
      data: any,
      state: {
        content: string;
        reasoning: string;
        toolCalls: ToolCallRecord[];
        promptTokens: number;
        completionTokens: number;
        cachedTokens: number;
      }
    ) => {
      if (data?.usageMetadata) {
        const u = data.usageMetadata;
        if (typeof u.promptTokenCount === 'number') state.promptTokens = u.promptTokenCount;
        const candTokens = typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0;
        const thoughtTokens = typeof u.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : 0;
        if (candTokens > 0 || thoughtTokens > 0) {
          state.completionTokens = candTokens + thoughtTokens;
        }
        if (typeof u.cachedContentTokenCount === 'number') {
          state.cachedTokens = u.cachedContentTokenCount;
        }
      }

      const parts = (data?.candidates?.[0]?.content?.parts || []) as Array<{
        text?: string;
        thought?: boolean;
        functionCall?: { id?: string; name?: string; args?: unknown };
      }>;

      for (const p of parts) {
        if (p.thought && p.text) {
          state.reasoning += p.text;
          opts.onReasoning?.(p.text);
        } else if (typeof p.text === 'string' && p.text.length > 0) {
          state.content += p.text;
          opts.onToken?.(p.text);
        }
        if (p.functionCall?.name) {
          const argsStr =
            typeof p.functionCall.args === 'string'
              ? p.functionCall.args
              : JSON.stringify(p.functionCall.args ?? {});
          state.toolCalls.push({
            id: p.functionCall.id || `gemini_call_${state.toolCalls.length}_${Date.now()}`,
            name: p.functionCall.name,
            arguments: argsStr,
          });
        }
      }
    };

    const doRequest = async (streamMode: boolean): Promise<Response> => {
      const action = streamMode ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
      const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:${action}key=${encodeURIComponent(provider.apiKey)}`;
      let r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: this.buildTimeoutSignal(120000, opts.signal),
      });
      if (!r.ok && r.status === 400 && (body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig) {
        const nextGen = { ...(body.generationConfig as Record<string, unknown>) };
        delete nextGen.thinkingConfig;
        if (Object.keys(nextGen).length > 0) {
          body.generationConfig = nextGen;
        } else {
          delete body.generationConfig;
        }
        r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: this.buildTimeoutSignal(120000, opts.signal),
        });
      }
      return r;
    };

    const state = {
      content: '',
      reasoning: '',
      toolCalls: [] as ToolCallRecord[],
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
    };

    // Prefer streaming SSE, gracefully downgrade to non-streaming if unsupported
    let fallbackToNonStream = false;
    try {
      const streamResp = await doRequest(true);
      if (streamResp.ok && streamResp.body) {
        const reader = streamResp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        let streamCompleted = false;

        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          try {
            parseGeminiPayload(JSON.parse(payload), state);
          } catch {
            // ignore partial/malformed SSE chunk
          }
        };

        try {
          while (true) {
            const { value, done } = await readChunkWithIdleTimeout(
              reader,
              45000,
              'Gemini SSE stream idle timeout (45s)'
            );
            if (done) {
              streamCompleted = true;
              break;
            }
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const l of lines) processLine(l);
          }
        } finally {
          if (!streamCompleted) {
            reader.cancel().catch(() => {});
          }
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
        if (buf.trim()) processLine(buf);

        // If stream closed cleanly with no content/tools/usage, try non-streaming fallback once
        if (!state.content && state.toolCalls.length === 0 && state.promptTokens === 0) {
          fallbackToNonStream = true;
        }
      } else if (streamResp.status === 404 || streamResp.status === 405 || streamResp.status === 501) {
        fallbackToNonStream = true;
      } else {
        const errText = await streamResp.text().catch(() => '');
        // Only fall back on non-fatal stream errors if nothing emitted yet; throw real auth/quota errors
        if (streamResp.status === 400 || streamResp.status === 401 || streamResp.status === 403 || streamResp.status === 429) {
          throw new Error(this.sanitizeHttpError(streamResp.status, errText));
        }
        fallbackToNonStream = true;
      }
    } catch (err) {
      if (
        opts.signal?.aborted ||
        state.content.length > 0 ||
        state.toolCalls.length > 0 ||
        (err instanceof Error && /\((400|401|403|429)\)/.test(err.message))
      ) {
        throw err;
      }
      fallbackToNonStream = true;
    }

    if (fallbackToNonStream) {
      const resp = await doRequest(false);
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(this.sanitizeHttpError(resp.status, errText));
      }
      const data = await resp.json();
      parseGeminiPayload(data, state);
    }

    return {
      content: state.content,
      reasoning: state.reasoning,
      toolCalls: state.toolCalls,
      usage: {
        promptTokens: state.promptTokens,
        completionTokens: state.completionTokens,
        cachedTokens: state.cachedTokens,
      },
      model,
      providerId: provider.id,
    };
  }

  /**
   * P0-3: Local Ollama `/api/chat` with:
   * - OpenAI-format `tools` + multi-turn `tool_calls` & `role: 'tool'`
   * - Parses `message.tool_calls` into real `ToolCallRecord[]`
   * - Reads `prompt_eval_count` & `eval_count` for accurate token usage
   * - Composite AbortSignal timeout + reader.cancel() cleanup
   */
  private async callOllamaStream(
    provider: ProviderConfig,
    model: string,
    opts: StreamChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const tLevel = opts.thinkingLevel ?? 'auto';

    const formattedMessages = opts.messages.map((m) => {
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || '',
          tool_calls: m.tool_calls.map((tc) => ({
            function: {
              name: tc.name,
              arguments: safeParseToolArgs(tc.arguments),
            },
          })),
        };
      }
      if (m.role === 'tool') {
        return {
          role: 'tool',
          content: m.content || '',
        };
      }
      return {
        role: m.role,
        content: m.content || (m.images?.length ? '请查看我发送的图片。' : ''),
        ...(m.images && m.images.length > 0 ? { images: m.images.map((img) => img.base64) } : {}),
      };
    });

    const dedupedTools = dedupeTools(opts.tools);

    // Fix Ollama silent 2K/4K truncation: explicitly pass options.num_ctx aligned with budgets
    const roleSoftCap =
      opts.role === 'worker'
        ? this.configCache.budgets.workerMaxTokens || 24000
        : this.configCache.budgets.bossEoCCMaxTokens || 48000;
    const hardCap = this.configCache.budgets.hardCeilingTokens || 200000;
    const estInputTokens = Math.ceil(
      (JSON.stringify(formattedMessages).length + (dedupedTools.length > 0 ? JSON.stringify(dedupedTools).length : 0)) /
        3
    );
    const outReserve = Math.min(opts.maxTokens ?? 4096, 8192);
    const rawNumCtx = Math.max(16384, roleSoftCap + outReserve, estInputTokens + outReserve);
    const roundedNumCtx = Math.ceil(rawNumCtx / 4096) * 4096;
    const maxSafeOllamaCtx = Math.min(Math.max(16384, hardCap), 131072);
    const targetNumCtx = Math.min(roundedNumCtx, maxSafeOllamaCtx);

    const body: Record<string, unknown> = {
      model,
      messages: formattedMessages,
      stream: true,
      options: {
        num_ctx: targetNumCtx,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.maxTokens !== undefined ? { num_predict: opts.maxTokens } : {}),
      },
    };

    if (dedupedTools.length > 0) {
      body.tools = dedupedTools;
    }

    if (tLevel === 'off') body.think = false;
    else if (tLevel === 'low' || tLevel === 'medium' || tLevel === 'high') body.think = true;

    const endpoint = baseUrl.endsWith('/api/chat') ? baseUrl : `${baseUrl}/api/chat`;
    let resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: this.buildTimeoutSignal(120000, opts.signal),
    });

    if (!resp.ok && resp.status === 400) {
      const errText = await resp.text().catch(() => '');
      let retried = false;
      if (body.think !== undefined && /think/i.test(errText)) {
        delete body.think;
        retried = true;
      } else if (body.think !== undefined && !/tools/i.test(errText)) {
        delete body.think;
        retried = true;
      }
      if (body.tools !== undefined && /does not support tools/i.test(errText)) {
        delete body.tools;
        retried = true;
      }
      if (retried) {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: this.buildTimeoutSignal(120000, opts.signal),
        });
      } else {
        throw new Error(this.sanitizeHttpError(resp.status, errText));
      }
    }

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      throw new Error(this.sanitizeHttpError(resp.status, errText));
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let reasoning = '';
    const toolCalls: ToolCallRecord[] = [];
    let promptTokens = 0;
    let completionTokens = 0;

    const processLine = (l: string) => {
      if (!l.trim()) return;
      try {
        const j = JSON.parse(l);
        if (typeof j.prompt_eval_count === 'number') {
          promptTokens = j.prompt_eval_count;
        }
        if (typeof j.eval_count === 'number') {
          completionTokens = j.eval_count;
        }
        if (j.message?.thinking) {
          reasoning += j.message.thinking;
          opts.onReasoning?.(j.message.thinking);
        }
        if (j.message?.content) {
          content += j.message.content;
          opts.onToken?.(j.message.content);
        }
        if (Array.isArray(j.message?.tool_calls)) {
          for (const tc of j.message.tool_calls) {
            const name = tc?.function?.name || '';
            if (!name) continue;
            const rawArgs = tc?.function?.arguments;
            const argsStr =
              typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
            toolCalls.push({
              id: tc.id || `ollama_call_${toolCalls.length}_${Date.now()}`,
              name,
              arguments: argsStr,
            });
          }
        }
      } catch {
        // ignore malformed NDJSON line
      }
    };

    let streamCompleted = false;
    try {
      while (true) {
        const { value, done } = await readChunkWithIdleTimeout(
          reader,
          60000,
          'Ollama stream idle timeout (60s)'
        );
        if (done) {
          streamCompleted = true;
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) processLine(l);
      }
    } finally {
      if (!streamCompleted) {
        reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (buf.trim()) processLine(buf);

    const { clean, thinking } = stripThinkTags(content);
    const mergedReasoning = [reasoning.trim(), thinking].filter(Boolean).join('\n');

    return {
      content: clean,
      reasoning: mergedReasoning,
      toolCalls,
      usage: { promptTokens, completionTokens, cachedTokens: 0 },
      model,
      providerId: provider.id,
    };
  }
}
