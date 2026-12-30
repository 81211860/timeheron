import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  AlertCircle,
  Zap,
  Plus,
  Coins,
  Shield,
  Lock,
  Minimize2,
  Database,
  Cpu,
  Terminal,
  RefreshCw,
  Trash2,
  Plug,
  BookOpen,
  Puzzle,
  Code2,
  Sparkles,
  Mic,
  Monitor,
  Copy,
  Check,
  KeyRound,
  FolderOpen,
  Share2,
  Save,
  Globe,
  ExternalLink,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import type {
  AppConfig,
  DiscoveredExternalAgent,
  ExternalAgentConfig,
  LocalPluginInfo,
  LocalRuntimeProbeResult,
  McpServerClientConfig,
  McpServerRuntimeStatus,
  PermissionMode,
  ProviderConfig,
  ProviderKind,
  RoleKey,
  SkillSummary,
  SystemPathsInfo,
  ThinkingLevel,
  UsageMetrics,
} from '../types';
import { isMaskedSecretValue } from '../utils';
import { ConfirmDialog } from './ConfirmDialog';
import { BrowserKernelPicker } from './BrowserKernelPicker';
import { PROVIDER_KEY_LINKS } from './OnboardingCard';

const PRIMARY_PROVIDER_IDS = new Set([
  'deepseek_official',
  'siliconflow',
  'dashscope',
  'zhipu',
  'moonshot',
  'ollama_local',
  'lmstudio_local',
]);

interface ProviderDraft {
  baseUrl: string;
  apiKey: string;
  modelsText: string;
  dirty: boolean;
}

