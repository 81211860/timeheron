import { useCallback, useEffect, useRef, useState } from 'react';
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
  CornerDownLeft,
  Send,
  Sliders,
} from 'lucide-react';
import { BrowserKernelPicker } from './BrowserKernelPicker';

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

/**
 * Compute exact normalized (0..1) coordinates inside the rendered content box of an
 * `object-contain` <img>, stripping out any horizontal or vertical letterboxing.
 */
function getContainedImagePoint(
  imgEl: HTMLImageElement,
  clientX: number,
  clientY: number
): { xPct: number; yPct: number } | null {
  const rect = imgEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const natW = imgEl.naturalWidth || rect.width;
  const natH = imgEl.naturalHeight || rect.height;
  const scale = Math.min(rect.width / natW, rect.height / natH);
  const renderW = natW * scale;
  const renderH = natH * scale;
  const offsetX = (rect.width - renderW) / 2;
  const offsetY = (rect.height - renderH) / 2;

  const localX = clientX - rect.left - offsetX;
  const localY = clientY - rect.top - offsetY;

  if (localX < 0 || localY < 0 || localX > renderW || localY > renderH) {
    return null;
  }
  return {
    xPct: Math.min(0.998, Math.max(0.002, localX / renderW)),
    yPct: Math.min(0.998, Math.max(0.002, localY / renderH)),
  };
}

