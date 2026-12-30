import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  ExternalLink,
  KeyRound,
  Sparkles,
} from 'lucide-react';
import type { AppConfig, LocalRuntimeProbeResult, ProviderConfig } from '../types';

export interface DomesticProviderPreset {
  id: string;
  shortLabel: string;
  name: string;
  kind: 'openai';
  baseUrl: string;
  models: string[];
  keyUrl: string;
  badge?: string;
}

export const DOMESTIC_PROVIDER_PRESETS: DomesticProviderPreset[] = [
  {
    id: 'deepseek_official',
    shortLabel: 'DeepSeek',
    name: 'DeepSeek 官方',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyUrl: 'https://platform.deepseek.com/api_keys',
    badge: '高性价比',
  },
  {
    id: 'siliconflow',
    shortLabel: '硅基流动',
    name: '硅基流动 (SiliconFlow)',
    kind: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    badge: '有免费额度',
  },
  {
    id: 'dashscope',
    shortLabel: '通义千问',
    name: '通义千问 (阿里云百炼)',
    kind: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
  },
  {
    id: 'zhipu',
    shortLabel: '智谱 GLM',
    name: '智谱 GLM',
    kind: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-plus', 'glm-4-flash'],
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    badge: '免费 Flash',
  },
  {
    id: 'moonshot',
    shortLabel: 'Kimi',
    name: 'Kimi (月之暗面)',
    kind: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['kimi-k2-0711-preview', 'moonshot-v1-auto'],
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  },
];

export const PROVIDER_KEY_LINKS: Record<string, string> = Object.fromEntries(
  DOMESTIC_PROVIDER_PRESETS.map((p) => [p.id, p.keyUrl])
);