export function SettingsCenter({
  config,
  metrics,
  initialTab,
  onSaveConfig,
}: {
  config: AppConfig | null;
  metrics: UsageMetrics | null;
  initialTab?: 'general' | 'providers' | 'extensions';
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
}) {
  const [settingsTab, setSettingsTab] = useState<'general' | 'providers' | 'extensions'>(initialTab || 'general');
  const [showMcpToken, setShowMcpToken] = useState(false);
  const [showExtraProviders, setShowExtraProviders] = useState(false);
  const [localRuntimes, setLocalRuntimes] = useState<LocalRuntimeProbeResult[]>([]);
  const [enablingLocalId, setEnablingLocalId] = useState<string | null>(null);
  const advancedMode = Boolean(config?.advancedMode);

  useEffect(() => {
    if (initialTab) {
      if (initialTab === 'extensions' && !advancedMode) setSettingsTab('general');
      else setSettingsTab(initialTab);
    }
  }, [initialTab, advancedMode]);

  useEffect(() => {
    if (!advancedMode && settingsTab === 'extensions') {
      setSettingsTab('general');
    }
  }, [advancedMode, settingsTab]);

  useEffect(() => {
    if (settingsTab !== 'providers') return;
    let active = true;
    fetch('/api/providers/detect-local')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d?.ok || !Array.isArray(d.runtimes)) return;
        setLocalRuntimes((d.runtimes as LocalRuntimeProbeResult[]).filter((rt) => rt.running && rt.models.length > 0));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [settingsTab]);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; msg: string; loading?: boolean }>>({});
  const [savedTip, setSavedTip] = useState<string>('');

  // Personalization local drafts (P0-5: never clobber user typing)
  const [profileDraft, setProfileDraft] = useState({ userName: '', assistantName: '', personaStyle: '' });
  const profileFocusedRef = useRef(false);

  // Voice STT / TTS local drafts (FEAT-5 + P0-5)
  const [voiceDraft, setVoiceDraft] = useState({
    sttBaseUrl: '',
    sttApiKey: '',
    sttModel: '',
    ttsMode: 'browser' as 'off' | 'browser',
    ttsVoice: '',
  });
  const voiceFocusedRef = useRef(false);

  // Desktop Electron settings (UX-4)
  const isDesktop = typeof window !== 'undefined' && Boolean(window.timeheronDesktop?.isDesktop);
  const [loginItemEnabled, setLoginItemEnabled] = useState(false);
  const [quickBarShortcut, setQuickBarShortcut] = useState('CommandOrControl+Shift+Space');
  const [shortcutSaved, setShortcutSaved] = useState('');

  // Providers local drafts (P0-5: preserve commas & masked API keys)
  const [providerDrafts, setProviderDrafts] = useState<Record<string, ProviderDraft>>({});
  const [customName, setCustomName] = useState('');
  const [customKind, setCustomKind] = useState<ProviderKind>('openai');
  const [customUrl, setCustomUrl] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [customModel, setCustomModel] = useState('');

  // External Agents
  const [extAgents, setExtAgents] = useState<DiscoveredExternalAgent[]>([]);
  const [scanningAgents, setScanningAgents] = useState(false);
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentCmd, setNewAgentCmd] = useState('');
  const [newAgentArgs, setNewAgentArgs] = useState('--acp');
  const [newAgentProto, setNewAgentProto] = useState<'acp' | 'cli'>('acp');

  // MCP Clients & Skills
  const [mcpStatuses, setMcpStatuses] = useState<McpServerRuntimeStatus[]>([]);
  const [skillsList, setSkillsList] = useState<SkillSummary[]>([]);
  const [mcpSyncing, setMcpSyncing] = useState(false);
  const [mcpJsonInput, setMcpJsonInput] = useState('');
  const [mcpImportMsg, setMcpImportMsg] = useState('');

  // Local MCP Server Host (FEAT-2)
  const [localMcpConfig, setLocalMcpConfig] = useState<McpServerClientConfig | null>(null);
  const [mcpCopied, setMcpCopied] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);

  // Local Plugins & System Paths (UX-3)
  const [localPlugins, setLocalPlugins] = useState<LocalPluginInfo[]>([]);
  const [systemPaths, setSystemPaths] = useState<SystemPathsInfo>({});
  const [pluginBusy, setPluginBusy] = useState(false);
  const [viewingSource, setViewingSource] = useState<{ id: string; code: string } | null>(null);

  // Unified destructive confirmation dialog
  const [confirmState, setConfirmState] = useState<
    | null
    | { kind: 'delete_provider'; id: string; name: string }
    | { kind: 'delete_plugin'; id: string; name: string }
    | { kind: 'rotate_mcp_token' }
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const flashSaved = (msg = '已保存') => {
    setSavedTip(msg);
    setTimeout(() => setSavedTip((prev) => (prev === msg ? '' : prev)), 1800);
  };

  // Sync non-dirty local drafts from server config
  useEffect(() => {
    if (!config) return;
    if (!profileFocusedRef.current) {
      setProfileDraft({
        userName: config.userName || '',
        assistantName: config.assistantName || '',
        personaStyle: config.personaStyle || '',
      });
    }
    if (!voiceFocusedRef.current) {
      setVoiceDraft({
        sttBaseUrl: config.voice?.sttBaseUrl || '',
        sttApiKey: isMaskedSecretValue(config.voice?.sttApiKey) ? '' : config.voice?.sttApiKey || '',
        sttModel: config.voice?.sttModel || '',
        ttsMode: config.voice?.ttsMode === 'off' ? 'off' : 'browser',
        ttsVoice: config.voice?.ttsVoice || '',
      });
    }
    setProviderDrafts((prev) => {
      const next: Record<string, ProviderDraft> = {};
      for (const p of config.providers) {
        const cur = prev[p.id];
        if (cur?.dirty) {
          next[p.id] = cur;
        } else {
          next[p.id] = {
            baseUrl: p.baseUrl || '',
            apiKey: isMaskedSecretValue(p.apiKey) ? '' : p.apiKey || '',
            modelsText: (p.models || []).join(', '),
            dirty: false,
          };
        }
      }
      return next;
    });
  }, [config]);

  const loadMcpAndSkills = useCallback(async () => {
    try {
      const r = await fetch('/api/mcp/status');
      const d = await r.json();
      if (Array.isArray(d.servers)) setMcpStatuses(d.servers);
      if (Array.isArray(d.skills)) setSkillsList(d.skills);
    } catch {
      // ignore
    }
  }, []);

  const loadLocalMcpServerConfig = useCallback(async () => {
    try {
      const r = await fetch('/api/mcp-server/config');
      if (!r.ok) return;
      const d = await r.json();
      const cfg = d.config || d;
      if (cfg && typeof cfg.url === 'string') {
        setLocalMcpConfig({
          enabled: Boolean(cfg.enabled),
          url: cfg.url,
          token: String(cfg.token || ''),
          mcpJson: String(cfg.mcpJson || ''),
        });
      }
    } catch {
      // ignore
    }
  }, []);

  const loadSystemPaths = useCallback(async () => {
    try {
      const r = await fetch('/api/system/paths');
      if (!r.ok) return;
      const d = await r.json();
      setSystemPaths((d.paths || d) as SystemPathsInfo);
    } catch {
      // ignore
    }
  }, []);

  const scanExternalAgents = useCallback(async () => {
    setScanningAgents(true);
    try {
      const r = await fetch('/api/agents/external');
      const d = await r.json();
      if (Array.isArray(d.agents)) setExtAgents(d.agents);
    } finally {
      setScanningAgents(false);
    }
  }, []);

  const loadLocalPlugins = useCallback(async () => {
    try {
      const r = await fetch('/api/plugins');
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
      if (d.pluginsDir) {
        setSystemPaths((prev) => ({ ...prev, pluginsDir: prev.pluginsDir || d.pluginsDir }));
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void scanExternalAgents();
    void loadMcpAndSkills();
    void loadLocalPlugins();
    void loadLocalMcpServerConfig();
    void loadSystemPaths();
  }, [scanExternalAgents, loadMcpAndSkills, loadLocalPlugins, loadLocalMcpServerConfig, loadSystemPaths]);

  useEffect(() => {
    if (!isDesktop || !window.timeheronDesktop) return;
    void window.timeheronDesktop.getLoginItem().then(setLoginItemEnabled);
    void window.timeheronDesktop.getQuickBarShortcut().then((s) => {
      if (s) setQuickBarShortcut(s);
    });
  }, [isDesktop]);

  if (!config) return <div className="p-6 text-xs text-[var(--text-muted)]">加载设置中…</div>;

  const saveProfileDraft = async () => {
    profileFocusedRef.current = false;
    if (
      profileDraft.userName === config.userName &&
      profileDraft.assistantName === config.assistantName &&
      profileDraft.personaStyle === (config.personaStyle || '')
    ) {
      return;
    }
    await onSaveConfig({
      userName: profileDraft.userName,
      assistantName: profileDraft.assistantName,
      personaStyle: profileDraft.personaStyle,
    });
    flashSaved();
  };

  const saveVoiceDraft = async (overrideTtsMode?: 'off' | 'browser') => {
    voiceFocusedRef.current = false;
    const nextVoice = {
      ...config.voice,
      sttBaseUrl: voiceDraft.sttBaseUrl.trim(),
      sttModel: voiceDraft.sttModel.trim(),
      ttsMode: overrideTtsMode ?? voiceDraft.ttsMode,
      ttsVoice: voiceDraft.ttsVoice.trim(),
      ...(voiceDraft.sttApiKey.trim() ? { sttApiKey: voiceDraft.sttApiKey.trim() } : {}),
    };
    await onSaveConfig({ voice: nextVoice });
    if (voiceDraft.sttApiKey.trim()) {
      setVoiceDraft((p) => ({ ...p, sttApiKey: '' }));
    }
    flashSaved();
  };

  const syncMcpNow = async () => {
    setMcpSyncing(true);
    try {
      const r = await fetch('/api/mcp/sync', { method: 'POST' });
      const d = await r.json();
      if (Array.isArray(d.servers)) setMcpStatuses(d.servers);
    } finally {
      setMcpSyncing(false);
    }
  };

  const handleImportMcpJson = async () => {
    if (!mcpJsonInput.trim()) return;
    setMcpImportMsg('');
    setMcpSyncing(true);
    try {
      const r = await fetch('/api/mcp/import-json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ json: mcpJsonInput }),
      });
      const d = await r.json();
      if (d.ok) {
        setMcpImportMsg(`已导入 ${d.imported} 个 MCP Server`);
        setMcpJsonInput('');
        if (Array.isArray(d.servers)) setMcpStatuses(d.servers);
        if (d.config) await onSaveConfig({ mcpServers: d.config.mcpServers });
      } else {
        setMcpImportMsg(d.error || '导入失败');
      }
    } finally {
      setMcpSyncing(false);
    }
  };

  const removeMcpServer = async (id: string) => {
    await onSaveConfig({ mcpServers: (config.mcpServers || []).filter((s) => s.id !== id) });
    setTimeout(() => void loadMcpAndSkills(), 300);
  };

  const syncLocalPlugins = async () => {
    setPluginBusy(true);
    try {
      const r = await fetch('/api/plugins/sync', { method: 'POST' });
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
    } finally {
      setPluginBusy(false);
    }
  };

  const installStarterPlugin = async () => {
    setPluginBusy(true);
    try {
      const r = await fetch('/api/plugins/starter', { method: 'POST' });
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
    } finally {
      setPluginBusy(false);
    }
  };

  const toggleLocalPlugin = async (id: string, enabled: boolean) => {
    setPluginBusy(true);
    try {
      const r = await fetch(`/api/plugins/${id}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
    } finally {
      setPluginBusy(false);
    }
  };

  const reloadLocalPlugin = async (id: string) => {
    setPluginBusy(true);
    try {
      const r = await fetch(`/api/plugins/${id}/reload`, { method: 'POST' });
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
    } finally {
      setPluginBusy(false);
    }
  };

  const viewPluginSource = async (id: string) => {
    const r = await fetch(`/api/plugins/${id}/source`);
    const d = await r.json();
    if (d.ok && typeof d.code === 'string') {
      setViewingSource({ id, code: d.code });
    }
  };

  const addCustomExternalAgent = async () => {
    if (!newAgentName.trim() || !newAgentCmd.trim()) return;
    const item: ExternalAgentConfig = {
      id: `custom_acp_${Date.now()}`,
      name: newAgentName.trim(),
      protocol: newAgentProto,
      command: newAgentCmd.trim(),
      args: newAgentArgs.trim() ? newAgentArgs.trim().split(/\s+/) : [],
      enabled: true,
      description: `自定义 ${newAgentProto.toUpperCase()} 本机智能体`,
    };
    await onSaveConfig({ externalAgents: [...(config.externalAgents || []), item] });
    setNewAgentName('');
    setNewAgentCmd('');
    setNewAgentArgs('--acp');
    await scanExternalAgents();
  };

  const removeCustomExternalAgent = async (id: string) => {
    await onSaveConfig({
      externalAgents: (config.externalAgents || []).filter((a) => a.id !== id),
    });
    await scanExternalAgents();
  };

  const isProviderConfigured = (prov: ProviderConfig): boolean =>
    prov.enabled &&
    (Boolean(prov.apiKey) ||
      prov.kind === 'ollama' ||
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(prov.baseUrl || ''));

  const buildAutoReboundRoles = (
    nextProviders: ProviderConfig[],
    target: ProviderConfig
  ): AppConfig['roles'] | undefined => {
    if (!isProviderConfigured(target) || !target.models?.length) return undefined;
    const defaultModel = target.models[0];
    let changed = false;
    const nextRoles = { ...config.roles };
    (['boss', 'worker', 'librarian'] as const).forEach((rk) => {
      const curRoute = nextRoles[rk];
      const curProv = nextProviders.find((x) => x.id === curRoute.providerId);
      if (!curProv || !isProviderConfigured(curProv)) {
        nextRoles[rk] = { ...curRoute, providerId: target.id, model: defaultModel };
        changed = true;
      }
    });
    return changed ? nextRoles : undefined;
  };

  const updateProvider = async (id: string, patch: Partial<ProviderConfig>) => {
    const next = config.providers.map((p) => (p.id === id ? { ...p, ...patch } : p));
    const target = next.find((p) => p.id === id);
    const nextRoles = target && patch.enabled ? buildAutoReboundRoles(next, target) : undefined;
    await onSaveConfig({ providers: next, ...(nextRoles ? { roles: nextRoles } : {}) });
  };

  const commitProviderDraft = async (
    p: ProviderConfig,
    extraPatch?: Partial<ProviderConfig>
  ): Promise<ProviderConfig> => {
    const draft = providerDrafts[p.id];
    const parsedModels = draft
      ? draft.modelsText.split(/[,，]+/).map((s) => s.trim()).filter(Boolean)
      : p.models;
    const nextBaseUrl = (extraPatch?.baseUrl ?? (draft ? draft.baseUrl.trim() : p.baseUrl)).trim();
    const enteredKey = draft?.apiKey.trim() || '';
    const nextApiKey = extraPatch?.apiKey ?? (enteredKey || p.apiKey);
    const nextModels =
      extraPatch?.models && extraPatch.models.length > 0
        ? extraPatch.models
        : parsedModels.length > 0
          ? parsedModels
          : p.models;

    const hasAnyEnabled = config.providers.some((x) => isProviderConfigured(x));
    const isLocalKeyless =
      p.kind === 'ollama' || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(nextBaseUrl);
    const shouldAutoEnable =
      extraPatch?.enabled !== undefined
        ? extraPatch.enabled
        : p.enabled || (!hasAnyEnabled && (Boolean(enteredKey) || isLocalKeyless));

    const updatedProvider: ProviderConfig = {
      ...p,
      ...extraPatch,
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      models: nextModels,
      enabled: shouldAutoEnable,
    };

    if (!draft?.dirty && !extraPatch) {
      return updatedProvider;
    }

    const nextProviders = config.providers.map((item) => (item.id === p.id ? updatedProvider : item));
    const nextRoles = buildAutoReboundRoles(nextProviders, updatedProvider);
    await onSaveConfig({
      providers: nextProviders,
      ...(nextRoles ? { roles: nextRoles } : {}),
    });

    setProviderDrafts((prev) => ({
      ...prev,
      [p.id]: {
        baseUrl: updatedProvider.baseUrl,
        apiKey: '',
        modelsText: updatedProvider.models.join(', '),
        dirty: false,
      },
    }));
    flashSaved(
      shouldAutoEnable && !p.enabled
        ? `${p.name} 已保存并自动启用`
        : `${p.name} 已保存`
    );
    return updatedProvider;
  };

  const handleTest = async (p: ProviderConfig) => {
    const draft = providerDrafts[p.id];
    const enteredKey = draft?.apiKey.trim() || '';
    // Commit unsaved draft first and keep the fresh provider object (never read stale `config.providers`!)
    const latest = draft?.dirty ? await commitProviderDraft(p) : p;
    const baseUrl = latest.baseUrl.trim();
    const apiKey = enteredKey || latest.apiKey;
    const firstModel = latest.models[0] || p.models[0];

    setTestResults((prev) => ({ ...prev, [p.id]: { ok: true, msg: '测速连通中…', loading: true } }));
    try {
      const r = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: p.id, kind: p.kind, baseUrl, apiKey, model: firstModel }),
      });
      const d = await r.json();
      if (d.ok) {
        const discoveredModels = Array.isArray(d.models) && d.models.length > 0 ? d.models : latest.models;
        const enabledProvider: ProviderConfig = {
          ...latest,
          apiKey,
          models: discoveredModels,
          enabled: true,
        };
        const nextProviders = config.providers.map((item) => (item.id === p.id ? enabledProvider : item));
        const nextRoles = buildAutoReboundRoles(nextProviders, enabledProvider);
        await onSaveConfig({
          providers: nextProviders,
          ...(nextRoles ? { roles: nextRoles } : {}),
        });
        setProviderDrafts((prev) => ({
          ...prev,
          [p.id]: {
            baseUrl: enabledProvider.baseUrl,
            apiKey: '',
            modelsText: discoveredModels.join(', '),
            dirty: false,
          },
        }));
        setTestResults((prev) => ({
          ...prev,
          [p.id]: { ok: true, msg: `已连通并启用 (${d.latencyMs}ms) · 发现 ${discoveredModels.length || 1} 个模型 · 回复: ${d.reply}` },
        }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [p.id]: { ok: false, msg: d.error || '连通失败' },
        }));
      }
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [p.id]: { ok: false, msg: e instanceof Error ? e.message : String(e) },
      }));
    }
  };

  const addCustomProvider = async () => {
    if (!customName.trim() || !customUrl.trim()) return;
    const defaultModel =
      customKind === 'anthropic'
        ? 'claude-3-7-sonnet-latest'
        : customKind === 'gemini'
          ? 'gemini-2.5-flash'
          : customKind === 'ollama'
            ? 'qwen2.5:14b'
            : 'gpt-4o-mini';
    const newP: ProviderConfig = {
      id: `custom_${Date.now()}`,
      name: customName.trim(),
      kind: customKind,
      baseUrl: customUrl.trim(),
      apiKey: customKey.trim(),
      models: customModel ? customModel.split(/[,，]+/).map((s) => s.trim()).filter(Boolean) : [defaultModel],
      enabled: true,
    };
    await onSaveConfig({ providers: [...config.providers, newP] });
    setCustomName('');
    setCustomUrl('');
    setCustomKey('');
    setCustomModel('');
    flashSaved('已添加渠道');
  };

  const handleConfirmDestructive = async () => {
    if (!confirmState) return;
    setConfirmBusy(true);
    try {
      if (confirmState.kind === 'delete_provider') {
        const remaining = config.providers.filter((p) => p.id !== confirmState.id);
        await onSaveConfig({ providers: remaining });
        flashSaved(`已删除渠道 ${confirmState.name}`);
      } else if (confirmState.kind === 'delete_plugin') {
        setPluginBusy(true);
        try {
          const r = await fetch(`/api/plugins/${confirmState.id}`, { method: 'DELETE' });
          const d = await r.json();
          if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
          if (viewingSource?.id === confirmState.id) setViewingSource(null);
        } finally {
          setPluginBusy(false);
        }
      } else if (confirmState.kind === 'rotate_mcp_token') {
        setRotatingToken(true);
        try {
          const r = await fetch('/api/mcp-server/rotate-token', { method: 'POST' });
          if (r.ok) {
            await loadLocalMcpServerConfig();
            flashSaved('Token 已轮换');
          }
        } finally {
          setRotatingToken(false);
        }
      }
    } finally {
      setConfirmBusy(false);
      setConfirmState(null);
    }
  };

  const enabledProviders = config.providers.filter((p) => p.enabled || p.apiKey);

  const renderRoleCard = (role: RoleKey, title: string) => {
    const r = config.roles[role];
    const selectedProv = config.providers.find((p) => p.id === r.providerId) || config.providers[0];
    const modelOptions = Array.from(
      new Set([...(selectedProv?.models || []), r.model, r.fastModel, r.fallbackStrongModel].filter(Boolean) as string[])
    );

    return (
      <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] flex flex-col justify-between gap-3">
        <div className="text-sm font-semibold text-[var(--text-main)]">{title}</div>
        <div className="space-y-2 text-xs">
          <select
            value={r.providerId}
            aria-label={`${title}渠道`}
            onChange={(e) => {
              const p = config.providers.find((x) => x.id === e.target.value);
              void onSaveConfig({
                roles: {
                  ...config.roles,
                  [role]: { ...r, providerId: e.target.value, model: p?.models[0] || r.model },
                },
              });
            }}
            className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] truncate"
          >
            {(enabledProviders.length > 0 ? enabledProviders : config.providers).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={r.model}
            aria-label={`${title}主模型`}
            onChange={(e) =>
              void onSaveConfig({
                roles: { ...config.roles, [role]: { ...r, model: e.target.value } },
              })
            }
            className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] truncate"
          >
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <select
            value={r.thinkingLevel ?? (role === 'librarian' ? 'off' : 'auto')}
            aria-label={`${title}思考强度`}
            onChange={(e) =>
              void onSaveConfig({
                roles: {
                  ...config.roles,
                  [role]: { ...r, thinkingLevel: e.target.value as ThinkingLevel },
                },
              })
            }
            className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] truncate"
          >
            <option value="auto">思考：自动</option>
            <option value="off">思考：关闭</option>
            <option value="low">思考：低</option>
            <option value="medium">思考：中</option>
            <option value="high">思考：高</option>
          </select>

          {/* TECH-6: Optional Fast Model (boss casual fast-path only) & Fallback Strong Model Cascade */}
          {role === 'boss' && (
            <select
              value={r.fastModel || ''}
              aria-label={`${title}快模型`}
              onChange={(e) =>
                void onSaveConfig({
                  roles: {
                    ...config.roles,
                    [role]: { ...r, fastModel: e.target.value || undefined },
                  },
                })
              }
              className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] truncate"
            >
              <option value="">闲聊快模型：未指定</option>
              {modelOptions.map((m) => (
                <option key={`fast_${m}`} value={m}>
                  快模型：{m}
                </option>
              ))}
            </select>
          )}

          <select
            value={r.fallbackStrongModel || ''}
            aria-label={`${title}强兜底模型`}
            onChange={(e) =>
              void onSaveConfig({
                roles: {
                  ...config.roles,
                  [role]: { ...r, fallbackStrongModel: e.target.value || undefined },
                },
              })
            }
            className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] truncate"
          >
            <option value="">强兜底：未指定</option>
            {modelOptions.map((m) => (
              <option key={`strong_${m}`} value={m}>
                强兜底：{m}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  };

  const currentPerm: PermissionMode = config.permissionMode || 'balanced';
  const strat = config.budgets.docReadStrategy || 'auto';
  const sweetRatio = strat === 'full_first' ? 0.7 : strat === 'economical' ? 0.25 : 0.55;
  const sweetSpotK = Math.round(((config.budgets.hardCeilingTokens || 200000) * sweetRatio) / 1000);

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">设置</h1>
            {savedTip && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[var(--sage-soft)] text-[var(--sage-text)] text-xs font-medium">
                <Check className="w-3 h-3" /> {savedTip}
              </span>
            )}
          </div>
          <div role="tablist" aria-label="设置分组" className="apple-segmented flex-wrap">
            {(
              [
                ['general', '通用与模型'],
                ['providers', '模型渠道'],
                ...(advancedMode ? ([['extensions', '扩展与插件']] as const) : []),
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={settingsTab === id}
                onClick={() => setSettingsTab(id)}
                className="apple-segmented-btn"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {settingsTab === 'general' && (
          <div className="space-y-5">
            {metrics && (
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
                <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
                  <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                    <Coins className="w-3.5 h-3.5 text-[var(--accent-text)]" /> 累计费用
                  </div>
                  <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)] tabular-nums">
                    ${metrics.estimatedCostUsd.toFixed(4)}
                  </div>
                  <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 tabular-nums">
                    共 {metrics.totalRequests} 次调用
                  </div>
                </div>
                <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
                  <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                    <Minimize2 className="w-3.5 h-3.5 text-[var(--sage-text)]" /> 上下文压缩
                  </div>
                  <div className="text-xl font-semibold mt-1.5 text-[var(--sage-text)] tabular-nums">
                    {metrics.totalCompactions} 次
                  </div>
                  <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 tabular-nums">
                    省下 {(metrics.estimatedTokensSaved / 1000).toFixed(1)}K tokens
                  </div>
                </div>
                <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
                  <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                    <Database className="w-3.5 h-3.5 text-[var(--text-muted)]" /> 输入
                  </div>
                  <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)] tabular-nums">
                    {(metrics.totalPromptTokens / 1000).toFixed(1)}K
                  </div>
                  <div className="text-[11.5px] text-[var(--sage-text)] mt-0.5 tabular-nums">
                    缓存命中 {(metrics.totalCachedTokens / 1000).toFixed(1)}K
                  </div>
                </div>
                <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
                  <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)]" /> 输出
                  </div>
                  <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)] tabular-nums">
                    {(metrics.totalCompletionTokens / 1000).toFixed(1)}K
                  </div>
                </div>
              </div>
            )}

            {/* Personalization (Local Draft + Blur Save) */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
              <div className="flex items-center justify-between">
                <div className="text-sm font-semibold text-[var(--text-main)]">个性化</div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">怎么称呼你</label>
                  <input
                    value={profileDraft.userName}
                    onFocus={() => {
                      profileFocusedRef.current = true;
                    }}
                    onChange={(e) => setProfileDraft((p) => ({ ...p, userName: e.target.value }))}
                    onBlur={() => void saveProfileDraft()}
                    placeholder="如：时间鹤 / Alex / 你"
                    className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">助理名字</label>
                  <input
                    value={profileDraft.assistantName}
                    onFocus={() => {
                      profileFocusedRef.current = true;
                    }}
                    onChange={(e) => setProfileDraft((p) => ({ ...p, assistantName: e.target.value }))}
                    onBlur={() => void saveProfileDraft()}
                    placeholder="TimeHeron"
                    className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">说话风格</label>
                  <input
                    value={profileDraft.personaStyle}
                    onFocus={() => {
                      profileFocusedRef.current = true;
                    }}
                    onChange={(e) => setProfileDraft((p) => ({ ...p, personaStyle: e.target.value }))}
                    onBlur={() => void saveProfileDraft()}
                    placeholder="如：干脆、少废话"
                    className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>
              </div>
            </div>

            {/* Autonomy & Permission Mode */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
              <div className="text-sm font-semibold text-[var(--text-main)]">权限</div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                {(
                  [
                    { id: 'strict' as PermissionMode, title: '保守确认', icon: Lock, desc: '改文件、执行命令前都先问你' },
                    { id: 'balanced' as PermissionMode, title: '标准护栏', icon: Shield, desc: '工作区内自动处理，其余先问你' },
                    { id: 'autonomous' as PermissionMode, title: '完全自主', icon: Zap, desc: '不再询问，系统目录和支付仍受保护' },
                  ]
                ).map((item) => {
                  const Icon = item.icon;
                  const active = currentPerm === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void onSaveConfig({ permissionMode: item.id })}
                      className={`text-left p-4 rounded-xl border transition-all cursor-pointer space-y-1.5 apple-press ${
                        active
                          ? item.id === 'autonomous'
                            ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)]'
                            : 'border-[var(--sage)] bg-[var(--sage-soft)]'
                          : 'border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                          <Icon
                            className={`w-3.5 h-3.5 ${
                              item.id === 'autonomous' ? 'text-[var(--accent-text)]' : 'text-[var(--sage-text)]'
                            }`}
                          />
                          {item.title}
                        </span>
                        {active && (
                          <span
                            className={`text-[10.5px] px-2 py-0.5 rounded-full font-medium text-white ${
                              item.id === 'autonomous' ? 'bg-[var(--accent)]' : 'bg-[var(--sage)]'
                            }`}
                          >
                            当前
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[var(--text-muted)]">{item.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Model Selection (Simplified single picker for beginners; full 3-role + budgets in advancedMode) */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-5 shadow-[var(--shadow-card)]">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)]">
                  {advancedMode ? '模型分配与上下文预算' : '当前模型'}
                </div>
                {!advancedMode && (
                  <button
                    type="button"
                    onClick={() => setSettingsTab('providers')}
                    className="text-xs text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    管理渠道与 Key →
                  </button>
                )}
              </div>

              {advancedMode ? (
                <>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {renderRoleCard('boss', '主对话')}
                    {renderRoleCard('worker', '后台任务')}
                    {renderRoleCard('librarian', '记忆整理')}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 pt-4 border-t border-[var(--border-soft)] text-xs">
                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-[var(--text-secondary)]">主对话压缩阈值</span>
                        <span className="font-semibold text-[var(--accent-text)] tabular-nums">
                          {(config.budgets.bossEoCCMaxTokens / 1000).toFixed(0)}K
                        </span>
                      </div>
                      <input
                        type="range"
                        min={12000}
                        max={100000}
                        step={4000}
                        value={config.budgets.bossEoCCMaxTokens}
                        onChange={(e) =>
                          void onSaveConfig({ budgets: { ...config.budgets, bossEoCCMaxTokens: Number(e.target.value) } })
                        }
                        className="w-full accent-[var(--accent)]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-[var(--text-secondary)]">后台任务压缩阈值</span>
                        <span className="font-semibold text-[var(--sage-text)] tabular-nums">
                          {(config.budgets.workerMaxTokens / 1000).toFixed(0)}K
                        </span>
                      </div>
                      <input
                        type="range"
                        min={12000}
                        max={80000}
                        step={4000}
                        value={config.budgets.workerMaxTokens}
                        onChange={(e) =>
                          void onSaveConfig({ budgets: { ...config.budgets, workerMaxTokens: Number(e.target.value) } })
                        }
                        className="w-full accent-[var(--sage)]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-[var(--text-secondary)]">模型最大上下文</span>
                        <span className="font-semibold text-[var(--text-main)] tabular-nums">
                          {((config.budgets.hardCeilingTokens || 200000) / 1000).toFixed(0)}K
                        </span>
                      </div>
                      <select
                        value={config.budgets.hardCeilingTokens || 200000}
                        onChange={(e) =>
                          void onSaveConfig({ budgets: { ...config.budgets, hardCeilingTokens: Number(e.target.value) } })
                        }
                        className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                      >
                        <option value={32000}>32K</option>
                        <option value={64000}>64K</option>
                        <option value={128000}>128K</option>
                        <option value={200000}>200K</option>
                        <option value={500000}>500K</option>
                        <option value={1000000}>1M</option>
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-[var(--text-secondary)]">长文档读取</span>
                        <span className="font-semibold text-[var(--accent-text)] tabular-nums">≤{sweetSpotK}K 全文</span>
                      </div>
                      <select
                        value={strat}
                        onChange={(e) =>
                          void onSaveConfig({
                            budgets: {
                              ...config.budgets,
                              docReadStrategy: e.target.value as 'auto' | 'economical' | 'full_first',
                            },
                          })
                        }
                        className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                      >
                        <option value="auto">自动</option>
                        <option value="economical">省钱</option>
                        <option value="full_first">尽量读全文</option>
                      </select>
                    </div>
                  </div>
                </>
              ) : (
                (() => {
                  const bossRole = config.roles.boss;
                  const activeProv =
                    config.providers.find((p) => p.id === bossRole.providerId) ||
                    enabledProviders[0] ||
                    config.providers[0];
                  const models = Array.from(new Set([...(activeProv?.models || []), bossRole.model].filter(Boolean)));
                  return (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      <div className="space-y-1">
                        <label className="text-[var(--text-secondary)]">模型渠道</label>
                        <select
                          value={bossRole.providerId}
                          aria-label="当前模型渠道"
                          onChange={(e) => {
                            const p = config.providers.find((x) => x.id === e.target.value);
                            const nextModel = p?.models[0] || bossRole.model;
                            void onSaveConfig({
                              roles: {
                                boss: { ...config.roles.boss, providerId: e.target.value, model: nextModel },
                                worker: { ...config.roles.worker, providerId: e.target.value, model: nextModel },
                                librarian: { ...config.roles.librarian, providerId: e.target.value, model: nextModel },
                              },
                            });
                            flashSaved();
                          }}
                          className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                        >
                          {(enabledProviders.length > 0 ? enabledProviders : config.providers).map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[var(--text-secondary)]">模型型号</label>
                        <select
                          value={bossRole.model}
                          aria-label="当前模型型号"
                          onChange={(e) => {
                            const m = e.target.value;
                            void onSaveConfig({
                              roles: {
                                boss: { ...config.roles.boss, model: m },
                                worker: { ...config.roles.worker, model: m },
                                librarian: { ...config.roles.librarian, model: m },
                              },
                            });
                            flashSaved();
                          }}
                          className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                        >
                          {models.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  );
                })()
              )}
            </div>

            {/* Built-in Browser Kernel Picker (user-selectable Chrome / Edge / CloakBrowser / Custom) */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
              <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                <Globe className="w-4 h-4 text-[var(--accent-text)]" /> 内置浏览器内核
              </div>
              <BrowserKernelPicker />
            </div>

            {/* FEAT-5: Voice STT & TTS Compact Config */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                  <Mic className="w-4 h-4 text-[var(--accent-text)]" /> {advancedMode ? '语音转写与朗读' : '回复朗读'}
                </div>
                {advancedMode && (
                  <button
                    type="button"
                    onClick={() => void saveVoiceDraft()}
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] cursor-pointer apple-press"
                  >
                    <Save className="w-3 h-3" /> 保存
                  </button>
                )}
              </div>
              {advancedMode ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                  <div className="space-y-1">
                    <label className="text-[var(--text-secondary)]">STT 接口地址</label>
                    <input
                      value={voiceDraft.sttBaseUrl}
                      onFocus={() => {
                        voiceFocusedRef.current = true;
                      }}
                      onChange={(e) => setVoiceDraft((p) => ({ ...p, sttBaseUrl: e.target.value }))}
                      onBlur={() => void saveVoiceDraft()}
                      placeholder="如 https://api.openai.com/v1（显式填写才启用）"
                      className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[var(--text-secondary)]">STT API Key</label>
                    <input
                      type="password"
                      value={voiceDraft.sttApiKey}
                      onFocus={() => {
                        voiceFocusedRef.current = true;
                      }}
                      onChange={(e) => setVoiceDraft((p) => ({ ...p, sttApiKey: e.target.value }))}
                      onBlur={() => void saveVoiceDraft()}
                      placeholder={isMaskedSecretValue(config.voice?.sttApiKey) ? '已配置（留空保持不变）' : '选填'}
                      className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[var(--text-secondary)]">STT 模型</label>
                    <input
                      value={voiceDraft.sttModel}
                      onFocus={() => {
                        voiceFocusedRef.current = true;
                      }}
                      onChange={(e) => setVoiceDraft((p) => ({ ...p, sttModel: e.target.value }))}
                      onBlur={() => void saveVoiceDraft()}
                      placeholder="whisper-1"
                      className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[var(--text-secondary)]">回复朗读</label>
                    <select
                      value={voiceDraft.ttsMode}
                      onChange={(e) => {
                        const nextMode = e.target.value as 'off' | 'browser';
                        setVoiceDraft((p) => ({ ...p, ttsMode: nextMode }));
                        void saveVoiceDraft(nextMode);
                      }}
                      className="w-full h-9 px-2.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    >
                      <option value="browser">系统朗读</option>
                      <option value="off">关闭</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="text-[var(--text-secondary)]">对话气泡右侧显示朗读按钮</span>
                  <select
                    value={voiceDraft.ttsMode}
                    aria-label="回复朗读模式"
                    onChange={(e) => {
                      const nextMode = e.target.value as 'off' | 'browser';
                      setVoiceDraft((p) => ({ ...p, ttsMode: nextMode }));
                      void saveVoiceDraft(nextMode);
                    }}
                    className="h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  >
                    <option value="browser">系统朗读</option>
                    <option value="off">关闭</option>
                  </select>
                </div>
              )}
            </div>

            {/* UX-4: Desktop App Settings (Electron only) */}
            {isDesktop && window.timeheronDesktop && (
              <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
                <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                  <Monitor className="w-4 h-4 text-[var(--accent-text)]" /> 桌面端
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                  <div className="space-y-2.5">
                    <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] cursor-pointer">
                      <span className="font-medium text-[var(--text-main)]">开机自动启动</span>
                      <input
                        type="checkbox"
                        checked={loginItemEnabled}
                        onChange={async (e) => {
                          const next = e.target.checked;
                          const applied = await window.timeheronDesktop?.setLoginItem(next);
                          setLoginItemEnabled(Boolean(applied));
                          await onSaveConfig({
                            desktop: { ...config.desktop, launchAtLogin: Boolean(applied) },
                          });
                        }}
                        className="accent-[var(--accent)] w-4 h-4 cursor-pointer"
                      />
                    </label>

                    <div className="flex flex-wrap items-center gap-4 px-1">
                      <label className="inline-flex items-center gap-2 text-[var(--text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={config.desktop?.notifyOnApproval !== false}
                          onChange={(e) =>
                            void onSaveConfig({
                              desktop: { ...config.desktop, notifyOnApproval: e.target.checked },
                            })
                          }
                          className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                        />
                        审批系统通知
                      </label>
                      <label className="inline-flex items-center gap-2 text-[var(--text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={config.desktop?.notifyOnTaskDone !== false}
                          onChange={(e) =>
                            void onSaveConfig({
                              desktop: { ...config.desktop, notifyOnTaskDone: e.target.checked },
                            })
                          }
                          className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                        />
                        任务完工通知
                      </label>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--text-main)]">全局快捷浮窗快捷键</span>
                      {shortcutSaved && <span className="text-[11px] text-[var(--sage-text)]">{shortcutSaved}</span>}
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        value={quickBarShortcut}
                        onChange={(e) => setQuickBarShortcut(e.target.value)}
                        className="flex-1 h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono text-[11.5px]"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await window.timeheronDesktop?.setQuickBarShortcut(quickBarShortcut);
                          if (ok) {
                            await onSaveConfig({
                              desktop: { ...config.desktop, quickBarShortcut: quickBarShortcut.trim() },
                            });
                            setShortcutSaved('已生效');
                            setTimeout(() => setShortcutSaved(''), 1800);
                          } else {
                            setShortcutSaved('快捷键不可用');
                          }
                        }}
                        className="h-8 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press shrink-0"
                      >
                        应用
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Global Advanced / Developer Mode Switch */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 shadow-[var(--shadow-card)]">
              <label className="flex items-center justify-between gap-4 cursor-pointer">
                <div className="space-y-1">
                  <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                    <Code2 className="w-4 h-4 text-[var(--accent-text)]" /> 高级 / 开发者模式
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    开启后显示扩展生态（MCP / ACP / 插件）、多渠道远程、底层压缩参数与记忆时光机
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={advancedMode}
                  aria-label="切换高级 / 开发者模式"
                  onChange={(e) => {
                    void onSaveConfig({ advancedMode: e.target.checked });
                    flashSaved(e.target.checked ? '已开启高级模式' : '已切回精简模式');
                  }}
                  className="accent-[var(--accent)] w-4 h-4 shrink-0 cursor-pointer"
                />
              </label>
            </div>
          </div>
        )}

        {settingsTab === 'providers' && (
          <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-[var(--text-main)]">常用国产与本地模型</div>
              <span className="text-xs text-[var(--text-muted)]">填完 Key 点「测试」即可自动启用</span>
            </div>

            {localRuntimes.length > 0 && (
              <div className="space-y-2">
                {localRuntimes.map((rt) => (
                  <div
                    key={rt.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-[var(--sage-soft)] border border-[var(--sage)]/30 text-xs"
                  >
                    <div className="flex items-center gap-2 text-[var(--sage-text)] font-medium">
                      <Cpu className="w-4 h-4 shrink-0" />
                      <span>
                        检测到本机已运行 {rt.name}（{rt.models.slice(0, 2).join('、')}
                        {rt.models.length > 2 ? ` 等 ${rt.models.length} 个` : ''}）
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={enablingLocalId === rt.id}
                      onClick={async () => {
                        setEnablingLocalId(rt.id);
                        try {
                          const pid = rt.id === 'ollama' ? 'ollama_local' : 'lmstudio_local';
                          const exists = config.providers.some((x) => x.id === pid);
                          const nextProviders = exists
                            ? config.providers.map((x) =>
                                x.id === pid ? { ...x, baseUrl: rt.baseUrl, models: rt.models, enabled: true } : x
                              )
                            : [
                                {
                                  id: pid,
                                  name: rt.id === 'ollama' ? 'Ollama 本地免费模型' : 'LM Studio 本地免费模型',
                                  kind: rt.kind,
                                  baseUrl: rt.baseUrl,
                                  apiKey: '',
                                  models: rt.models,
                                  enabled: true,
                                },
                                ...config.providers,
                              ];
                          await onSaveConfig({
                            providers: nextProviders,
                            roles: {
                              boss: { ...config.roles.boss, providerId: pid, model: rt.models[0] },
                              worker: { ...config.roles.worker, providerId: pid, model: rt.models[0] },
                              librarian: { ...config.roles.librarian, providerId: pid, model: rt.models[0] },
                            },
                          });
                          flashSaved(`已启用 ${rt.name}`);
                        } finally {
                          setEnablingLocalId(null);
                        }
                      }}
                      className="px-3 py-1 rounded-lg bg-[var(--sage)] text-white font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer apple-press"
                    >
                      {enablingLocalId === rt.id ? '启用中…' : '一键启用'}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {(() => {
              const primaryProviders = config.providers.filter((p) => PRIMARY_PROVIDER_IDS.has(p.id));
              const secondaryProviders = config.providers.filter((p) => !PRIMARY_PROVIDER_IDS.has(p.id));
              const hasActiveSecondary = secondaryProviders.some((p) => p.enabled || Boolean(p.apiKey));
              const extraExpanded = showExtraProviders || advancedMode || hasActiveSecondary;

              const renderProviderCard = (p: ProviderConfig) => {
                const tr = testResults[p.id];
                const draft = providerDrafts[p.id] || {
                  baseUrl: p.baseUrl,
                  apiKey: '',
                  modelsText: p.models.join(', '),
                  dirty: false,
                };
                const hasStoredKey = Boolean(p.apiKey);
                const isCustom = p.id.startsWith('custom_');
                const keyLink = PROVIDER_KEY_LINKS[p.id];

                return (
                  <div
                    key={p.id}
                    className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex items-center gap-2 font-medium text-sm text-[var(--text-main)] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={p.enabled}
                            onChange={(e) => void updateProvider(p.id, { enabled: e.target.checked })}
                            className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                          />
                          {p.name}
                        </label>
                        {advancedMode && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)]">
                            {p.kind}
                          </span>
                        )}
                        {keyLink && !hasStoredKey && (
                          <a
                            href={keyLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-[11px] text-[var(--accent-text)] hover:underline"
                          >
                            获取 Key <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {draft.dirty && (
                          <button
                            type="button"
                            onClick={() => void commitProviderDraft(p)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--accent)] text-white text-xs hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                          >
                            <Save className="w-3 h-3" /> 保存
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleTest(p)}
                          disabled={tr?.loading}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--text-main)] text-[var(--bg-surface)] text-xs hover:opacity-85 cursor-pointer disabled:opacity-50"
                        >
                          <Zap className="w-3 h-3" /> 测试
                        </button>
                        {isCustom && (
                          <button
                            type="button"
                            onClick={() => setConfirmState({ kind: 'delete_provider', id: p.id, name: p.name })}
                            aria-label={`删除渠道 ${p.name}`}
                            title="删除渠道"
                            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className={`grid grid-cols-1 ${advancedMode || !PRIMARY_PROVIDER_IDS.has(p.id) ? 'md:grid-cols-3' : 'md:grid-cols-2'} gap-2 text-xs`}>
                      {(advancedMode || !PRIMARY_PROVIDER_IDS.has(p.id)) && (
                        <input
                          value={draft.baseUrl}
                          onChange={(e) =>
                            setProviderDrafts((prev) => ({
                              ...prev,
                              [p.id]: { ...draft, baseUrl: e.target.value, dirty: true },
                            }))
                          }
                          onBlur={() => void commitProviderDraft(p)}
                          placeholder="Base URL"
                          aria-label={`${p.name} Base URL`}
                          className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                        />
                      )}
                      <input
                        type="password"
                        value={draft.apiKey}
                        onChange={(e) =>
                          setProviderDrafts((prev) => ({
                            ...prev,
                            [p.id]: { ...draft, apiKey: e.target.value, dirty: true },
                          }))
                        }
                        onBlur={() => void commitProviderDraft(p)}
                        placeholder={
                          p.kind === 'ollama' || p.id === 'lmstudio_local'
                            ? '本地模型无需 API Key（留空即可）'
                            : hasStoredKey && isMaskedSecretValue(p.apiKey)
                              ? '已配置（留空保持不变）'
                              : '填入 API Key'
                        }
                        aria-label={`${p.name} API Key`}
                        className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <input
                        value={draft.modelsText}
                        onChange={(e) =>
                          setProviderDrafts((prev) => ({
                            ...prev,
                            [p.id]: { ...draft, modelsText: e.target.value, dirty: true },
                          }))
                        }
                        onBlur={() => void commitProviderDraft(p)}
                        placeholder="模型列表（逗号分隔）"
                        aria-label={`${p.name} 模型列表`}
                        className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>

                    {tr && (
                      <div
                        className={`text-xs flex items-center gap-1.5 ${
                          tr.ok ? 'text-[var(--sage-text)]' : 'text-[var(--danger-text)]'
                        }`}
                      >
                        {tr.ok ? (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="break-words">{tr.msg}</span>
                      </div>
                    )}
                  </div>
                );
              };

              return (
                <>
                  <div className="space-y-3">{primaryProviders.map(renderProviderCard)}</div>

                  <div className="pt-2 border-t border-[var(--border-soft)] space-y-3">
                    <button
                      type="button"
                      onClick={() => setShowExtraProviders((v) => !v)}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      {extraExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      海外模型、中转站与自定义渠道（{secondaryProviders.length}）
                    </button>

                    {extraExpanded && (
                      <div className="space-y-3">
                        {secondaryProviders.map(renderProviderCard)}

                        <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5">
                          <div className="text-xs font-semibold text-[var(--text-main)]">添加自定义渠道</div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 text-xs">
                            <input
                              value={customName}
                              onChange={(e) => setCustomName(e.target.value)}
                              placeholder="渠道名称"
                              className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                            />
                            <select
                              value={customKind}
                              onChange={(e) => setCustomKind(e.target.value as ProviderKind)}
                              aria-label="协议类型"
                              className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                            >
                              <option value="openai">OpenAI 协议</option>
                              <option value="anthropic">Anthropic 协议</option>
                              <option value="gemini">Gemini 协议</option>
                              <option value="ollama">Ollama 本地</option>
                            </select>
                            <input
                              value={customUrl}
                              onChange={(e) => setCustomUrl(e.target.value)}
                              placeholder="https://.../v1"
                              className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                            />
                            <input
                              type="password"
                              value={customKey}
                              onChange={(e) => setCustomKey(e.target.value)}
                              placeholder="API Key"
                              className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                            />
                            <div className="flex gap-2">
                              <input
                                value={customModel}
                                onChange={(e) => setCustomModel(e.target.value)}
                                placeholder="模型名（逗号分隔）"
                                className="flex-1 min-w-0 px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                              />
                              <button
                                type="button"
                                onClick={() => void addCustomProvider()}
                                aria-label="添加自定义模型渠道"
                                className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press shrink-0"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {settingsTab === 'extensions' && (
          <div className="space-y-5">
            {/* FEAT-2: Local MCP Server Host (Share Personal Memory to Cursor / Claude Code / Codex) */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                  <Share2 className="w-4 h-4 text-[var(--accent-text)]" /> 本机 MCP Server
                </div>
                <div className="flex items-center gap-3 text-xs">
                  <label className="inline-flex items-center gap-2 text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={localMcpConfig ? localMcpConfig.enabled : Boolean(config.mcpServer?.enabled)}
                      onChange={async (e) => {
                        await onSaveConfig({
                          mcpServer: { ...config.mcpServer, enabled: e.target.checked },
                        });
                        await loadLocalMcpServerConfig();
                      }}
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    启用共享（Cursor / Claude Code / Codex）
                  </label>
                </div>
              </div>

              {localMcpConfig && (
                <div className="space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)]">
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-mono text-[var(--text-main)] truncate">{localMcpConfig.url}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">仅限本机回环访问 · Bearer 鉴权</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(localMcpConfig.mcpJson).then(() => {
                            setMcpCopied(true);
                            setTimeout(() => setMcpCopied(false), 1600);
                          });
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] font-medium cursor-pointer apple-press"
                      >
                        {mcpCopied ? (
                          <>
                            <Check className="w-3.5 h-3.5" /> 已复制
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" /> 复制 mcp.json
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowMcpToken((v) => !v)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] cursor-pointer apple-press"
                      >
                        {showMcpToken ? '隐藏 Token' : '显示 Token'}
                      </button>
                      <button
                        type="button"
                        disabled={rotatingToken}
                        onClick={() => setConfirmState({ kind: 'rotate_mcp_token' })}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] cursor-pointer apple-press"
                      >
                        <KeyRound className="w-3.5 h-3.5" /> 轮换 Token
                      </button>
                    </div>
                  </div>
                  <pre className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] font-mono text-[11px] text-[var(--text-secondary)] overflow-x-auto muse-scroll">
                    {showMcpToken
                      ? localMcpConfig.mcpJson
                      : localMcpConfig.mcpJson.replace(
                          /("Authorization"\s*:\s*"Bearer\s+)([^"]+)(")/g,
                          (_m, p1: string, tok: string, p3: string) =>
                            `${p1}${tok.slice(0, 6)}••••••••••••${p3}`
                        )}
                  </pre>
                </div>
              )}
            </div>

            {/* External Local Agents Orchestration */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                  <Terminal className="w-4 h-4 text-[var(--accent-text)]" /> 外部 Agent
                </div>
                <button
                  type="button"
                  onClick={() => void scanExternalAgents()}
                  disabled={scanningAgents}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)] text-xs text-[var(--text-secondary)] cursor-pointer apple-press"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${scanningAgents ? 'animate-spin' : ''}`} /> 重新扫描
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {[...extAgents]
                  .sort((a, b) => Number(b.installed) - Number(a.installed))
                  .map((a) => (
                    <div
                      key={a.id}
                      className="p-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-[var(--text-main)]">{a.name}</span>
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)] uppercase">
                            {a.protocol}
                          </span>
                          <span
                            className={`text-[11px] px-1.5 py-0.5 rounded-full font-medium ${
                              a.installed
                                ? 'bg-[var(--sage-soft)] text-[var(--sage-text)]'
                                : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                            }`}
                          >
                            {a.installed ? '已安装' : '未安装'}
                          </span>
                        </div>
                        <div
                          className="text-xs font-mono text-[var(--text-muted)] truncate"
                          title={a.resolvedPath || a.command}
                        >
                          {a.resolvedPath || `${a.command} ${(a.args || []).join(' ')}`}
                        </div>
                      </div>
                      {!a.builtin && (
                        <button
                          type="button"
                          onClick={() => void removeCustomExternalAgent(a.id)}
                          aria-label={`移除 ${a.name}`}
                          className="p-1 text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer shrink-0"
                          title="移除该自定义 Agent"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
              </div>

              <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5">
                <div className="text-xs font-semibold text-[var(--text-main)]">添加自定义 Agent</div>
                <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
                  <input
                    value={newAgentName}
                    onChange={(e) => setNewAgentName(e.target.value)}
                    placeholder="名称"
                    className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                  <input
                    value={newAgentCmd}
                    onChange={(e) => setNewAgentCmd(e.target.value)}
                    placeholder="命令"
                    className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                  <input
                    value={newAgentArgs}
                    onChange={(e) => setNewAgentArgs(e.target.value)}
                    placeholder="参数（如 --acp）"
                    className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                  <div className="flex gap-2">
                    <select
                      value={newAgentProto}
                      onChange={(e) => setNewAgentProto(e.target.value as 'acp' | 'cli')}
                      className="flex-1 px-2 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    >
                      <option value="acp">ACP</option>
                      <option value="cli">CLI</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => void addCustomExternalAgent()}
                      aria-label="添加自定义 Agent"
                      className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* MCP Servers & Progressive SKILL.md Skills */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                  <Plug className="w-4 h-4 text-[var(--sage-text)]" /> MCP 与技能
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void syncMcpNow();
                    void loadMcpAndSkills();
                  }}
                  disabled={mcpSyncing}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)] text-xs text-[var(--text-secondary)] cursor-pointer apple-press"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${mcpSyncing ? 'animate-spin' : ''}`} /> 刷新
                </button>
              </div>

              {mcpStatuses.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                  {mcpStatuses.map((srv) => (
                    <div
                      key={srv.id}
                      className="p-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-[var(--text-main)]">{srv.name}</span>
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)] uppercase">
                            {srv.transport}
                          </span>
                          <span
                            className={`text-[10.5px] px-1.5 py-0.5 rounded-full font-medium ${
                              srv.connected
                                ? 'bg-[var(--sage-soft)] text-[var(--sage-text)]'
                                : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                            }`}
                          >
                            {srv.connected ? `${srv.toolCount} 个工具` : '未连接'}
                          </span>
                        </div>
                        {srv.lastError && <div className="text-[11.5px] text-[var(--danger-text)] break-all">{srv.lastError}</div>}
                      </div>
                      <button
                        type="button"
                        onClick={() => void removeMcpServer(srv.id)}
                        aria-label={`移除 ${srv.name}`}
                        className="p-1 text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer shrink-0"
                        title="移除该 MCP Server"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2 text-xs">
                <div className="font-semibold text-[var(--text-main)]">导入 MCP 配置</div>
                <textarea
                  rows={3}
                  value={mcpJsonInput}
                  onChange={(e) => setMcpJsonInput(e.target.value)}
                  placeholder={'{\n  "mcpServers": {\n    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"] }\n  }\n}'}
                  className="w-full p-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono text-[11.5px]"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-[var(--text-muted)]">{mcpImportMsg || '粘贴 mcpServers JSON'}</span>
                  <button
                    type="button"
                    onClick={() => void handleImportMcpJson()}
                    disabled={mcpSyncing || !mcpJsonInput.trim()}
                    className="px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer apple-press"
                  >
                    导入
                  </button>
                </div>
              </div>

              <div className="pt-2 border-t border-[var(--border-soft)] space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-[var(--text-main)] inline-flex items-center gap-1.5">
                    <BookOpen className="w-3.5 h-3.5 text-[var(--accent-text)]" /> 技能 · {skillsList.length}
                  </div>
                  {systemPaths.skillsDir && (
                    <div className="flex items-center gap-1.5 min-w-0">
                      <code className="text-[11px] font-mono text-[var(--text-muted)] truncate max-w-[260px]">
                        {systemPaths.skillsDir}
                      </code>
                      {isDesktop && (
                        <button
                          type="button"
                          onClick={() => void window.timeheronDesktop?.openPathInExplorer(systemPaths.skillsDir!)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[11px] text-[var(--text-secondary)] cursor-pointer shrink-0"
                        >
                          <FolderOpen className="w-3 h-3" /> 打开
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {skillsList.map((sk) => (
                    <div
                      key={sk.name}
                      className="px-3 py-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs"
                      title={sk.filePath}
                    >
                      <span className="font-semibold text-[var(--text-main)]">{sk.name}</span>
                      <span className="text-[var(--text-muted)] ml-1.5">{sk.description}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Local Plugin Manager */}
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-main)] flex items-center gap-2">
                  <Puzzle className="w-4 h-4 text-[var(--accent-text)]" /> 插件
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {systemPaths.pluginsDir && isDesktop && (
                    <button
                      type="button"
                      onClick={() => void window.timeheronDesktop?.openPathInExplorer(systemPaths.pluginsDir!)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-secondary)] cursor-pointer apple-press"
                    >
                      <FolderOpen className="w-3.5 h-3.5" /> 目录
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void installStarterPlugin()}
                    disabled={pluginBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent-text)] hover:opacity-90 text-xs font-medium cursor-pointer disabled:opacity-40 apple-press"
                  >
                    <Sparkles className="w-3.5 h-3.5" /> 示例插件
                  </button>
                  <button
                    type="button"
                    onClick={() => void syncLocalPlugins()}
                    disabled={pluginBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] cursor-pointer disabled:opacity-40 apple-press"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${pluginBusy ? 'animate-spin' : ''}`} /> 刷新
                  </button>
                </div>
              </div>

              {systemPaths.pluginsDir && (
                <div className="text-[11.5px] text-[var(--text-muted)] font-mono truncate" title={systemPaths.pluginsDir}>
                  {systemPaths.pluginsDir}
                </div>
              )}

              {localPlugins.length === 0 ? (
                <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-muted)]">
                  还没有插件，可以直接让时间鹤帮你写一个。
                </div>
              ) : (
                <div className="space-y-2">
                  {localPlugins.map((pl) => (
                    <div
                      key={pl.id}
                      className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-[var(--text-main)]">{pl.name}</span>
                          <span className="text-[11px] font-mono text-[var(--text-muted)]">v{pl.version}</span>
                          <span
                            className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                              pl.loaded
                                ? 'bg-[var(--sage-soft)] text-[var(--sage-text)]'
                                : pl.lastError
                                  ? 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                                  : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                            }`}
                          >
                            {pl.loaded ? `${pl.toolNames.length} 个工具` : pl.lastError ? '出错' : '已停用'}
                          </span>
                        </div>
                        <div className="text-[var(--text-secondary)]">{pl.description}</div>
                        {pl.toolNames.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {pl.toolNames.map((tn) => (
                              <span
                                key={tn}
                                className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] font-mono text-[10.5px] text-[var(--text-muted)]"
                              >
                                {tn}
                              </span>
                            ))}
                          </div>
                        )}
                        {pl.lastError && <div className="text-[11.5px] text-[var(--danger-text)] break-all">{pl.lastError}</div>}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void viewPluginSource(pl.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          <Code2 className="w-3 h-3" /> 源码
                        </button>
                        <button
                          type="button"
                          onClick={() => void reloadLocalPlugin(pl.id)}
                          disabled={pluginBusy}
                          className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          重载
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleLocalPlugin(pl.id, !pl.enabled)}
                          disabled={pluginBusy}
                          className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-main)] cursor-pointer"
                        >
                          {pl.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmState({ kind: 'delete_plugin', id: pl.id, name: pl.name })}
                          disabled={pluginBusy}
                          aria-label={`卸载 ${pl.name}`}
                          className="p-1.5 text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                          title="卸载并删除插件文件"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {viewingSource && (
                <div className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-mono font-medium text-[var(--text-main)]">{viewingSource.id}.mjs</span>
                    <button
                      type="button"
                      onClick={() => setViewingSource(null)}
                      className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      收起源码
                    </button>
                  </div>
                  <pre className="text-[11px] font-mono text-[var(--text-secondary)] overflow-x-auto max-h-60 overflow-y-auto muse-scroll whitespace-pre-wrap">
                    {viewingSource.code}
                  </pre>
                </div>
              )}

              {systemPaths.dataDir && (
                <div className="pt-2 border-t border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
                  <span className="font-mono truncate" title={systemPaths.dataDir}>
                    数据目录：{systemPaths.dataDir}
                  </span>
                  {isDesktop && (
                    <button
                      type="button"
                      onClick={() => void window.timeheronDesktop?.openPathInExplorer(systemPaths.dataDir!)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[11px] text-[var(--text-secondary)] cursor-pointer shrink-0"
                    >
                      <FolderOpen className="w-3 h-3" /> 打开数据目录
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={
          confirmState?.kind === 'delete_provider'
            ? `删除渠道「${confirmState.name}」？`
            : confirmState?.kind === 'delete_plugin'
              ? `卸载插件「${confirmState.name}」？`
              : '轮换本机 MCP Token？'
        }
        description={
          confirmState?.kind === 'delete_provider'
            ? '删除后将无法继续通过该自定义渠道调用模型。'
            : confirmState?.kind === 'delete_plugin'
              ? '将从本地插件目录移除该插件文件并停用其注册工具。'
              : '旧 Token 将立即失效，需更新 Cursor / Claude Code / Codex 中的配置。'
        }
        confirmLabel={confirmState?.kind === 'rotate_mcp_token' ? '确认轮换' : '确认删除'}
        tone="danger"
        busy={confirmBusy}
        onConfirm={handleConfirmDestructive}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}