export function BrowserControlModal({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [urlInput, setUrlInput] = useState('https://www.baidu.com');
  const [typeInput, setTypeInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [imgKey, setImgKey] = useState<string>(() => String(Date.now()));
  const [kernelPanelOpen, setKernelPanelOpen] = useState(false);

  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);
  const lastScreenshotTsRef = useRef<string | null>(null);
  const lastSyncedUrlRef = useRef<string>('');
  const urlFocusedRef = useRef<boolean>(false);
  const typeComposingRef = useRef<boolean>(false);

  const wheelStateRef = useRef<{
    dy: number;
    xPct: number;
    yPct: number;
    timer: number | null;
    inFlight: boolean;
  }>({
    dy: 0,
    xPct: 0.5,
    yPct: 0.5,
    timer: null,
    inFlight: false,
  });

  const applyStatusUpdate = useCallback((nextStatus: BrowserStatus, forceImgRefresh = false) => {
    setStatus(nextStatus);
    if (
      nextStatus.url &&
      nextStatus.url !== 'about:blank' &&
      !urlFocusedRef.current &&
      nextStatus.url !== lastSyncedUrlRef.current
    ) {
      lastSyncedUrlRef.current = nextStatus.url;
      setUrlInput(nextStatus.url);
    }

    const nextTs = nextStatus.screenshotUpdatedAt || null;
    if (forceImgRefresh) {
      lastScreenshotTsRef.current = nextTs;
      setImgKey(`${nextTs || 'frame'}_${Date.now()}`);
    } else if (nextTs && nextTs !== lastScreenshotTsRef.current) {
      lastScreenshotTsRef.current = nextTs;
      setImgKey(nextTs);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/browser/status');
      const d = await r.json();
      if (d.ok && d.status) {
        applyStatusUpdate(d.status as BrowserStatus, false);
      }
    } catch {
      // ignore transient network errors
    }
  }, [applyStatusUpdate]);

  useEffect(() => {
    void refreshStatus();
    const iv = setInterval(() => void refreshStatus(), 3000);
    return () => {
      clearInterval(iv);
      if (wheelStateRef.current.timer) window.clearTimeout(wheelStateRef.current.timer);
    };
  }, [refreshStatus]);

  const runAction = useCallback(
    async (payload: Record<string, unknown>, opts?: { silentBusy?: boolean }) => {
      if (!opts?.silentBusy) setBusy(true);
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
          applyStatusUpdate(d.status as BrowserStatus, payload.action === 'screenshot');
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!opts?.silentBusy) setBusy(false);
      }
    },
    [applyStatusUpdate]
  );

  // Serialized wheel flushing to eliminate concurrent scroll races
  const flushWheel = useCallback(async () => {
    const ws = wheelStateRef.current;
    if (ws.inFlight) return;
    if (Math.abs(ws.dy) < 10) {
      ws.dy = 0;
      return;
    }

    ws.inFlight = true;
    try {
      while (Math.abs(ws.dy) >= 10) {
        const dy = ws.dy;
        const xPct = ws.xPct;
        const yPct = ws.yPct;
        ws.dy = 0;
        const amount = Math.min(2000, Math.max(180, Math.round(Math.abs(dy) * 2.2)));
        await runAction(
          {
            action: 'scroll',
            direction: dy > 0 ? 'down' : 'up',
            amount,
            xPct,
            yPct,
          },
          { silentBusy: true }
        );
      }
    } finally {
      ws.inFlight = false;
    }
  }, [runAction]);

  // Attach non-passive wheel listener on preview area so trackpad/mouse wheel scrolls the LIVE page serially
  useEffect(() => {
    const el = previewContainerRef.current;
    if (!el || !status?.running) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      let xPct = 0.5;
      let yPct = 0.5;
      if (previewImgRef.current) {
        const pt = getContainedImagePoint(previewImgRef.current, e.clientX, e.clientY);
        if (pt) {
          xPct = pt.xPct;
          yPct = pt.yPct;
        }
      } else {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          xPct = Math.min(0.98, Math.max(0.02, (e.clientX - rect.left) / rect.width));
          yPct = Math.min(0.98, Math.max(0.02, (e.clientY - rect.top) / rect.height));
        }
      }

      const ws = wheelStateRef.current;
      ws.dy += e.deltaY;
      ws.xPct = xPct;
      ws.yPct = yPct;

      if (ws.timer) window.clearTimeout(ws.timer);
      ws.timer = window.setTimeout(() => {
        ws.timer = null;
        void flushWheel();
      }, 140);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [status?.running, flushWheel]);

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
      if (d.status) applyStatusUpdate(d.status as BrowserStatus, true);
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
      if (d.status) {
        lastScreenshotTsRef.current = null;
        setStatus(d.status as BrowserStatus);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSendText = async (pressEnter: boolean) => {
    const text = typeInput;
    if (!text) {
      if (pressEnter) await runAction({ action: 'press', key: 'Enter' });
      return;
    }
    setTypeInput('');
    await runAction({ action: 'type', text, pressEnter });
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
        className="w-full max-w-3xl rounded-[22px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-4 sm:p-5 space-y-3.5 max-h-[92vh] overflow-y-auto muse-scroll"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-main)] min-w-0">
            <Globe className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
            <span id="browser-modal-title">浏览器</span>
            {status?.browserName && (
              <span className="text-xs font-normal text-[var(--text-muted)] truncate">{status.browserName}</span>
            )}
            {status?.running && (
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--sage-soft)] text-[var(--sage-text)] shrink-0">
                {status.headless ? '后台' : '窗口'}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setKernelPanelOpen((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition-colors apple-press ${
                kernelPanelOpen
                  ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" /> 选择内核
            </button>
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
        </div>

        {(kernelPanelOpen || (status && !status.available)) && (
          <div className="p-3.5 rounded-2xl bg-[var(--bg-canvas)]/70 border border-[var(--border-soft)]">
            <BrowserKernelPicker
              compact
              onKernelChanged={async () => {
                await refreshStatus();
              }}
            />
          </div>
        )}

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
            if (urlInput.trim()) {
              urlFocusedRef.current = false;
              void runAction({ action: 'open', url: urlInput.trim() });
            }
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
            onFocus={() => {
              urlFocusedRef.current = true;
            }}
            onBlur={() => {
              urlFocusedRef.current = false;
            }}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址，如 https://github.com"
            aria-label="网址"
            className="flex-1 min-w-[160px] h-8 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] font-mono outline-none focus:border-[var(--accent-ring)]"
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

        {/* Open Tabs Strip with Close Tab button */}
        {status && status.tabs.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 muse-hide-scroll">
            {status.tabs.map((tab) => (
              <div
                key={tab.index}
                className={`inline-flex items-center rounded-lg border shrink-0 transition-colors ${
                  tab.active
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-ring)]/35 text-[var(--accent-text)] font-medium'
                    : 'bg-[var(--bg-canvas)] border-[var(--border-soft)] text-[var(--text-muted)] hover:text-[var(--text-main)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => void runAction({ action: 'switch_tab', tabIndex: tab.index })}
                  className="pl-2.5 pr-1.5 py-1 text-[11.5px] max-w-[160px] truncate cursor-pointer"
                  title={tab.url}
                >
                  {tab.title || tab.url || `标签 ${tab.index + 1}`}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction({ action: 'close_tab', tabIndex: tab.index });
                  }}
                  aria-label={`关闭标签页 ${tab.title}`}
                  title="关闭标签页"
                  className="p-1 mr-0.5 rounded hover:bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer disabled:opacity-35"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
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

        {/* Live Viewport Screenshot Preview (exact object-contain click coords & serialized wheel scroll) */}
        <div
          ref={previewContainerRef}
          className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] overflow-hidden min-h-[260px] flex items-center justify-center relative select-none"
        >
          {status?.hasScreenshot && status.running ? (
            <>
              <img
                ref={previewImgRef}
                src={`/api/browser/screenshot?t=${encodeURIComponent(imgKey)}`}
                alt="浏览器画面"
                draggable={false}
                onClick={(e) => {
                  if (busy) return;
                  const pt = getContainedImagePoint(e.currentTarget, e.clientX, e.clientY);
                  if (!pt) return;
                  void runAction({ action: 'click_point', xPct: pt.xPct, yPct: pt.yPct });
                }}
                className="w-full h-auto max-h-[54vh] object-contain block cursor-pointer"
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
                <div className="pointer-events-none absolute bottom-2 right-4 px-2 py-0.5 rounded-full bg-black/60 text-white text-[11px] font-mono tabular-nums">
                  {status.scroll.percent}%
                </div>
              )}
            </>
          ) : (
            <div className="text-center p-8 space-y-2 text-xs text-[var(--text-muted)] max-w-md mx-auto">
              <Globe className="w-7 h-7 mx-auto opacity-30" />
              <div className="font-medium text-[var(--text-secondary)]">
                {status?.available ? '浏览器未启动' : '未检测到可用的浏览器内核'}
              </div>
              {!status?.available && (
                <div className="text-[11px] leading-relaxed">
                  可在上方直接下载 Chrome / Edge / CloakBrowser（开源反指纹内核），或指定电脑上已安装的浏览器路径。
                </div>
              )}
            </div>
          )}
        </div>

        {/* UX-5: Bottom Quick Text Input Bar (solve headless login / CAPTCHA / password entry) */}
        {status?.running && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <input
              value={typeInput}
              onChange={(e) => setTypeInput(e.target.value)}
              onCompositionStart={() => {
                typeComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                typeComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  !typeComposingRef.current &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void handleSendText(true);
                }
              }}
              placeholder="向当前聚焦框输入文字（验证码 / 账号 / 关键词）…"
              aria-label="向页面输入文字"
              className="flex-1 min-w-[180px] h-8 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
            />
            <button
              type="button"
              disabled={busy || !typeInput}
              onClick={() => void handleSendText(false)}
              className="inline-flex items-center gap-1 h-8 px-3 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] text-xs font-medium disabled:opacity-35 cursor-pointer apple-press"
            >
              <Send className="w-3 h-3" /> 输入
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSendText(true)}
              className="inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] disabled:opacity-35 cursor-pointer apple-press"
              title="输入并按回车（或直接发送 Enter 键）"
            >
              <CornerDownLeft className="w-3 h-3" /> 回车
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction({ action: 'press', key: 'Tab' })}
              className="h-8 px-2.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer apple-press"
              title="发送 Tab 切换输入框"
            >
              Tab
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
