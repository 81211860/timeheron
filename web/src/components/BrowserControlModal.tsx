import { useEffect, useRef, useState } from 'react';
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
  scroll?: {
    top: number;
    max: number;
    percent: number;
    scrollable: boolean;
  };
}

export function BrowserControlModal({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [urlInput, setUrlInput] = useState('https://www.baidu.com');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [imgKey, setImgKey] = useState(Date.now());
  const wheelAccumRef = useRef<{ dy: number; xPct: number; yPct: number; timer: number | null }>({
    dy: 0,
    xPct: 0.5,
    yPct: 0.5,
    timer: null,
  });
  const previewContainerRef = useRef<HTMLDivElement | null>(null);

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
    return () => {
      clearInterval(iv);
      if (wheelAccumRef.current.timer) window.clearTimeout(wheelAccumRef.current.timer);
    };
  }, []);

  // Attach non-passive wheel listener on preview area so trackpad/mouse wheel scrolls the LIVE browser page instead of the modal!
  useEffect(() => {
    const el = previewContainerRef.current;
    if (!el || !status?.running) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const xPct = rect.width > 0 ? Math.min(0.98, Math.max(0.02, (e.clientX - rect.left) / rect.width)) : 0.5;
      const yPct = rect.height > 0 ? Math.min(0.98, Math.max(0.02, (e.clientY - rect.top) / rect.height)) : 0.5;
      wheelAccumRef.current.dy += e.deltaY;
      wheelAccumRef.current.xPct = xPct;
      wheelAccumRef.current.yPct = yPct;
      if (wheelAccumRef.current.timer) window.clearTimeout(wheelAccumRef.current.timer);
      wheelAccumRef.current.timer = window.setTimeout(() => {
        const dy = wheelAccumRef.current.dy;
        const xp = wheelAccumRef.current.xPct;
        const yp = wheelAccumRef.current.yPct;
        wheelAccumRef.current.dy = 0;
        wheelAccumRef.current.timer = null;
        if (Math.abs(dy) < 10) return;
        const amount = Math.min(2000, Math.max(180, Math.round(Math.abs(dy) * 2.2)));
        void runAction({
          action: 'scroll',
          direction: dy > 0 ? 'down' : 'up',
          amount,
          xPct: xp,
          yPct: yp,
        });
      }, 150);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [status?.running]);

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
      role="dialog"
      aria-modal="true"
      aria-labelledby="browser-modal-title"
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-[22px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-5 space-y-4 max-h-[90vh] overflow-y-auto muse-scroll"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-main)]">
            <Globe className="w-4 h-4 text-[var(--accent-text)]" />
            <span id="browser-modal-title">浏览器</span>
            {status?.browserName && (
              <span className="text-xs font-normal text-[var(--text-muted)]">{status.browserName}</span>
            )}
            {status?.running && (
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--sage-soft)] text-[var(--sage-text)]">
                {status.headless ? '后台' : '窗口'}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭浏览器控制窗口"
            title="关闭 (Esc)"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !status?.available}
            onClick={() => void launch(false)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] text-xs font-medium cursor-pointer disabled:opacity-40 apple-press"
          >
            <Monitor className="w-3.5 h-3.5" /> 打开窗口
          </button>
          <button
            type="button"
            disabled={busy || !status?.available}
            onClick={() => void launch(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] cursor-pointer disabled:opacity-40 apple-press"
          >
            <EyeOff className="w-3.5 h-3.5" /> 后台启动
          </button>
          {status?.running && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void closeBrowser()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[var(--danger-text)]/25 bg-[var(--danger-soft)] text-[var(--danger-text)] hover:opacity-90 text-xs font-medium cursor-pointer disabled:opacity-40 ml-auto apple-press"
            >
              <Power className="w-3.5 h-3.5" /> 关闭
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
            aria-label="后退"
            className="p-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="后退"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'forward' })}
            aria-label="前进"
            className="p-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="前进"
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'reload' })}
            aria-label="刷新页面"
            className="p-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
          </button>
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址，如 https://github.com"
            aria-label="网址"
            className="flex-1 min-w-[200px] h-8 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] font-mono outline-none focus:border-[var(--accent-ring)]"
          />
          <button
            type="submit"
            disabled={busy || !status?.available}
            className="h-8 px-3 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] text-xs font-medium hover:opacity-90 disabled:opacity-35 cursor-pointer apple-press"
          >
            前往
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'scroll', direction: 'up', amount: 550 })}
            aria-label="向上滚动"
            className="p-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="向上滚动"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'scroll', direction: 'down', amount: 550 })}
            aria-label="向下滚动"
            className="p-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
            title="向下滚动"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={busy || !status?.running}
            onClick={() => void runAction({ action: 'screenshot' })}
            className="inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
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
                className={`px-2.5 py-1 rounded-lg text-[11.5px] max-w-[180px] truncate border cursor-pointer transition-colors ${
                  tab.active
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-ring)]/35 text-[var(--accent-text)] font-medium'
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
              aria-label="新建标签页"
              className="p-1.5 rounded-lg border border-dashed border-[var(--border-strong)] text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer shrink-0"
              title="新建标签页"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {error && (
          <div className="p-2.5 rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-text)]/25 text-xs text-[var(--danger-text)]">
            {error}
          </div>
        )}

        {/* Live Viewport Screenshot Preview (supports direct trackpad/wheel scroll & click!) */}
        <div
          ref={previewContainerRef}
          className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] overflow-hidden min-h-[280px] flex items-center justify-center relative select-none"
        >
          {status?.hasScreenshot && status.running ? (
            <>
              <img
                src={`/api/browser/screenshot?t=${imgKey}`}
                alt="浏览器画面"
                draggable={false}
                onClick={(e) => {
                  if (busy) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  if (rect.width <= 0 || rect.height <= 0) return;
                  const xPct = (e.clientX - rect.left) / rect.width;
                  const yPct = (e.clientY - rect.top) / rect.height;
                  void runAction({ action: 'click_point', xPct, yPct });
                }}
                className="w-full h-auto max-h-[58vh] object-contain block cursor-pointer"
              />
              {status.scroll?.scrollable && (
                <div className="pointer-events-none absolute right-2 top-3 bottom-3 w-1.5 rounded-full bg-black/15 dark:bg-white/15">
                  <div
                    className="w-full rounded-full bg-[var(--accent-ring)] transition-all duration-150"
                    style={{
                      height: '24%',
                      transform: `translateY(${Math.round((status.scroll.percent / 100) * 316)}%)`,
                    }}
                  />
                </div>
              )}
              {status.scroll?.scrollable && (
                <div className="pointer-events-none absolute bottom-2 right-4 px-2 py-0.5 rounded-full bg-black/55 text-white text-[11px] font-mono">
                  {status.scroll.percent}%
                </div>
              )}
            </>
          ) : (
            <div className="text-center p-8 space-y-2 text-xs text-[var(--text-muted)]">
              <Globe className="w-7 h-7 mx-auto opacity-30" />
              <div>
                {status?.available ? '浏览器未启动' : '未检测到 Chrome / Edge'}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
