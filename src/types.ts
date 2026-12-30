export type RoleKey = 'boss' | 'worker' | 'librarian';
export type PermissionMode = 'strict' | 'balanced' | 'autonomous';
export type ThinkingLevel = 'auto' | 'off' | 'low' | 'medium' | 'high';

export type ProviderKind = 'openai' | 'anthropic' | 'gemini' | 'ollama';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  models: string[];
  enabled: boolean;
}

export interface RoleRouteConfig {
  providerId: string;
  model: string;
  temperature: number;
  maxTokens: number;
  thinkingLevel?: ThinkingLevel;
  fastModel?: string;
  fallbackStrongModel?: string;
}

export type RoleConfig = RoleRouteConfig;

export type DocReadStrategy = 'auto' | 'economical' | 'full_first';

export interface ContextBudgetConfig {
  bossEoCCMaxTokens: number;
  bossKeepRecentTurns: number;
  workerMaxTokens: number;
  hardCeilingTokens: number;
  workerCompactEverySteps: number;
  docReadStrategy?: DocReadStrategy;
}

export interface RemoteChannelConfig {
  enabled: boolean;
  inboundToken: string;
  publicBaseUrl?: string;
  webAccessPin?: string;
  telegram: {
    enabled: boolean;
    transport?: 'polling' | 'webhook';
    botToken: string;
    chatId: string;
    webhookSecret?: string;
  };
  feishu: {
    enabled: boolean;
    mode: 'app' | 'webhook';
    appId: string;
    appSecret: string;
    encryptKey: string;
    verificationToken: string;
    defaultReceiveId: string;
    defaultReceiveIdType: 'open_id' | 'chat_id';
    webhookUrl: string;
    signSecret?: string;
  };
  qq: {
    enabled: boolean;
    mode: 'official' | 'onebot';
    transport?: 'websocket' | 'webhook';
    appId: string;
    clientSecret: string;
    sandbox?: boolean;
    defaultOpenid: string;
    onebotApiUrl: string;
    accessToken: string;
    onebotAccessToken?: string;
    targetType: 'private' | 'group';
    targetId: string;
    allowedUserIds: string[];
  };
  wechat: {
    enabled: boolean;
    mode: 'clawbot' | 'wecom_app' | 'wecom_webhook' | 'bridge';
    clawbotBaseUrl?: string;
    clawbotToken?: string;
    clawbotBotId?: string;
    clawbotUserId?: string;
    clawbotLastContextToken?: string;
    corpId: string;
    corpSecret: string;
    agentId: string;
    callbackToken: string;
    encodingAesKey: string;
    defaultToUser: string;
    webhookUrl: string;
    token: string;
    webhookSecret?: string;
    allowedSenders: string[];
  };
  openclaw: {
    enabled: boolean;
    webhookUrl: string;
    secret: string;
  };
}

