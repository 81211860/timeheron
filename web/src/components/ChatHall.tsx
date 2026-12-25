import { useEffect, useRef, useState } from 'react';
import {
  Send,
  Square,
  Paperclip,
  Sparkles,
  RefreshCw,
  Check,
  X,
  Copy,
  Shield,
  Zap,
  Layers,
  Activity,
  Brain,
  ChevronRight,
  ChevronDown,
  QrCode,
  Mic,
  MicOff,
  ImagePlus,
  Globe,
} from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { IdeaCard, ImageAttachment, PermissionMode, SessionTurn, TaskRecord, ThinkingLevel } from '../types';
import { HeronMark } from './HeronMark';

const THINKING_OPTIONS: Array<{ id: ThinkingLevel; short: string; label: string }> = [
  { id: 'auto', short: '思考·自动', label: '自动' },
  { id: 'off', short: '关闭思考', label: '关闭' },
  { id: 'low', short: '低思考', label: '低' },
  { id: 'medium', short: '中思考', label: '中' },
  { id: 'high', short: '高思考', label: '高' },
];

const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--accent-text)] underline decoration-[var(--accent-text)]/40 underline-offset-2 hover:decoration-[var(--accent-text)]"
    />
  ),
};

function getTimeGreeting(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了，有事随时叫我';
  if (h < 11) return '早安，今天先从哪件聊起？';
  if (h < 14) return '中午好，有什么需要搭把手？';
  if (h < 18) return '下午好，想先办点什么？';
  return '晚上好，今天过得怎么样？';
}

