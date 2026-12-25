import { useEffect, useState } from 'react';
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
} from 'lucide-react';
import type {
  AppConfig,
  DiscoveredExternalAgent,
  ExternalAgentConfig,
  LocalPluginInfo,
  McpServerRuntimeStatus,
  PermissionMode,
  ProviderConfig,
  RoleKey,
  SkillSummary,
  ThinkingLevel,
  UsageMetrics,
} from '../types';

export function SettingsCenter({
  config,
  metrics,
  onSaveConfig,
}: {
  config: AppConfig | null;
  metrics: UsageMetrics | null;
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
}) {
  const [settingsTab, setSettingsTab] = useState<'general' | 'providers' | 'extensions'>('general');
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; msg: string; loading?: boolean }>>({});
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [customModel, setCustomModel] = useState('');

  const [extAgents, setExtAgents] = useState<DiscoveredExternalAgent[]>([]);
  const [scanningAgents, setScanningAgents] = useState(false);
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentCmd, setNewAgentCmd] = useState('');
  const [newAgentArgs, setNewAgentArgs] = useState('--acp');
  const [newAgentProto, setNewAgentProto] = useState<'acp' | 'cli'>('acp');

  const [mcpStatuses, setMcpStatuses] = useState<McpServerRuntimeStatus[]>([]);
  const [skillsList, setSkillsList] = useState<SkillSummary[]>([]);
  const [mcpSyncing, setMcpSyncing] = useState(false);
  const [mcpJsonInput, setMcpJsonInput] = useState('');
  const [mcpImportMsg, setMcpImportMsg] = useState('');

  const loadMcpAndSkills = async () => {
    try {
      const r = await fetch('/api/mcp/status');
      const d = await r.json();
      if (Array.isArray(d.servers)) setMcpStatuses(d.servers);
      if (Array.isArray(d.skills)) setSkillsList(d.skills);
    } catch {
      // ignore
    }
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
        setMcpImportMsg(`已导入 ${d.imported} 个 MCP Server 并完成连接检测`);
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
    await onSaveConfig({ mcpServers: (config?.mcpServers || []).filter((s) => s.id !== id) });
    setTimeout(() => void loadMcpAndSkills(), 300);
  };

  const scanExternalAgents = async () => {
    setScanningAgents(true);
    try {
      const r = await fetch('/api/agents/external');
      const d = await r.json();
      if (Array.isArray(d.agents)) setExtAgents(d.agents);
    } finally {
      setScanningAgents(false);
    }
  };

  const [localPlugins, setLocalPlugins] = useState<LocalPluginInfo[]>([]);
  const [pluginsDir, setPluginsDir] = useState('');
  const [pluginBusy, setPluginBusy] = useState(false);
  const [viewingSource, setViewingSource] = useState<{ id: string; code: string } | null>(null);

  const loadLocalPlugins = async () => {
    try {
      const r = await fetch('/api/plugins');
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
      if (d.pluginsDir) setPluginsDir(d.pluginsDir);
    } catch {
      // ignore
    }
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

  const removeLocalPlugin = async (id: string) => {
    setPluginBusy(true);
    try {
      const r = await fetch(`/api/plugins/${id}`, { method: 'DELETE' });
      const d = await r.json();
      if (Array.isArray(d.plugins)) setLocalPlugins(d.plugins);
      if (viewingSource?.id === id) setViewingSource(null);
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

  useEffect(() => {
    void scanExternalAgents();
    void loadMcpAndSkills();
    void loadLocalPlugins();
  }, []);

  if (!config) return <div className="p-6 text-xs text-[var(--text-muted)]">加载设置中…</div>;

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

  const updateProvider = async (id: string, patch: Partial<ProviderConfig>) => {
    const next = config.providers.map((p) => (p.id === id ? { ...p, ...patch } : p));
    await onSaveConfig({ providers: next });
  };

  const handleTest = async (p: ProviderConfig) => {
    setTestResults((prev) => ({ ...prev, [p.id]: { ok: true, msg: '测速连通中…', loading: true } }));
    try {
      const r = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: p.id, kind: p.kind, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.models[0] }),
      });
      const d = await r.json();
      if (d.ok) {
        if (Array.isArray(d.models) && d.models.length > 0) {
          await updateProvider(p.id, { models: d.models, enabled: true });
        }
        setTestResults((prev) => ({
          ...prev,
          [p.id]: { ok: true, msg: `连通 (${d.latencyMs}ms) · 发现 ${d.models?.length || 1} 个模型 · 回复: ${d.reply}` },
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
    const newP: ProviderConfig = {
      id: `custom_${Date.now()}`,
      name: customName.trim(),
      kind: 'openai',
      baseUrl: customUrl.trim(),
      apiKey: customKey.trim(),
      models: customModel ? customModel.split(',').map((s) => s.trim()).filter(Boolean) : ['gpt-4o-mini'],
      enabled: true,
    };
    await onSaveConfig({ providers: [...config.providers, newP] });
    setCustomName('');
    setCustomUrl('');
    setCustomKey('');
    setCustomModel('');
  };

  const enabledProviders = config.providers.filter((p) => p.enabled || p.apiKey);

  const renderRoleCard = (role: RoleKey, title: string, desc: string) => {
    const r = config.roles[role];
    const selectedProv = config.providers.find((p) => p.id === r.providerId) || config.providers[0];
    return (
      <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] flex flex-col justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-[var(--text-main)]">{title}</div>
          {desc && <div className="text-xs text-[var(--text-muted)] mt-0.5">{desc}</div>}
        </div>
        <div className="space-y-2 text-xs">
          <select
            value={r.providerId}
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
            onChange={(e) =>
              void onSaveConfig({
                roles: { ...config.roles, [role]: { ...r, model: e.target.value } },
              })
            }
            className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] truncate"
          >
            {(selectedProv?.models || [r.model]).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <select
            value={r.thinkingLevel ?? (role === 'librarian' ? 'off' : 'auto')}
            onChange={(e) =>
              void onSaveConfig({
                roles: {
                  ...config.roles,
                  [role]: { ...r, thinkingLevel: e.target.value as ThinkingLevel },
                },
              })
            }
            title="该角色的默认思考等级"
            className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] truncate"
          >
            <option value="auto">思考：自动</option>
            <option value="off">思考：关闭</option>
            <option value="low">思考：低</option>
            <option value="medium">思考：中</option>
            <option value="high">思考：高</option>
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
    <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">设置</h1>
          <div role="tablist" aria-label="设置分组" className="apple-segmented">
            {(
              [
                ['general', '通用与模型'],
                ['providers', 'API 渠道'],
                ['extensions', '扩展与插件'],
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
        {/* Cost & Compaction Savings */}
        {metrics && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Coins className="w-3.5 h-3.5 text-[var(--accent-text)]" /> 累计费用
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)] tabular-nums">${metrics.estimatedCostUsd.toFixed(4)}</div>
              <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 tabular-nums">共 {metrics.totalRequests} 次调用</div>
            </div>
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Minimize2 className="w-3.5 h-3.5 text-[var(--sage-text)]" /> 上下文压缩
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--sage-text)] tabular-nums">{metrics.totalCompactions} 次</div>
              <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 tabular-nums">
                省下 {(metrics.estimatedTokensSaved / 1000).toFixed(1)}K tokens
              </div>
            </div>
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-[var(--text-muted)]" /> 输入
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)] tabular-nums">{(metrics.totalPromptTokens / 1000).toFixed(1)}K</div>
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

        {/* Personalization: User Name & Assistant Tone */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
          <div>
            <div className="text-sm font-semibold text-[var(--text-main)]">个性化</div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="space-y-1">
              <label className="text-[var(--text-secondary)]">怎么称呼你</label>
              <input
                value={config.userName}
                onChange={(e) => void onSaveConfig({ userName: e.target.value })}
                placeholder="如：时间鹤 / Alex / 你"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[var(--text-secondary)]">助理名字</label>
              <input
                value={config.assistantName}
                onChange={(e) => void onSaveConfig({ assistantName: e.target.value })}
                placeholder="TimeHeron"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[var(--text-secondary)]">说话风格</label>
              <input
                value={config.personaStyle || ''}
                onChange={(e) => void onSaveConfig({ personaStyle: e.target.value })}
                placeholder="如：干脆、少废话"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>
          </div>
        </div>

        {/* Autonomy & Permission Mode */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
          <div>
            <div className="text-sm font-semibold text-[var(--text-main)]">权限</div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {(
              [
                {
                  id: 'strict' as PermissionMode,
                  title: '保守确认',
                  icon: Lock,
                  desc: '改文件、执行命令前都先问你',
                },
                {
                  id: 'balanced' as PermissionMode,
                  title: '标准护栏',
                  icon: Shield,
                  desc: '工作区内自动处理，其余先问你',
                },
                {
                  id: 'autonomous' as PermissionMode,
                  title: '完全自主',
                  icon: Zap,
                  desc: '不再询问，系统目录和支付仍受保护',
                },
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
                      <Icon className={`w-3.5 h-3.5 ${item.id === 'autonomous' ? 'text-[var(--accent-text)]' : 'text-[var(--sage-text)]'}`} />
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

        {/* Role Routing & Budgets */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-5 shadow-[var(--shadow-card)]">
          <div className="text-sm font-semibold text-[var(--text-main)]">模型分配</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {renderRoleCard('boss', '主对话', '')}
            {renderRoleCard('worker', '后台任务', '')}
            {renderRoleCard('librarian', '记忆整理', '')}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 pt-4 border-t border-[var(--border-soft)] text-xs">
            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">主对话压缩阈值</span>
                <span className="font-semibold text-[var(--accent-text)] tabular-nums">{(config.budgets.bossEoCCMaxTokens / 1000).toFixed(0)}K</span>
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
                <span className="font-semibold text-[var(--sage-text)] tabular-nums">{(config.budgets.workerMaxTokens / 1000).toFixed(0)}K</span>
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
        </div>
          </div>
        )}

        {settingsTab === 'providers' && (
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="text-sm font-semibold text-[var(--text-main)]">模型渠道</div>
          <div className="space-y-3">
            {config.providers.map((p) => {
              const tr = testResults[p.id];
              return (
                <div key={p.id} className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 font-medium text-sm text-[var(--text-main)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={p.enabled}
                        onChange={(e) => void updateProvider(p.id, { enabled: e.target.checked })}
                        className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                      />
                      {p.name}
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)]">
                        {p.kind}
                      </span>
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleTest(p)}
                      disabled={tr?.loading}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--text-main)] text-[var(--bg-surface)] text-xs hover:opacity-85 cursor-pointer disabled:opacity-50"
                    >
                      <Zap className="w-3 h-3" /> 测试
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
                    <input
                      value={p.baseUrl}
                      onChange={(e) => void updateProvider(p.id, { baseUrl: e.target.value })}
                      placeholder="Base URL"
                      className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={p.apiKey}
                      onChange={(e) => void updateProvider(p.id, { apiKey: e.target.value })}
                      placeholder="填入 API Key"
                      className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={p.models.join(', ')}
                      onChange={(e) =>
                        void updateProvider(p.id, {
                          models: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                        })
                      }
                      placeholder="模型列表（逗号分隔）"
                      className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>

                  {tr && (
                    <div className={`text-xs flex items-center gap-1.5 ${tr.ok ? 'text-[var(--sage-text)]' : 'text-[var(--danger-text)]'}`}>
                      {tr.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
                      <span>{tr.msg}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--text-main)]">添加 OpenAI 兼容渠道</div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
              <input
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="渠道名称"
                className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <input
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://.../v1"
                className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <input
                value={customKey}
                onChange={(e) => setCustomKey(e.target.value)}
                placeholder="sk-..."
                className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <div className="flex gap-2">
                <input
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  placeholder="模型名"
                  className="flex-1 px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                />
                <button
                  type="button"
                  onClick={() => void addCustomProvider()}
                  aria-label="添加自定义模型渠道"
                  className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
        )}

        {settingsTab === 'extensions' && (
          <div className="space-y-5">
        {/* External Local Agents Orchestration (Official ACP Protocol + CLI) */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                <Terminal className="w-4 h-4 text-[var(--accent-text)]" /> 外部 Agent
              </div>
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
            <div>
              <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                <Plug className="w-4 h-4 text-[var(--sage-text)]" /> MCP 与技能
              </div>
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
            <div className="font-medium text-[var(--text-main)] inline-flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 text-[var(--accent-text)]" /> 技能 · {skillsList.length}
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
            <div className="text-xs text-[var(--text-muted)]">
              放入 <code>data/skills/</code> 即可加载
            </div>
          </div>
        </div>

        {/* Cordis Hot-Plug Local Plugin Manager & Creator Mode */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-[var(--text-main)] flex items-center gap-2">
                <Puzzle className="w-4 h-4 text-[var(--accent-text)]" /> 插件
              </div>
            </div>
            <div className="flex items-center gap-2">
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
                      onClick={() => void removeLocalPlugin(pl.id)}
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
        </div>
          </div>
        )}
      </div>
    </div>
  );
}
