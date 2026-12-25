import { useCallback, useEffect, useRef, useState } from 'react';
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
} from 'lucide-react';
import type {
  AppConfig,
  ApprovalRequest,
  ArtifactRecord,
  IdeaCard,
  ImageAttachment,
  MemorySnapshot,
  SessionTurn,
  TaskRecord,
  ThinkingLevel,
  UsageMetrics,
} from './types';
import { ChatHall } from './components/ChatHall';
import { TaskDrawer } from './components/TaskDrawer';
import { MemoryStudio } from './components/MemoryStudio';
import { PatrolRemote } from './components/PatrolRemote';
import { SettingsCenter } from './components/SettingsCenter';
import { ArtifactModal } from './components/ArtifactModal';
import { BrowserControlModal } from './components/BrowserControlModal';
import { HeronMark } from './components/HeronMark';

type NavTab = 'chat' | 'memory' | 'tasks' | 'patrol' | 'settings';

export function App() {
  const [nav, setNav] = useState<NavTab>('chat');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.innerWidth < 900;
  });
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

  const [turns, setTurns] = useState<SessionTurn[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [ideas, setIdeas] = useState<IdeaCard[]>([]);
  const [memory, setMemory] = useState<MemorySnapshot | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [metrics, setMetrics] = useState<UsageMetrics | null>(null);
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);

  const [streamingText, setStreamingText] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [livePills, setLivePills] = useState<string[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [modalArtifact, setModalArtifact] = useState<ArtifactRecord | null>(null);
  const [pinLocked, setPinLocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');
  const [wechatModalOpen, setWechatModalOpen] = useState(false);
  const [wechatConnected, setWechatConnected] = useState(false);
  const [wechatQrSvg, setWechatQrSvg] = useState('');
  const [wechatQrMsg, setWechatQrMsg] = useState('');
  const [wechatQrStatus, setWechatQrStatus] = useState('');
  const [wechatQrLoading, setWechatQrLoading] = useState(false);
  const [wechatVerifyCode, setWechatVerifyCode] = useState('');
  const activeRunIdRef = useRef<string | null>(null);

  // Follow system appearance automatically unless user explicitly overrides (Apple HIG: dark-mode.md)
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
  }, [wechatModalOpen, browserModalOpen, modalArtifact, drawerOpen]);

  const refreshAll = useCallback(async () => {
    const authResp = await fetch('/api/auth/status').then((r) => r.json()).catch(() => ({ locked: false }));
    if (authResp.locked) {
      setPinLocked(true);
      return;
    }
    setPinLocked(false);
    const [h, t, a, i, m, c, mt, ar] = await Promise.all([
      fetch('/api/chat/history').then((r) => r.json()),
      fetch('/api/tasks').then((r) => r.json()),
      fetch('/api/approvals').then((r) => r.json()),
      fetch('/api/ideas').then((r) => r.json()),
      fetch('/api/memory').then((r) => r.json()),
      fetch('/api/config').then((r) => r.json()),
      fetch('/api/metrics').then((r) => r.json()),
      fetch('/api/artifacts').then((r) => r.json()),
    ]);
    setTurns(h.turns || []);
    setTasks(t.tasks || []);
    setApprovals(a.approvals || []);
    setIdeas(i.ideas || []);
    setMemory(m);
    setConfig(c.config);
    setMetrics(mt.metrics);
    setArtifacts(ar.artifacts || []);
  }, []);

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

  useEffect(() => {
    void refreshAll();
    const es = new EventSource('/api/events');

    es.addEventListener('boss:turn', (e) => {
      const turn = JSON.parse((e as MessageEvent).data) as SessionTurn & { runId?: string };
      if (turn.role === 'user' && turn.runId) {
        activeRunIdRef.current = turn.runId;
      }
      setTurns((prev) => (prev.some((x) => x.turnId === turn.turnId) ? prev : [...prev, turn]));
    });
    es.addEventListener('boss:token', (e) => {
      const { delta, runId } = JSON.parse((e as MessageEvent).data) as { delta: string; runId?: string };
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      if (runId && !activeRunIdRef.current) activeRunIdRef.current = runId;
      setStreamingText((prev) => prev + delta);
    });
    es.addEventListener('boss:reasoning', (e) => {
      const { delta, runId } = JSON.parse((e as MessageEvent).data) as { delta: string; runId?: string };
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      if (runId && !activeRunIdRef.current) activeRunIdRef.current = runId;
      setStreamingReasoning((prev) => prev + delta);
    });
    es.addEventListener('boss:stream_reset', (e) => {
      const { runId } = JSON.parse((e as MessageEvent).data) as { runId?: string };
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      setStreamingText('');
    });
    es.addEventListener('boss:pill', (e) => {
      const { label, runId } = JSON.parse((e as MessageEvent).data) as { label: string; runId?: string };
      if (runId && activeRunIdRef.current && runId !== activeRunIdRef.current) return;
      setLivePills((prev) => (prev.includes(label) ? prev : [...prev, label]));
    });
    es.addEventListener('boss:done', (e) => {
      const turn = JSON.parse((e as MessageEvent).data) as SessionTurn & { runId?: string };
      if (!turn.runId || !activeRunIdRef.current || turn.runId === activeRunIdRef.current) {
        activeRunIdRef.current = null;
        setIsGenerating(false);
        setStreamingText('');
        setStreamingReasoning('');
        setLivePills([]);
      }
      setTurns((prev) => (prev.some((x) => x.turnId === turn.turnId) ? prev : [...prev, turn]));
      void fetch('/api/metrics').then((r) => r.json()).then((d) => setMetrics(d.metrics));
    });
    es.addEventListener('task:created', (e) => {
      const task = JSON.parse((e as MessageEvent).data) as TaskRecord;
      setTasks((prev) => [task, ...prev.filter((x) => x.id !== task.id)]);
    });
    es.addEventListener('task:updated', (e) => {
      const task = JSON.parse((e as MessageEvent).data) as TaskRecord;
      setTasks((prev) => prev.map((x) => (x.id === task.id ? task : x)));
    });
    es.addEventListener('approval:created', (e) => {
      const apr = JSON.parse((e as MessageEvent).data) as ApprovalRequest;
      setApprovals((prev) => [apr, ...prev.filter((x) => x.id !== apr.id)]);
      // Auto-reveal floating task drawer whenever a yellow approval needs user action!
      setDrawerOpen(true);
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
  }, [refreshAll]);

  const handleSendMessage = async (message: string, images?: ImageAttachment[]) => {
    setIsGenerating(true);
    setStreamingText('');
    setStreamingReasoning('');
    setLivePills([]);
    const thinkingLevel = config?.roles.boss.thinkingLevel || 'auto';
    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          thinkingLevel,
          ...(images && images.length > 0 ? { images } : {}),
        }),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error((errData as { error?: string }).error || `请求失败 (${resp.status})`);
      }
    } catch (err) {
      console.error('[TimeHeron Chat Error]', err);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleStop = () => {
    void fetch('/api/chat/stop', { method: 'POST' });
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

  const runningTasks = tasks.filter((t) => ['running', 'waiting_approval', 'queued'].includes(t.status));
  const pendingApprovalCount = approvals.filter((a) => a.status === 'pending').length;
  const activeTaskBadge = runningTasks.length + pendingApprovalCount;

  const navItems: Array<{ id: NavTab; label: string; icon: typeof MessageSquare; badge?: number }> = [
    { id: 'chat', label: '对话', icon: MessageSquare },
    { id: 'memory', label: '记忆', icon: Brain },
    { id: 'tasks', label: '交付', icon: ListTodo, badge: activeTaskBadge || undefined },
    { id: 'patrol', label: '远程', icon: Radio },
    { id: 'settings', label: '设置', icon: Sliders },
  ];

  // Keep lightweight WeChat ClawBot status in sync (and poll faster while QR modal is open)
  useEffect(() => {
    const loadBridge = async () => {
      try {
        const r = await fetch('/api/remote/bridges/status');
        const d = await r.json();
        const wx = d.status?.wechatClawbot;
        if (wx) {
          setWechatConnected(Boolean(wx.running || wx.connected));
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
  }, [wechatModalOpen]);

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
      !config.providers.some((p) => (p.enabled && Boolean(p.apiKey)) || (p.enabled && p.kind === 'ollama'))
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
      {/* Collapsible macOS Translucent Sidebar (Apple HIG: sidebars.md & liquid-glass.md) */}
      <nav
        aria-label="主导航"
        className={`shrink-0 apple-sidebar-glass border-r border-[var(--border-soft)] flex flex-col justify-between py-3.5 z-20 transition-[width] duration-200 ease-out ${
          sidebarCollapsed ? 'w-[64px] items-center px-2' : 'w-[216px] px-3'
        }`}
      >
        <div className={`flex flex-col gap-5 w-full ${sidebarCollapsed ? 'items-center' : ''}`}>
          {/* Brand Lockup + Collapse Button */}
          <div className={`flex items-center w-full ${sidebarCollapsed ? 'justify-center' : 'justify-between px-1'}`}>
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

          {/* Primary Navigation Items */}
          <div className="flex flex-col gap-1 w-full">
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
        </div>

        {/* Quiet Sidebar Footer: Expand + Appearance */}
        <div className={`flex items-center gap-1 w-full pt-2 border-t border-[var(--border-soft)] ${sidebarCollapsed ? 'flex-col' : 'justify-between px-1'}`}>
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
              needsApiKey={needsApiKey}
              onOpenSettings={() => setNav('settings')}
              wechatConnected={wechatConnected}
              onOpenWechatQr={() => void handleOpenWechatModal()}
              onOpenBrowser={() => setBrowserModalOpen(true)}
              onSendMessage={handleSendMessage}
              onStop={handleStop}
              onAcceptIdea={handleAcceptIdea}
              onDismissIdea={handleDismissIdea}
              onPatrolNow={handlePatrolNow}
            />

            {/* Floating Slide-Over Task & Approval Drawer (zero wasted whitespace when idle!) */}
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
                  onClose={() => setDrawerOpen(false)}
                  onApprove={handleApprove}
                  onReject={handleReject}
                  onCancelTask={handleCancelTask}
                  onSteerTask={handleSteerTask}
                  onOpenArtifact={setModalArtifact}
                />
              </>
            )}
          </>
        )}

        {nav === 'tasks' && (
          <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
            <div className="max-w-5xl mx-auto space-y-6">
              <div>
                <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">交付</h1>
              </div>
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
                    return (
                      <div
                        key={t.id}
                        className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-3 shadow-[var(--shadow-card)]"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-semibold text-[14px] text-[var(--text-main)]">{t.title}</div>
                            <div className="text-[12.5px] text-[var(--text-muted)] mt-1 line-clamp-2 leading-relaxed">{t.goal}</div>
                          </div>
                          <span className="text-[11.5px] px-2.5 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0 font-medium">
                            {statusLabel}
                          </span>
                        </div>
                        <div className="text-[12px] text-[var(--text-muted)] tabular-nums">
                          执行 {t.currentStep} 步 · 峰值 {(t.peakContextTokens / 1000).toFixed(1)}K · 压缩 {t.compactionCount} 次 · 省下 ~{(t.tokensSavedEstimate / 1000).toFixed(1)}K tokens
                        </div>
                        {t.artifacts.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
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

        {nav === 'memory' && <MemoryStudio memory={memory} onRefresh={refreshAll} />}

        {nav === 'patrol' && (
          <PatrolRemote
            config={config}
            ideas={ideas}
            onSaveConfig={handleSaveConfig}
            onPatrolNow={handlePatrolNow}
            onRefreshAll={refreshAll}
          />
        )}

        {nav === 'settings' && (
          <SettingsCenter config={config} metrics={metrics} onSaveConfig={handleSaveConfig} />
        )}
      </div>

      {modalArtifact && <ArtifactModal artifact={modalArtifact} onClose={() => setModalArtifact(null)} />}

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
                <div className="w-52 h-52 mx-auto rounded-2xl bg-white border border-black/10 p-2.5 flex items-center justify-center shadow-2xs">
                  {wechatQrLoading ? (
                    <span className="text-xs text-neutral-600">获取二维码中…</span>
                  ) : wechatQrSvg ? (
                    <div className="w-full h-full" dangerouslySetInnerHTML={{ __html: wechatQrSvg }} />
                  ) : (
                    <span className="text-xs text-neutral-600">点击下方按钮获取二维码</span>
                  )}
                </div>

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
      {browserModalOpen && <BrowserControlModal onClose={() => setBrowserModalOpen(false)} />}
    </div>
  );
}

export default App;
