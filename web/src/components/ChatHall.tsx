import { isValidElement, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
  Search,
  Plus,
  Pencil,
  Trash2,
  RotateCcw,
  Volume2,
  VolumeX,
  ArrowDown,
  Download,
  Slash,
  AlertCircle,
  Play,
  FileText,
  Ban,
} from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {
  AppConfig,
  BuiltinSkillRecipe,
  FileAttachment,
  IdeaCard,
  ImageAttachment,
  PermissionMode,
  SessionSummary,
  SessionTurn,
  TaskRecord,
  ThinkingLevel,
} from '../types';
import { stripMarkdownForSpeech } from '../utils';
import { HeronMark } from './HeronMark';
import { ConfirmDialog } from './ConfirmDialog';
import { OnboardingCard } from './OnboardingCard';

const THINKING_OPTIONS: Array<{ id: ThinkingLevel; short: string; label: string }> = [
  { id: 'auto', short: '思考·自动', label: '自动' },
  { id: 'off', short: '关闭思考', label: '关闭' },
  { id: 'low', short: '低思考', label: '低' },
  { id: 'medium', short: '中思考', label: '中' },
  { id: 'high', short: '高思考', label: '高' },
];

function extractTextFromNode(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromNode).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextFromNode(node.props.children);
  }
  return '';
}

function CodeBlockPre({ children, ...rest }: React.HTMLAttributes<HTMLPreElement>) {
  const [copied, setCopied] = useState(false);

  const handleCopyCode = () => {
    const raw = extractTextFromNode(children).replace(/\n$/, '');
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="relative group/code my-3">
      <button
        type="button"
        onClick={handleCopyCode}
        aria-label="复制代码块"
        className="absolute right-2 top-2 z-10 inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[var(--bg-surface)]/95 border border-[var(--border-soft)] text-[11px] font-sans text-[var(--text-secondary)] hover:text-[var(--text-main)] opacity-85 sm:opacity-0 sm:group-hover/code:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer shadow-2xs"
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
      <pre {...rest} className="!my-0">
        {children}
      </pre>
    </div>
  );
}