export interface ProactiveConfig {
  enabled: boolean;
  intervalMinutes: number;
  watchedTopics: string[];
  authorizedFolders: string[];
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface ExternalAgentConfig {
  id: string;
  name: string;
  protocol: 'acp' | 'cli';
  command: string;
  args: string[];
  cwd?: string;
  enabled: boolean;
  description?: string;
}

export interface VoiceConfig {
  sttBaseUrl?: string;
  sttApiKey?: string;
  sttModel?: string;
  ttsMode?: 'off' | 'browser';
  ttsVoice?: string;
}

export interface DesktopConfig {
  launchAtLogin?: boolean;
  quickBarShortcut?: string;
  notifyOnTaskDone?: boolean;
  notifyOnApproval?: boolean;
}

export interface LocalMcpServerConfig {
  enabled?: boolean;
  token?: string;
}

export interface BrowserEngineConfig {
  mode?: 'auto' | 'custom';
  executablePath?: string;
  presetId?: string;
}

export interface DetectedBrowserOption {
  id: string;
  name: string;
  executablePath: string;
  category: 'system' | 'fingerprint' | 'playwright';
  installed: boolean;
  description?: string;
  downloadUrl?: string;
  installHint?: string;
}

export interface LocalRuntimeProbeResult {
  id: 'ollama' | 'lmstudio';
  name: string;
  baseUrl: string;
  kind: 'ollama' | 'openai';
  running: boolean;
  models: string[];
}

export interface WatcherRule {
  id: string;
  name: string;
  kind: 'folder' | 'webpage';
  enabled: boolean;
  target: string;
  pattern?: string;
  intervalMinutes: number;
  prompt: string;
  pushRemote?: boolean;
  lastHash?: string;
  lastCheckedAt?: string;
  lastTriggeredAt?: string;
  lastError?: string;
  triggerCount: number;
}

export interface AppConfig {
  version: number;
  userName: string;
  assistantName: string;
  personaStyle?: string;
  permissionMode?: PermissionMode;
  advancedMode?: boolean;
  providers: ProviderConfig[];
  roles: Record<RoleKey, RoleRouteConfig>;
  budgets: ContextBudgetConfig;
  proactive: ProactiveConfig;
  remote: RemoteChannelConfig;
  externalAgents?: ExternalAgentConfig[];
  mcpServers?: McpServerConfig[];
  voice?: VoiceConfig;
  desktop?: DesktopConfig;
  mcpServer?: LocalMcpServerConfig;
  browser?: BrowserEngineConfig;
  watchers?: WatcherRule[];
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: string;
}

export interface ImageAttachment {
  name: string;
  mimeType: string;
  url: string;
  filePath?: string;
  size?: number;
}

export interface FileAttachment {
  name: string;
  mimeType?: string;
  filePath: string;
  size?: number;
}

export interface ChatImageInput {
  mimeType: string;
  base64: string;
  name?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: ChatImageInput[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCallRecord[];
}

export interface SessionTurn {
  turnId: string;
  seq: number;
  timestamp: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'tool' | 'system_notice';
  content: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  reasoning?: string;
  toolCalls?: ToolCallRecord[];
  toolCallId?: string;
  toolName?: string;
  statusPills?: string[];
  recalledMemories?: string[];
  artifacts?: string[];
  source?: 'web' | 'remote' | 'idea' | 'worker_callback';
  tokensEstimate: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  turnCount: number;
  preview?: string;
}

export type VolumeName = 'people' | 'projects' | 'preferences' | 'assets' | 'episodes';

export interface MemoryFactItem {
  id: number;
  volume: VolumeName;
  subject: string;
  scope?: string;
  relation?: string;
  fact: string;
  constraintText?: string;
  ref?: string;
  superseded: boolean;
  replacedDate?: string;
  validFrom?: string;
  validTo?: string;
  importance?: number;
  linkedFactIds?: number[];
  updatedAt?: string;
}

export interface FrasEntry {
  id: string;
  volume: VolumeName;
  f: string;
  r: string;
  a: string;
  s: string;
  ref: string;
  replacedBy?: string;
  updatedAt: string;
}

export interface HandoverBrief {
  version: number;
  timestamp: string;
  stepAt: number;
  goalAndConstraints: string;
  verifiedFacts: string;
  progressAndSubtasks: string;
  changedFilesAndArtifacts: string;
  verificationResults: string;
  failedApproaches: string;
  nextAction: string;
  rawMarkdown: string;
}

export interface LocalPluginInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  filePath: string;
  enabled: boolean;
  loaded: boolean;
  toolNames: string[];
  lastError?: string;
  updatedAt: string;
}

export interface ScheduleJob {
  id: string;
  title: string;
  kind: 'once' | 'cron';
  cron?: string;
  runAt?: string;
  action: 'reminder' | 'agent_task';
  prompt: string;
  pushRemote: boolean;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  lastRunSummary?: string;
  runCount: number;
  humanSchedule?: string;
}

export interface TaskSteeringEntry {
  text: string;
  timestamp: string;
  delivered: boolean;
}

export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface TaskRecord {
  id: string;
  title: string;
  goal: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  currentStep: number;
  maxSteps: number;
  currentAction: string;
  activeContextTokens: number;
  peakContextTokens: number;
  compactionCount: number;
  tokensSavedEstimate: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  latestHandover?: HandoverBrief;
  handoverHistory: string[];
  artifacts: ArtifactRecord[];
  steeringLog?: TaskSteeringEntry[];
  summary?: string;
  error?: string;
  source?: 'web' | 'remote' | 'idea';
  snapshotCount?: number;
  rolledBack?: boolean;
}

export interface FileSnapshotRecord {
  id: string;
  taskId: string;
  targetPath: string;
  movedToPath?: string;
  existedBefore: boolean;
  backupPath?: string;
  afterHash?: string;
  afterMtimeMs?: number;
  skippedBackupReason?: string;
  createdAt: string;
  action: 'write' | 'edit' | 'move' | 'delete';
  diffPreview?: string;
}

export interface ArtifactRecord {
  id: string;
  taskId?: string;
  title: string;
  kind: 'markdown' | 'csv' | 'html' | 'json' | 'image' | 'text';
  filePath: string;
  relativePath: string;
  createdAt: string;
  previewText?: string;
}

export type SafetyTier = 'green' | 'yellow' | 'red';

export interface ApprovalRequest {
  id: string;
  taskId?: string;
  taskTitle?: string;
  toolName: string;
  tier: SafetyTier;
  actionSummary: string;
  args: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt?: string;
  note?: string;
  shortCode?: string;
  diffPreview?: string;
  taintReason?: string;
}

export interface IdeaCard {
  id: string;
  title: string;
  description: string;
  suggestedGoal: string;
  reason: string;
  status: 'active' | 'accepted' | 'dismissed';
  createdAt: string;
  taskId?: string;
}

export interface UsageMetrics {
  totalRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  totalCompactions: number;
  estimatedTokensSaved: number;
  estimatedCostUsd: number;
  byRole: Record<RoleKey, {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  }>;
  daily: Record<string, {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    tokensSaved: number;
  }>;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolContext {
  actor: 'boss' | 'worker';
  sessionId: string;
  taskId?: string;
  step?: number;
}
