import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  MessageSquare,
  ListTodo,
  Brain,
  Radio,
  Sliders,
  FileText,
  Sun,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  X,
  Plus,
  RotateCcw,
  Ban,
  AlertCircle,
} from 'lucide-react';
import type {
  AppConfig,
  ApprovalRequest,
  ArtifactRecord,
  FileAttachment,
  IdeaCard,
  ImageAttachment,
  MemorySnapshot,
  ScheduleJob,
  SessionSummary,
  SessionTurn,
  TaskRecord,
  ThinkingLevel,
  UsageMetrics,
  WatcherRule,
} from './types';
import { ChatHall } from './components/ChatHall';
import { ApprovalCard, TaskDrawer, TaskSnapshotsSection } from './components/TaskDrawer';
import { HeronMark } from './components/HeronMark';

const SettingsCenter = lazy(() =>
  import('./components/SettingsCenter').then(({ SettingsCenter }) => ({ default: SettingsCenter }))
);
const PatrolRemote = lazy(() =>
  import('./components/PatrolRemote').then(({ PatrolRemote }) => ({ default: PatrolRemote }))
);
const MemoryStudio = lazy(() =>
  import('./components/MemoryStudio').then(({ MemoryStudio }) => ({ default: MemoryStudio }))
);
const BrowserControlModal = lazy(() =>
  import('./components/BrowserControlModal').then(({ BrowserControlModal }) => ({ default: BrowserControlModal }))
);
const ArtifactModal = lazy(() =>
  import('./components/ArtifactModal').then(({ ArtifactModal }) => ({ default: ArtifactModal }))
);
const QuickBar = lazy(() => import('./components/QuickBar').then(({ QuickBar }) => ({ default: QuickBar })));

const LazyFallback = () => (
  <div className="absolute inset-0 z-50 grid place-items-center text-xs text-[var(--text-secondary)]" role="status">
    加载中…
  </div>
);

type NavTab = 'chat' | 'memory' | 'tasks' | 'patrol' | 'settings';

