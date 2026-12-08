import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquare, ListTodo, Brain, Radio, Sliders, FileText, Sun, Moon } from 'lucide-react';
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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [browserModalOpen, setBrowserModalOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    return localStorage.getItem('muse_theme') === 'dark' ? 'dark' : 'light';
  });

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

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('muse_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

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
            <HeronMark className="w-7 h-7" crownColor="var(--accent)" />
          </div>
          <div>
            <h1 className="font-editorial text-xl font-bold">TimeHeron 远程访问</h1>
            <p className="text-xs text-[var(--text-muted)] mt-1">已开启公网口令保护，请输入访问 PIN 解锁</p>
          </div>
          <input
            type="password"
            autoFocus
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            placeholder="输入远程访问口令"
            className="w-full h-10 px-3.5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-sm text-center outline-none focus:border-[var(--accent)]"
          />
          {pinError && <div className="text-xs text-red-500">{pinError}</div>}
          <button
            type="submit"
            className="w-full h-10 rounded-xl bg-[var(--accent)] text-white text-sm font-medium hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            解锁进入
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-main)]">
      {/* Slim Editorial Left Rail */}
      <nav className="w-[68px] shrink-0 bg-[var(--bg-surface)] border-r border-[var(--border-soft)] flex flex-col items-center py-4 justify-between z-20">
        <div className="flex flex-col items-center gap-6 w-full">
          <button
            type="button"
            onClick={() => setNav('chat')}
            title="TimeHeron · 时间鹤"
            className="w-10 h-10 rounded-2xl bg-[var(--text-main)] text-[var(--bg-surface)] flex items-center justify-center shadow-xs cursor-pointer transition-transform hover:scale-105"
          >
            <HeronMark className="w-6 h-6" crownColor="var(--accent)" />
          </button>

          <div className="flex flex-col gap-1.5 w-full px-2">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = nav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setNav(item.id)}
                  className={`relative w-full py-2.5 rounded-xl flex flex-col items-center gap-1 text-[11px] font-medium transition-all cursor-pointer ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Icon className="w-[18px] h-[18px]" strokeWidth={active ? 2.1 : 1.75} />
                  <span>{item.label}</span>
                  {item.badge ? (
                    <span className="absolute top-1 right-1.5 min-w-4 h-4 px-1 rounded-full bg-[var(--accent)] text-white text-[10px] flex items-center justify-center font-semibold">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {/* Theme Switcher */}
        <button
          type="button"
          onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          title={theme === 'dark' ? '切换暖纸日间模式' : '切换深夜暖炭模式'}
          className="w-9 h-9 rounded-xl flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
        >
          {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>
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
                <h1 className="font-editorial text-2xl font-bold text-[var(--text-main)]">后台任务与交付件</h1>
                <p className="text-xs text-[var(--text-muted)] mt-1">
                  所有异步调研、文件生成与文档交付记录都沉淀在这里
                </p>
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {tasks.length === 0 ? (
                  <div className="col-span-full bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-10 text-center text-sm text-[var(--text-muted)]">
                    还没有后台任务记录。需要深度调研或写正式报告时，直接在对话里交代即可。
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
                            <div className="font-semibold text-sm text-[var(--text-main)]">{t.title}</div>
                            <div className="text-xs text-[var(--text-muted)] mt-1 line-clamp-2 leading-relaxed">{t.goal}</div>
                          </div>
                          <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0">
                            {statusLabel}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          执行 {t.currentStep} 步 · 峰值 {(t.peakContextTokens / 1000).toFixed(1)}K · 压缩 {t.compactionCount} 次 · 省下 ~{(t.tokensSavedEstimate / 1000).toFixed(1)}K tokens
                        </div>
                        {t.artifacts.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {t.artifacts.map((a) => (
                              <button
                                key={a.id}
                                onClick={() => setModalArtifact(a)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--bg-subtle)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] text-xs font-medium cursor-pointer transition-colors"
                              >
                                <FileText className="w-3.5 h-3.5 text-[var(--accent)]" /> {a.title}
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
                  <h2 className="text-sm font-semibold text-[var(--text-main)]">全部交付文档 ({artifacts.length})</h2>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {artifacts.map((a) => (
                      <button
                        key={a.id}
                        onClick={() => setModalArtifact(a)}
                        className="text-left p-4 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] shadow-[var(--shadow-card)] space-y-1.5 cursor-pointer transition-colors"
                      >
                        <div className="text-sm font-medium text-[var(--text-main)] flex items-center gap-1.5">
                          <FileText className="w-4 h-4 text-[var(--accent)] shrink-0" />
                          <span className="truncate">{a.title}</span>
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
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
          className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setWechatModalOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-6 space-y-4 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-left">
                <h2 className="font-editorial text-lg font-bold text-[var(--text-main)]">扫码连接个人微信</h2>
                <p className="text-[11px] text-[var(--text-muted)]">官方 ClawBot (iLink) 协议 · 免内网穿透</p>
              </div>
              <button
                type="button"
                onClick={() => setWechatModalOpen(false)}
                className="w-7 h-7 rounded-lg hover:bg-[var(--bg-subtle)] text-[var(--text-muted)] flex items-center justify-center cursor-pointer"
              >
                ✕
              </button>
            </div>

            {wechatConnected && wechatQrStatus !== 'wait' && wechatQrStatus !== 'scaned' ? (
              <div className="py-5 space-y-3">
                <div className="w-12 h-12 rounded-full bg-[var(--sage-soft)] text-[var(--sage)] flex items-center justify-center mx-auto text-xl font-bold">
                  ✓
                </div>
                <div className="text-sm font-semibold text-[var(--text-main)]">个人微信已连接在线</div>
                <p className="text-xs text-[var(--text-muted)]">
                  直接在手机微信里给它发消息，就能随时远程派活、查记忆、看进度。
                </p>
                <div className="flex justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleRefreshWechatQr()}
                    className="px-3 py-1.5 rounded-xl border border-[var(--border-soft)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
                  >
                    重新扫码
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWechatModalOpen(false);
                      setNav('patrol');
                    }}
                    className="px-3.5 py-1.5 rounded-xl bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer"
                  >
                    管理远程通道
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="w-52 h-52 mx-auto rounded-2xl bg-white border border-black/10 p-2.5 flex items-center justify-center shadow-2xs">
                  {wechatQrLoading ? (
                    <span className="text-xs text-neutral-500">获取二维码中…</span>
                  ) : wechatQrSvg ? (
                    <div className="w-full h-full" dangerouslySetInnerHTML={{ __html: wechatQrSvg }} />
                  ) : (
                    <span className="text-xs text-neutral-500">点击下方按钮获取二维码</span>
                  )}
                </div>

                <div className="text-xs font-medium text-[var(--text-main)]">
                  {wechatQrMsg || '请用手机微信扫一扫，点确认即可连上'}
                </div>

                {wechatQrStatus === 'need_verifycode' && (
                  <div className="flex gap-2">
                    <input
                      value={wechatVerifyCode}
                      onChange={(e) => setWechatVerifyCode(e.target.value)}
                      placeholder="输入手机微信显示的验证码"
                      className="flex-1 h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSubmitWechatVerify()}
                      className="px-3 h-9 rounded-xl bg-[var(--accent)] text-white text-xs cursor-pointer"
                    >
                      提交
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between pt-2 border-t border-[var(--border-soft)] text-[11px]">
                  <button
                    type="button"
                    onClick={() => void handleRefreshWechatQr()}
                    disabled={wechatQrLoading}
                    className="text-[var(--text-muted)] hover:text-[var(--accent)] cursor-pointer"
                  >
                    刷新二维码
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWechatModalOpen(false);
                      setNav('patrol');
                    }}
                    className="text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    配置 QQ / 飞书 / Telegram →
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
