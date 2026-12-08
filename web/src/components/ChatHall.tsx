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

const THINKING_OPTIONS: Array<{ id: ThinkingLevel; short: string; label: string; desc: string }> = [
  { id: 'auto', short: '思考·默认', label: '自动默认', desc: '跟随模型自身默认策略' },
  { id: 'off', short: '关闭思考', label: '关闭思考', desc: '快速直答省费，适合日常闲聊' },
  { id: 'low', short: '轻度思考', label: '轻度思考 (Low)', desc: '轻量推理，兼顾响应速度' },
  { id: 'medium', short: '标准思考', label: '标准深度 (Medium)', desc: '平衡质量与推理成本' },
  { id: 'high', short: '深度思考', label: '极致深度 (High)', desc: '复杂推演、编程与深度分析' },
];

const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--accent)] underline decoration-[var(--accent)]/40 underline-offset-2 hover:decoration-[var(--accent)]"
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

  // Close popovers on outside click
  useEffect(() => {
    if (!ideasOpen && !thinkingMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (ideasOpen && ideasPopoverRef.current && !ideasPopoverRef.current.contains(e.target as Node)) {
        setIdeasOpen(false);
      }
      if (thinkingMenuOpen && thinkingPopoverRef.current && !thinkingPopoverRef.current.contains(e.target as Node)) {
        setThinkingMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [ideasOpen, thinkingMenuOpen]);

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
      {/* Minimal Airy Top Bar (zero clutter, zero vertical button wrapping) */}
      <header className="h-14 px-6 flex items-center justify-between gap-3 shrink-0 z-10 bg-[var(--bg-canvas)]/90 backdrop-blur-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="font-editorial text-lg font-bold tracking-tight text-[var(--text-main)]">
            TimeHeron
          </span>
          <span className="hidden sm:inline-block text-xs text-[var(--text-muted)] truncate">
            时间鹤 · 私人助理
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Built-in Persistent Browser Control Pill */}
          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer"
              title="打开内置持久化浏览器控制中心（支持可见窗口登录、实时画面预览、多步操作）"
            >
              <Globe className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">浏览器</span>
            </button>
          )}

          {/* Prominent 1-Click WeChat ClawBot QR Connect Pill */}
          {onOpenWechatQr && (
            <button
              type="button"
              onClick={onOpenWechatQr}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                wechatConnected
                  ? 'bg-[var(--sage-soft)] text-[var(--sage)] border border-[var(--sage)]/25 hover:opacity-90'
                  : 'bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent)]/25 hover:bg-[var(--accent)] hover:text-white'
              }`}
              title={wechatConnected ? '个人微信已连接，点击查看状态或管理远程通道' : '一扫即连个人微信，手机随时远程派活'}
            >
              {wechatConnected ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-[var(--sage)] animate-pulse" />
                  <span>微信已连</span>
                </>
              ) : (
                <>
                  <QrCode className="w-3.5 h-3.5" />
                  <span>扫码连微信</span>
                </>
              )}
            </button>
          )}

          {/* Quiet Ideas Sparkle Popover (replaces bulky banner!) */}
          <div className="relative" ref={ideasPopoverRef}>
            <button
              type="button"
              onClick={() => setIdeasOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                ideasOpen || ideas.length > 0
                  ? 'bg-[var(--bg-surface)] text-[var(--text-main)] border border-[var(--border-soft)] shadow-2xs hover:border-[var(--accent)]/40'
                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
              }`}
              title="查看贴心提议与主动巡检"
            >
              <Sparkles className={`w-3.5 h-3.5 ${ideas.length > 0 ? 'text-[var(--accent)]' : ''}`} />
              <span>灵感</span>
              {ideas.length > 0 && (
                <span className="min-w-4 h-4 px-1 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] text-[10px] font-semibold inline-flex items-center justify-center">
                  {ideas.length}
                </span>
              )}
            </button>

            {ideasOpen && (
              <div className="absolute right-0 mt-2 w-80 max-w-[85vw] rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-3.5 space-y-3 z-40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" /> 贴心提议
                  </span>
                  <button
                    type="button"
                    onClick={() => void handlePatrol()}
                    disabled={patrolling}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${patrolling ? 'animate-spin' : ''}`} />
                    {patrolling ? '巡检中…' : '刷新巡检'}
                  </button>
                </div>

                {ideas.length === 0 ? (
                  <div className="text-xs text-[var(--text-muted)] py-4 text-center">
                    暂时没有新的主动提议，点右上角可手动巡检。
                  </div>
                ) : (
                  <div className="space-y-2 max-h-72 overflow-y-auto muse-scroll">
                    {ideas.map((idea) => (
                      <div
                        key={idea.id}
                        className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] space-y-2"
                      >
                        <div>
                          <div className="text-xs font-medium text-[var(--text-main)]">{idea.title}</div>
                          <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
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
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent)] text-white text-[11px] font-medium hover:bg-[var(--accent-hover)] cursor-pointer"
                          >
                            <Check className="w-3 h-3" /> 去办
                          </button>
                          <button
                            type="button"
                            onClick={() => onDismissIdea(idea.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] cursor-pointer"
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

          {/* Dynamic Task Activity Capsule (quiet when idle, glows smoothly when active!) */}
          <button
            type="button"
            onClick={onToggleDrawer}
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
              pendingApprovalCount > 0
                ? 'bg-[var(--amber-bg)] border border-[var(--amber-border)] text-amber-700 dark:text-amber-300'
                : activeRunning
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent)]/25'
                  : drawerOpen
                    ? 'bg-[var(--bg-subtle)] text-[var(--text-main)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
            }`}
            title={drawerOpen ? '收起后台任务抽屉' : '展开后台任务与审批'}
          >
            {pendingApprovalCount > 0 ? (
              <>
                <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                <span>待你确认 ({pendingApprovalCount})</span>
              </>
            ) : activeRunning ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[var(--accent)] animate-pulse" />
                <span className="max-w-[120px] truncate">{activeRunning.title}</span>
              </>
            ) : (
              <>
                <Activity className="w-3.5 h-3.5" />
                <span>后台{totalTaskCount > 0 ? ` (${totalTaskCount})` : ''}</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Immersive Centered Conversation Canvas */}
      <div className="flex-1 overflow-y-auto px-5 sm:px-8 pt-4 pb-44 muse-scroll">
        <div className="max-w-[740px] mx-auto space-y-7">
          {needsApiKey && (
            <div className="rounded-2xl bg-[var(--accent-soft)] border border-[var(--accent)]/25 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[var(--text-main)] leading-relaxed">
                <span className="font-semibold text-[var(--accent)]">首次启动提示：</span>
                还没有配置可用的模型渠道。只需在「设置」里填入任意 API Key（支持 DeepSeek / OpenAI / Claude / Gemini / NewAPI / Ollama）即可开始对话。
              </div>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="px-3 py-1.5 rounded-xl bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer shrink-0"
                >
                  去配置模型
                </button>
              )}
            </div>
          )}

          {turns.length === 0 && !isGenerating && (
            <div className="pt-14 sm:pt-20 space-y-8">
              <div className="text-center space-y-2.5">
                <div className="w-12 h-12 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] text-[var(--text-main)] flex items-center justify-center mx-auto">
                  <HeronMark className="w-7 h-7" />
                </div>
                <h2 className="font-editorial text-2xl sm:text-3xl font-semibold text-[var(--text-main)]">
                  {getTimeGreeting()}
                </h2>
                <p className="text-xs sm:text-sm text-[var(--text-muted)] max-w-md mx-auto">
                  日常琐事随口交代，重要细节自然记住；复杂调研或大文件交给我去后台安静办妥。
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {[
                  {
                    tag: '日常记忆',
                    text: '帮我记住：我不吃香菜，表弟叫小宇在杭州，近期差旅预算上限 6000 元',
                  },
                  {
                    tag: '深度调研',
                    text: '深度调研 2026 年本地开源 AI Agent 框架最有代表性的两个方案，整理成 Markdown 报告',
                  },
                  {
                    tag: '快速速查',
                    text: '最近 Qwen 或 DeepSeek 有什么有意思的新论文？挑两篇大白话聊聊',
                  },
                  {
                    tag: '本机整理',
                    text: '看一眼我电脑桌面上有哪些文件，顺便帮我理一下值得归档的资料',
                  },
                ].map((item) => (
                  <button
                    key={item.text}
                    type="button"
                    onClick={() => setInput(item.text)}
                    className="group text-left p-4 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)]/45 shadow-[var(--shadow-card)] transition-all cursor-pointer space-y-1.5"
                  >
                    <div className="text-[11px] font-medium text-[var(--accent)]">{item.tag}</div>
                    <div className="text-xs text-[var(--text-secondary)] group-hover:text-[var(--text-main)] leading-relaxed">
                      {item.text}
                    </div>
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
                    <div className="max-w-[78%] rounded-2xl px-4 py-2.5 bg-[var(--bg-subtle)] text-[var(--text-main)] text-[14.5px] leading-relaxed whitespace-pre-wrap break-words">
                      {turn.content}
                    </div>
                  )}
                  <div className="text-[11px] text-[var(--text-muted)] pr-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    {timeLabel}
                  </div>
                </div>
              );
            }

            return (
              <div key={turn.turnId} className="group flex items-start gap-3.5">
                <div
                  className="w-7 h-7 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-main)] flex items-center justify-center shrink-0 mt-0.5 select-none shadow-2xs"
                  title="TimeHeron · 时间鹤"
                >
                  <HeronMark className="w-4 h-4" />
                </div>
                <div className="flex-1 min-w-0">
                  {turn.statusPills && turn.statusPills.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 mb-1.5 text-[11px] text-[var(--text-muted)]">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--accent)]/60" />
                      <span>{turn.statusPills.join(' · ')}</span>
                    </div>
                  )}

                  {turn.reasoning && turn.reasoning.trim().length > 0 && (
                    <div className="mb-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedReasoningIds((prev) => ({ ...prev, [turn.turnId]: !prev[turn.turnId] }))
                        }
                        className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors cursor-pointer"
                      >
                        {expandedReasoningIds[turn.turnId] ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        <Brain className="w-3 h-3 text-[var(--accent)]/80" />
                        <span>思考过程（{turn.reasoning.trim().length} 字）</span>
                      </button>
                      {expandedReasoningIds[turn.turnId] && (
                        <div className="mt-1.5 pl-3 pr-2 py-2 border-l-2 border-[var(--accent)]/35 bg-[var(--bg-surface)]/70 rounded-r-xl text-xs text-[var(--text-muted)] whitespace-pre-wrap leading-relaxed max-h-64 overflow-y-auto muse-scroll">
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

                  {/* Subtle Footer Row: Real Memory Whisper + Hover Time/Copy */}
                  <div className="flex flex-wrap items-center justify-between gap-2 mt-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {turn.recalledMemories && turn.recalledMemories.length > 0 && (
                        <button
                          type="button"
                          onClick={onOpenMemory}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--bg-subtle)]/75 hover:bg-[var(--accent-soft)] text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] transition-colors cursor-pointer"
                          title="点击查看个人记忆档案"
                        >
                          <Layers className="w-3 h-3 text-[var(--accent)]/80" />
                          <span>联想到：{turn.recalledMemories.join(' · ')}</span>
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-3 text-[11px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 transition-opacity">
                      <span>{timeLabel}</span>
                      <button
                        type="button"
                        onClick={() => handleCopy(turn.turnId, turn.content)}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-main)] cursor-pointer"
                      >
                        {copiedId === turn.turnId ? (
                          <>
                            <Check className="w-3 h-3 text-[var(--sage)]" /> 已复制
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
            <div className="flex items-start gap-3.5">
              <div className="w-7 h-7 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-main)] flex items-center justify-center shrink-0 mt-0.5 shadow-2xs">
                <HeronMark className="w-4 h-4" />
              </div>
              <div className="flex-1 min-w-0 space-y-2">
                {livePills.length > 0 && (
                  <div className="inline-flex items-center gap-1.5 text-xs text-[var(--accent)]">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse" />
                    <span>{livePills[livePills.length - 1]}…</span>
                  </div>
                )}
                {streamingReasoning && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setLiveReasoningOpen((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      {liveReasoningOpen ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                      <Brain className="w-3 h-3 text-[var(--accent)] animate-pulse" />
                      <span>正在思考（{streamingReasoning.length} 字 · 点击{liveReasoningOpen ? '收起' : '查看'}）</span>
                    </button>
                    {liveReasoningOpen && (
                      <div className="mt-1.5 pl-3 pr-2 py-2 border-l-2 border-[var(--accent)]/35 bg-[var(--bg-surface)]/70 rounded-r-xl text-xs text-[var(--text-muted)] whitespace-pre-wrap leading-relaxed max-h-52 overflow-y-auto muse-scroll">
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
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]/60 animate-bounce" />
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]/60 animate-bounce [animation-delay:120ms]" />
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]/60 animate-bounce [animation-delay:240ms]" />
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

      {/* Floating Xuan-Paper Composer */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-4 sm:px-8 pb-5 pt-10 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/92 to-transparent">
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
          className={`pointer-events-auto max-w-[740px] mx-auto rounded-2xl bg-[var(--bg-surface)] border transition-all px-4 pt-3 pb-2.5 space-y-2 shadow-[var(--shadow-float)] ${
            isDragging
              ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/25'
              : 'border-[var(--border-soft)] focus-within:border-[var(--accent)]/55'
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
                    className="absolute top-1 right-1 w-4 h-4 rounded-full bg-black/65 text-white flex items-center justify-center opacity-85 hover:opacity-100 cursor-pointer"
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
                  className="w-16 h-16 rounded-xl border border-dashed border-[var(--border-soft)] hover:border-[var(--accent)]/50 text-[var(--text-muted)] hover:text-[var(--accent)] flex flex-col items-center justify-center gap-0.5 text-[10px] transition-colors cursor-pointer"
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
            placeholder={
              isDragging
                ? '松开鼠标即可上传图片或文档…'
                : '跟时间鹤说点什么，或直接 Cmd+V 粘贴截图 / 拖入文件…'
            }
            className="w-full bg-transparent resize-none outline-none text-[14.5px] text-[var(--text-main)] placeholder:text-[var(--text-muted)]/75 leading-relaxed max-h-36 muse-scroll"
          />

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-xs text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer"
                title="上传图片或文档（也支持直接粘贴截图或拖入）"
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{uploading ? '上传中…' : '图片/附件'}</span>
              </button>

              {speechSupported && (
                <button
                  type="button"
                  onClick={handleToggleVoice}
                  className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                    isListening
                      ? 'bg-red-500/15 text-red-600 dark:text-red-400 animate-pulse'
                      : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                  title={isListening ? '正在听写，点击停止' : '语音输入（说话自动转文字）'}
                >
                  {isListening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                  <span className="hidden sm:inline">{isListening ? '录音中' : '语音'}</span>
                </button>
              )}

              {/* Inline 1-Click Permission Mode Pill */}
              <button
                type="button"
                onClick={onTogglePermissionMode}
                title={
                  permissionMode === 'autonomous'
                    ? '当前为完全自主模式（可自动读写/删除文件与执行命令），点击切回标准护栏'
                    : '当前为护栏模式，点击一键开启完全自主无限制模式'
                }
                className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  permissionMode === 'autonomous'
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)] hover:opacity-90'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                }`}
              >
                {permissionMode === 'autonomous' ? (
                  <>
                    <Zap className="w-3.5 h-3.5" /> 完全自主
                  </>
                ) : (
                  <>
                    <Shield className="w-3.5 h-3.5 text-[var(--sage)]" />
                    {permissionMode === 'strict' ? '保守确认' : '标准护栏'}
                  </>
                )}
              </button>

              {/* Inline Thinking Level Popover Pill */}
              <div className="relative" ref={thinkingPopoverRef}>
                <button
                  type="button"
                  onClick={() => setThinkingMenuOpen((v) => !v)}
                  title="调节当前对话的模型思考等级（兼容 OpenAI / NewAPI / Claude / Gemini / Ollama）"
                  className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    thinkingLevel === 'high' || thinkingLevel === 'medium'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] hover:opacity-90'
                      : thinkingLevel === 'off'
                        ? 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Brain className="w-3.5 h-3.5" />
                  <span>{currentThinkingMeta.short}</span>
                </button>

                {thinkingMenuOpen && (
                  <div className="absolute left-0 bottom-9 w-60 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-1.5 z-40 space-y-0.5">
                    <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                      思考等级（自动适配各渠道协议）
                    </div>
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
                          className={`w-full text-left px-2.5 py-2 rounded-xl transition-colors cursor-pointer flex items-start justify-between gap-2 ${
                            active
                              ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'hover:bg-[var(--bg-subtle)] text-[var(--text-main)]'
                          }`}
                        >
                          <div>
                            <div className="text-xs font-medium">{opt.label}</div>
                            <div className="text-[10.5px] text-[var(--text-muted)] mt-0.5">{opt.desc}</div>
                          </div>
                          {active && <Check className="w-3.5 h-3.5 mt-0.5 shrink-0" />}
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
                className="w-8 h-8 rounded-xl bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center hover:opacity-90 cursor-pointer transition-transform active:scale-95"
                title="停止生成"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim() && pendingImages.length === 0}
                className="w-8 h-8 rounded-xl bg-[var(--accent)] text-white flex items-center justify-center hover:bg-[var(--accent-hover)] disabled:opacity-35 cursor-pointer transition-all active:scale-95"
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
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-6 cursor-zoom-out"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            className="absolute top-5 right-5 w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
            title="关闭预览"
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
