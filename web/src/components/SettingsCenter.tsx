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
          <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">{desc}</div>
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
            <option value="auto">思考等级：自动默认</option>
            <option value="off">思考等级：关闭（极速省费）</option>
            <option value="low">思考等级：轻度 (Low)</option>
            <option value="medium">思考等级：标准深度 (Medium)</option>
            <option value="high">思考等级：极致深度 (High)</option>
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
        <div>
          <h1 className="font-editorial text-2xl font-bold text-[var(--text-main)]">模型、权限与省流设置</h1>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            本地多角色路由 · 智能上下文压缩 · 自由接入任意模型与中转渠道
          </p>
        </div>

        {/* Cost & Compaction Savings */}
        {metrics && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Coins className="w-3.5 h-3.5 text-[var(--accent)]" /> 累计估算费用
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)]">${metrics.estimatedCostUsd.toFixed(4)}</div>
              <div className="text-[11px] text-[var(--text-muted)] mt-0.5">共 {metrics.totalRequests} 次调用</div>
            </div>
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Minimize2 className="w-3.5 h-3.5 text-[var(--sage)]" /> 已触发智能压缩
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--sage)]">{metrics.totalCompactions} 次</div>
              <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                累计省下 ~{(metrics.estimatedTokensSaved / 1000).toFixed(1)}K tokens
              </div>
            </div>
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-[var(--text-muted)]" /> 输入 / 缓存命中
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)]">{(metrics.totalPromptTokens / 1000).toFixed(1)}K</div>
              <div className="text-[11px] text-[var(--sage)] mt-0.5">
                前缀缓存命中 {(metrics.totalCachedTokens / 1000).toFixed(1)}K
              </div>
            </div>
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)]" /> 总输出 Token
              </div>
              <div className="text-xl font-semibold mt-1.5 text-[var(--text-main)]">
                {(metrics.totalCompletionTokens / 1000).toFixed(1)}K
              </div>
              <div className="text-[11px] text-[var(--text-muted)] mt-0.5">纯本地存储 · 无云端同步</div>
            </div>
          </div>
        )}

        {/* Personalization: User Name & Assistant Tone */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
          <div>
            <div className="text-sm font-semibold text-[var(--text-main)]">个人称呼与相处风格</div>
            <div className="text-xs text-[var(--text-muted)] mt-0.5">
              自定义你的称呼与时间鹤的交流口吻，让它更像你身边的专属搭档
            </div>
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
              <label className="text-[var(--text-secondary)]">说话风格偏好（可选）</label>
              <input
                value={config.personaStyle || ''}
                onChange={(e) => void onSaveConfig({ personaStyle: e.target.value })}
                placeholder="如：干脆利落、少废话、偶尔幽默"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>
          </div>
        </div>

        {/* Autonomy & Permission Mode */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3.5 shadow-[var(--shadow-card)]">
          <div>
            <div className="text-sm font-semibold text-[var(--text-main)]">自主权限与安全模式</div>
            <div className="text-xs text-[var(--text-muted)] mt-0.5">
              决定 TimeHeron 在读写本地文件、删除文件或运行命令时是否需要你逐次确认
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {(
              [
                {
                  id: 'strict' as PermissionMode,
                  title: '保守确认',
                  icon: Lock,
                  desc: '所有本地写改与终端命令都弹窗确认，永久删除强制拦截。适合核心生产机或首次上手。',
                },
                {
                  id: 'balanced' as PermissionMode,
                  title: '标准护栏（默认）',
                  icon: Shield,
                  desc: '读取与沙盒内操作自动放行；写改沙盒外文件弹窗确认，永久删除默认拦截。',
                },
                {
                  id: 'autonomous' as PermissionMode,
                  title: '完全自主 · 无限制',
                  icon: Zap,
                  desc: '无需逐次点击同意，TimeHeron 可直接自主读写、移动、删除指定文件及执行命令（仍防误删根目录/主目录与真实付款，全程记审计日志）。',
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
                  className={`text-left p-4 rounded-xl border transition-all cursor-pointer space-y-1.5 ${
                    active
                      ? item.id === 'autonomous'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--sage)] bg-[var(--sage-soft)]'
                      : 'border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                      <Icon className={`w-3.5 h-3.5 ${item.id === 'autonomous' ? 'text-[var(--accent)]' : 'text-[var(--sage)]'}`} />
                      {item.title}
                    </span>
                    {active && (
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-medium text-white ${
                          item.id === 'autonomous' ? 'bg-[var(--accent)]' : 'bg-[var(--sage)]'
                        }`}
                      >
                        当前
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{item.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Role Routing & Budgets */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-5 shadow-[var(--shadow-card)]">
          <div className="text-sm font-semibold text-[var(--text-main)]">三角色模型路由与上下文水位</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {renderRoleCard('boss', '大总管（主厅对话）', '日常交流、情绪默契、拆解派活与汇报')}
            {renderRoleCard('worker', '干活员工（后台沙盒）', '多步调研、写报告、读大文件与执行工具')}
            {renderRoleCard('librarian', '隐形管理员（记忆与压缩）', '滚动压缩摘要、维护个人记忆档案')}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 pt-4 border-t border-[var(--border-soft)] text-xs">
            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">主对话压缩水位</span>
                <span className="font-semibold text-[var(--accent)]">{(config.budgets.bossEoCCMaxTokens / 1000).toFixed(0)}K</span>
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
                <span className="text-[var(--text-secondary)]">后台软压缩水位</span>
                <span className="font-semibold text-[var(--sage)]">{(config.budgets.workerMaxTokens / 1000).toFixed(0)}K</span>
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
                <span className="font-semibold text-[var(--text-main)]">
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
                <option value={32000}>32K (本地小模型)</option>
                <option value={64000}>64K</option>
                <option value={128000}>128K (主流模型)</option>
                <option value={200000}>200K (推荐默认)</option>
                <option value={500000}>500K</option>
                <option value={1000000}>1M (旗舰长窗口)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">大文档阅读策略</span>
                <span className="font-semibold text-[var(--accent)]">直读 ≤{sweetSpotK}K</span>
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
                <option value="auto">自动智能 (推荐 · 55%)</option>
                <option value="economical">省钱极速 (优先狙击与滚动)</option>
                <option value="full_first">大窗口直读优先 (70%)</option>
              </select>
            </div>
          </div>
        </div>

        {/* Providers */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="text-sm font-semibold text-[var(--text-main)]">API 渠道配置</div>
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
                      <Zap className="w-3 h-3" /> 测速连通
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
                    <div className={`text-xs flex items-center gap-1.5 ${tr.ok ? 'text-[var(--sage)]' : 'text-red-500'}`}>
                      {tr.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
                      <span>{tr.msg}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--text-main)]">添加自定义 OpenAI 兼容渠道</div>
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
                  className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* External Local Agents Orchestration (Official ACP Protocol + CLI) */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                <Terminal className="w-4 h-4 text-[var(--accent)]" /> 指挥本机其他 Agent（ACP 标准协议）
              </div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">
                内置官方 Agent Client Protocol (ACP) 客户端，可自动唤起并指挥电脑上的 Claude Code、Codex、Gemini CLI、OpenCode 等智能体干专业活
              </div>
            </div>
            <button
              type="button"
              onClick={() => void scanExternalAgents()}
              disabled={scanningAgents}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent)] text-xs text-[var(--text-secondary)] cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanningAgents ? 'animate-spin' : ''}`} /> 重新扫描本机
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
            {extAgents.map((a) => (
              <div
                key={a.id}
                className="p-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] flex items-start justify-between gap-2"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-semibold text-[var(--text-main)]">{a.name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)] uppercase">
                      {a.protocol}
                    </span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                        a.installed
                          ? 'bg-[var(--sage-soft)] text-[var(--sage)]'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                      }`}
                    >
                      {a.installed ? '已检测到' : '未安装'}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                    {a.command} {(a.args || []).join(' ')}
                  </div>
                  {a.description && <div className="text-[11px] text-[var(--text-muted)]">{a.description}</div>}
                </div>
                {!a.builtin && (
                  <button
                    type="button"
                    onClick={() => void removeCustomExternalAgent(a.id)}
                    className="p-1 text-[var(--text-muted)] hover:text-red-500 cursor-pointer shrink-0"
                    title="移除该自定义 Agent"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--text-main)]">添加自定义 ACP / CLI 智能体</div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
              <input
                value={newAgentName}
                onChange={(e) => setNewAgentName(e.target.value)}
                placeholder="名称（如 My Coding Agent）"
                className="px-2.5 py-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <input
                value={newAgentCmd}
                onChange={(e) => setNewAgentCmd(e.target.value)}
                placeholder="命令路径（如 gemini / my-agent）"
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
                  <option value="acp">标准 ACP</option>
                  <option value="cli">CLI 直调</option>
                </select>
                <button
                  type="button"
                  onClick={() => void addCustomExternalAgent()}
                  className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer"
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
                <Plug className="w-4 h-4 text-[var(--sage)]" /> MCP 工具扩展与 Skills 技能包
              </div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">
                支持官方 MCP 协议（stdio / Streamable HTTP / SSE，兼容社区通用 mcpServers JSON 导入）与按需渐进加载的 SKILL.md 技能包
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                void syncMcpNow();
                void loadMcpAndSkills();
              }}
              disabled={mcpSyncing}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent)] text-xs text-[var(--text-secondary)] cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${mcpSyncing ? 'animate-spin' : ''}`} /> 刷新连接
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
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-muted)] uppercase">
                        {srv.transport}
                      </span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                          srv.connected
                            ? 'bg-[var(--sage-soft)] text-[var(--sage)]'
                            : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                        }`}
                      >
                        {srv.connected ? `已连接 · ${srv.toolCount} 个工具` : '未连接'}
                      </span>
                    </div>
                    {srv.lastError && <div className="text-[11px] text-red-500 break-all">{srv.lastError}</div>}
                  </div>
                  <button
                    type="button"
                    onClick={() => void removeMcpServer(srv.id)}
                    className="p-1 text-[var(--text-muted)] hover:text-red-500 cursor-pointer shrink-0"
                    title="移除该 MCP Server"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="p-4 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2 text-xs">
            <div className="font-semibold text-[var(--text-main)]">一键导入标准 MCP 配置（兼容 Claude Desktop / Cursor 格式）</div>
            <textarea
              rows={3}
              value={mcpJsonInput}
              onChange={(e) => setMcpJsonInput(e.target.value)}
              placeholder={'{\n  "mcpServers": {\n    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"] }\n  }\n}'}
              className="w-full p-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono text-[11px]"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">{mcpImportMsg || '连上后工具自动同步给大总管、后台员工与 ACP 外部 Agent'}</span>
              <button
                type="button"
                onClick={() => void handleImportMcpJson()}
                disabled={mcpSyncing || !mcpJsonInput.trim()}
                className="px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer"
              >
                导入并连接
              </button>
            </div>
          </div>

          <div className="pt-2 border-t border-[var(--border-soft)] space-y-2 text-xs">
            <div className="font-medium text-[var(--text-main)] inline-flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 text-[var(--accent)]" /> 已加载的本地技能包（SKILL.md · {skillsList.length} 个）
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
            <div className="text-[11px] text-[var(--text-muted)]">
              将任意兼容的 <code>SKILL.md</code> 技能文件夹放入本地 <code>data/skills/</code> 或 <code>skills/</code> 目录即可自动发现，采用按需渐进加载，不占基础上下文。
            </div>
          </div>
        </div>

        {/* Cordis Hot-Plug Local Plugin Manager & Creator Mode */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-[var(--text-main)] flex items-center gap-2">
                <Puzzle className="w-4 h-4 text-[var(--accent)]" /> 本地热插拔插件（Cordis · 轻量 Creator Mode）
              </div>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">
                基于 DeepSeek Cordis 可逆插件内核：支持对话中让时间鹤自己写新工具/技能并免重启热挂载，停用或卸载零残留
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void installStarterPlugin()}
                disabled={pluginBusy}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] hover:opacity-90 text-xs font-medium cursor-pointer disabled:opacity-40"
              >
                <Sparkles className="w-3.5 h-3.5" /> 生成示例插件
              </button>
              <button
                type="button"
                onClick={() => void syncLocalPlugins()}
                disabled={pluginBusy}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${pluginBusy ? 'animate-spin' : ''}`} /> 扫描重载
              </button>
            </div>
          </div>

          {localPlugins.length === 0 ? (
            <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-muted)] leading-relaxed">
              当前还没有安装本地插件。你可以点右上角「生成示例插件」体验免重启热插拔，或者直接在聊天框对时间鹤说：
              <span className="text-[var(--text-main)] font-medium">「帮我写一个查汇率/算复利的插件并马上加载」</span>。
              {pluginsDir && <div className="mt-1 font-mono text-[11px] opacity-80">插件目录：{pluginsDir}</div>}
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
                      <span className="text-[10px] font-mono text-[var(--text-muted)]">v{pl.version}</span>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                          pl.loaded
                            ? 'bg-[var(--sage-soft)] text-[var(--sage)]'
                            : pl.lastError
                              ? 'bg-red-500/12 text-red-500'
                              : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                        }`}
                      >
                        {pl.loaded ? `已热挂载 · ${pl.toolNames.length} 个工具` : pl.lastError ? '加载出错' : '已停用'}
                      </span>
                    </div>
                    <div className="text-[var(--text-secondary)]">{pl.description}</div>
                    {pl.toolNames.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {pl.toolNames.map((tn) => (
                          <span
                            key={tn}
                            className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-soft)] font-mono text-[10px] text-[var(--text-muted)]"
                          >
                            {tn}
                          </span>
                        ))}
                      </div>
                    )}
                    {pl.lastError && <div className="text-[11px] text-red-500 break-all">{pl.lastError}</div>}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void viewPluginSource(pl.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                    >
                      <Code2 className="w-3 h-3" /> 源码
                    </button>
                    <button
                      type="button"
                      onClick={() => void reloadLocalPlugin(pl.id)}
                      disabled={pluginBusy}
                      className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                    >
                      热重载
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleLocalPlugin(pl.id, !pl.enabled)}
                      disabled={pluginBusy}
                      className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[11px] text-[var(--text-main)] cursor-pointer"
                    >
                      {pl.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeLocalPlugin(pl.id)}
                      disabled={pluginBusy}
                      className="p-1.5 text-[var(--text-muted)] hover:text-red-500 cursor-pointer"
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
    </div>
  );
}
