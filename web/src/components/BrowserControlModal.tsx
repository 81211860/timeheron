import { useEffect, useState } from 'react';
import {
  Globe,
  X,
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  Camera,
  Monitor,
  EyeOff,
  Power,
  Plus,
  ChevronUp,
  ChevronDown,
} from 'lucide-react';

interface BrowserTab {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

interface BrowserStatus {
  available: boolean;
  browserName: string;
  executablePath: string;
  running: boolean;
  headless: boolean;
  url: string;
  title: string;
  tabs: BrowserTab[];
  hasScreenshot: boolean;
  screenshotUpdatedAt: string | null;
  profileDir: string;
}

export function BrowserControlModal({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [urlInput, setUrlInput] = useState('https://www.baidu.com');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [imgKey, setImgKey] = useState(Date.now());

  const refreshStatus = async () => {
    try {
      const r = await fetch('/api/browser/status');
      const d = await r.json();
      if (d.ok && d.status) {
        setStatus(d.status);
        if (d.status.url && d.status.url !== 'about:blank') {
          setUrlInput((prev) => (prev === 'https://www.baidu.com' ? d.status.url : prev));
        }
        if (d.status.screenshotUpdatedAt) {
          setImgKey(Date.now());
        }
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refreshStatus();
    const iv = setInterval(() => void refreshStatus(), 3000);
    return () => clearInterval(iv);
  }, []);

  const launch = async (headless: boolean) => {
    setBusy(true);
    setError('');
    try {
      const r = await fetch('/api/browser/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headless, url: urlInput.trim() || undefined }),
      });
      const d = await r.json();
      if (!d.ok) setError(d.error || '启动浏览器失败');
      if (d.status) setStatus(d.status);
      setImgKey(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (payload: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const r = await fetch('/api/browser/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!d.ok) setError(d.error || '浏览器操作失败');
      if (d.status) {
        setStatus(d.status);
        if (d.status.url && d.status.url !== 'about:blank') setUrlInput(d.status.url);
      }
      setImgKey(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const closeBrowser = async () => {
    setBusy(true);
    try {
      const r = await fetch('/api/browser/close', { method: 'POST' });
      const d = await r.json();
      if (d.status) setStatus(d.status);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-5 space-y-4 max-h-[90vh] overflow-y-auto muse-scroll"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-main)]">
              <Globe className="w-4 h-4 text-[var(--accent)]" />
              内置持久化浏览器控制中心
              {status?.running && (
                <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--sage-soft)] text-[var(--sage)]">
                  {status.headless ? '后台运行中' : '可见窗口运行中'}
                </span>
              )}
            </div>
            <p className="text-[11.5px] text-[var(--text-muted)]">
              已识别本机内核：{status?.browserName || '检测中…'} · 独立配置目录自动保留 Cookie 与登录态（兼容 macOS / Windows / Linux）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Launch Mode Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !status?.available}
            onClick={() => void launch(false)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] text-xs font-medium cursor-pointer disabled:opacity-40"
            title="在桌面弹出真实的 Chrome/Edge 窗口，方便你手动扫码登录网站，登录后时间鹤可直接接管"
          >
            <Monitor className="w-3.5 h-3.5" /> 弹出可见窗口（扫码登录）
          </button>
          <button
            type="button"
            disabled={busy || !status?.available}
            onClick={() => void launch(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] cursor-pointer disabled:opacity-40"
          >
            <EyeOff className="w-3.5 h-3.5" /> 后台静默启动
          </button>
          {status?.running && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void closeBrowser()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-red-500/25 bg-red-500/8 text-red-600 dark:text-red-400 hover:bg-red-500/15 text-xs cursor-pointer disabled:opacity-40 ml-auto"
            >
              <Power className="w-3.5 h-3.5" /> 关闭浏览器（保留登录态）
            </button>
          )}
        </div>

        {/* Address Bar & Quick Nav */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (urlInput.trim()) void runAction({ action: 'open', url: urlInput.trim() });
          }}
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'back' })}
            className="p-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="后退"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'forward' })}
            className="p-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="前进"
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'reload' })}
            className="p-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
          </button>
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址，如 https://github.com"
            className="flex-1 min-w-[200px] h-8 px-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] font-mono outline-none focus:border-[var(--accent)]"
          />
          <button
            type="submit"
            disabled={busy || !status?.available}
            className="h-8 px-3 rounded-lg bg-[var(--text-main)] text-[var(--bg-surface)] text-xs font-medium hover:opacity-90 disabled:opacity-35 cursor-pointer"
          >
            前往
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'scroll', direction: 'up', amount: 550 })}
            className="p-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="向上滚动"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'scroll', direction: 'down', amount: 550 })}
            className="p-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="向下滚动"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'screenshot' })}
            className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="刷新实时画面"
          >
            <Camera className="w-3.5 h-3.5" /> 截屏
          </button>
        </form>

        {/* Open Tabs Strip */}
        {status && status.tabs.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {status.tabs.map((tab) => (
              <button
                key={tab.index}
                type="button"
                onClick={() => void runAction({ action: 'switch_tab', tabIndex: tab.index })}
                className={`px-2.5 py-1 rounded-lg text-[11px] max-w-[180px] truncate border cursor-pointer transition-colors ${
                  tab.active
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)]/35 text-[var(--accent)] font-medium'
                    : 'bg-[var(--bg-canvas)] border-[var(--border-soft)] text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
                title={tab.url}
              >
                {tab.title}
              </button>
            ))}
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction({ action: 'new_tab' })}
              className="p-1 rounded-lg border border-dashed border-[var(--border-soft)] text-[var(--text-muted)] hover:text-[var(--accent)] cursor-pointer shrink-0"
              title="新建标签页"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {error && (
          <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-xs text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        {/* Live Viewport Screenshot Preview */}
        <div className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] overflow-hidden min-h-[240px] flex items-center justify-center relative">
          {status?.hasScreenshot && status.running ? (
            <img
              src={`/api/browser/screenshot?t=${imgKey}`}
              alt="内置浏览器实时画面"
              className="w-full h-auto max-h-[420px] object-contain block"
            />
          ) : (
            <div className="text-center p-8 space-y-2 text-xs text-[var(--text-muted)]">
              <Globe className="w-8 h-8 mx-auto opacity-35" />
              <div>
                {status?.available
                  ? '点击上方「弹出可见窗口」或「前往」，或者直接在聊天框让时间鹤打开网页操作'
                  : '未检测到本机 Chrome / Edge / Chromium 浏览器'}
              </div>
              <div className="text-[11px] opacity-80">
                支持元素编号精准点击/输入、多标签页、滚动与登录态持久化，可直接操控需要登录的网页
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
