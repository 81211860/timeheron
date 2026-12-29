import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Send,
  Square,
  ClipboardPaste,
  Camera,
  ExternalLink,
  X,
  Copy,
  Check,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ImageAttachment } from '../types';
import { HeronMark } from './HeronMark';

async function dataUrlToFile(dataUrl: string, filename: string): Promise<File> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return new File([blob], filename, { type: blob.type || 'image/png' });
}

export function QuickBar() {
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([]);
  const [reply, setReply] = useState('');
  const [streaming, setStreaming] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const isGeneratingRef = useRef(false);

  useEffect(() => {
    isGeneratingRef.current = isGenerating;
  }, [isGenerating]);

  const focusInput = useCallback(() => {
    setTimeout(() => {
      inputRef.current?.focus();
    }, 30);
  }, []);

  useEffect(() => {
    focusInput();
    const unsub = window.timeheronDesktop?.onQuickBarShown?.(() => {
      focusInput();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        window.timeheronDesktop?.hideQuickBar();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsub?.();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [focusInput]);

  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('boss:token', (e) => {
      if (!isGeneratingRef.current || !sessionIdRef.current) return;
      try {
        const data = JSON.parse((e as MessageEvent).data) as { delta?: string; runId?: string; sessionId?: string };
        if (data.sessionId !== sessionIdRef.current) return;
        if (data.runId) {
          if (!activeRunIdRef.current) {
            activeRunIdRef.current = data.runId;
          } else if (data.runId !== activeRunIdRef.current) {
            return;
          }
        }
        if (data.delta) setStreaming((prev) => prev + data.delta);
      } catch {
        // ignore
      }
    });
    es.addEventListener('boss:stream_reset', (e) => {
      if (!isGeneratingRef.current || !sessionIdRef.current) return;
      try {
        const data = JSON.parse((e as MessageEvent).data) as { sessionId?: string; runId?: string };
        if (data.sessionId && data.sessionId !== sessionIdRef.current) return;
        if (data.runId && activeRunIdRef.current && data.runId !== activeRunIdRef.current) return;
      } catch {
        // ignore
      }
      setStreaming('');
    });
    es.addEventListener('boss:done', (e) => {
      if (!isGeneratingRef.current || !sessionIdRef.current) return;
      try {
        const turn = JSON.parse((e as MessageEvent).data) as { content?: string; sessionId?: string; runId?: string };
        if (turn.sessionId !== sessionIdRef.current) return;
        if (turn.runId && activeRunIdRef.current && turn.runId !== activeRunIdRef.current) return;
        if (turn.content) setReply(turn.content);
        setStreaming('');
        setIsGenerating(false);
        isGeneratingRef.current = false;
        activeRunIdRef.current = null;
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, []);

  const handlePasteClipboard = async () => {
    setError('');
    try {
      let text = window.timeheronDesktop?.readClipboardText?.() || '';
      if (!text && navigator.clipboard?.readText) {
        text = await navigator.clipboard.readText();
      }
      if (!text.trim()) {
        setError('剪贴板暂无文本内容');
        return;
      }
      setInput((prev) => (prev ? `${prev}\n${text}` : text));
      focusInput();
    } catch {
      setError('无法读取剪贴板');
    }
  };

  const handleCaptureScreen = async () => {
    if (!window.timeheronDesktop?.captureScreenDataUrl) {
      setError('当前环境不支持桌面截屏');
      return;
    }
    setCapturing(true);
    setError('');
    try {
      const dataUrl = await window.timeheronDesktop.captureScreenDataUrl();
      if (!dataUrl) {
        setError('未能获取屏幕截图，请检查系统录屏权限');
        return;
      }
      const file = await dataUrlToFile(dataUrl, `screen_${Date.now()}.png`);
      const fd = new FormData();
      fd.append('file', file);
      const resp = await fetch('/api/upload', { method: 'POST', body: fd });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || '截屏上传失败');
      }
      setPendingImages((prev) =>
        [
          ...prev,
          {
            name: data.name,
            mimeType: data.mimeType || 'image/png',
            url: data.url,
            filePath: data.path,
            size: data.size,
          },
        ].slice(0, 4)
      );
      setInput((prev) => (prev.trim() ? prev : '帮我诊断这张屏幕截图里的内容'));
      focusInput();
    } catch (err) {
      setError(err instanceof Error ? err.message : '截屏失败');
    } finally {
      setCapturing(false);
    }
  };

  const ensureQuickBarSession = async (): Promise<string> => {
    if (sessionIdRef.current) return sessionIdRef.current;
    const r = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '快捷浮窗' }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d?.session?.id) {
      sessionIdRef.current = String(d.session.id);
      return sessionIdRef.current;
    }
    sessionIdRef.current = 'boss';
    return 'boss';
  };

  const handleSend = async () => {
    const text = input.trim();
    if ((!text && pendingImages.length === 0) || isGenerating) return;
    setError('');
    setReply('');
    setStreaming('');
    activeRunIdRef.current = null;
    isGeneratingRef.current = true;
    setIsGenerating(true);
    const savedInput = input;
    const savedImgs = [...pendingImages];
    setInput('');
    setPendingImages([]);
    try {
      const sid = await ensureQuickBarSession();
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          sessionId: sid,
          ...(savedImgs.length > 0 ? { images: savedImgs } : {}),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error((data as { error?: string }).error || `发送失败 (${resp.status})`);
      }
      if ((data as { reply?: string }).reply) {
        setReply((data as { reply?: string }).reply || '');
        setStreaming('');
      }
    } catch (err) {
      setInput(savedInput);
      setPendingImages(savedImgs);
      setError(err instanceof Error ? err.message : '发送失败');
    } finally {
      isGeneratingRef.current = false;
      activeRunIdRef.current = null;
      setIsGenerating(false);
    }
  };

  const handleStop = () => {
    void fetch('/api/chat/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionIdRef.current || 'boss' }),
    });
    isGeneratingRef.current = false;
    activeRunIdRef.current = null;
    setIsGenerating(false);
  };

  const openMain = () => {
    const route = sessionIdRef.current
      ? `chat?sessionId=${encodeURIComponent(sessionIdRef.current)}`
      : 'chat';
    window.timeheronDesktop?.openMainWindow(route);
    window.timeheronDesktop?.hideQuickBar();
  };

  const displayBody = streaming || reply;

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[var(--bg-canvas)]/92 text-[var(--text-main)] p-3 select-none">
      <div className="flex-1 flex flex-col rounded-[20px] apple-glass border border-[var(--border-soft)] shadow-[var(--shadow-float)] overflow-hidden">
        {/* Top Spotlight Input Row */}
        <div className="px-4 pt-3.5 pb-2.5 border-b border-[var(--border-soft)] space-y-2">
          <div className="flex items-start gap-2.5">
            <span className="w-7 h-7 mt-0.5 rounded-[9px] bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center shrink-0">
              <HeronMark className="w-4 h-4" crownColor="var(--heron-crown)" />
            </span>
            <textarea
              ref={inputRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  !isComposingRef.current &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="快速提问或派发任务…（Enter 发送，Esc 隐藏）"
              aria-label="快捷输入框"
              className="flex-1 bg-transparent resize-none outline-none focus-visible:outline-none text-[14.5px] leading-relaxed text-[var(--text-main)] placeholder:text-[var(--text-muted)] max-h-24 muse-scroll select-text"
            />
            {isGenerating ? (
              <button
                type="button"
                onClick={handleStop}
                aria-label="停止生成"
                className="w-8 h-8 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center shrink-0 cursor-pointer apple-press"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!input.trim() && pendingImages.length === 0}
                onClick={() => void handleSend()}
                aria-label="发送"
                className="w-8 h-8 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-35 flex items-center justify-center shrink-0 cursor-pointer apple-press"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {pendingImages.length > 0 && (
            <div className="flex items-center gap-2 pl-9">
              {pendingImages.map((img, idx) => (
                <div
                  key={`${img.url}_${idx}`}
                  className="relative w-12 h-12 rounded-lg overflow-hidden border border-[var(--border-soft)] bg-[var(--bg-subtle)]"
                >
                  <img src={img.url} alt={img.name} className="w-full h-full object-cover" />
                  <button
                    type="button"
                    onClick={() => setPendingImages((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label="移除截图"
                    className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Quick Action Strip */}
          <div className="flex items-center justify-between gap-2 pl-9 pt-0.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handlePasteClipboard()}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-main)] cursor-pointer apple-press"
              >
                <ClipboardPaste className="w-3 h-3" /> 粘贴剪贴板
              </button>
              <button
                type="button"
                disabled={capturing}
                onClick={() => void handleCaptureScreen()}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-main)] disabled:opacity-45 cursor-pointer apple-press"
              >
                <Camera className="w-3 h-3" /> {capturing ? '截屏中…' : '截屏诊断'}
              </button>
            </div>
            <button
              type="button"
              onClick={openMain}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer apple-press"
            >
              <ExternalLink className="w-3 h-3" /> 在主窗口打开
            </button>
          </div>
        </div>

        {/* Inline Reply / Error Area */}
        <div className="flex-1 overflow-y-auto px-4 py-3 muse-scroll select-text">
          {error && (
            <div className="mb-2.5 px-3 py-2 rounded-xl bg-[var(--danger-soft)] text-[var(--danger-text)] text-xs flex items-center justify-between gap-2">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError('')}
                aria-label="关闭错误提示"
                className="cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {displayBody ? (
            <div className="space-y-2">
              <div className="prose max-w-none text-[13.5px] leading-relaxed break-words">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{displayBody}</ReactMarkdown>
              </div>
              {!isGenerating && (
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(displayBody).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      });
                    }}
                    className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3 h-3 text-[var(--sage-text)]" /> 已复制
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" /> 复制
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          ) : isGenerating ? (
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-2">
              <span className="inline-flex gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce" />
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce [animation-delay:120ms]" />
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce [animation-delay:240ms]" />
              </span>
              <span>思考中…</span>
            </div>
          ) : (
            <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
              TimeHeron 快捷浮窗
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