export function OnboardingCard({
  config,
  onSaveConfig,
  onOpenFullSettings,
}: {
  config: AppConfig | null;
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onOpenFullSettings: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string>('deepseek_official');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [localBusyId, setLocalBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [localRuntimes, setLocalRuntimes] = useState<LocalRuntimeProbeResult[]>([]);

  useEffect(() => {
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
  }, []);

  const preset = DOMESTIC_PROVIDER_PRESETS.find((p) => p.id === selectedId) || DOMESTIC_PROVIDER_PRESETS[0];

  const activateProviderAndRoles = async (
    targetProvider: ProviderConfig,
    preferredModel: string
  ) => {
    if (!config) return;
    const exists = config.providers.some((p) => p.id === targetProvider.id);
    const nextProviders = exists
      ? config.providers.map((p) => (p.id === targetProvider.id ? targetProvider : p))
      : [targetProvider, ...config.providers];

    const nextRoles = {
      boss: { ...config.roles.boss, providerId: targetProvider.id, model: preferredModel },
      worker: { ...config.roles.worker, providerId: targetProvider.id, model: preferredModel },
      librarian: { ...config.roles.librarian, providerId: targetProvider.id, model: preferredModel },
    };

    await onSaveConfig({ providers: nextProviders, roles: nextRoles });
  };

  const handleEnableLocalRuntime = async (rt: LocalRuntimeProbeResult) => {
    if (!config) return;
    setLocalBusyId(rt.id);
    setStatus(null);
    try {
      const providerId = rt.id === 'ollama' ? 'ollama_local' : 'lmstudio_local';
      const existing = config.providers.find((p) => p.id === providerId);
      const nextProvider: ProviderConfig = existing
        ? {
            ...existing,
            baseUrl: rt.baseUrl,
            models: rt.models,
            enabled: true,
          }
        : {
            id: providerId,
            name: rt.id === 'ollama' ? 'Ollama 本地免费模型' : 'LM Studio 本地免费模型',
            kind: rt.kind,
            baseUrl: rt.baseUrl,
            apiKey: '',
            models: rt.models,
            enabled: true,
          };
      await activateProviderAndRoles(nextProvider, rt.models[0]);
      setStatus({ ok: true, msg: `已启用本地 ${rt.name}（${rt.models[0]}），直接开聊！` });
    } catch (e) {
      setStatus({ ok: false, msg: e instanceof Error ? e.message : '启用本地模型失败' });
    } finally {
      setLocalBusyId(null);
    }
  };

  const handleConnect = async () => {
    if (!config) return;
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setStatus({ ok: false, msg: `请先粘贴 ${preset.shortLabel} 的 API Key` });
      return;
    }

    setBusy(true);
    setStatus(null);
    try {
      const existing = config.providers.find((p) => p.id === preset.id);
      const candidate: ProviderConfig = existing
        ? {
            ...existing,
            baseUrl: existing.baseUrl || preset.baseUrl,
            apiKey: trimmedKey,
            models: existing.models.length > 0 ? existing.models : preset.models,
            enabled: true,
          }
        : {
            id: preset.id,
            name: preset.name,
            kind: preset.kind,
            baseUrl: preset.baseUrl,
            apiKey: trimmedKey,
            models: preset.models,
            enabled: true,
          };

      // Test connection first before finalizing
      const testResp = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: candidate.id,
          kind: candidate.kind,
          baseUrl: candidate.baseUrl,
          apiKey: trimmedKey,
        }),
      });
      const testData = (await testResp.json().catch(() => ({}))) as {
        ok?: boolean;
        models?: string[];
        error?: string;
        message?: string;
      };

      if (!testResp.ok || !testData.ok) {
        setStatus({
          ok: false,
          msg: testData.error || testData.message || '连接测试未通过，请核对 API Key 是否正确',
        });
        return;
      }

      const detectedModels =
        Array.isArray(testData.models) && testData.models.length > 0 ? testData.models : candidate.models;
      const preferredModel =
        preset.models.find((m) => detectedModels.includes(m)) || detectedModels[0] || preset.models[0];

      await activateProviderAndRoles(
        {
          ...candidate,
          models: Array.from(new Set([...preset.models, ...detectedModels])).slice(0, 24),
          enabled: true,
        },
        preferredModel
      );
      setStatus({ ok: true, msg: `已连接 ${preset.shortLabel}（${preferredModel}）` });
    } catch (e) {
      setStatus({ ok: false, msg: e instanceof Error ? e.message : '连接失败，请稍后重试' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-[600px] mx-auto rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] p-5 space-y-4 shadow-[var(--shadow-card)]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
          <span className="text-[14px] font-semibold text-[var(--text-main)]">接上模型，30 秒开始使用</span>
        </div>
        <button
          type="button"
          onClick={onOpenFullSettings}
          className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer"
        >
          海外 / 中转站设置 <ArrowRight className="w-3 h-3" />
        </button>
      </div>

      {/* Auto-detected local free runtimes (Ollama / LM Studio) */}
      {localRuntimes.length > 0 && (
        <div className="space-y-2">
          {localRuntimes.map((rt) => (
            <div
              key={rt.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-[var(--sage-soft)] border border-[var(--sage)]/30"
            >
              <div className="flex items-center gap-2 text-xs text-[var(--sage-text)] min-w-0">
                <Cpu className="w-4 h-4 shrink-0" />
                <span className="truncate font-medium">
                  检测到本机已运行 {rt.name}（{rt.models[0]}
                  {rt.models.length > 1 ? ` 等 ${rt.models.length} 个模型` : ''}）
                </span>
              </div>
              <button
                type="button"
                disabled={localBusyId === rt.id}
                onClick={() => void handleEnableLocalRuntime(rt)}
                className="px-3 py-1.5 rounded-lg bg-[var(--sage)] text-white text-xs font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer shrink-0 apple-press"
              >
                {localBusyId === rt.id ? '启用中…' : '一键免费启用'}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Domestic mainstream provider pills */}
      <div className="flex flex-wrap gap-1.5">
        {DOMESTIC_PROVIDER_PRESETS.map((p) => {
          const active = p.id === preset.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                setSelectedId(p.id);
                setStatus(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium transition-colors cursor-pointer apple-press ${
                active
                  ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-main)] hover:border-[var(--border-strong)]'
              }`}
            >
              <span>{p.shortLabel}</span>
              {p.badge && (
                <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-[var(--bg-surface)] text-[var(--text-muted)]">
                  {p.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Key Input + Connect CTA */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleConnect();
        }}
        className="space-y-2.5"
      >
        <div className="flex flex-wrap gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={`粘贴 ${preset.shortLabel} 的 API Key`}
              aria-label={`${preset.shortLabel} API Key`}
              className="w-full h-9 pl-8 pr-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
            />
          </div>
          <button
            type="submit"
            disabled={busy || !apiKey.trim()}
            className="h-9 px-4 rounded-xl bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer shrink-0 apple-press"
          >
            {busy ? '连接中…' : '测试并开聊'}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <a
            href={preset.keyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[var(--accent-text)] hover:underline"
          >
            去 {preset.shortLabel} 官网获取 API Key <ExternalLink className="w-3 h-3" />
          </a>
          <span>密钥仅保存在你本机电脑</span>
        </div>
      </form>

      {status && (
        <div
          className={`flex items-center gap-1.5 text-xs px-3 py-2 rounded-xl border ${
            status.ok
              ? 'bg-[var(--sage-soft)] border-[var(--sage)]/30 text-[var(--sage-text)]'
              : 'bg-[var(--danger-soft)] border-[var(--danger-text)]/25 text-[var(--danger-text)]'
          }`}
        >
          {status.ok ? (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="break-words">{status.msg}</span>
        </div>
      )}
    </div>
  );
}