export function App() {
  const isQuickBarMode =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'quickbar';

  const [nav, setNav] = useState<NavTab>('chat');
  const [narrowScreen, setNarrowScreen] = useState(() => typeof window !== 'undefined' && window.innerWidth < 900);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(narrowScreen);
  const showHeaderNewSession = nav === 'chat' && (sidebarCollapsed || narrowScreen);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [browserModalOpen, setBrowserModalOpen] = useState(false);
  const [themeOverride, setThemeOverride] = useState<'light' | 'dark' | null>(() => {
    if (typeof window === 'undefined') return null;
    const saved = localStorage.getItem('muse_theme');
    return saved === 'dark' || saved === 'light' ? saved : null;
  });
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  const theme: 'light' | 'dark' = themeOverride ?? (systemDark ? 'dark' : 'light');

  const [sessions, setSessions] = useState<SessionSummary[]>([
    { id: 'boss', title: '默认对话', updatedAt: new Date().toISOString(), turnCount: 0 },
  ]);
  const [activeSessionId, setActiveSessionId] = useState<string>('boss');
  const [turns, setTurns] = useState<SessionTurn[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [ideas, setIdeas] = useState<IdeaCard[]>([]);
  const [memory, setMemory] = useState<MemorySnapshot | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [metrics, setMetrics] = useState<UsageMetrics | null>(null);
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [schedules, setSchedules] = useState<ScheduleJob[]>([]);
  const [watchers, setWatchers] = useState<WatcherRule[]>([]);

  const [streamingText, setStreamingText] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [livePills, setLivePills] = useState<string[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [modalArtifact, setModalArtifact] = useState<ArtifactRecord | null>(null);

  // Auth gate state (P0-4: only open EventSource when unlocked!)
  const [authChecked, setAuthChecked] = useState(false);
  const [pinLocked, setPinLocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');

  const [wechatModalOpen, setWechatModalOpen] = useState(false);
  const [wechatConnected, setWechatConnected] = useState(false);
  const prevWechatConnectedRef = useRef(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'general' | 'providers' | 'extensions'>('general');
  const [wechatQrSvg, setWechatQrSvg] = useState('');
  const [wechatQrMsg, setWechatQrMsg] = useState('');
  const [wechatQrStatus, setWechatQrStatus] = useState('');
  const [wechatQrLoading, setWechatQrLoading] = useState(false);
  const [wechatVerifyCode, setWechatVerifyCode] = useState('');
  const [retryingTaskId, setRetryingTaskId] = useState<string | null>(null);

  const activeRunIdRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string>('boss');
  const historyRequestVersionRef = useRef(0);
  const historyAbortControllerRef = useRef<AbortController | null>(null);
  const configRef = useRef<AppConfig | null>(null);
  const tasksStatusMapRef = useRef<Map<string, TaskRecord['status']>>(new Map());
  const sseHadErrorRef = useRef<boolean>(false);

  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(width < 900px)');
    const onChange = (e: MediaQueryListEvent) => setNarrowScreen(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => {
    const nextMap = new Map<string, TaskRecord['status']>();
    for (const t of tasks) nextMap.set(t.id, t.status);
    tasksStatusMapRef.current = nextMap;
  }, [tasks]);

  // Follow system appearance automatically unless user explicitly overrides
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      if (themeOverride) {
        localStorage.setItem('muse_theme', themeOverride);
      } else {
        localStorage.removeItem('muse_theme');
      }
    } catch {
      // ignore storage errors
    }
  }, [theme, themeOverride]);

  // Standard macOS keyboard shortcuts: ⌘, (Settings), ⌘\ (Sidebar), Esc (Dismiss topmost modal/drawer)
  useEffect(() => {
    if (isQuickBarMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        if (e.key === ',') {
          e.preventDefault();
          setNav('settings');
          return;
        }
        if (e.key === '\\') {
          e.preventDefault();
          setSidebarCollapsed((v) => !v);
          return;
        }
      }
      if (e.key === 'Escape') {
        if (wechatModalOpen) {
          setWechatModalOpen(false);
        } else if (browserModalOpen) {
          setBrowserModalOpen(false);
        } else if (modalArtifact) {
          setModalArtifact(null);
        } else if (drawerOpen) {
          setDrawerOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isQuickBarMode, wechatModalOpen, browserModalOpen, modalArtifact, drawerOpen]);

  const loadSessionHistory = useCallback(async (sid: string) => {
    // A late regeneration from another session must not cancel the active request.
    if (sid !== activeSessionIdRef.current) return;
    const requestVersion = ++historyRequestVersionRef.current;
    historyAbortControllerRef.current?.abort();
    const controller = new AbortController();
    historyAbortControllerRef.current = controller;
    try {
      const r = await fetch(`/api/chat/history?sessionId=${encodeURIComponent(sid)}`, { signal: controller.signal });
      if (!r.ok) return;
      const h = await r.json();
      if (requestVersion !== historyRequestVersionRef.current || sid !== activeSessionIdRef.current) return;
      if (h.sessionId !== undefined && h.sessionId !== sid) return;
      setTurns(h.turns || []);
      if (typeof h.isGenerating === 'boolean') setIsGenerating(h.isGenerating);
    } catch {
      // ignore transient history errors and aborted requests
    } finally {
      if (historyAbortControllerRef.current === controller) {
        historyAbortControllerRef.current = null;
      }
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const r = await fetch('/api/sessions');
      if (!r.ok) return;
      const d = await r.json();
      const list = Array.isArray(d.sessions) ? (d.sessions as SessionSummary[]) : [];
      if (list.length > 0) setSessions(list);
    } catch {
      // ignore
    }
  }, []);

  // Electron Desktop navigation bridge (onNavigate from tray / QuickBar / notifications)
  useEffect(() => {
    if (isQuickBarMode) return;
    const applyRoute = (rawRoute: string) => {
      const trimmed = rawRoute.replace(/^[#/]+/, '').trim();
      const [basePart, queryPart] = trimmed.split('?');
      const cleaned = (basePart || '').toLowerCase();
      if (cleaned === 'approvals' || cleaned === 'tasks') setNav('tasks');
      else if (cleaned === 'memory') setNav('memory');
      else if (cleaned === 'patrol' || cleaned === 'remote' || cleaned === 'schedule' || cleaned === 'watchers') {
        setNav('patrol');
      } else if (cleaned === 'settings') setNav('settings');
      else if (cleaned === 'chat') {
        setNav('chat');
        if (queryPart) {
          const sid = new URLSearchParams(queryPart).get('sessionId');
          if (sid) {
            setActiveSessionId(sid);
            void refreshSessions();
            void loadSessionHistory(sid);
          }
        }
      }
    };

    if (window.location.hash) {
      applyRoute(window.location.hash);
    }
    const unsub = window.timeheronDesktop?.onNavigate?.(applyRoute);
    return () => unsub?.();
  }, [isQuickBarMode, refreshSessions, loadSessionHistory]);

  const refreshAll = useCallback(async () => {
    const authResp = await fetch('/api/auth/status')
      .then((r) => r.json())
      .catch(() => ({ locked: false }));
    setAuthChecked(true);
    if (authResp.locked) {
      setPinLocked(true);
      return;
    }
    setPinLocked(false);

    const [, s, t, a, i, m, c, mt, ar, sc, wa] = await Promise.all([
      loadSessionHistory(activeSessionIdRef.current),
      fetch('/api/sessions').then((r) => r.json()).catch(() => ({ sessions: [] })),
      fetch('/api/tasks').then((r) => r.json()).catch(() => ({ tasks: [] })),
      fetch('/api/approvals').then((r) => r.json()).catch(() => ({ approvals: [] })),
      fetch('/api/ideas').then((r) => r.json()).catch(() => ({ ideas: [] })),
      fetch('/api/memory').then((r) => r.json()).catch(() => null),
      fetch('/api/config').then((r) => r.json()).catch(() => ({ config: null })),
      fetch('/api/metrics').then((r) => r.json()).catch(() => ({ metrics: null })),
      fetch('/api/artifacts').then((r) => r.json()).catch(() => ({ artifacts: [] })),
      fetch('/api/schedules').then((r) => r.json()).catch(() => ({ jobs: [] })),
      fetch('/api/watchers').then((r) => r.json()).catch(() => ({ watchers: [] })),
    ]);

    if (Array.isArray(s.sessions) && s.sessions.length > 0) setSessions(s.sessions);
    setTasks(t.tasks || []);
    setApprovals(a.approvals || []);
    setIdeas(i.ideas || []);
    if (m) setMemory(m);
    if (c.config) setConfig(c.config);
    if (mt.metrics) setMetrics(mt.metrics);
    setArtifacts(ar.artifacts || []);
    if (Array.isArray(sc.jobs)) setSchedules(sc.jobs);
    const watcherList = Array.isArray(wa.watchers) ? wa.watchers : Array.isArray(wa.rules) ? wa.rules : [];
    setWatchers(watcherList);
  }, [loadSessionHistory]);

  useEffect(() => {
    if (isQuickBarMode) return;
    void refreshAll();
  }, [isQuickBarMode, refreshAll]);

  const handleUnlockPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError('');
    const r = await fetch('/api/auth/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinInput }),
    });
    const d = await r.json();
    if (d.ok) {
      setPinLocked(false);
      setPinInput('');
      void refreshAll();
    } else {
      setPinError(d.error || '口令不正确');
    }
  };

  // P0-4: Only connect EventSource when unlocked, and reconcile state silently on reconnect
  useEffect(() => {
    if (isQuickBarMode || !authChecked || pinLocked) return;

    sseHadErrorRef.current = false;
    const es = new EventSource('/api/events');

    es.onopen = () => {
      if (sseHadErrorRef.current) {
        sseHadErrorRef.current = false;
        void refreshAll();
      }
    };

    es.onerror = () => {
      sseHadErrorRef.current = true;
    };

    const matchesActiveSession = (sid?: string) => (sid || 'boss') === (activeSessionIdRef.current || 'boss');

    es.addEventListener('boss:state', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as {
          isGenerating?: boolean;
          generating?: boolean;
          sessionId?: string;
        };
        if (data.sessionId && !matchesActiveSession(data.sessionId)) return;
        const gen = Boolean(data.isGenerating ?? data.generating);
        setIsGenerating(gen);
        if (!gen) {
          activeRunIdRef.current = null;
          setStreamingText('');
          setStreamingReasoning('');
          setLivePills([]);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('boss:regenerated', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { sessionId?: string };
        if (matchesActiveSession(data.sessionId)) {
          setStreamingText('');
          setStreamingReasoning('');
          setLivePills([]);
          void loadSessionHistory(activeSessionIdRef.current);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('boss:turn', (e) => {
      const turn = JSON.parse((e as MessageEvent).data) as SessionTurn & { runId?: string };
      if (!matchesActiveSession(turn.sessionId)) {
        void refreshSessions();
        return;
      }
      if (turn.role === 'user' && turn.runId) {
        activeRunIdRef.current = turn.runId;
      }
      setTurns((prev) => (prev.some((x) => x.turnId === turn.turnId) ? prev : [...prev, turn]));
    });

    es.addEventListener('boss:token', (e) => {
      const { delta, runId, sessionId } = JSON.parse((e as MessageEvent).data) as {
        delta: string;
        runId?: string;
        sessionId?: string;
      };
      if (!matchesActiveSession(sessionId)) return;
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      if (runId && !activeRunIdRef.current) activeRunIdRef.current = runId;
      setStreamingText((prev) => prev + delta);
    });

    es.addEventListener('boss:reasoning', (e) => {
      const { delta, runId, sessionId } = JSON.parse((e as MessageEvent).data) as {
        delta: string;
        runId?: string;
        sessionId?: string;
      };
      if (!matchesActiveSession(sessionId)) return;
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      if (runId && !activeRunIdRef.current) activeRunIdRef.current = runId;
      setStreamingReasoning((prev) => prev + delta);
    });

    es.addEventListener('boss:stream_reset', (e) => {
      const { runId, sessionId } = JSON.parse((e as MessageEvent).data) as { runId?: string; sessionId?: string };
      if (!matchesActiveSession(sessionId)) return;
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      setStreamingText('');
    });

    es.addEventListener('boss:pill', (e) => {
      const { label, runId, sessionId } = JSON.parse((e as MessageEvent).data) as {
        label: string;
        runId?: string;
        sessionId?: string;
      };
      if (!matchesActiveSession(sessionId)) return;
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      setLivePills((prev) => (prev.includes(label) ? prev : [...prev, label]));
    });

    es.addEventListener('boss:done', (e) => {
      const turn = JSON.parse((e as MessageEvent).data) as SessionTurn & { runId?: string };
      if (matchesActiveSession(turn.sessionId)) {
        if (!turn.runId || !activeRunIdRef.current || turn.runId === activeRunIdRef.current) {
          activeRunIdRef.current = null;
          setIsGenerating(false);
          setStreamingText('');
          setStreamingReasoning('');
          setLivePills([]);
        }
        setTurns((prev) => (prev.some((x) => x.turnId === turn.turnId) ? prev : [...prev, turn]));
      }
      void fetch('/api/metrics').then((r) => r.json()).then((d) => d.metrics && setMetrics(d.metrics));
      void refreshSessions();
    });

    es.addEventListener('sessions:updated', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data);
        const list = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : null;
        if (list) setSessions(list as SessionSummary[]);
      } catch {
        // ignore
      }
    });

    es.addEventListener('schedules:updated', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data);
        const list = Array.isArray(data) ? data : Array.isArray(data?.jobs) ? data.jobs : null;
        if (list) setSchedules(list as ScheduleJob[]);
      } catch {
        // ignore
      }
    });

    es.addEventListener('watchers:updated', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data);
        const list = Array.isArray(data) ? data : Array.isArray(data?.watchers) ? data.watchers : null;
        if (list) setWatchers(list as WatcherRule[]);
      } catch {
        // ignore
      }
    });

    es.addEventListener('task:created', (e) => {
      const task = JSON.parse((e as MessageEvent).data) as TaskRecord;
      setTasks((prev) => [task, ...prev.filter((x) => x.id !== task.id)]);
    });

    es.addEventListener('task:updated', (e) => {
      const task = JSON.parse((e as MessageEvent).data) as TaskRecord;
      const prevStatus = tasksStatusMapRef.current.get(task.id);
      if (
        prevStatus &&
        prevStatus !== task.status &&
        (task.status === 'completed' || task.status === 'failed') &&
        window.timeheronDesktop?.isDesktop &&
        configRef.current?.desktop?.notifyOnTaskDone !== false
      ) {
        window.timeheronDesktop.notify(
          task.status === 'completed' ? 'TimeHeron 任务已完成' : 'TimeHeron 任务未完成',
          task.title
        );
      }
      setTasks((prev) => {
        const exists = prev.some((x) => x.id === task.id);
        return exists ? prev.map((x) => (x.id === task.id ? task : x)) : [task, ...prev];
      });
    });

    es.addEventListener('approval:created', (e) => {
      const apr = JSON.parse((e as MessageEvent).data) as ApprovalRequest;
      setApprovals((prev) => [apr, ...prev.filter((x) => x.id !== apr.id)]);
      setDrawerOpen(true);
      if (window.timeheronDesktop?.isDesktop && configRef.current?.desktop?.notifyOnApproval !== false) {
        window.timeheronDesktop.notify(
          `TimeHeron 需要确认${apr.shortCode ? ` #${apr.shortCode}` : ''}`,
          apr.actionSummary
        );
      }
    });

    es.addEventListener('approval:resolved', (e) => {
      const apr = JSON.parse((e as MessageEvent).data) as ApprovalRequest;
      setApprovals((prev) => prev.map((x) => (x.id === apr.id ? apr : x)));
    });

    es.addEventListener('ideas:updated', (e) => {
      setIdeas(JSON.parse((e as MessageEvent).data) as IdeaCard[]);
    });

    es.addEventListener('artifact:created', (e) => {
      const art = JSON.parse((e as MessageEvent).data) as ArtifactRecord;
      setArtifacts((prev) => [art, ...prev.filter((x) => x.id !== art.id)]);
      if (art.taskId) {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === art.taskId
              ? { ...t, artifacts: [art, ...t.artifacts.filter((a) => a.id !== art.id)] }
              : t
          )
        );
      }
    });

    es.addEventListener('memory:updated', () => {
      void fetch('/api/memory').then((r) => r.json()).then(setMemory);
    });

    return () => es.close();
  }, [isQuickBarMode, authChecked, pinLocked, refreshAll, loadSessionHistory, refreshSessions]);

  // Multi-session actions
  const handleSelectSession = (id: string) => {
    if (id === activeSessionIdRef.current) {
      setNav('chat');
      return;
    }
    setActiveSessionId(id);
    activeSessionIdRef.current = id;
    activeRunIdRef.current = null;
    setTurns([]);
    setStreamingText('');
    setStreamingReasoning('');
    setLivePills([]);
    setIsGenerating(false);
    setNav('chat');
    void loadSessionHistory(id);
  };

  const handleCreateSession = async () => {
    try {
      const r = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!r.ok) return;
      const d = await r.json();
      const created = (d.session || d) as SessionSummary;
      if (created?.id) {
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        handleSelectSession(created.id);
      }
    } catch {
      // ignore
    }
  };

  const handleRenameSession = async (id: string, title: string) => {
    const r = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (r.ok) {
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)));
    }
  };

  const handleDeleteSession = async (id: string) => {
    if (id === 'boss') return;
    const r = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (r.ok) {
      setSessions((prev) => prev.filter((s) => s.id !== id));
      if (activeSessionIdRef.current === id) {
        handleSelectSession('boss');
      }
    }
  };

  const handleSendMessage = async (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[]
  ): Promise<{ ok: boolean; error?: string }> => {
    setIsGenerating(true);
    setStreamingText('');
    setStreamingReasoning('');
    setLivePills([]);
    const thinkingLevel = config?.roles.boss.thinkingLevel || 'auto';
    const sessionId = activeSessionIdRef.current || 'boss';
    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          sessionId,
          thinkingLevel,
          ...(images && images.length > 0 ? { images } : {}),
          ...(files && files.length > 0 ? { files } : {}),
        }),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        const errMsg = (errData as { error?: string }).error || `请求失败 (${resp.status})`;
        return { ok: false, error: errMsg };
      }
      void refreshSessions();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '网络异常，请检查服务是否运行' };
    } finally {
      if (sessionId === activeSessionIdRef.current) setIsGenerating(false);
    }
  };

  const handleRegenerateTurn = async (
    turnId: string,
    editedMessage?: string
  ): Promise<{ ok: boolean; error?: string }> => {
    setIsGenerating(true);
    setStreamingText('');
    setStreamingReasoning('');
    setLivePills([]);
    const thinkingLevel = config?.roles.boss.thinkingLevel || 'auto';
    const sessionId = activeSessionIdRef.current || 'boss';
    try {
      const resp = await fetch('/api/chat/regenerate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          turnId,
          ...(editedMessage !== undefined ? { editedMessage } : {}),
          thinkingLevel,
        }),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        return { ok: false, error: (errData as { error?: string }).error || `重新生成失败 (${resp.status})` };
      }
      await loadSessionHistory(sessionId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '请求失败' };
    } finally {
      if (sessionId === activeSessionIdRef.current) setIsGenerating(false);
    }
  };

  const handleStop = () => {
    void fetch('/api/chat/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: activeSessionIdRef.current || 'boss' }),
    });
  };

  const handleApprove = async (id: string) => {
    await fetch(`/api/approvals/${id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  };

  const handleReject = async (id: string) => {
    await fetch(`/api/approvals/${id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  };

  const handleCancelTask = async (id: string) => {
    await fetch(`/api/tasks/${id}/cancel`, { method: 'POST' });
  };

  const handleRetryTask = async (id: string) => {
    setRetryingTaskId(id);
    try {
      const r = await fetch(`/api/tasks/${id}/retry`, { method: 'POST' });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        if (d.task) {
          setTasks((prev) => [d.task as TaskRecord, ...prev.filter((t) => t.id !== (d.task as TaskRecord).id)]);
        }
      }
    } finally {
      setRetryingTaskId(null);
    }
  };

  const handleRollbackTask = async (
    id: string
  ): Promise<{ ok: boolean; error?: string; restoredCount?: number }> => {
    try {
      const r = await fetch(`/api/tasks/${id}/rollback`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) {
        const errMsg =
          d.error ||
          (Array.isArray(d.errors) && d.errors.length > 0 ? d.errors.join('；') : `撤回失败 (${r.status})`);
        return { ok: false, error: errMsg };
      }
      setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, rolledBack: true } : t)));
      return { ok: true, restoredCount: d.restoredCount ?? d.restored?.length };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '撤回失败' };
    }
  };

  const handleSteerTask = async (id: string, instruction: string) => {
    await fetch(`/api/tasks/${id}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction }),
    });
  };

  const handleAcceptIdea = async (id: string) => {
    await fetch(`/api/ideas/${id}/accept`, { method: 'POST' });
  };

  const handleDismissIdea = async (id: string) => {
    await fetch(`/api/ideas/${id}/dismiss`, { method: 'POST' });
  };

  const handlePatrolNow = async () => {
    await fetch('/api/ideas/patrol', { method: 'POST' });
    const i = await fetch('/api/ideas').then((r) => r.json());
    setIdeas(i.ideas || []);
  };

  const handleSaveConfig = async (patch: Partial<AppConfig>) => {
    const r = await fetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const d = await r.json();
    if (d.config) setConfig(d.config);
  };

  // Keep lightweight WeChat ClawBot status in sync (only when unlocked & not quickbar)
  useEffect(() => {
    if (isQuickBarMode || !authChecked || pinLocked) return;
    const loadBridge = async () => {
      try {
        const r = await fetch('/api/remote/bridges/status');
        if (!r.ok) return;
        const d = await r.json();
        const wx = d.status?.wechatClawbot;
        if (wx) {
          const nowConnected = Boolean(wx.running || wx.connected);
          setWechatConnected(nowConnected);
          // P1: When QR login transitions to connected, re-fetch full config so PatrolRemote never submits stale WeChat state!
          if (nowConnected && !prevWechatConnectedRef.current) {
            fetch('/api/config')
              .then((cr) => (cr.ok ? cr.json() : null))
              .then((cd) => {
                if (cd?.config) setConfig(cd.config);
              })
              .catch(() => {});
          }
          prevWechatConnectedRef.current = nowConnected;
          if (wx.qrSession) {
            setWechatQrSvg(wx.qrSession.qrcodeSvg || '');
            setWechatQrMsg(wx.qrSession.message || '');
            setWechatQrStatus(wx.qrSession.status || '');
          } else if (wx.running) {
            setWechatQrStatus('confirmed');
            setWechatQrMsg('已绑定个人微信，后台实时监听中！');
          }
        }
      } catch {
        // ignore transient network errors
      }
    };
    void loadBridge();
    const iv = setInterval(() => void loadBridge(), wechatModalOpen ? 1800 : 12000);
    return () => clearInterval(iv);
  }, [isQuickBarMode, authChecked, pinLocked, wechatModalOpen]);

  // FEAT-3: Global Quick Bar spotlight window (`/?mode=quickbar`)
  if (isQuickBarMode) {
    return (
      <Suspense fallback={<LazyFallback />}>
        <QuickBar />
      </Suspense>
    );
  }

  const runningTasks = tasks.filter((t) => ['running', 'waiting_approval', 'queued'].includes(t.status));
  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  const pendingApprovalCount = pendingApprovals.length;
  const activeTaskBadge = runningTasks.length + pendingApprovalCount;

  const navItems: Array<{ id: NavTab; label: string; icon: typeof MessageSquare; badge?: number }> = [
    { id: 'chat', label: '对话', icon: MessageSquare },
    { id: 'memory', label: '记忆', icon: Brain },
    { id: 'tasks', label: '交付', icon: ListTodo, badge: activeTaskBadge || undefined },
    { id: 'patrol', label: '远程', icon: Radio },
    { id: 'settings', label: '设置', icon: Sliders },
  ];

  const handleOpenWechatModal = async () => {
    setWechatModalOpen(true);
    if (!wechatConnected && !wechatQrSvg) {
      setWechatQrLoading(true);
      setWechatQrMsg('正在获取微信官方扫码二维码…');
      try {
        const r = await fetch('/api/remote/wechat/clawbot/qr-start', { method: 'POST' });
        const d = await r.json();
        if (d.ok) {
          setWechatQrSvg(d.qrcodeSvg || '');
          setWechatQrMsg(d.message || '请用手机微信扫一扫，点确认即可连上');
          setWechatQrStatus(d.status || 'wait');
        } else {
          setWechatQrMsg(d.error || '获取二维码失败，请稍后重试');
        }
      } catch (e) {
        setWechatQrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setWechatQrLoading(false);
      }
    }
  };

  const handleRefreshWechatQr = async () => {
    setWechatQrLoading(true);
    setWechatQrMsg('正在刷新微信二维码…');
    try {
      const r = await fetch('/api/remote/wechat/clawbot/qr-start', { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        setWechatQrSvg(d.qrcodeSvg || '');
        setWechatQrMsg(d.message || '请用手机微信扫一扫，点确认即可连上');
        setWechatQrStatus(d.status || 'wait');
      } else {
        setWechatQrMsg(d.error || '获取二维码失败');
      }
    } finally {
      setWechatQrLoading(false);
    }
  };

  const handleSubmitWechatVerify = async () => {
    if (!wechatVerifyCode.trim()) return;
    await fetch('/api/remote/wechat/clawbot/verify-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: wechatVerifyCode.trim() }),
    });
    setWechatVerifyCode('');
  };

  const needsApiKey = Boolean(
    config &&
      !config.providers.some(
        (p) =>
          p.enabled &&
          (Boolean(p.apiKey) ||
            p.kind === 'ollama' ||
            /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(p.baseUrl || ''))
      )
  );

  if (pinLocked) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-main)] px-6">
        <form
          onSubmit={handleUnlockPin}
          className="w-full max-w-sm rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-7 space-y-5 text-center"
        >
          <div className="w-12 h-12 rounded-2xl bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center mx-auto">
            <HeronMark className="w-7 h-7" crownColor="var(--heron-crown)" />
          </div>
          <div>
            <h1 className="font-editorial text-xl font-semibold">TimeHeron 远程访问</h1>
            <p className="text-xs text-[var(--text-muted)] mt-1">请输入访问 PIN 解锁</p>
          </div>
          <input
            type="password"
            autoFocus
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            placeholder="输入远程访问口令"
            aria-label="远程访问口令"
            className="w-full h-10 px-3.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-sm text-center outline-none focus:border-[var(--accent-ring)]"
          />
          {pinError && <div className="text-xs text-[var(--danger-text)]">{pinError}</div>}
          <button
            type="submit"
            className="w-full h-10 rounded-xl bg-[var(--accent)] text-white text-sm font-medium hover:bg-[var(--accent-hover)] apple-press cursor-pointer"
          >
            解锁进入
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-main)]">
      {/* Collapsible macOS Translucent Sidebar */}
      <nav
        aria-label="主导航"
        className={`shrink-0 apple-sidebar-glass border-r border-[var(--border-soft)] flex flex-col justify-between py-3.5 z-20 transition-[width] duration-200 ease-out ${
          sidebarCollapsed ? 'w-[60px] sm:w-[64px] items-center px-1.5 sm:px-2' : 'w-[216px] px-3'
        }`}
      >
        <div className={`flex flex-col gap-5 w-full min-h-0 flex-1 ${sidebarCollapsed ? 'items-center' : ''}`}>
          <div className={`flex items-center w-full shrink-0 ${sidebarCollapsed ? 'justify-center' : 'justify-between px-1'}`}>
            <button
              type="button"
              onClick={() => setNav('chat')}
              aria-label="返回 TimeHeron 对话"
              title="TimeHeron · 时间鹤"
              className="flex items-center gap-2.5 min-w-0 cursor-pointer rounded-xl py-0.5 pr-1 hover:opacity-90 transition-opacity"
            >
              <span className="w-8 h-8 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center shrink-0 shadow-2xs">
                <HeronMark className="w-[19px] h-[19px]" crownColor="var(--heron-crown)" />
              </span>
              {!sidebarCollapsed && (
                <span className="font-editorial text-[15px] font-semibold text-[var(--text-main)] truncate">
                  TimeHeron
                </span>
              )}
            </button>

            {!sidebarCollapsed && (
              <button
                type="button"
                onClick={() => setSidebarCollapsed(true)}
                aria-label="收起侧边栏"
                title="收起侧边栏 (⌘\)"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer shrink-0"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex flex-col gap-1 w-full shrink-0">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = nav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setNav(item.id)}
                  aria-current={active ? 'page' : undefined}
                  aria-label={item.label}
                  title={
                    sidebarCollapsed
                      ? item.id === 'settings'
                        ? `${item.label} (⌘,)`
                        : item.label
                      : item.id === 'settings'
                        ? '设置 (⌘,)'
                        : undefined
                  }
                  className={`relative w-full rounded-[10px] font-medium transition-colors cursor-pointer apple-press ${
                    sidebarCollapsed
                      ? 'h-10 flex items-center justify-center'
                      : 'h-9 px-2.5 flex items-center justify-between gap-2.5 text-[13.5px]'
                  } ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/80 hover:text-[var(--text-main)]'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-[17px] h-[17px] shrink-0 ${active ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'}`}
                      strokeWidth={active ? 2.1 : 1.75}
                    />
                    {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                  </span>
                  {item.badge ? (
                    <span
                      className={`${
                        sidebarCollapsed
                          ? 'absolute top-1 right-1.5 min-w-4 h-4 px-1 text-[10px]'
                          : 'min-w-[20px] h-[18px] px-1.5 text-[11px]'
                      } rounded-full bg-[var(--accent)] text-white flex items-center justify-center font-semibold tabular-nums`}
                    >
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* UX-1: Clean Multi-Session List in Expanded Sidebar */}
          {!sidebarCollapsed && (
            <div className="flex flex-col gap-1 min-h-0 flex-1 pt-2 border-t border-[var(--border-soft)]">
              <div className="flex items-center justify-between px-2 py-1">
                <span className="text-[11px] font-semibold text-[var(--text-muted)]">话题</span>
                {!showHeaderNewSession && (
                  <button
                    type="button"
                    onClick={() => void handleCreateSession()}
                    aria-label="新建话题"
                    title="新话题"
                    className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--accent-text)] hover:bg-[var(--bg-subtle)] cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-y-auto muse-scroll space-y-0.5 pr-0.5">
                {sessions.slice(0, 12).map((s) => {
                  const selected = nav === 'chat' && s.id === activeSessionId;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => handleSelectSession(s.id)}
                      className={`w-full text-left h-8 px-2.5 rounded-lg text-xs truncate transition-colors cursor-pointer ${
                        selected
                          ? 'bg-[var(--bg-subtle)] text-[var(--text-main)] font-medium'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/60 hover:text-[var(--text-main)]'
                      }`}
                      title={s.title}
                    >
                      {s.title}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className={`flex items-center gap-1 w-full pt-2 border-t border-[var(--border-soft)] shrink-0 ${sidebarCollapsed ? 'flex-col' : 'justify-between px-1'}`}>
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="展开侧边栏"
              title="展开侧边栏 (⌘\)"
              className="w-9 h-9 rounded-[10px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setThemeOverride(theme === 'dark' ? 'light' : 'dark')}
            aria-label={theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
            title={theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
            className={`rounded-[10px] flex items-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer ${
              sidebarCollapsed ? 'w-9 h-9 justify-center' : 'h-8 px-2.5 gap-2 text-xs font-medium'
            }`}
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            {!sidebarCollapsed && <span>{theme === 'dark' ? '浅色外观' : '深色外观'}</span>}
          </button>
        </div>
      </nav>

      {/* Main Content Workspace */}
      <div className="flex-1 flex min-w-0 relative overflow-hidden">
        {nav === 'chat' && (
          <>
            <ChatHall
              turns={turns}
              sessions={sessions}
              activeSessionId={activeSessionId}
              streamingText={streamingText}
              streamingReasoning={streamingReasoning}
              livePills={livePills}
              isGenerating={isGenerating}
              ideas={ideas}
              drawerOpen={drawerOpen}
              runningTasks={runningTasks}
              pendingApprovalCount={pendingApprovalCount}
              totalTaskCount={tasks.length}
              permissionMode={config?.permissionMode || 'balanced'}
              thinkingLevel={config?.roles.boss.thinkingLevel || 'auto'}
              ttsMode={config?.voice?.ttsMode || 'browser'}
              ttsVoice={config?.voice?.ttsVoice}
              onSelectSession={handleSelectSession}
              onCreateSession={handleCreateSession}
              showHeaderNewSession={showHeaderNewSession}
              onRenameSession={handleRenameSession}
              onDeleteSession={handleDeleteSession}
              onChangeThinkingLevel={(level: ThinkingLevel) => {
                if (!config) return;
                void handleSaveConfig({
                  roles: {
                    ...config.roles,
                    boss: { ...config.roles.boss, thinkingLevel: level },
                  },
                });
              }}
              onTogglePermissionMode={() => {
                const cur = config?.permissionMode || 'balanced';
                const next = cur === 'autonomous' ? 'balanced' : 'autonomous';
                void handleSaveConfig({ permissionMode: next });
              }}
              onToggleDrawer={() => setDrawerOpen((v) => !v)}
              onOpenMemory={() => setNav('memory')}
              config={config}
              onSaveConfig={handleSaveConfig}
              needsApiKey={needsApiKey}
              onOpenSettings={() => {
                setSettingsInitialTab('providers');
                setNav('settings');
              }}
              wechatConnected={wechatConnected}
              onOpenWechatQr={() => void handleOpenWechatModal()}
              onOpenBrowser={() => setBrowserModalOpen(true)}
              onSendMessage={handleSendMessage}
              onRegenerateTurn={handleRegenerateTurn}
              onStop={handleStop}
              onSteerTask={handleSteerTask}
              onCancelTask={handleCancelTask}
              onAcceptIdea={handleAcceptIdea}
              onDismissIdea={handleDismissIdea}
              onPatrolNow={handlePatrolNow}
            />

            {drawerOpen && (
              <>
                <div
                  className="fixed inset-0 bg-black/15 backdrop-blur-[1px] z-20 lg:hidden"
                  onClick={() => setDrawerOpen(false)}
                />
                <TaskDrawer
                  tasks={tasks}
                  approvals={approvals}
                  softCap={config?.budgets.workerMaxTokens ?? 24000}
                  advancedMode={Boolean(config?.advancedMode)}
                  onClose={() => setDrawerOpen(false)}
                  onApprove={handleApprove}
                  onReject={handleReject}
                  onCancelTask={handleCancelTask}
                  onRetryTask={handleRetryTask}
                  onRollbackTask={handleRollbackTask}
                  onSteerTask={handleSteerTask}
                  onOpenArtifact={setModalArtifact}
                  onViewAllTasks={() => {
                    setDrawerOpen(false);
                    setNav('tasks');
                  }}
                />
              </>
            )}
          </>
        )}

        {nav === 'tasks' && (
          <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-7 muse-scroll">
            <div className="max-w-5xl mx-auto space-y-6">
              <div>
                <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">交付</h1>
              </div>

              {/* P1-9: Direct Approval Cards at Top of Delivery Page */}
              {pendingApprovals.length > 0 && (
                <div className="space-y-3">
                  <div className="text-[13.5px] font-semibold text-[var(--amber-text)] tabular-nums">
                    待你确认 ({pendingApprovals.length})
                  </div>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {pendingApprovals.map((apr) => (
                      <ApprovalCard
                        key={apr.id}
                        apr={apr}
                        onApprove={handleApprove}
                        onReject={handleReject}
                      />
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {tasks.length === 0 ? (
                  <div className="col-span-full bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-12 text-center text-[13px] text-[var(--text-muted)]">
                    暂无后台任务
                  </div>
                ) : (
                  tasks.map((t) => {
                    const statusLabel =
                      t.status === 'running'
                        ? '进行中'
                        : t.status === 'waiting_approval'
                          ? '待确认'
                          : t.status === 'completed'
                            ? '已办妥'
                            : t.status === 'failed'
                              ? '未完成'
                              : t.status === 'cancelled'
                                ? '已取消'
                                : t.status === 'paused'
                                  ? '已暂停'
                                  : '排队中';
                    const canCancel = t.status === 'running' || t.status === 'waiting_approval' || t.status === 'queued';
                    const canRetry = t.status === 'failed' || t.status === 'cancelled' || t.status === 'paused';

                    return (
                      <div
                        key={t.id}
                        className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3 shadow-[var(--shadow-card)]"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-semibold text-[14px] text-[var(--text-main)]">{t.title}</div>
                            <div className="text-[12.5px] text-[var(--text-muted)] mt-1 line-clamp-2 leading-relaxed">
                              {t.goal}
                            </div>
                          </div>
                          <span
                            className={`text-[11.5px] px-2.5 py-0.5 rounded-full shrink-0 font-medium ${
                              t.status === 'failed'
                                ? 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                                : t.status === 'completed'
                                  ? 'bg-[var(--sage-soft)] text-[var(--sage-text)]'
                                  : t.status === 'waiting_approval'
                                    ? 'bg-[var(--amber-bg)] text-[var(--amber-text)]'
                                    : t.status === 'running'
                                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                                      : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                            }`}
                          >
                            {statusLabel}
                          </span>
                        </div>

                        {t.error && (
                          <div className="flex items-start gap-1.5 px-3 py-2 rounded-xl bg-[var(--danger-soft)] text-xs text-[var(--danger-text)] leading-relaxed break-words">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{t.error}</span>
                          </div>
                        )}

                        <div className="text-[12px] text-[var(--text-muted)] tabular-nums">
                          {config?.advancedMode
                            ? `执行 ${t.currentStep} 步 · 峰值 ${(t.peakContextTokens / 1000).toFixed(1)}K · 压缩 ${t.compactionCount} 次 · 省下 ~${(t.tokensSavedEstimate / 1000).toFixed(1)}K tokens`
                            : `共处理 ${t.currentStep} 步`}
                        </div>

                        {t.artifacts.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-0.5">
                            {t.artifacts.map((a) => (
                              <button
                                key={a.id}
                                type="button"
                                onClick={() => setModalArtifact(a)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-[var(--bg-subtle)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] text-xs font-medium cursor-pointer transition-colors apple-press"
                              >
                                <FileText className="w-3.5 h-3.5 text-[var(--accent-text)]" /> {a.title}
                              </button>
                            ))}
                          </div>
                        )}

                        <TaskSnapshotsSection task={t} onRollbackTask={handleRollbackTask} />

                        {(canRetry || canCancel) && (
                          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[var(--border-soft)]">
                            {canRetry && (
                              <button
                                type="button"
                                disabled={retryingTaskId === t.id}
                                onClick={() => void handleRetryTask(t.id)}
                                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-text)] hover:opacity-80 disabled:opacity-40 cursor-pointer"
                              >
                                <RotateCcw className={`w-3.5 h-3.5 ${retryingTaskId === t.id ? 'animate-spin' : ''}`} />
                                {retryingTaskId === t.id ? '重试中…' : '重新执行'}
                              </button>
                            )}
                            {canCancel && (
                              <button
                                type="button"
                                onClick={() => void handleCancelTask(t.id)}
                                className="inline-flex items-center gap-1 text-xs text-[var(--danger-text)] hover:opacity-80 cursor-pointer"
                              >
                                <Ban className="w-3.5 h-3.5" /> {t.status === 'queued' ? '取消排队' : '停止'}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {artifacts.length > 0 && (
                <div className="space-y-3 pt-2">
                  <h2 className="text-[14px] font-semibold text-[var(--text-main)]">全部交付文档 ({artifacts.length})</h2>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {artifacts.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setModalArtifact(a)}
                        className="text-left p-4 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] shadow-[var(--shadow-card)] space-y-1.5 cursor-pointer transition-colors apple-press"
                      >
                        <div className="text-[13.5px] font-medium text-[var(--text-main)] flex items-center gap-1.5">
                          <FileText className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
                          <span className="truncate">{a.title}</span>
                        </div>
                        <div className="text-[12px] text-[var(--text-muted)] tabular-nums">
                          {a.kind.toUpperCase()} · {new Date(a.createdAt).toLocaleString('zh-CN')}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {nav === 'memory' && (
          <Suspense fallback={<LazyFallback />}>
            <MemoryStudio
              memory={memory}
              advancedMode={Boolean(config?.advancedMode)}
              onSaveConfig={handleSaveConfig}
              onRefresh={refreshAll}
            />
          </Suspense>
        )}

        {nav === 'patrol' && (
          <Suspense fallback={<LazyFallback />}>
            <PatrolRemote
              config={config}
              ideas={ideas}
              schedules={schedules}
              watchers={watchers}
              advancedMode={Boolean(config?.advancedMode)}
              onSaveConfig={handleSaveConfig}
              onPatrolNow={handlePatrolNow}
              onRefreshAll={refreshAll}
            />
          </Suspense>
        )}

        {nav === 'settings' && (
          <Suspense fallback={<LazyFallback />}>
            <SettingsCenter
              config={config}
              metrics={metrics}
              initialTab={settingsInitialTab}
              onSaveConfig={handleSaveConfig}
            />
          </Suspense>
        )}
      </div>

      {modalArtifact && (
        <Suspense fallback={<LazyFallback />}>
          <ArtifactModal artifact={modalArtifact} onClose={() => setModalArtifact(null)} />
        </Suspense>
      )}

      {/* 1-Click Personal WeChat ClawBot QR Connect Modal */}
      {wechatModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="wechat-modal-title"
          className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setWechatModalOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-[22px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-6 space-y-4 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-left">
                <h2 id="wechat-modal-title" className="font-editorial text-[17px] font-semibold text-[var(--text-main)]">
                  连接微信
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setWechatModalOpen(false)}
                aria-label="关闭弹窗"
                className="w-7 h-7 rounded-lg hover:bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-main)] flex items-center justify-center cursor-pointer transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {wechatConnected && wechatQrStatus !== 'wait' && wechatQrStatus !== 'scaned' ? (
              <div className="py-5 space-y-3">
                <div className="w-12 h-12 rounded-full bg-[var(--sage-soft)] text-[var(--sage-text)] flex items-center justify-center mx-auto text-xl font-bold">
                  ✓
                </div>
                <div className="text-sm font-semibold text-[var(--text-main)]">微信已连接</div>
                <div className="flex justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleRefreshWechatQr()}
                    className="px-3 py-1.5 rounded-[10px] border border-[var(--border-soft)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer apple-press"
                  >
                    重新扫码
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWechatModalOpen(false);
                      setNav('patrol');
                    }}
                    className="px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                  >
                    管理通道
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {wechatQrSvg && !wechatQrLoading ? (
                  <div className="w-52 h-52 mx-auto rounded-2xl bg-white border border-black/10 p-2.5 flex items-center justify-center shadow-2xs">
                    <div className="w-full h-full" dangerouslySetInnerHTML={{ __html: wechatQrSvg }} />
                  </div>
                ) : (
                  <div className="w-52 h-52 mx-auto rounded-2xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] p-2.5 flex items-center justify-center">
                    <span className="text-xs text-[var(--text-secondary)]">
                      {wechatQrLoading ? '获取二维码中…' : '点击下方按钮获取二维码'}
                    </span>
                  </div>
                )}

                <div className="text-xs font-medium text-[var(--text-main)]">
                  {wechatQrMsg || '微信扫码确认连接'}
                </div>

                {wechatQrStatus === 'need_verifycode' && (
                  <div className="flex gap-2">
                    <input
                      value={wechatVerifyCode}
                      onChange={(e) => setWechatVerifyCode(e.target.value)}
                      placeholder="输入手机微信显示的验证码"
                      className="flex-1 h-9 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSubmitWechatVerify()}
                      className="px-3 h-9 rounded-[10px] bg-[var(--accent)] text-white text-xs hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                    >
                      提交
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between pt-2.5 border-t border-[var(--border-soft)] text-xs">
                  <button
                    type="button"
                    onClick={() => void handleRefreshWechatQr()}
                    disabled={wechatQrLoading}
                    className="text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer"
                  >
                    刷新二维码
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWechatModalOpen(false);
                      setNav('patrol');
                    }}
                    className="text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    更多通道 →
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {browserModalOpen && (
        <Suspense fallback={<LazyFallback />}>
          <BrowserControlModal onClose={() => setBrowserModalOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}

export default App;