export function ChatHall({
  turns,
  streamingText,
  streamingReasoning,
  livePills,
  isGenerating,
  ideas,
  drawerOpen,
  runningTasks,
  pendingApprovalCount,
  totalTaskCount,
  permissionMode,
  thinkingLevel,
  onChangeThinkingLevel,
  onTogglePermissionMode,
  onToggleDrawer,
  onOpenMemory,
  needsApiKey,
  onOpenSettings,
  wechatConnected,
  onOpenWechatQr,
  onOpenBrowser,
  onSendMessage,
  onStop,
  onAcceptIdea,
  onDismissIdea,
  onPatrolNow,
}: {
  turns: SessionTurn[];
  streamingText: string;
  streamingReasoning: string;
  livePills: string[];
  isGenerating: boolean;
  ideas: IdeaCard[];
  drawerOpen: boolean;
  runningTasks: TaskRecord[];
  pendingApprovalCount: number;
  totalTaskCount: number;
  permissionMode: PermissionMode;
  thinkingLevel: ThinkingLevel;
  onChangeThinkingLevel: (level: ThinkingLevel) => void;
  onTogglePermissionMode: () => void;
  onToggleDrawer: () => void;
  onOpenMemory: () => void;
  needsApiKey?: boolean;
  onOpenSettings?: () => void;
  wechatConnected?: boolean;
  onOpenWechatQr?: () => void;
  onOpenBrowser?: () => void;
  onSendMessage: (msg: string, images?: ImageAttachment[]) => Promise<void>;
  onStop: () => void;
  onAcceptIdea: (id: string) => void;
  onDismissIdea: (id: string) => void;
  onPatrolNow: () => Promise<void>;
}) {
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [patrolling, setPatrolling] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<Record<string, boolean>>({});
  const [liveReasoningOpen, setLiveReasoningOpen] = useState(false);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const ideasPopoverRef = useRef<HTMLDivElement | null>(null);
  const thinkingPopoverRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<any>(null);
  const voiceBaseInputRef = useRef('');

  const speechSupported =
    typeof window !== 'undefined' &&
    Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: streamingText ? 'auto' : 'smooth' });
  }, [turns.length, streamingText, isGenerating]);

  // Auto-grow composer textarea smoothly up to 5 lines
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  }, [input]);

  // Close popovers on outside click and lightbox/popovers on Escape
  useEffect(() => {
    if (!ideasOpen && !thinkingMenuOpen && !lightboxUrl) return;
    const onDocClick = (e: MouseEvent) => {
      if (ideasOpen && ideasPopoverRef.current && !ideasPopoverRef.current.contains(e.target as Node)) {
        setIdeasOpen(false);
      }
      if (thinkingMenuOpen && thinkingPopoverRef.current && !thinkingPopoverRef.current.contains(e.target as Node)) {
        setThinkingMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxUrl) setLightboxUrl(null);
        else if (ideasOpen) setIdeasOpen(false);
        else if (thinkingMenuOpen) setThinkingMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ideasOpen, thinkingMenuOpen, lightboxUrl]);

  const currentThinkingMeta = THINKING_OPTIONS.find((o) => o.id === thinkingLevel) || THINKING_OPTIONS[0];

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if ((!text && pendingImages.length === 0) || isGenerating) return;
    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsListening(false);
    }
    const imgsToSend = [...pendingImages];
    setInput('');
    setPendingImages([]);
    await onSendMessage(text, imgsToSend.length > 0 ? imgsToSend : undefined);
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
  };

  const handleFilesUpload = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    try {
      for (const file of list) {
        const fd = new FormData();
        fd.append('file', file);
        const resp = await fetch('/api/upload', { method: 'POST', body: fd });
        const data = await resp.json();
        if (data.ok) {
          if (data.isImage) {
            setPendingImages((prev) =>
              [
                ...prev,
                {
                  name: data.name,
                  mimeType: data.mimeType || file.type || 'image/png',
                  url: data.url,
                  filePath: data.path,
                  size: data.size,
                },
              ].slice(0, 4)
            );
          } else {
            setInput((prev) =>
              `${prev ? prev + '\n' : ''}我刚上传了文件「${data.name}」（路径：${data.path}），帮我看看并按需处理。`
            );
          }
        }
      }
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) {
          const ext = it.type.split('/')[1] || 'png';
          const named = f.name && f.name !== 'image.png' ? f : new File([f], `截图_${Date.now()}.${ext}`, { type: it.type });
          imageFiles.push(named);
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleFilesUpload(imageFiles);
    }
  };

  const handleToggleVoice = () => {
    if (!speechSupported) return;
    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsListening(false);
      return;
    }
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) return;
    const rec = new SpeechRec();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    voiceBaseInputRef.current = input.trim() ? `${input.trim()} ` : '';
    rec.onresult = (ev: any) => {
      let transcript = '';
      for (let i = 0; i < ev.results.length; i++) {
        transcript += ev.results[i][0]?.transcript || '';
      }
      setInput(`${voiceBaseInputRef.current}${transcript}`);
    };
    rec.onerror = () => {
      setIsListening(false);
    };
    rec.onend = () => {
      setIsListening(false);
    };
    recognitionRef.current = rec;
    setIsListening(true);
    try {
      rec.start();
    } catch {
      setIsListening(false);
    }
  };

  const handlePatrol = async () => {
    setPatrolling(true);
    try {
      await onPatrolNow();
    } finally {
      setPatrolling(false);
    }
  };

  const activeRunning = runningTasks[0];

  return (
    <div className="flex-1 flex flex-col h-full min-w-0 bg-[var(--bg-canvas)] relative">
      {/* Translucent Liquid Glass Top Toolbar (Functional Chrome Layer) */}
      <header className="h-[52px] px-5 sm:px-6 flex items-center justify-between gap-3 shrink-0 z-10 apple-glass border-b border-[var(--border-soft)]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-editorial text-[15px] font-semibold text-[var(--text-main)] truncate">
            对话
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              aria-label="打开内置浏览器"
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer apple-press"
              title="浏览器"
            >
              <Globe className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">浏览器</span>
            </button>
          )}

          {onOpenWechatQr && (
            <button
              type="button"
              onClick={onOpenWechatQr}
              aria-label={wechatConnected ? '微信已连接' : '连接微信'}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer apple-press ${
                wechatConnected
                  ? 'bg-[var(--sage-soft)] text-[var(--sage-text)] hover:opacity-90'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
              }`}
              title={wechatConnected ? '微信已连接' : '连接微信'}
            >
              {wechatConnected ? (
                <>
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--sage-text)]" />
                  <span>微信已连</span>
                </>
              ) : (
                <>
                  <QrCode className="w-3.5 h-3.5" />
                  <span>微信</span>
                </>
              )}
            </button>
          )}

          <div className="relative" ref={ideasPopoverRef}>
            <button
              type="button"
              onClick={() => setIdeasOpen((v) => !v)}
              aria-expanded={ideasOpen}
              aria-label="灵感提议"
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                ideasOpen
                  ? 'bg-[var(--bg-subtle)] text-[var(--text-main)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
              }`}
              title="灵感"
            >
              <Sparkles className={`w-3.5 h-3.5 ${ideas.length > 0 ? 'text-[var(--accent-text)]' : ''}`} />
              <span>灵感</span>
              {ideas.length > 0 && (
                <span className="min-w-4 h-4 px-1 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] text-[11px] font-semibold inline-flex items-center justify-center tabular-nums">
                  {ideas.length}
                </span>
              )}
            </button>

            {ideasOpen && (
              <div className="absolute right-0 mt-2 w-80 max-w-[85vw] rounded-[18px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-3.5 space-y-3 z-40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--text-main)]">灵感提议</span>
                  <button
                    type="button"
                    onClick={() => void handlePatrol()}
                    disabled={patrolling}
                    className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${patrolling ? 'animate-spin' : ''}`} />
                    {patrolling ? '刷新中…' : '刷新'}
                  </button>
                </div>

                {ideas.length === 0 ? (
                  <div className="text-xs text-[var(--text-muted)] py-5 text-center">暂无提议</div>
                ) : (
                  <div className="space-y-2 max-h-72 overflow-y-auto muse-scroll">
                    {ideas.map((idea) => (
                      <div
                        key={idea.id}
                        className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] space-y-2"
                      >
                        <div>
                          <div className="text-xs font-medium text-[var(--text-main)]">{idea.title}</div>
                          <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
                            {idea.description}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onAcceptIdea(idea.id);
                              setIdeasOpen(false);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent)] text-white text-[11.5px] font-medium hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                          >
                            <Check className="w-3 h-3" /> 去办
                          </button>
                          <button
                            type="button"
                            onClick={() => onDismissIdea(idea.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11.5px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] cursor-pointer"
                          >
                            <X className="w-3 h-3" /> 忽略
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Dynamic Task Activity Capsule */}
          <button
            type="button"
            onClick={onToggleDrawer}
            aria-expanded={drawerOpen}
            aria-label={drawerOpen ? '收起后台任务抽屉' : '展开后台任务与审批'}
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer apple-press ${
              pendingApprovalCount > 0
                ? 'bg-[var(--amber-bg)] border border-[var(--amber-border)] text-[var(--amber-text)]'
                : activeRunning
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-ring)]/25'
                  : drawerOpen
                    ? 'bg-[var(--bg-subtle)] text-[var(--text-main)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
            }`}
            title={drawerOpen ? '收起后台任务抽屉' : '展开后台任务与审批'}
          >
            {pendingApprovalCount > 0 ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[var(--amber-text)] animate-pulse" />
                <span className="tabular-nums">待你确认 ({pendingApprovalCount})</span>
              </>
            ) : activeRunning ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[var(--accent-ring)] animate-pulse" />
                <span className="max-w-[120px] truncate">{activeRunning.title}</span>
              </>
            ) : (
              <>
                <Activity className="w-3.5 h-3.5" />
                <span className="tabular-nums">后台{totalTaskCount > 0 ? ` (${totalTaskCount})` : ''}</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Immersive Centered Conversation Canvas */}
      <div className="flex-1 overflow-y-auto px-5 sm:px-8 pt-4 pb-44 muse-scroll">
        <div className="max-w-[740px] mx-auto space-y-7">
          {needsApiKey && (
            <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] px-4 py-3 flex items-center justify-between gap-3 shadow-[var(--shadow-card)]">
              <span className="text-[13px] text-[var(--text-secondary)]">尚未配置模型 API Key</span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer shrink-0 apple-press"
                >
                  去设置
                </button>
              )}
            </div>
          )}

          {turns.length === 0 && !isGenerating && (
            <div className="pt-20 sm:pt-28 space-y-8">
              <div className="text-center space-y-3.5">
                <div className="w-12 h-12 rounded-[14px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] text-[var(--text-main)] flex items-center justify-center mx-auto">
                  <HeronMark className="w-7 h-7" crownColor="var(--heron-crown)" />
                </div>
                <h2 className="font-editorial text-2xl sm:text-[26px] font-semibold text-[var(--text-main)]">
                  {getTimeGreeting()}
                </h2>
              </div>

              <div className="flex flex-wrap justify-center gap-2 max-w-[600px] mx-auto">
                {[
                  { label: '记住我的饮食和预算习惯', text: '帮我记住：我不吃香菜，近期差旅预算上限 6000 元' },
                  { label: '整理桌面文件', text: '看看我桌面有哪些文件，帮我理一下值得归档的' },
                  { label: '深度调研写份报告', text: '调研目前主流开源本地 AI Agent 方案，整理成 Markdown 报告' },
                  { label: '定个每天 8:30 简报', text: '每天早上 8:30 总结 3 条值得看的 AI 动态发给我' },
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => setInput(item.text)}
                    className="px-3.5 py-2 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]/60 text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-main)] transition-colors cursor-pointer shadow-[var(--shadow-card)] apple-press"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {turns.map((turn) => {
            const isUser = turn.role === 'user';
            const timeLabel = new Date(turn.timestamp).toLocaleTimeString('zh-CN', {
              hour: '2-digit',
              minute: '2-digit',
            });

            if (isUser) {
              return (
                <div key={turn.turnId} className="group flex flex-col items-end gap-1.5">
                  {turn.images && turn.images.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-2 max-w-[78%]">
                      {turn.images.map((img, idx) => (
                        <button
                          key={`${img.url}_${idx}`}
                          type="button"
                          onClick={() => setLightboxUrl(img.url)}
                          className="group/img relative rounded-xl overflow-hidden border border-[var(--border-soft)] bg-[var(--bg-surface)] shadow-2xs hover:opacity-95 transition-opacity cursor-pointer"
                          title={`点击查看大图：${img.name}`}
                          aria-label={`查看大图：${img.name}`}
                        >
                          <img
                            src={img.url}
                            alt={img.name}
                            className="max-h-48 max-w-[220px] object-cover block"
                          />
                        </button>
                      ))}
                    </div>
                  )}
                  {turn.content && (
                    <div className="max-w-[78%] rounded-[18px] px-4 py-2.5 bg-[var(--bg-subtle)] text-[var(--text-main)] text-[14.5px] leading-relaxed whitespace-pre-wrap break-words">
                      {turn.content}
                    </div>
                  )}
                  <div className="text-[11.5px] text-[var(--text-muted)] pr-1 tabular-nums opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                    {timeLabel}
                  </div>
                </div>
              );
            }

            return (
              <div key={turn.turnId} className="group flex flex-col items-start min-w-0">
                <div className="w-full min-w-0">
                  {turn.statusPills && turn.statusPills.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 mb-2 text-[12px] text-[var(--text-muted)]">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)]" />
                      <span>{turn.statusPills.join(' · ')}</span>
                    </div>
                  )}

                  {turn.reasoning && turn.reasoning.trim().length > 0 && (
                    <div className="mb-2.5">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedReasoningIds((prev) => ({ ...prev, [turn.turnId]: !prev[turn.turnId] }))
                        }
                        aria-expanded={Boolean(expandedReasoningIds[turn.turnId])}
                        className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors cursor-pointer"
                      >
                        {expandedReasoningIds[turn.turnId] ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        <Brain className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                        <span className="tabular-nums">思考过程（{turn.reasoning.trim().length} 字）</span>
                      </button>
                      {expandedReasoningIds[turn.turnId] && (
                        <div className="mt-1.5 pl-3.5 pr-3 py-2.5 border-l-2 border-[var(--accent-ring)]/40 bg-[var(--bg-surface)] rounded-r-xl text-[12.5px] text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed max-h-64 overflow-y-auto muse-scroll">
                          {turn.reasoning.trim()}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="prose max-w-none break-words">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                      {turn.content}
                    </ReactMarkdown>
                  </div>

                  {/* Subtle Footer Row: Memory Recall + Accessible Hover/Focus/Touch Time & Copy */}
                  <div className="flex flex-wrap items-center justify-between gap-2 mt-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {turn.recalledMemories && turn.recalledMemories.length > 0 && (
                        <button
                          type="button"
                          onClick={onOpenMemory}
                          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[var(--bg-subtle)] hover:bg-[var(--accent-soft)] text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition-colors cursor-pointer"
                          title="查看个人记忆档案"
                        >
                          <Layers className="w-3 h-3 text-[var(--accent-text)]" />
                          <span>联想到：{turn.recalledMemories.join(' · ')}</span>
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-3 text-[11.5px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                      <span className="tabular-nums">{timeLabel}</span>
                      <button
                        type="button"
                        onClick={() => handleCopy(turn.turnId, turn.content)}
                        aria-label="复制回复内容"
                        className="inline-flex items-center gap-1 hover:text-[var(--text-main)] cursor-pointer"
                      >
                        {copiedId === turn.turnId ? (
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
                  </div>
                </div>
              </div>
            );
          })}

          {isGenerating && (
            <div className="flex flex-col items-start min-w-0">
              <div className="w-full min-w-0 space-y-2">
                {livePills.length > 0 && (
                  <div className="inline-flex items-center gap-1.5 text-xs text-[var(--accent-text)] font-medium">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-pulse" />
                    <span>{livePills[livePills.length - 1]}…</span>
                  </div>
                )}
                {streamingReasoning && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setLiveReasoningOpen((v) => !v)}
                      aria-expanded={liveReasoningOpen}
                      className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      {liveReasoningOpen ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                      <Brain className="w-3.5 h-3.5 text-[var(--accent-text)] animate-pulse" />
                      <span className="tabular-nums">正在思考（{streamingReasoning.length} 字 · {liveReasoningOpen ? '收起' : '查看'}）</span>
                    </button>
                    {liveReasoningOpen && (
                      <div className="mt-1.5 pl-3.5 pr-3 py-2.5 border-l-2 border-[var(--accent-ring)]/40 bg-[var(--bg-surface)] rounded-r-xl text-[12.5px] text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed max-h-52 overflow-y-auto muse-scroll">
                        {streamingReasoning}
                      </div>
                    )}
                  </div>
                )}
                {streamingText ? (
                  <div className="prose max-w-none break-words">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                      {streamingText}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)] py-0.5">
                    <span className="inline-flex gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce" />
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce [animation-delay:120ms]" />
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-ring)] animate-bounce [animation-delay:240ms]" />
                    </span>
                    <span className="text-xs">{livePills.length > 0 ? '整理结果中…' : '思考中…'}</span>
                  </div>
                )}
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Floating Liquid Glass Composer Capsule (Concentric outer 20px / inner 10px) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-4 sm:px-8 pb-5 pt-10 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/90 to-transparent">
        <form
          onSubmit={handleSubmit}
          onDragOver={(e) => {
            e.preventDefault();
            if (!isDragging) setIsDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer?.files?.length) {
              void handleFilesUpload(e.dataTransfer.files);
            }
          }}
          className={`pointer-events-auto max-w-[740px] mx-auto rounded-[20px] apple-glass border transition-all px-4 pt-3 pb-2.5 space-y-2 shadow-[var(--shadow-float)] ${
            isDragging
              ? 'border-[var(--accent-ring)] ring-2 ring-[var(--accent-soft)]'
              : 'border-[var(--border-soft)] focus-within:border-[var(--accent-ring)]/60'
          }`}
        >
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void handleFilesUpload(e.target.files);
              }
              e.target.value = '';
            }}
          />

          {pendingImages.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pb-1">
              {pendingImages.map((img, idx) => (
                <div
                  key={`${img.url}_${idx}`}
                  className="relative group w-16 h-16 rounded-xl overflow-hidden border border-[var(--border-soft)] bg-[var(--bg-subtle)] shrink-0"
                >
                  <img
                    src={img.url}
                    alt={img.name}
                    onClick={() => setLightboxUrl(img.url)}
                    className="w-full h-full object-cover cursor-pointer"
                  />
                  <button
                    type="button"
                    onClick={() => setPendingImages((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label="移除图片"
                    className="absolute top-1 right-1 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center opacity-90 hover:opacity-100 cursor-pointer"
                    title="移除图片"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
              {pendingImages.length < 4 && (
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  aria-label="继续添加图片"
                  className="w-16 h-16 rounded-xl border border-dashed border-[var(--border-strong)] hover:border-[var(--accent-ring)] text-[var(--text-muted)] hover:text-[var(--accent-text)] flex flex-col items-center justify-center gap-0.5 text-[10.5px] transition-colors cursor-pointer"
                  title="继续添加图片（最多 4 张）"
                >
                  <ImagePlus className="w-4 h-4" />
                  <span>加图</span>
                </button>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            rows={1}
            placeholder={isDragging ? '松开上传…' : '发消息…'}
            aria-label="消息输入框"
            className="w-full bg-transparent resize-none outline-none focus-visible:outline-none text-[14.5px] text-[var(--text-main)] placeholder:text-[var(--text-muted)] leading-relaxed max-h-36 muse-scroll"
          />

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                aria-label="上传文件或图片"
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer apple-press"
                title="上传文件"
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{uploading ? '上传中…' : '附件'}</span>
              </button>

              {speechSupported && (
                <button
                  type="button"
                  onClick={handleToggleVoice}
                  aria-label={isListening ? '停止语音输入' : '开始语音输入'}
                  className={`inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] text-xs font-medium transition-colors cursor-pointer apple-press ${
                    isListening
                      ? 'bg-[var(--danger-soft)] text-[var(--danger-text)] animate-pulse'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                  title={isListening ? '停止语音' : '语音输入'}
                >
                  {isListening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                  <span className="hidden sm:inline">{isListening ? '录音中' : '语音'}</span>
                </button>
              )}

              {/* Inline 1-Click Permission Mode Pill */}
              <button
                type="button"
                onClick={onTogglePermissionMode}
                title={permissionMode === 'autonomous' ? '切换为标准护栏' : '切换为完全自主'}
                className={`inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                  permissionMode === 'autonomous'
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] hover:opacity-90'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                }`}
              >
                {permissionMode === 'autonomous' ? (
                  <>
                    <Zap className="w-3.5 h-3.5" /> 完全自主
                  </>
                ) : (
                  <>
                    <Shield className="w-3.5 h-3.5 text-[var(--sage-text)]" />
                    {permissionMode === 'strict' ? '保守确认' : '标准护栏'}
                  </>
                )}
              </button>

              {/* Inline Thinking Level Popover Pill */}
              <div className="relative" ref={thinkingPopoverRef}>
                <button
                  type="button"
                  onClick={() => setThinkingMenuOpen((v) => !v)}
                  aria-expanded={thinkingMenuOpen}
                  title="思考强度"
                  className={`inline-flex items-center gap-1 h-8 px-2.5 rounded-[10px] text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                    thinkingLevel === 'high' || thinkingLevel === 'medium'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] hover:opacity-90'
                      : thinkingLevel === 'off'
                        ? 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Brain className="w-3.5 h-3.5" />
                  <span>{currentThinkingMeta.short}</span>
                </button>

                {thinkingMenuOpen && (
                  <div className="absolute left-0 bottom-10 w-36 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-1 z-40 space-y-0.5">
                    {THINKING_OPTIONS.map((opt) => {
                      const active = thinkingLevel === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            onChangeThinkingLevel(opt.id);
                            setThinkingMenuOpen(false);
                          }}
                          className={`w-full text-left px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer flex items-center justify-between gap-2 text-xs ${
                            active
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                              : 'hover:bg-[var(--bg-subtle)] text-[var(--text-main)]'
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && <Check className="w-3.5 h-3.5 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {isGenerating ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="停止生成"
                className="w-8 h-8 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center hover:opacity-90 cursor-pointer apple-press"
                title="停止生成"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim() && pendingImages.length === 0}
                aria-label="发送消息"
                className="w-8 h-8 rounded-[10px] bg-[var(--accent)] text-white flex items-center justify-center hover:bg-[var(--accent-hover)] disabled:opacity-35 cursor-pointer apple-press"
                title="发送 (Enter)"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Image Lightbox Modal */}
      {lightboxUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-6 cursor-zoom-out"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            aria-label="关闭图片预览"
            className="absolute top-5 right-5 w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
            title="关闭预览 (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="预览大图"
            onClick={(e) => e.stopPropagation()}
            className="max-w-[90vw] max-h-[86vh] rounded-2xl shadow-2xl object-contain cursor-default"
          />
        </div>
      )}
    </div>
  );
}
