import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Globe,
  RefreshCw,
  Shield,
  Sliders,
} from 'lucide-react';
import type { BrowserEngineConfig, DetectedBrowserOption } from '../types';

interface KernelCatalogResponse {
  ok: boolean;
  current: { id?: string; name: string; executablePath: string; category?: string } | null;
  configured: BrowserEngineConfig;
  installed: DetectedBrowserOption[];
  recommended: DetectedBrowserOption[];
  runningExecutablePath?: string;
}

export function BrowserKernelPicker({
  compact = false,
  onKernelChanged,
}: {
  compact?: boolean;
  onKernelChanged?: () => void | Promise<void>;
}) {
  const [catalog, setCatalog] = useState<KernelCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [customPath, setCustomPath] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch('/api/browser/kernels');
      const d = (await r.json()) as KernelCatalogResponse;
      if (d.ok) {
        setCatalog(d);
        setCustomPath(d.configured?.executablePath || '');
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const applyKernel = async (payload: { mode: 'auto' | 'custom'; presetId?: string; executablePath?: string }) => {
    setSaving(true);
    setFeedback(null);
    try {
      const r = await fetch('/api/browser/kernel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) {
        setFeedback({ ok: false, msg: d.error || '切换浏览器内核失败' });
        return;
      }
      if (d.catalog) {
        setCatalog({ ok: true, ...d.catalog });
        setCustomPath(d.catalog.configured?.executablePath || '');
      } else {
        await loadCatalog();
      }
      setFeedback({
        ok: true,
        msg:
          payload.mode === 'auto'
            ? '已切换为自动检测本机浏览器'
            : `已切换内核：${d.catalog?.current?.name || '自定义内核'}`,
      });
      await onKernelChanged?.();
    } catch (e) {
      setFeedback({ ok: false, msg: e instanceof Error ? e.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const handlePickFile = async () => {
    const picked = await window.timeheronDesktop?.selectFile?.();
    if (picked) {
      setCustomPath(picked);
    }
  };

  const isAuto = !catalog?.configured || catalog.configured.mode !== 'custom';
  const activeExec = catalog?.current?.executablePath || '';

  return (
    <div className={compact ? 'space-y-3 text-xs' : 'space-y-4 text-xs'}>
      {/* Current Kernel Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)]">
        <div className="flex items-center gap-2 min-w-0">
          <Globe className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-main)] flex items-center gap-1.5 flex-wrap">
              <span>当前内核：{catalog?.current?.name || (loading ? '检测中…' : '未检测到浏览器')}</span>
              {isAuto && catalog?.current && (
                <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--sage-soft)] text-[var(--sage-text)]">
                  自动检测
                </span>
              )}
              {!isAuto && catalog?.current && (
                <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  已指定
                </span>
              )}
            </div>
            {activeExec && (
              <div className="text-[11px] text-[var(--text-muted)] font-mono truncate max-w-[460px]" title={activeExec}>
                {activeExec}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!isAuto && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void applyKernel({ mode: 'auto', presetId: 'auto' })}
              className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] cursor-pointer disabled:opacity-40 apple-press"
            >
              恢复自动
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadCatalog()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] cursor-pointer disabled:opacity-40 apple-press"
            title="重新扫描本机浏览器"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} /> 重扫
          </button>
        </div>
      </div>

      {/* Installed & Recommended Browser Kernel Options */}
      {catalog && (
        <div className="space-y-2">
          <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">
            选择浏览器内核（安装包保持轻量，按需选用或切指纹浏览器）
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {catalog.recommended.map((item) => {
              const isSelected =
                !isAuto &&
                Boolean(item.executablePath) &&
                catalog.configured?.executablePath === item.executablePath;
              const isFingerprint = item.category === 'fingerprint';
              return (
                <div
                  key={item.id}
                  className={`p-3 rounded-xl border transition-colors flex flex-col justify-between gap-2 ${
                    isSelected
                      ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)]/50'
                      : 'border-[var(--border-soft)] bg-[var(--bg-canvas)]'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5">
                        {isFingerprint && <Shield className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" />}
                        {item.name}
                      </span>
                      {item.installed ? (
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--sage-soft)] text-[var(--sage-text)] shrink-0">
                          已安装
                        </span>
                      ) : (
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
                          未安装
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">{item.description}</div>
                    )}
                    {!item.installed && item.installHint && (
                      <div className="text-[10.5px] text-[var(--text-muted)]">{item.installHint}</div>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    {item.installed && item.executablePath ? (
                      <button
                        type="button"
                        disabled={saving || isSelected}
                        onClick={() =>
                          void applyKernel({
                            mode: 'custom',
                            presetId: item.id,
                            executablePath: item.executablePath,
                          })
                        }
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer disabled:opacity-60 apple-press ${
                          isSelected
                            ? 'bg-[var(--sage)] text-white'
                            : 'bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)]'
                        }`}
                      >
                        {isSelected ? (
                          <>
                            <CheckCircle2 className="w-3 h-3" /> 使用中
                          </>
                        ) : (
                          '使用此内核'
                        )}
                      </button>
                    ) : item.downloadUrl ? (
                      <a
                        href={item.downloadUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--accent-text)] font-medium"
                      >
                        前往下载 <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : (
                      <span />
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Extra installed browsers not in recommended list (e.g. Chromium / Playwright Chromium) */}
          {catalog.installed.filter(
            (ins) => !catalog.recommended.some((rec) => rec.executablePath === ins.executablePath)
          ).length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-[11px] text-[var(--text-muted)]">本机其他可用内核：</span>
              {catalog.installed
                .filter((ins) => !catalog.recommended.some((rec) => rec.executablePath === ins.executablePath))
                .map((ins) => (
                  <button
                    key={ins.executablePath}
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void applyKernel({
                        mode: 'custom',
                        presetId: ins.id,
                        executablePath: ins.executablePath,
                      })
                    }
                    className="px-2.5 py-1 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)] text-[11px] text-[var(--text-main)] cursor-pointer apple-press"
                  >
                    {ins.name}
                  </button>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Custom Kernel Executable Path */}
      <div className="p-3 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-canvas)]/60 space-y-2">
        <div className="text-[11.5px] font-medium text-[var(--text-main)] inline-flex items-center gap-1.5">
          <Sliders className="w-3.5 h-3.5 text-[var(--text-secondary)]" /> 自定义浏览器内核路径（支持任意 Chromium / 指纹浏览器）
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            value={customPath}
            onChange={(e) => setCustomPath(e.target.value)}
            placeholder="填入可执行文件或 .app 路径（如 /Applications/Google Chrome.app）"
            aria-label="自定义浏览器内核路径"
            className="flex-1 min-w-[200px] h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono text-[11.5px] outline-none focus:border-[var(--accent-ring)]"
          />
          {window.timeheronDesktop?.selectFile && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void handlePickFile()}
              className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] cursor-pointer apple-press shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5" /> 选择文件
            </button>
          )}
          <button
            type="button"
            disabled={saving || !customPath.trim()}
            onClick={() =>
              void applyKernel({
                mode: 'custom',
                presetId: 'custom',
                executablePath: customPath.trim(),
              })
            }
            className="h-8 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] font-medium cursor-pointer disabled:opacity-40 apple-press shrink-0"
          >
            {saving ? '应用中…' : '应用路径'}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`text-[11.5px] px-3 py-2 rounded-xl border ${
            feedback.ok
              ? 'bg-[var(--sage-soft)] border-[var(--sage)]/30 text-[var(--sage-text)]'
              : 'bg-[var(--danger-soft)] border-[var(--danger-text)]/25 text-[var(--danger-text)]'
          }`}
        >
          {feedback.msg}
        </div>
      )}
    </div>
  );
}