const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--accent-text)] underline decoration-[var(--accent-text)]/40 underline-offset-2 hover:decoration-[var(--accent-text)]"
    />
  ),
  pre: ({ node: _node, children, ...props }) => <CodeBlockPre {...props}>{children}</CodeBlockPre>,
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
  sessions,
  activeSessionId,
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
  ttsMode = 'browser',
  ttsVoice,
  onSelectSession,
  onCreateSession,
  showHeaderNewSession,
  onRenameSession,
  onDeleteSession,
  onChangeThinkingLevel,
  onTogglePermissionMode,
  onToggleDrawer,
  onOpenMemory,
  config,
  onSaveConfig,
  needsApiKey,
  onOpenSettings,
  wechatConnected,
  onOpenWechatQr,
  onOpenBrowser,
  onSendMessage,
  onRegenerateTurn,
  onStop,
  onSteerTask,
  onCancelTask,
  onAcceptIdea,
  onDismissIdea,
  onPatrolNow,
}: {
  turns: SessionTurn[];
  sessions: SessionSummary[];
  activeSessionId: string;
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
  ttsMode?: 'off' | 'browser';
  ttsVoice?: string;
  onSelectSession: (id: string) => void;
  onCreateSession: () => Promise<void>;
  showHeaderNewSession: boolean;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  onChangeThinkingLevel: (level: ThinkingLevel) => void;
  onTogglePermissionMode: () => void;
  onToggleDrawer: () => void;
  onOpenMemory: () => void;
  config?: AppConfig | null;
  onSaveConfig?: (patch: Partial<AppConfig>) => Promise<void>;
  needsApiKey?: boolean;
  onOpenSettings?: () => void;
  wechatConnected?: boolean;
  onOpenWechatQr?: () => void;
  onOpenBrowser?: () => void;
  onSendMessage: (
    msg: string,
    images?: ImageAttachment[],
    files?: FileAttachment[]
  ) => Promise<{ ok: boolean; error?: string }>;
  onRegenerateTurn: (turnId: string, editedMessage?: string) => Promise<{ ok: boolean; error?: string }>;
  onStop: () => void;
  onSteerTask?: (id: string, instruction: string) => Promise<void>;
  onCancelTask?: (id: string) => void;
  onAcceptIdea: (id: string) => void;
  onDismissIdea: (id: string) => void;
  onPatrolNow: () => Promise<void>;
}) {
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<FileAttachment[]>([]);
  const [inlineSteerText, setInlineSteerText] = useState('');
  const [inlineSteerBusy, setInlineSteerBusy] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [composerError, setComposerError] = useState('');

  // Voice recording (SpeechRecognition + MediaRecorder fallback to /api/voice/transcribe)
  const [isListening, setIsListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);

  // TTS read aloud
  const [speakingTurnId, setSpeakingTurnId] = useState<string | null>(null);

  const [patrolling, setPatrolling] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<Record<string, boolean>>({});
  const [liveReasoningOpen, setLiveReasoningOpen] = useState(false);

  // Multi-session switcher popover
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteSession, setConfirmDeleteSession] = useState<SessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);

  // History search bar
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SessionTurn[]>([]);
  const [searching, setSearching] = useState(false);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);

  // Inline edit-and-resend for user turns
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editingTurnText, setEditingTurnText] = useState('');

  // FEAT-6 `/` Skill Recipes
  const [recipes, setRecipes] = useState<BuiltinSkillRecipe[]>([]);
  const [recipesForceOpen, setRecipesForceOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);

  // Smart auto-scroll
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const autoScrollRef = useRef(true);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const ideasPopoverRef = useRef<HTMLDivElement | null>(null);
  const thinkingPopoverRef = useRef<HTMLDivElement | null>(null);
  const sessionPopoverRef = useRef<HTMLDivElement | null>(null);
  const recipesPopoverRef = useRef<HTMLDivElement | null>(null);
  const recipesToggleRef = useRef<HTMLButtonElement | null>(null);
  const isComposingRef = useRef(false);
  const editComposingRef = useRef(false);

  // Voice refs
  const recognitionRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const voiceBaseInputRef = useRef('');

  const nativeSpeechSupported =
    typeof window !== 'undefined' &&
    Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  const mediaRecorderSupported =
    typeof window !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined';
  const voiceSupported = nativeSpeechSupported || mediaRecorderSupported;
  const ttsSupported =
    ttsMode !== 'off' && typeof window !== 'undefined' && 'speechSynthesis' in window;

  // Load 6 builtin `/skill` recipes
  useEffect(() => {
    fetch('/api/recipes')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && Array.isArray(d.recipes)) setRecipes(d.recipes);
      })
      .catch(() => undefined);
  }, []);

  // Cleanup voice/TTS on unmount
  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      try {
        mediaRecorderRef.current?.stop();
      } catch {
        // ignore
      }
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  // Reset scroll-lock when switching sessions
  useEffect(() => {
    autoScrollRef.current = true;
    setShowScrollBottom(false);
    setEditingTurnId(null);
    setSearchHits([]);
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'auto' }), 40);
  }, [activeSessionId]);

  // Smart auto-scroll: only scroll when user is near the bottom
  useEffect(() => {
    if (!autoScrollRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: streamingText ? 'auto' : 'smooth' });
  }, [turns.length, streamingText, streamingReasoning, isGenerating]);

  const handleScrollContainer = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom < 96;
    autoScrollRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  };

  const scrollToBottom = () => {
    autoScrollRef.current = true;
    setShowScrollBottom(false);
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  // Auto-grow composer textarea smoothly up to 5 lines
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  }, [input]);

  // Slash recipes visibility & filter
  useEffect(() => setSlashDismissed(false), [input]);
  const dismissRecipes = useCallback(() => {
    setRecipesForceOpen(false);
    setSlashDismissed(true);
  }, []);
  const slashQuery = input.startsWith('/') && !input.includes('\n') && !input.includes(' ') ? input.toLowerCase() : null;
  const filteredRecipes = useMemo(() => {
    if (!slashQuery) return recipes;
    return recipes.filter(
      (r) =>
        r.command.toLowerCase().includes(slashQuery) ||
        r.title.toLowerCase().includes(slashQuery.slice(1)) ||
        r.category.toLowerCase().includes(slashQuery.slice(1))
    );
  }, [recipes, slashQuery]);
  const slashActive = Boolean(slashQuery) && !slashDismissed;
  const showRecipesPalette = recipesForceOpen || slashActive;

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!ideasOpen && !thinkingMenuOpen && !lightboxUrl && !sessionMenuOpen && !showRecipesPalette) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ideasOpen && ideasPopoverRef.current && !ideasPopoverRef.current.contains(target)) {
        setIdeasOpen(false);
      }
      if (thinkingMenuOpen && thinkingPopoverRef.current && !thinkingPopoverRef.current.contains(target)) {
        setThinkingMenuOpen(false);
      }
      if (sessionMenuOpen && sessionPopoverRef.current && !sessionPopoverRef.current.contains(target)) {
        setSessionMenuOpen(false);
        setRenamingId(null);
      }
      if (
        showRecipesPalette && !recipesPopoverRef.current?.contains(target) &&
        !recipesToggleRef.current?.contains(target) && target !== textareaRef.current
      ) {
        dismissRecipes();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxUrl) setLightboxUrl(null);
        else if (showRecipesPalette) dismissRecipes();
        else if (sessionMenuOpen) {
          setSessionMenuOpen(false);
          setRenamingId(null);
        } else if (ideasOpen) setIdeasOpen(false);
        else if (thinkingMenuOpen) setThinkingMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ideasOpen, thinkingMenuOpen, lightboxUrl, sessionMenuOpen, showRecipesPalette, dismissRecipes]);

  // History search debounce
  useEffect(() => {
    if (!searchOpen) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const r = await fetch(
          `/api/chat/search?q=${encodeURIComponent(q)}&sessionId=${encodeURIComponent(activeSessionId)}`
        );
        if (r.ok) {
          const d = await r.json();
          const list = Array.isArray(d.turns) ? d.turns : Array.isArray(d.results) ? d.results : [];
          setSearchHits(list as SessionTurn[]);
        } else {
          // Graceful client fallback
          const lower = q.toLowerCase();
          setSearchHits(turns.filter((t) => t.content.toLowerCase().includes(lower)));
        }
      } catch {
        const lower = q.toLowerCase();
        setSearchHits(turns.filter((t) => t.content.toLowerCase().includes(lower)));
      } finally {
        setSearching(false);
      }
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchOpen, searchQuery, activeSessionId, turns]);

  const jumpToTurn = (turnId: string) => {
    setHighlightedTurnId(turnId);
    const el = document.getElementById(`turn-${turnId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    setTimeout(() => setHighlightedTurnId((prev) => (prev === turnId ? null : prev)), 2200);
  };

  const currentThinkingMeta = THINKING_OPTIONS.find((o) => o.id === thinkingLevel) || THINKING_OPTIONS[0];
  const currentSession = sessions.find((s) => s.id === activeSessionId);
  const currentSessionTitle = currentSession?.title || '默认对话';

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const handleToggleSpeak = (turnId: string, content: string) => {
    if (!ttsSupported) return;
    const synth = window.speechSynthesis;
    if (speakingTurnId === turnId) {
      synth.cancel();
      setSpeakingTurnId(null);
      return;
    }
    synth.cancel();
    const clean = stripMarkdownForSpeech(content);
    if (!clean) return;
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = 'zh-CN';
    if (ttsVoice) {
      const matched = synth.getVoices().find((v) => v.name.toLowerCase().includes(ttsVoice.toLowerCase()));
      if (matched) utter.voice = matched;
    }
    utter.onend = () => setSpeakingTurnId((prev) => (prev === turnId ? null : prev));
    utter.onerror = () => setSpeakingTurnId((prev) => (prev === turnId ? null : prev));
    setSpeakingTurnId(turnId);
    synth.speak(utter);
  };

  const stopAllVoice = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    setIsListening(false);
  }, []);

  const handleSubmit = async (e?: React.FormEvent, explicitText?: string) => {
    e?.preventDefault();
    const isRecipe = explicitText !== undefined;
    const text = (explicitText ?? input).trim();
    const imgsToSend = isRecipe ? [] : pendingImages;
    const filesToSend = isRecipe ? [] : pendingFiles;
    if ((!text && imgsToSend.length === 0 && filesToSend.length === 0) || isGenerating) return;
    if (needsApiKey) {
      setComposerError('尚未配置可用的模型渠道，请先在上方完成 30 秒连接。');
      return;
    }

    setComposerError('');
    setRecipesForceOpen(false);
    if (isListening) stopAllVoice();

    // Immediate recipes consume only an active slash query, never the draft's attachments.
    const shouldClearInput = !isRecipe || slashActive;
    if (shouldClearInput) setInput('');
    if (!isRecipe) {
      setPendingImages([]);
      setPendingFiles([]);
    }
    autoScrollRef.current = true;

    const res = await onSendMessage(
      text,
      imgsToSend.length > 0 ? imgsToSend : undefined,
      filesToSend.length > 0 ? filesToSend : undefined
    );
    if (!res.ok) {
      // P1-17: Never silently drop user draft or attachments on failure!
      if (shouldClearInput) setInput((cur) => cur || input);
      if (imgsToSend.length > 0) {
        setPendingImages((cur) => (cur.length > 0 ? cur : imgsToSend));
      }
      if (filesToSend.length > 0) {
        setPendingFiles((cur) => (cur.length > 0 ? cur : filesToSend));
      }
      setComposerError(res.error || '发送失败，已保留你的草稿，请重试');
      return;
    }
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
  };

  const handleApplyRecipe = (recipe: BuiltinSkillRecipe, runImmediately: boolean) => {
    setRecipesForceOpen(false);
    if (runImmediately) {
      void handleSubmit(undefined, recipe.promptTemplate);
      return;
    }
    setInput(recipe.promptTemplate);
    setTimeout(() => {
      textareaRef.current?.focus();
      const len = recipe.promptTemplate.length;
      textareaRef.current?.setSelectionRange(len, len);
    }, 20);
  };

  const handleFilesUpload = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    setComposerError('');
    try {
      for (const file of list) {
        const fd = new FormData();
        fd.append('file', file);
        const resp = await fetch('/api/upload', { method: 'POST', body: fd });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          throw new Error((data as { error?: string }).error || `文件「${file.name}」上传失败 (${resp.status})`);
        }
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
          setPendingFiles((prev) =>
            [
              ...prev,
              {
                name: data.name || file.name,
                mimeType: data.mimeType || file.type || undefined,
                filePath: data.path,
                size: data.size || file.size,
              },
            ].slice(0, 6)
          );
        }
      }
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '附件上传失败，请重试');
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
          const named =
            f.name && f.name !== 'image.png' ? f : new File([f], `截图_${Date.now()}.${ext}`, { type: it.type });
          imageFiles.push(named);
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleFilesUpload(imageFiles);
    }
  };

  // FEAT-5: MediaRecorder -> POST /api/voice/transcribe
  const startMediaRecorderVoice = useCallback(async () => {
    if (!mediaRecorderSupported) {
      setComposerError('当前浏览器不支持麦克风录音');
      return;
    }
    setComposerError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/mp4')
            ? 'audio/mp4'
            : '';
      const recorder = preferredMime ? new MediaRecorder(stream, { mimeType: preferredMime }) : new MediaRecorder(stream);
      audioChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        setIsListening(false);
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        audioChunksRef.current = [];
        if (blob.size < 200) return;

        setTranscribing(true);
        try {
          const ext = blob.type.includes('mp4') ? 'm4a' : 'webm';
          const fd = new FormData();
          fd.append('file', new File([blob], `voice_${Date.now()}.${ext}`, { type: blob.type || 'audio/webm' }));
          const resp = await fetch('/api/voice/transcribe', { method: 'POST', body: fd });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || data.ok === false) {
            throw new Error((data as { error?: string }).error || `语音转写失败 (${resp.status})`);
          }
          const text = String((data as { text?: string; transcript?: string }).text || (data as { transcript?: string }).transcript || '').trim();
          if (text) {
            setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
          } else {
            setComposerError('未识别到清晰语音内容');
          }
        } catch (err) {
          setComposerError(err instanceof Error ? err.message : '语音转写失败，请在设置中检查 STT 配置');
        } finally {
          setTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsListening(true);
    } catch (err) {
      setIsListening(false);
      setComposerError(err instanceof Error ? `无法访问麦克风：${err.message}` : '无法访问麦克风');
    }
  }, [mediaRecorderSupported]);

  const handleToggleVoice = () => {
    if (!voiceSupported || transcribing) return;
    if (isListening) {
      stopAllVoice();
      return;
    }

    // Electron / environments without SpeechRecognition go straight to MediaRecorder + /api/voice/transcribe
    const preferMediaRecorder =
      !nativeSpeechSupported || Boolean(typeof window !== 'undefined' && window.timeheronDesktop?.isDesktop);
    if (preferMediaRecorder) {
      void startMediaRecorderVoice();
      return;
    }

    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      void startMediaRecorderVoice();
      return;
    }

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
    rec.onerror = (ev: any) => {
      setIsListening(false);
      // Automatically fall back to MediaRecorder + backend STT if browser SpeechRecognition fails (e.g. network blocked)
      if ((ev?.error === 'network' || ev?.error === 'service-not-allowed') && mediaRecorderSupported) {
        void startMediaRecorderVoice();
      }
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
      if (mediaRecorderSupported) void startMediaRecorderVoice();
    }
  };

  const handleExportMarkdown = async () => {
    try {
      const r = await fetch(`/api/chat/export?sessionId=${encodeURIComponent(activeSessionId)}`);
      if (!r.ok) throw new Error(`导出失败 (${r.status})`);
      const contentType = r.headers.get('content-type') || '';
      let mdText = '';
      if (contentType.includes('application/json')) {
        const d = await r.json();
        mdText = String(d.markdown || d.content || '');
      } else {
        mdText = await r.text();
      }
      const blob = new Blob([mdText], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentSessionTitle.replace(/[\\/:*?"<>|]/g, '_')}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setSessionMenuOpen(false);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '导出会话失败');
    }
  };

  const handleSaveEditedTurn = async (turnId: string) => {
    const trimmed = editingTurnText.trim();
    if (!trimmed || isGenerating) return;
    setEditingTurnId(null);
    setComposerError('');
    autoScrollRef.current = true;
    const res = await onRegenerateTurn(turnId, trimmed);
    if (!res.ok) {
      setComposerError(res.error || '重新发送失败');
    }
  };

  const handleRegenerateAssistant = async (turnId: string) => {
    if (isGenerating) return;
    setComposerError('');
    autoScrollRef.current = true;
    const res = await onRegenerateTurn(turnId);
    if (!res.ok) {
      setComposerError(res.error || '重新生成失败');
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
      {/* Translucent Liquid Glass Top Toolbar (375px responsive, zero horizontal overflow) */}
      <header className="h-[52px] px-3 sm:px-6 flex items-center justify-between gap-2 shrink-0 z-10 apple-glass border-b border-[var(--border-soft)]">
        {/* Left: Multi-Session Switcher + New Topic */}
        <div className="flex items-center gap-1 min-w-0">
          <div className="relative min-w-0" ref={sessionPopoverRef}>
            <button
              type="button"
              onClick={() => setSessionMenuOpen((v) => !v)}
              aria-expanded={sessionMenuOpen}
              aria-label="切换话题"
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[10px] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] transition-colors cursor-pointer max-w-[160px] sm:max-w-[240px]"
            >
              <span className="font-editorial text-[14.5px] font-semibold truncate">{currentSessionTitle}</span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            </button>

            {sessionMenuOpen && (
              <div className="absolute left-0 mt-2 w-72 max-w-[85vw] rounded-[18px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-2.5 space-y-2 z-40">
                <div className="flex items-center justify-between px-1.5 pb-1 border-b border-[var(--border-soft)]">
                  <span className="text-xs font-semibold text-[var(--text-main)]">话题 ({sessions.length || 1})</span>
                  <button
                    type="button"
                    onClick={() => void handleExportMarkdown()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] cursor-pointer"
                    title="导出当前会话 Markdown"
                  >
                    <Download className="w-3 h-3" /> 导出
                  </button>
                </div>

                <div className="max-h-64 overflow-y-auto muse-scroll space-y-0.5">
                  {sessions.map((s) => {
                    const active = s.id === activeSessionId;
                    const isRenaming = renamingId === s.id;
                    return (
                      <div
                        key={s.id}
                        className={`group/sess flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-xl text-xs transition-colors ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                        }`}
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (renameDraft.trim()) {
                                void onRenameSession(s.id, renameDraft.trim());
                              }
                              setRenamingId(null);
                            }}
                            className="flex-1 flex items-center gap-1 min-w-0"
                          >
                            <input
                              autoFocus
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              className="flex-1 min-w-0 h-6 px-2 rounded-md border border-[var(--accent-ring)] bg-[var(--bg-surface)] text-xs text-[var(--text-main)] outline-none"
                            />
                            <button
                              type="submit"
                              aria-label="保存重命名"
                              className="p-1 text-[var(--sage-text)] cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                onSelectSession(s.id);
                                setSessionMenuOpen(false);
                              }}
                              className="flex-1 min-w-0 text-left truncate cursor-pointer"
                            >
                              <div className="truncate">{s.title}</div>
                              <div className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
                                {s.turnCount} 条消息
                              </div>
                            </button>
                            <div className="flex items-center gap-0.5 shrink-0 opacity-70 sm:opacity-0 sm:group-hover/sess:opacity-100 focus-within:opacity-100">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRenamingId(s.id);
                                  setRenameDraft(s.title);
                                }}
                                aria-label={`重命名 ${s.title}`}
                                className="p-1 rounded hover:bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              {s.id !== 'boss' && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmDeleteSession(s);
                                  }}
                                  aria-label={`删除 ${s.title}`}
                                  className="p-1 rounded hover:bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {showHeaderNewSession && (
            <button
              type="button"
              onClick={() => void onCreateSession()}
              aria-label="新建话题"
              title="新话题"
              className="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer shrink-0 apple-press"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Right: Search, Browser, WeChat, Ideas, Task Capsule */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setSearchOpen((v) => !v);
              if (searchOpen) setSearchQuery('');
            }}
            aria-label="搜索历史消息"
            title="搜索历史"
            className={`inline-flex items-center justify-center h-8 w-8 sm:w-auto sm:px-2.5 rounded-full text-xs font-medium transition-colors cursor-pointer apple-press ${
              searchOpen
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
          </button>

          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              aria-label="打开内置浏览器"
              className="inline-flex items-center gap-1.5 h-8 px-2 sm:px-2.5 rounded-full text-xs font-medium whitespace-nowrap text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer apple-press"
              title="浏览器"
            >
              <Globe className="w-3.5 h-3.5" />
              <span className="hidden md:inline">浏览器</span>
            </button>
          )}

          {onOpenWechatQr && (
            <button
              type="button"
              onClick={onOpenWechatQr}
              aria-label={wechatConnected ? '微信已连接' : '连接微信'}
              className={`inline-flex items-center gap-1.5 h-8 px-2 sm:px-2.5 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer apple-press ${
                wechatConnected
                  ? 'bg-[var(--sage-soft)] text-[var(--sage-text)] hover:opacity-90'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
              }`}
              title={wechatConnected ? '微信已连接' : '连接微信'}
            >
              {wechatConnected ? (
                <>
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--sage-text)]" />
                  <span className="hidden sm:inline">微信已连</span>
                </>
              ) : (
                <>
                  <QrCode className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">微信</span>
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
              className={`inline-flex items-center gap-1 h-8 px-2 sm:px-2.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                ideasOpen
                  ? 'bg-[var(--bg-subtle)] text-[var(--text-main)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
              }`}
              title="灵感"
            >
              <Sparkles className={`w-3.5 h-3.5 ${ideas.length > 0 ? 'text-[var(--accent-text)]' : ''}`} />
              <span className="hidden md:inline">灵感</span>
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

          <button
            type="button"
            onClick={onToggleDrawer}
            aria-expanded={drawerOpen}
            aria-label={drawerOpen ? '收起后台任务抽屉' : '展开后台任务与审批'}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer apple-press ${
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
                <span className="tabular-nums">待确认 ({pendingApprovalCount})</span>
              </>
            ) : activeRunning ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[var(--accent-ring)] animate-pulse" />
                <span className="max-w-[90px] sm:max-w-[120px] truncate">{activeRunning.title}</span>
              </>
            ) : (
              <>
                <Activity className="w-3.5 h-3.5" />
                <span className="hidden sm:inline tabular-nums">后台{totalTaskCount > 0 ? ` (${totalTaskCount})` : ''}</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* UX-1: Compact History Search Strip */}
      {searchOpen && (
        <div className="px-3 sm:px-6 py-2.5 bg-[var(--bg-surface)] border-b border-[var(--border-soft)] space-y-2 z-10">
          <div className="max-w-[740px] mx-auto flex items-center gap-2">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索当前话题历史消息…"
              aria-label="搜索历史消息"
              className="flex-1 min-w-0 bg-transparent text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {searchQuery && (
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                {searching ? '搜索中…' : `${searchHits.length} 条`}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery('');
              }}
              aria-label="关闭搜索"
              className="p-1 text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {searchQuery.trim() && searchHits.length > 0 && (
            <div className="max-w-[740px] mx-auto max-h-40 overflow-y-auto muse-scroll space-y-1">
              {searchHits.slice(0, 12).map((hit) => (
                <button
                  key={hit.turnId}
                  type="button"
                  onClick={() => jumpToTurn(hit.turnId)}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[var(--bg-canvas)] hover:bg-[var(--accent-soft)] text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors"
                >
                  <span className="truncate text-[var(--text-main)]">
                    <span className="text-[var(--text-muted)] mr-1.5">{hit.role === 'user' ? '你:' : '助理:'}</span>
                    {hit.content.slice(0, 120)}
                  </span>
                  <span className="text-[10.5px] text-[var(--text-muted)] shrink-0 tabular-nums">
                    {new Date(hit.timestamp).toLocaleDateString('zh-CN')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Centered Conversation Canvas */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScrollContainer}
        className="flex-1 overflow-y-auto px-4 sm:px-8 pt-4 pb-44 muse-scroll"
      >
        <div className="max-w-[740px] mx-auto space-y-7">
          {needsApiKey && onSaveConfig && onOpenSettings ? (
            <div className="pt-4">
              <OnboardingCard
                config={config ?? null}
                onSaveConfig={onSaveConfig}
                onOpenFullSettings={onOpenSettings}
              />
            </div>
          ) : needsApiKey ? (
            <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] px-4 py-3 flex items-center justify-between gap-3 shadow-[var(--shadow-card)]">
              <span className="text-[13px] text-[var(--text-secondary)]">
                首次使用：填入任意模型 API Key（或开启本地 Ollama）即可开聊
              </span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer shrink-0 apple-press"
                >
                  去配置渠道
                </button>
              )}
            </div>
          ) : null}

          {turns.length === 0 && !isGenerating && (
            <div className="pt-16 sm:pt-24 space-y-8">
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
            const isHighlighted = highlightedTurnId === turn.turnId;
            const timeLabel = new Date(turn.timestamp).toLocaleTimeString('zh-CN', {
              hour: '2-digit',
              minute: '2-digit',
            });

            if (isUser) {
              const isEditingThis = editingTurnId === turn.turnId;
              return (
                <div
                  key={turn.turnId}
                  id={`turn-${turn.turnId}`}
                  className={`group flex flex-col items-end gap-1.5 rounded-2xl transition-colors ${
                    isHighlighted ? 'ring-2 ring-[var(--accent-ring)] p-2 -m-2' : ''
                  }`}
                >
                  {turn.images && turn.images.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-2 max-w-[82%]">
                      {turn.images.map((img, idx) => (
                        <button
                          key={`${img.url}_${idx}`}
                          type="button"
                          onClick={() => setLightboxUrl(img.url)}
                          className="relative rounded-xl overflow-hidden border border-[var(--border-soft)] bg-[var(--bg-surface)] shadow-2xs hover:opacity-95 transition-opacity cursor-pointer"
                          title={`点击查看大图：${img.name}`}
                          aria-label={`查看大图：${img.name}`}
                        >
                          <img src={img.url} alt={img.name} className="max-h-48 max-w-[220px] object-cover block" />
                        </button>
                      ))}
                    </div>
                  )}

                  {turn.files && turn.files.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1.5 max-w-[82%]">
                      {turn.files.map((f, idx) => (
                        <span
                          key={`${f.filePath}_${idx}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-surface)] text-xs text-[var(--text-main)] shadow-2xs"
                        >
                          <FileText className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" />
                          <span className="max-w-[200px] truncate">{f.name}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {isEditingThis ? (
                    <div className="w-full max-w-[88%] rounded-2xl bg-[var(--bg-surface)] border border-[var(--accent-ring)] p-3 space-y-2 shadow-[var(--shadow-card)]">
                      {pendingFiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pb-1">
                {pendingFiles.map((f, idx) => (
                  <div
                    key={`${f.filePath}_${idx}`}
                    className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] max-w-[240px]"
                  >
                    <FileText className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" />
                    <span className="truncate" title={f.name}>
                      {f.name}
                    </span>
                    {typeof f.size === 'number' && f.size > 0 && (
                      <span className="text-[10.5px] text-[var(--text-muted)] shrink-0 tabular-nums">
                        {f.size < 1024 * 1024
                          ? `${Math.max(1, Math.round(f.size / 1024))}KB`
                          : `${(f.size / (1024 * 1024)).toFixed(1)}MB`}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setPendingFiles((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={`移除附件 ${f.name}`}
                      className="p-0.5 rounded-full hover:bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
                        autoFocus
                        rows={3}
                        value={editingTurnText}
                        onChange={(e) => setEditingTurnText(e.target.value)}
                        onCompositionStart={() => {
                          editComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          editComposingRef.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.key === 'Enter' &&
                            !e.shiftKey &&
                            !e.nativeEvent.isComposing &&
                            !editComposingRef.current &&
                            e.keyCode !== 229
                          ) {
                            e.preventDefault();
                            void handleSaveEditedTurn(turn.turnId);
                          } else if (e.key === 'Escape') {
                            setEditingTurnId(null);
                          }
                        }}
                        className="w-full bg-transparent resize-y outline-none text-[14px] text-[var(--text-main)] leading-relaxed"
                      />
                      <div className="flex items-center justify-end gap-1.5 text-xs">
                        <button
                          type="button"
                          onClick={() => setEditingTurnId(null)}
                          className="h-7 px-3 rounded-lg border border-[var(--border-soft)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={!editingTurnText.trim() || isGenerating}
                          onClick={() => void handleSaveEditedTurn(turn.turnId)}
                          className="h-7 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer apple-press"
                        >
                          保存并重发
                        </button>
                      </div>
                    </div>
                  ) : (
                    turn.content && (
                      <div className="max-w-[82%] sm:max-w-[78%] rounded-[18px] px-4 py-2.5 bg-[var(--bg-subtle)] text-[var(--text-main)] text-[14.5px] leading-relaxed whitespace-pre-wrap break-words">
                        {turn.content}
                      </div>
                    )
                  )}

                  {!isEditingThis && (
                    <div className="flex items-center gap-3 text-[11.5px] text-[var(--text-muted)] pr-1 tabular-nums opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                      <span>{timeLabel}</span>
                      <button
                        type="button"
                        disabled={isGenerating}
                        onClick={() => {
                          setEditingTurnId(turn.turnId);
                          setEditingTurnText(turn.content);
                        }}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-main)] disabled:opacity-40 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" /> 编辑重发
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            return (
              <div
                key={turn.turnId}
                id={`turn-${turn.turnId}`}
                className={`group flex flex-col items-start min-w-0 rounded-2xl transition-colors ${
                  isHighlighted ? 'ring-2 ring-[var(--accent-ring)] p-2 -m-2' : ''
                }`}
              >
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

                  {/* Subtle Footer Row: Memory Recall + Regenerate / Speak / Copy */}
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

                    <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                      <span className="tabular-nums">{timeLabel}</span>
                      <button
                        type="button"
                        disabled={isGenerating}
                        onClick={() => void handleRegenerateAssistant(turn.turnId)}
                        aria-label="重新生成"
                        className="inline-flex items-center gap-1 hover:text-[var(--text-main)] disabled:opacity-40 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" /> 重新生成
                      </button>
                      {ttsSupported && (
                        <button
                          type="button"
                          onClick={() => handleToggleSpeak(turn.turnId, turn.content)}
                          aria-label={speakingTurnId === turn.turnId ? '停止朗读' : '朗读回复'}
                          className={`inline-flex items-center gap-1 cursor-pointer ${
                            speakingTurnId === turn.turnId
                              ? 'text-[var(--accent-text)] font-medium'
                              : 'hover:text-[var(--text-main)]'
                          }`}
                        >
                          {speakingTurnId === turn.turnId ? (
                            <>
                              <VolumeX className="w-3 h-3" /> 停止
                            </>
                          ) : (
                            <>
                              <Volume2 className="w-3 h-3" /> 朗读
                            </>
                          )}
                        </button>
                      )}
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
                      <span className="tabular-nums">
                        正在思考（{streamingReasoning.length} 字 · {liveReasoningOpen ? '收起' : '查看'}）
                      </span>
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

      {/* Floating Scroll-to-Bottom Pill when user manually scrolled up */}
      {showScrollBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-[132px] flex justify-center z-20">
          <button
            type="button"
            onClick={scrollToBottom}
            className="pointer-events-auto inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] text-xs font-medium text-[var(--text-main)] hover:border-[var(--accent-ring)] cursor-pointer apple-press"
          >
            <ArrowDown className="w-3.5 h-3.5 text-[var(--accent-text)]" /> 回到底部
          </button>
        </div>
      )}

      {/* Floating Liquid Glass Composer Capsule */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-3 sm:px-8 pb-4 sm:pb-5 pt-10 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/90 to-transparent">
        <div className="pointer-events-auto max-w-[740px] mx-auto space-y-2 relative">
          {/* P1-17 Error Banner */}
          {composerError && (
            <div className="px-3.5 py-2 rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-text)]/25 text-xs text-[var(--danger-text)] flex items-center justify-between gap-2 shadow-[var(--shadow-card)]">
              <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                {composerError}
              </span>
              <button
                type="button"
                onClick={() => setComposerError('')}
                aria-label="关闭错误提示"
                className="shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* FEAT-6 `/` Skill Recipes Quick Palette */}
          {showRecipesPalette && recipes.length > 0 && (
            <div
              ref={recipesPopoverRef}
              className="rounded-[18px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-2 space-y-1 max-h-72 overflow-y-auto muse-scroll"
            >
              <div className="px-2 py-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                <span className="font-semibold text-[var(--text-main)]">技能配方</span>
                <button
                  type="button"
                  onClick={dismissRecipes}
                  aria-label="关闭配方栏"
                  className="hover:text-[var(--text-main)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {filteredRecipes.length === 0 ? (
                <div className="px-2 py-3 text-xs text-center text-[var(--text-muted)]">无匹配配方</div>
              ) : (
                filteredRecipes.map((rec) => {
                  const needsSuffix = rec.promptTemplate.trim().endsWith('：') || rec.promptTemplate.trim().endsWith(':');
                  return (
                    <div
                      key={rec.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl hover:bg-[var(--bg-subtle)]/80 transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => handleApplyRecipe(rec, !needsSuffix)}
                        className="flex-1 min-w-0 text-left cursor-pointer space-y-0.5"
                      >
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-[11.5px] font-semibold text-[var(--accent-text)]">
                            {rec.command}
                          </span>
                          <span className="text-xs font-medium text-[var(--text-main)]">{rec.title}</span>
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-[var(--text-muted)]">
                            {rec.category}
                          </span>
                        </div>
                        <div className="text-[11.5px] text-[var(--text-muted)] truncate">{rec.description}</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleApplyRecipe(rec, true)}
                        aria-label={`立即执行 ${rec.title}`}
                        title="立即执行"
                        className="p-1.5 rounded-lg bg-[var(--accent-soft)] text-[var(--accent-text)] hover:bg-[var(--accent)] hover:text-white cursor-pointer shrink-0 transition-colors"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Invisible Short-Context Long-Task Progress & Live Steering Strip (zero token/compaction jargon) */}
          {activeRunning && (
            <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-[var(--accent-ring)] animate-pulse shrink-0" />
                  <span className="font-medium text-[var(--text-main)] truncate">{activeRunning.title}</span>
                  <span className="text-[11.5px] text-[var(--text-muted)] shrink-0 tabular-nums">
                    正在处理第 {Math.max(1, activeRunning.currentStep)} 步
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={onToggleDrawer}
                    className="text-[11.5px] text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    详情
                  </button>
                  {onCancelTask && (
                    <button
                      type="button"
                      onClick={() => onCancelTask(activeRunning.id)}
                      className="inline-flex items-center gap-0.5 text-[11.5px] text-[var(--danger-text)] hover:opacity-80 cursor-pointer"
                    >
                      <Ban className="w-3 h-3" /> 停止
                    </button>
                  )}
                </div>
              </div>
              {activeRunning.currentAction && (
                <div className="text-[11.5px] text-[var(--text-muted)] truncate">{activeRunning.currentAction}</div>
              )}
              {onSteerTask && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const note = inlineSteerText.trim();
                    if (!note || inlineSteerBusy) return;
                    setInlineSteerBusy(true);
                    try {
                      await onSteerTask(activeRunning.id, note);
                      setInlineSteerText('');
                    } finally {
                      setInlineSteerBusy(false);
                    }
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    value={inlineSteerText}
                    onChange={(e) => setInlineSteerText(e.target.value)}
                    placeholder="中途补充或调整要求，下一步直接生效…"
                    aria-label="中途补充任务要求"
                    className="flex-1 min-w-0 h-7 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                  />
                  <button
                    type="submit"
                    disabled={inlineSteerBusy || !inlineSteerText.trim()}
                    className="h-7 px-2.5 rounded-lg bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] disabled:opacity-35 cursor-pointer shrink-0 apple-press"
                  >
                    补充
                  </button>
                </form>
              )}
            </div>
          )}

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
            className={`rounded-[20px] apple-glass border transition-all px-3.5 sm:px-4 pt-3 pb-2.5 space-y-2 shadow-[var(--shadow-float)] ${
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

            {pendingFiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pb-1">
                {pendingFiles.map((f, idx) => (
                  <div
                    key={`${f.filePath}_${idx}`}
                    className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-subtle)] text-xs text-[var(--text-main)] max-w-[240px]"
                  >
                    <FileText className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" />
                    <span className="truncate" title={f.name}>
                      {f.name}
                    </span>
                    {typeof f.size === 'number' && f.size > 0 && (
                      <span className="text-[10.5px] text-[var(--text-muted)] shrink-0 tabular-nums">
                        {f.size < 1024 * 1024
                          ? `${Math.max(1, Math.round(f.size / 1024))}KB`
                          : `${(f.size / (1024 * 1024)).toFixed(1)}MB`}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setPendingFiles((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={`移除附件 ${f.name}`}
                      className="p-0.5 rounded-full hover:bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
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
                  void handleSubmit();
                }
              }}
              rows={1}
              placeholder={isDragging ? '松开上传…' : '发消息，输入 / 调出技能配方…'}
              aria-label="消息输入框"
              className="w-full bg-transparent resize-none outline-none focus-visible:outline-none text-[14.5px] text-[var(--text-main)] placeholder:text-[var(--text-muted)] leading-relaxed max-h-36 muse-scroll"
            />

            {/* P2-22: 375px-safe responsive toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
              <div className="flex flex-wrap items-center gap-1 min-w-0">
                <button
                  ref={recipesToggleRef}
                  type="button"
                  onClick={showRecipesPalette ? dismissRecipes : () => setRecipesForceOpen(true)}
                  aria-expanded={showRecipesPalette}
                  aria-label="技能配方指令"
                  title="技能配方 (/)"
                  className={`inline-flex items-center justify-center h-8 w-8 sm:w-auto sm:px-2 rounded-[10px] text-xs font-medium transition-colors cursor-pointer apple-press ${
                    showRecipesPalette
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Slash className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploading}
                  aria-label="上传文件或图片"
                  className="inline-flex items-center gap-1 h-8 px-2 sm:px-2.5 rounded-[10px] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] transition-colors cursor-pointer apple-press"
                  title="上传文件"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{uploading ? '上传中…' : '附件'}</span>
                </button>

                {voiceSupported && (
                  <button
                    type="button"
                    onClick={handleToggleVoice}
                    disabled={transcribing}
                    aria-label={isListening ? '停止语音输入' : '开始语音输入'}
                    className={`inline-flex items-center gap-1 h-8 px-2 sm:px-2.5 rounded-[10px] text-xs font-medium transition-colors cursor-pointer apple-press ${
                      isListening
                        ? 'bg-[var(--danger-soft)] text-[var(--danger-text)] animate-pulse'
                        : transcribing
                          ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                    }`}
                    title={isListening ? '停止语音' : transcribing ? '语音转写中…' : '语音输入'}
                  >
                    {isListening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                    <span className="hidden sm:inline">
                      {isListening ? '录音中' : transcribing ? '转写中…' : '语音'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={onTogglePermissionMode}
                  title={permissionMode === 'autonomous' ? '切换为标准护栏' : '切换为完全自主'}
                  className={`inline-flex items-center gap-1 h-8 px-2 sm:px-2.5 rounded-[10px] text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                    permissionMode === 'autonomous'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] hover:opacity-90'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  {permissionMode === 'autonomous' ? (
                    <>
                      <Zap className="w-3.5 h-3.5" />
                      <span className="hidden xs:inline sm:inline">自主</span>
                    </>
                  ) : (
                    <>
                      <Shield className="w-3.5 h-3.5 text-[var(--sage-text)]" />
                      <span className="hidden sm:inline">
                        {permissionMode === 'strict' ? '保守确认' : '标准护栏'}
                      </span>
                    </>
                  )}
                </button>

                <div className="relative" ref={thinkingPopoverRef}>
                  <button
                    type="button"
                    onClick={() => setThinkingMenuOpen((v) => !v)}
                    aria-expanded={thinkingMenuOpen}
                    title="思考强度"
                    className={`inline-flex items-center gap-1 h-8 px-2 sm:px-2.5 rounded-[10px] text-xs font-medium whitespace-nowrap transition-colors cursor-pointer apple-press ${
                      thinkingLevel === 'high' || thinkingLevel === 'medium'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] hover:opacity-90'
                        : thinkingLevel === 'off'
                          ? 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                    }`}
                  >
                    <Brain className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{currentThinkingMeta.short}</span>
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
                  className="w-8 h-8 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center hover:opacity-90 cursor-pointer apple-press shrink-0"
                  title="停止生成"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={needsApiKey || (!input.trim() && pendingImages.length === 0 && pendingFiles.length === 0)}
                  aria-label="发送消息"
                  className="w-8 h-8 rounded-[10px] bg-[var(--accent)] text-white flex items-center justify-center hover:bg-[var(--accent-hover)] disabled:opacity-35 cursor-pointer apple-press shrink-0"
                  title={needsApiKey ? '请先完成上方模型连接' : '发送 (Enter)'}
                >
                  <Send className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </form>
        </div>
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

      <ConfirmDialog
        open={Boolean(confirmDeleteSession)}
        title={confirmDeleteSession ? `删除话题「${confirmDeleteSession.title}」？` : ''}
        description="删除后该话题的历史消息记录将被移除，无法恢复。"
        confirmLabel="确认删除"
        tone="danger"
        busy={deletingSession}
        onConfirm={async () => {
          if (!confirmDeleteSession) return;
          setDeletingSession(true);
          try {
            await onDeleteSession(confirmDeleteSession.id);
          } finally {
            setDeletingSession(false);
            setConfirmDeleteSession(null);
          }
        }}
        onCancel={() => setConfirmDeleteSession(null)}
      />
    </div>
  );
}
