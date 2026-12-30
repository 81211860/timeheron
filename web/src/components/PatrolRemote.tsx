import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  Smartphone,
  Send,
  RefreshCw,
  Plus,
  X,
  Copy,
  Check,
  Globe,
  Lock,
  MessageCircle,
  QrCode,
  Unlink,
  AlarmClock,
  Play,
  Trash2,
  Pencil,
  Eye,
  Folder,
} from 'lucide-react';
import type { AppConfig, IdeaCard, ScheduleJob, WatcherRule } from '../types';
import { describeCronZh, isMaskedSecretValue } from '../utils';
import { ConfirmDialog } from './ConfirmDialog';

interface BridgeStatus {
  wechatClawbot: {
    connected: boolean;
    running: boolean;
    botId: string;
    userId: string;
    lastError: string;
    qrSession: null | {
      status: string;
      message: string;
      qrcodeUrl: string;
      qrcodeSvg: string;
    };
  };
  qqWebsocket: { running: boolean; connected: boolean; lastError: string };
  telegramPolling: { running: boolean; lastError: string };
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '每天 8:30', expr: '30 8 * * *' },
  { label: '工作日 9:00', expr: '0 9 * * 1-5' },
  { label: '每小时', expr: '0 * * * *' },
  { label: '每周一 9:00', expr: '0 9 * * 1' },
];

/**
 * Local-draft text input: prevents async config responses from clobbering active typing.
 */
function DraftInput({
  value,
  onCommit,
  placeholder,
  className,
  ariaLabel,
}: {
  value: string;
  onCommit: (next: string) => void | Promise<void>;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) setDraft(value);
  }, [value]);

  const commit = () => {
    focusedRef.current = false;
    if (draft !== value) void onCommit(draft);
  };

  return (
    <input
      value={draft}
      aria-label={ariaLabel || placeholder}
      placeholder={placeholder}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      className={className}
    />
  );
}

/**
 * Masked-secret input: never puts "****" into editable value; only commits non-empty new input (or explicit clear).
 */
function DraftSecretInput({
  value,
  onCommit,
  placeholder,
  className,
  allowClear = false,
}: {
  value: string;
  onCommit: (next: string) => void | Promise<void>;
  placeholder: string;
  className?: string;
  allowClear?: boolean;
}) {
  const isMasked = isMaskedSecretValue(value);
  const hasStored = Boolean(value);
  const [draft, setDraft] = useState(() => (isMasked ? '' : value));
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(isMasked ? '' : value);
    }
  }, [value, isMasked]);

  const commit = () => {
    focusedRef.current = false;
    if (isMasked) {
      if (draft.trim()) {
        const nextVal = draft.trim();
        setDraft('');
        void onCommit(nextVal);
      }
    } else if (draft !== value) {
      void onCommit(draft.trim());
    }
  };

  return (
    <div className="relative flex items-center">
      <input
        type="password"
        value={draft}
        aria-label={placeholder}
        placeholder={hasStored && isMasked ? `${placeholder}（已配置，留空不变）` : placeholder}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        className={`${className || ''} ${allowClear && hasStored ? 'pr-10' : ''}`}
      />
      {allowClear && hasStored && (
        <button
          type="button"
          onClick={() => {
            setDraft('');
            void onCommit('');
          }}
          className="absolute right-2 text-[11px] text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
          title="清除"
        >
          清除
        </button>
      )}
    </div>
  );
}

/**
 * Comma-separated allowlist input: holds raw string while typing so commas are never swallowed.
 */
function DraftCommaListInput({
  values,
  onCommit,
  placeholder,
  className,
}: {
  values: string[];
  onCommit: (next: string[]) => void | Promise<void>;
  placeholder?: string;
  className?: string;
}) {
  const joined = values.join(', ');
  const [draft, setDraft] = useState(joined);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) setDraft(joined);
  }, [joined]);

  const commit = () => {
    focusedRef.current = false;
    const next = draft
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (next.join(',') !== values.join(',')) {
      void onCommit(next);
    }
  };

  return (
    <input
      value={draft}
      aria-label={placeholder}
      placeholder={placeholder}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      className={className}
    />
  );
}

export function PatrolRemote({
  config,
  ideas,
  schedules: externalSchedules,
  watchers: externalWatchers,
  advancedMode = false,
  onSaveConfig,
  onPatrolNow,
  onRefreshAll,
}: {
  config: AppConfig | null;
  ideas: IdeaCard[];
  schedules?: ScheduleJob[];
  watchers?: WatcherRule[];
  advancedMode?: boolean;
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onPatrolNow: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
}) {
  const [remoteTab, setRemoteTab] = useState<'channels' | 'schedule' | 'web' | 'watchers'>('channels');

  useEffect(() => {
    if (!advancedMode && remoteTab === 'web') {
      setRemoteTab('channels');
    }
  }, [advancedMode, remoteTab]);
  const [simOpen, setSimOpen] = useState(false);
  const [newTopic, setNewTopic] = useState('');
  const [simChannel, setSimChannel] = useState<'generic' | 'qq' | 'wechat' | 'feishu' | 'telegram'>('generic');
  const [simMessage, setSimMessage] = useState('帮我查一下今天 AI Agent 领域有什么重磅消息，简短汇报即可');
  const [simReply, setSimReply] = useState('');
  const [testing, setTesting] = useState(false);
  const [pushStatus, setPushStatus] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrError, setQrError] = useState('');
  const [verifyCode, setVerifyCode] = useState('');

  // Schedules state (synced with SSE via externalSchedules prop)
  const [schedules, setSchedules] = useState<ScheduleJob[]>(externalSchedules || []);
  const [schTitle, setSchTitle] = useState('');
  const [schKind, setSchKind] = useState<'once' | 'cron'>('cron');
  const [schCron, setSchCron] = useState('30 8 * * *');
  const [schDelayMin, setSchDelayMin] = useState(20);
  const [schAction, setSchAction] = useState<'reminder' | 'agent_task'>('agent_task');
  const [schPrompt, setSchPrompt] = useState('');
  const [schError, setSchError] = useState('');
  const [schRunningId, setSchRunningId] = useState<string | null>(null);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [editSchDraft, setEditSchDraft] = useState<{
    title: string;
    kind: 'once' | 'cron';
    cron: string;
    runAt: string;
    action: 'reminder' | 'agent_task';
    prompt: string;
    pushRemote: boolean;
  }>({
    title: '',
    kind: 'cron',
    cron: '',
    runAt: '',
    action: 'agent_task',
    prompt: '',
    pushRemote: true,
  });

  // FEAT-6 Watchers state (synced with SSE via externalWatchers prop)
  const [watchers, setWatchers] = useState<WatcherRule[]>(externalWatchers || []);
  const [wName, setWName] = useState('');
  const [wKind, setWKind] = useState<'folder' | 'webpage'>('folder');
  const [wTarget, setWTarget] = useState('');
  const [wPattern, setWPattern] = useState('*');
  const [wInterval, setWInterval] = useState(15);
  const [wPrompt, setWPrompt] = useState('');
  const [wPushRemote, setWPushRemote] = useState(true);
  const [wError, setWError] = useState('');
  const [wNotice, setWNotice] = useState('');
  const [wRunningId, setWRunningId] = useState<string | null>(null);
  const [editingWatcherId, setEditingWatcherId] = useState<string | null>(null);
  const [editWatcherDraft, setEditWatcherDraft] = useState<{
    name: string;
    kind: 'folder' | 'webpage';
    target: string;
    pattern: string;
    intervalMinutes: number;
    prompt: string;
    pushRemote: boolean;
  }>({
    name: '',
    kind: 'folder',
    target: '',
    pattern: '*',
    intervalMinutes: 15,
    prompt: '',
    pushRemote: true,
  });

  const [confirmDelete, setConfirmDelete] = useState<
    | null
    | { kind: 'schedule'; id: string; title: string }
    | { kind: 'watcher'; id: string; name: string }
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    if (externalSchedules) setSchedules(externalSchedules);
  }, [externalSchedules]);

  useEffect(() => {
    if (externalWatchers) setWatchers(externalWatchers);
  }, [externalWatchers]);

  const fetchSchedules = useCallback(async () => {
    try {
      const r = await fetch('/api/schedules');
      const d = await r.json();
      if (Array.isArray(d.jobs)) setSchedules(d.jobs);
    } catch {
      // ignore
    }
  }, []);

  const fetchWatchers = useCallback(async () => {
    try {
      const r = await fetch('/api/watchers');
      if (!r.ok) return;
      const d = await r.json();
      const list = Array.isArray(d.watchers) ? d.watchers : Array.isArray(d.rules) ? d.rules : [];
      setWatchers(list as WatcherRule[]);
    } catch {
      // ignore
    }
  }, []);

  const fetchBridgeStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/remote/bridges/status');
      const d = await r.json();
      if (d.ok && d.status) setBridgeStatus(d.status);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void fetchBridgeStatus();
    void fetchSchedules();
    void fetchWatchers();
    const iv = setInterval(() => void fetchBridgeStatus(), 3000);
    return () => clearInterval(iv);
  }, [fetchBridgeStatus, fetchSchedules, fetchWatchers]);

  if (!config) return <div className="p-6 text-xs text-[var(--text-muted)]">加载配置中…</div>;

  const baseOrigin =
    (config.remote.publicBaseUrl || '').trim().replace(/\/+$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3800');

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    });
  };

  const createSchedule = async () => {
    setSchError('');
    if (!schPrompt.trim()) {
      setSchError('请填写提醒文案或到点要执行的任务内容');
      return;
    }
    if (schKind === 'cron') {
      const preview = describeCronZh(schCron);
      if (!preview.valid) {
        setSchError(preview.text);
        return;
      }
    }
    const r = await fetch('/api/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: schTitle.trim() || (schAction === 'reminder' ? '定时提醒' : '定时自动任务'),
        kind: schKind,
        cron: schKind === 'cron' ? schCron.trim() : undefined,
        delayMinutes: schKind === 'once' ? Number(schDelayMin) || 10 : undefined,
        action: schAction,
        prompt: schPrompt.trim(),
        pushRemote: true,
      }),
    });
    const d = await r.json();
    if (!r.ok || !d.ok) {
      setSchError(d.error || '创建失败');
      return;
    }
    setSchTitle('');
    setSchPrompt('');
    await fetchSchedules();
  };

  const startEditSchedule = (job: ScheduleJob) => {
    setEditingScheduleId(job.id);
    setEditSchDraft({
      title: job.title,
      kind: job.kind,
      cron: job.cron || '30 8 * * *',
      runAt: job.runAt || '',
      action: job.action,
      prompt: job.prompt,
      pushRemote: job.pushRemote,
    });
    setSchError('');
  };

  const saveEditSchedule = async (id: string) => {
    setSchError('');
    if (!editSchDraft.prompt.trim()) {
      setSchError('定时内容不能为空');
      return;
    }
    if (editSchDraft.kind === 'cron') {
      const check = describeCronZh(editSchDraft.cron);
      if (!check.valid) {
        setSchError(check.text);
        return;
      }
    }
    const r = await fetch(`/api/schedules/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: editSchDraft.title.trim(),
        kind: editSchDraft.kind,
        cron: editSchDraft.kind === 'cron' ? editSchDraft.cron.trim() : undefined,
        runAt: editSchDraft.kind === 'once' ? editSchDraft.runAt.trim() : undefined,
        action: editSchDraft.action,
        prompt: editSchDraft.prompt.trim(),
        pushRemote: editSchDraft.pushRemote,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      setSchError(d.error || '保存失败');
      return;
    }
    setEditingScheduleId(null);
    await fetchSchedules();
  };

  const toggleSchedule = async (id: string, enabled: boolean) => {
    await fetch(`/api/schedules/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    await fetchSchedules();
  };

  const runScheduleNow = async (id: string) => {
    setSchRunningId(id);
    try {
      await fetch(`/api/schedules/${id}/run`, { method: 'POST' });
      await fetchSchedules();
    } finally {
      setSchRunningId(null);
    }
  };

  // FEAT-6 Watcher handlers
  const createWatcher = async () => {
    setWError('');
    setWNotice('');
    if (!wName.trim() || !wTarget.trim() || !wPrompt.trim()) {
      setWError('请填写名称、监控目标与触发指令');
      return;
    }
    const r = await fetch('/api/watchers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: wName.trim(),
        kind: wKind,
        target: wTarget.trim(),
        pattern: wKind === 'folder' ? wPattern.trim() || '*' : undefined,
        intervalMinutes: Number(wInterval) || 15,
        prompt: wPrompt.trim(),
        pushRemote: wPushRemote,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      setWError(d.error || '创建哨兵失败');
      return;
    }
    setWName('');
    setWTarget('');
    setWPattern('*');
    setWPrompt('');
    setWNotice('已添加哨兵规则');
    await fetchWatchers();
  };

  const toggleWatcher = async (id: string, enabled: boolean) => {
    await fetch(`/api/watchers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    await fetchWatchers();
  };

  const runWatcherNow = async (id: string) => {
    setWRunningId(id);
    setWNotice('');
    setWError('');
    try {
      const r = await fetch(`/api/watchers/${id}/run`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      const res = d.result || d;
      if (!r.ok || res.ok === false) {
        setWError(res.error || '检测失败');
      } else if (res.baselineInitialized) {
        setWNotice(res.diffSummary || '已建立基线指纹（0 Token）');
      } else if (res.changed) {
        setWNotice('检测到变化并已触发处理');
      } else {
        setWNotice('内容无变化（0 Token）');
      }
      await fetchWatchers();
    } finally {
      setWRunningId(null);
    }
  };

  const startEditWatcher = (w: WatcherRule) => {
    setEditingWatcherId(w.id);
    setEditWatcherDraft({
      name: w.name,
      kind: w.kind,
      target: w.target,
      pattern: w.pattern || '*',
      intervalMinutes: w.intervalMinutes,
      prompt: w.prompt,
      pushRemote: w.pushRemote !== false,
    });
  };

  const saveEditWatcher = async (id: string) => {
    setWError('');
    const r = await fetch(`/api/watchers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: editWatcherDraft.name.trim(),
        kind: editWatcherDraft.kind,
        target: editWatcherDraft.target.trim(),
        pattern: editWatcherDraft.kind === 'folder' ? editWatcherDraft.pattern.trim() || '*' : undefined,
        intervalMinutes: Number(editWatcherDraft.intervalMinutes) || 15,
        prompt: editWatcherDraft.prompt.trim(),
        pushRemote: editWatcherDraft.pushRemote,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      setWError(d.error || '保存失败');
      return;
    }
    setEditingWatcherId(null);
    await fetchWatchers();
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete) return;
    setConfirmBusy(true);
    try {
      if (confirmDelete.kind === 'schedule') {
        await fetch(`/api/schedules/${confirmDelete.id}`, { method: 'DELETE' });
        await fetchSchedules();
      } else {
        await fetch(`/api/watchers/${confirmDelete.id}`, { method: 'DELETE' });
        await fetchWatchers();
      }
    } finally {
      setConfirmBusy(false);
      setConfirmDelete(null);
    }
  };

  const startWechatQr = async () => {
    setQrLoading(true);
    setQrError('');
    try {
      const r = await fetch('/api/remote/wechat/clawbot/qr-start', { method: 'POST' });
      const d = await r.json();
      if (!d.ok) setQrError(d.error || '获取微信二维码失败');
      await fetchBridgeStatus();
    } catch (e) {
      setQrError(e instanceof Error ? e.message : String(e));
    } finally {
      setQrLoading(false);
    }
  };

  const submitWechatVerify = async () => {
    if (!verifyCode.trim()) return;
    await fetch('/api/remote/wechat/clawbot/verify-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: verifyCode.trim() }),
    });
    setVerifyCode('');
    await fetchBridgeStatus();
  };

  const disconnectClawbot = async () => {
    await fetch('/api/remote/wechat/clawbot/disconnect', { method: 'POST' });
    await Promise.all([fetchBridgeStatus(), onRefreshAll()]);
  };

  const addTopic = async () => {
    if (!newTopic.trim()) return;
    await onSaveConfig({
      proactive: {
        ...config.proactive,
        watchedTopics: [...config.proactive.watchedTopics, newTopic.trim()],
      },
    });
    setNewTopic('');
  };

  const removeTopic = async (idx: number) => {
    await onSaveConfig({
      proactive: {
        ...config.proactive,
        watchedTopics: config.proactive.watchedTopics.filter((_, i) => i !== idx),
      },
    });
  };

  const testPush = async (channel: string) => {
    setPushStatus((p) => ({ ...p, [channel]: '推送中…' }));
    try {
      const r = await fetch('/api/remote/test-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      });
      const d = await r.json();
      const val = d.result?.[channel] || d.result?.status || JSON.stringify(d.result);
      setPushStatus((p) => ({ ...p, [channel]: val === 'sent' ? '已成功推送 ✓' : String(val) }));
    } catch (e) {
      setPushStatus((p) => ({ ...p, [channel]: e instanceof Error ? e.message : String(e) }));
    }
  };

  const testRemoteInbound = async () => {
    setTesting(true);
    setSimReply('');
    try {
      let url = '/api/remote/inbound';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-timeheron-token': config.remote.inboundToken,
      };
      let body: Record<string, unknown> = { channel: 'mobile-preview', message: simMessage };

      if (simChannel === 'qq') {
        url = '/api/remote/qq/webhook?sync=1';
        if (config.remote.qq.mode === 'official') {
          body = {
            op: 0,
            t: 'C2C_MESSAGE_CREATE',
            d: {
              id: `sim_${Date.now()}`,
              content: simMessage,
              author: { user_openid: config.remote.qq.defaultOpenid || 'demo_openid' },
            },
          };
        } else {
          if (config.remote.qq.accessToken && !isMaskedSecretValue(config.remote.qq.accessToken)) {
            headers.Authorization = `Bearer ${config.remote.qq.accessToken}`;
          }
          body = { post_type: 'message', user_id: config.remote.qq.targetId || '10001', raw_message: simMessage };
        }
      } else if (simChannel === 'wechat') {
        url = '/api/remote/wechat/webhook';
        body = { sender: 'owner', content: simMessage, token: config.remote.inboundToken };
      } else if (simChannel === 'feishu') {
        url = '/api/remote/feishu/events?sync=1';
        body = {
          header: { event_id: `sim_${Date.now()}`, token: config.remote.inboundToken },
          event: { message: { message_id: `om_sim_${Date.now()}`, content: JSON.stringify({ text: simMessage }) } },
        };
      } else if (simChannel === 'telegram') {
        url = `/api/remote/telegram/webhook?sync=1&token=${encodeURIComponent(config.remote.inboundToken)}`;
        body = { message: { chat: { id: config.remote.telegram.chatId || '12345' }, text: simMessage } };
      }

      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      const d = await r.json();
      setSimReply(d.reply || d.error || JSON.stringify(d));
      await onRefreshAll();
    } finally {
      setTesting(false);
    }
  };

  const renderCopyBadge = (key: string, value: string, label?: string) => (
    <button
      type="button"
      onClick={() => copyText(key, value)}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer max-w-full"
      title={`点击复制: ${value}`}
    >
      <span className="truncate font-mono">{label || value}</span>
      {copiedKey === key ? (
        <Check className="w-3 h-3 text-[var(--sage-text)] shrink-0" />
      ) : (
        <Copy className="w-3 h-3 shrink-0 opacity-65" />
      )}
    </button>
  );

  const claw = bridgeStatus?.wechatClawbot;
  const qqWs = bridgeStatus?.qqWebsocket;
  const tgPoll = bridgeStatus?.telegramPolling;
  const createCronPreview = describeCronZh(schCron);
  const editCronPreview = describeCronZh(editSchDraft.cron);

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">远程与定时</h1>
          <div role="tablist" aria-label="远程与定时分组" className="apple-segmented flex-wrap">
            {(
              [
                ['channels', advancedMode ? '消息通道' : '微信遥控'],
                ['schedule', '定时提醒'],
                ...(advancedMode ? ([['web', '网页与巡检']] as const) : []),
                ['watchers', '盯盘哨兵'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={remoteTab === id}
                onClick={() => setRemoteTab(id)}
                className="apple-segmented-btn"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab 2: Schedules */}
        {remoteTab === 'schedule' && (
          <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <AlarmClock className="w-4 h-4 text-[var(--accent-text)]" /> 定时任务
            </div>

            {schedules.length === 0 ? (
              <div className="p-6 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-center text-[var(--text-muted)]">
                暂无定时任务
              </div>
            ) : (
              <div className="space-y-2.5">
                {schedules.map((job) => {
                  const isEditing = editingScheduleId === job.id;
                  if (isEditing) {
                    return (
                      <div
                        key={job.id}
                        className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--accent-ring)] space-y-2.5 text-xs"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                          <input
                            value={editSchDraft.title}
                            onChange={(e) => setEditSchDraft((p) => ({ ...p, title: e.target.value }))}
                            placeholder="标题"
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                          />
                          <select
                            value={editSchDraft.kind}
                            onChange={(e) => setEditSchDraft((p) => ({ ...p, kind: e.target.value as 'once' | 'cron' }))}
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                          >
                            <option value="cron">周期循环</option>
                            <option value="once">一次性</option>
                          </select>
                          {editSchDraft.kind === 'cron' ? (
                            advancedMode ? (
                              <input
                                value={editSchDraft.cron}
                                onChange={(e) => setEditSchDraft((p) => ({ ...p, cron: e.target.value }))}
                                placeholder="30 8 * * *"
                                className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono"
                              />
                            ) : (
                              <select
                                value={
                                  CRON_PRESETS.some((pr) => pr.expr === editSchDraft.cron.trim())
                                    ? editSchDraft.cron.trim()
                                    : '__custom__'
                                }
                                aria-label="编辑触发周期"
                                onChange={(e) => {
                                  if (e.target.value !== '__custom__') {
                                    setEditSchDraft((p) => ({ ...p, cron: e.target.value }));
                                  }
                                }}
                                className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                              >
                                {CRON_PRESETS.map((pr) => (
                                  <option key={pr.expr} value={pr.expr}>
                                    {pr.label}
                                  </option>
                                ))}
                                {!CRON_PRESETS.some((pr) => pr.expr === editSchDraft.cron.trim()) && (
                                  <option value="__custom__">{describeCronZh(editSchDraft.cron).text}</option>
                                )}
                              </select>
                            )
                          ) : (
                            <input
                              value={editSchDraft.runAt}
                              onChange={(e) => setEditSchDraft((p) => ({ ...p, runAt: e.target.value }))}
                              placeholder="ISO 时间"
                              className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono"
                            />
                          )}
                          <select
                            value={editSchDraft.action}
                            onChange={(e) =>
                              setEditSchDraft((p) => ({ ...p, action: e.target.value as 'reminder' | 'agent_task' }))
                            }
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                          >
                            <option value="agent_task">执行并推送</option>
                            <option value="reminder">仅提醒</option>
                          </select>
                        </div>

                        {editSchDraft.kind === 'cron' && (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {CRON_PRESETS.map((pr) => (
                                <button
                                  key={pr.expr}
                                  type="button"
                                  onClick={() => setEditSchDraft((p) => ({ ...p, cron: pr.expr }))}
                                  className="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                                >
                                  {pr.label}
                                </button>
                              ))}
                            </div>
                            <span
                              className={`text-[11.5px] font-medium ${
                                editCronPreview.valid ? 'text-[var(--accent-text)]' : 'text-[var(--danger-text)]'
                              }`}
                            >
                              {editCronPreview.text}
                            </span>
                          </div>
                        )}

                        <textarea
                          rows={2}
                          value={editSchDraft.prompt}
                          onChange={(e) => setEditSchDraft((p) => ({ ...p, prompt: e.target.value }))}
                          placeholder="定时内容…"
                          className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                        />

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editSchDraft.pushRemote}
                              onChange={(e) => setEditSchDraft((p) => ({ ...p, pushRemote: e.target.checked }))}
                              className="accent-[var(--accent)]"
                            />
                            推送至手机
                          </label>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingScheduleId(null)}
                              className="h-7 px-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] cursor-pointer"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void saveEditSchedule(job.id)}
                              className="h-7 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={job.id}
                      className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-[var(--text-main)]">{job.title}</span>
                          <span className="px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] text-[11px] font-medium">
                            {job.humanSchedule || (job.cron ? describeCronZh(job.cron).text : job.runAt)}
                          </span>
                          <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[11px]">
                            {job.action === 'agent_task' ? '自动干活并汇报' : '定时提醒'}
                          </span>
                          {!job.enabled && (
                            <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] text-[11px]">
                              已暂停
                            </span>
                          )}
                        </div>
                        <div className="text-[var(--text-secondary)] break-words">{job.prompt}</div>
                        {job.lastRunSummary && (
                          <div className="text-[11.5px] text-[var(--text-secondary)] bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-lg px-2.5 py-1.5 line-clamp-2">
                            最近结果：{job.lastRunSummary}
                          </div>
                        )}
                        {job.lastRunAt && (
                          <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                            已触发 {job.runCount} 次 · 最近：{new Date(job.lastRunAt).toLocaleString('zh-CN')}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          onClick={() => void runScheduleNow(job.id)}
                          disabled={schRunningId === job.id}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-main)] cursor-pointer disabled:opacity-40"
                        >
                          <Play className="w-3 h-3" /> {schRunningId === job.id ? '执行中…' : '试跑'}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEditSchedule(job)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" /> 编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleSchedule(job.id, !job.enabled)}
                          className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          {job.enabled ? '暂停' : '启用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete({ kind: 'schedule', id: job.id, title: job.title })}
                          aria-label={`删除定时任务 ${job.title}`}
                          className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                          title="删除"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="p-3.5 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <input
                  value={schTitle}
                  onChange={(e) => setSchTitle(e.target.value)}
                  placeholder="标题"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                />
                <select
                  value={schKind}
                  onChange={(e) => setSchKind(e.target.value as 'once' | 'cron')}
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                >
                  <option value="cron">周期循环</option>
                  <option value="once">一次性</option>
                </select>
                {schKind === 'cron' ? (
                  advancedMode ? (
                    <input
                      value={schCron}
                      onChange={(e) => setSchCron(e.target.value)}
                      placeholder="30 8 * * *"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono"
                    />
                  ) : (
                    <select
                      value={
                        CRON_PRESETS.some((pr) => pr.expr === schCron.trim()) ? schCron.trim() : CRON_PRESETS[0].expr
                      }
                      aria-label="选择提醒频率"
                      onChange={(e) => setSchCron(e.target.value)}
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    >
                      {CRON_PRESETS.map((pr) => (
                        <option key={pr.expr} value={pr.expr}>
                          {pr.label}
                        </option>
                      ))}
                    </select>
                  )
                ) : (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      value={schDelayMin}
                      onChange={(e) => setSchDelayMin(Number(e.target.value))}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    />
                    <span className="text-[var(--text-muted)] whitespace-nowrap">分钟后</span>
                  </div>
                )}
                <select
                  value={schAction}
                  onChange={(e) => setSchAction(e.target.value as 'reminder' | 'agent_task')}
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                >
                  <option value="agent_task">执行并推送</option>
                  <option value="reminder">仅提醒</option>
                </select>
              </div>

              {schKind === 'cron' && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {CRON_PRESETS.map((pr) => (
                      <button
                        key={pr.expr}
                        type="button"
                        onClick={() => setSchCron(pr.expr)}
                        className={`px-2 py-0.5 rounded-md border text-[11px] cursor-pointer transition-colors ${
                          schCron.trim() === pr.expr
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-ring)]/40 text-[var(--accent-text)] font-medium'
                            : 'bg-[var(--bg-canvas)] border-[var(--border-soft)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                        }`}
                      >
                        {pr.label}
                      </button>
                    ))}
                  </div>
                  <span
                    className={`text-[11.5px] font-medium ${
                      createCronPreview.valid ? 'text-[var(--accent-text)]' : 'text-[var(--danger-text)]'
                    }`}
                  >
                    {createCronPreview.text}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={schPrompt}
                  onChange={(e) => setSchPrompt(e.target.value)}
                  placeholder="定时内容…"
                  className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                />
                <button
                  type="button"
                  onClick={() => void createSchedule()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                >
                  <Plus className="w-3.5 h-3.5" /> 添加
                </button>
              </div>
              {schError && <div className="text-[var(--danger-text)] text-xs">{schError}</div>}
            </div>
          </div>
        )}

        {/* Tab 1: Messaging Channels (P0-5 local drafts + P2-20 responsive grids + OneBot fields) */}
        {remoteTab === 'channels' && (
          <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
                <MessageCircle className="w-4 h-4 text-[var(--sage-text)]" /> 消息通道
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-main)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.remote.enabled}
                  onChange={(e) =>
                    void onSaveConfig({ remote: { ...config.remote, enabled: e.target.checked } })
                  }
                  className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                />
                总开关
              </label>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
              {/* 1. WeChat */}
              <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.remote.wechat.enabled}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, wechat: { ...config.remote.wechat, enabled: e.target.checked } },
                        })
                      }
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    微信接入
                  </label>
                  <div className="flex items-center gap-1.5">
                    {(advancedMode || config.remote.wechat.mode !== 'clawbot') && (
                      <select
                        value={config.remote.wechat.mode}
                        onChange={(e) =>
                          void onSaveConfig({
                            remote: {
                              ...config.remote,
                              wechat: {
                                ...config.remote.wechat,
                                mode: e.target.value as 'clawbot' | 'wecom_app' | 'wecom_webhook' | 'bridge',
                              },
                            },
                          })
                        }
                        className="text-[11px] px-2 py-0.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      >
                        <option value="clawbot">个人微信</option>
                        <option value="wecom_app">企业微信应用</option>
                        <option value="wecom_webhook">企微群机器人</option>
                        <option value="bridge">第三方桥接</option>
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={() => void testPush('wechat')}
                      className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                    >
                      测试推送
                    </button>
                  </div>
                </div>

                {config.remote.wechat.mode === 'clawbot' ? (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-soft)]">
                      <div className="flex items-center gap-1.5 font-medium text-[var(--text-main)]">
                        <span
                          className={`w-2 h-2 rounded-full ${
                            claw?.running
                              ? 'bg-[var(--sage)] animate-pulse'
                              : claw?.connected
                                ? 'bg-[var(--amber-text)]'
                                : 'bg-[var(--text-muted)]/40'
                          }`}
                        />
                        {claw?.running ? '已连接' : claw?.connected ? '已绑定（未开启）' : '未绑定'}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void startWechatQr()}
                          disabled={qrLoading}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50 apple-press"
                        >
                          <QrCode className="w-3.5 h-3.5" />
                          {qrLoading ? '获取中…' : claw?.connected ? '重新扫码' : '微信扫码登录'}
                        </button>
                        {claw?.connected && (
                          <button
                            type="button"
                            onClick={() => void disconnectClawbot()}
                            aria-label="解除微信绑定"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                            title="解除微信绑定"
                          >
                            <Unlink className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {claw?.qrSession && claw.qrSession.status !== 'confirmed' && (
                      <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--accent-ring)]/30 flex flex-col items-center gap-2.5 text-center">
                        <div
                          className="w-44 h-44 rounded-xl overflow-hidden bg-white p-2 border border-black/5"
                          dangerouslySetInnerHTML={{ __html: claw.qrSession.qrcodeSvg }}
                        />
                        <div className="text-xs font-medium text-[var(--text-main)]">{claw.qrSession.message}</div>
                        {claw.qrSession.status === 'need_verifycode' && (
                          <div className="flex gap-2 w-full max-w-xs">
                            <input
                              value={verifyCode}
                              onChange={(e) => setVerifyCode(e.target.value)}
                              placeholder="输入微信安全验证码"
                              className="flex-1 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                            />
                            <button
                              type="button"
                              onClick={() => void submitWechatVerify()}
                              className="px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white cursor-pointer apple-press"
                            >
                              提交
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {qrError && <div className="text-[11.5px] text-[var(--danger-text)]">{qrError}</div>}
                    {claw?.lastError && <div className="text-[11.5px] text-[var(--amber-text)]">{claw.lastError}</div>}
                  </div>
                ) : config.remote.wechat.mode === 'wecom_app' ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <DraftInput
                        value={config.remote.wechat.corpId}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, wechat: { ...config.remote.wechat, corpId: v } } })
                        }
                        placeholder="企业 CorpID"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftInput
                        value={config.remote.wechat.agentId}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, wechat: { ...config.remote.wechat, agentId: v } } })
                        }
                        placeholder="应用 AgentId"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.wechat.corpSecret}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, wechat: { ...config.remote.wechat, corpSecret: v } } })
                        }
                        placeholder="应用 Secret"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <DraftSecretInput
                        value={config.remote.wechat.callbackToken}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, wechat: { ...config.remote.wechat, callbackToken: v } },
                          })
                        }
                        placeholder="接收消息 Token"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.wechat.encodingAesKey}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, wechat: { ...config.remote.wechat, encodingAesKey: v } },
                          })
                        }
                        placeholder="43位 EncodingAESKey"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftInput
                        value={config.remote.wechat.defaultToUser}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, wechat: { ...config.remote.wechat, defaultToUser: v } },
                          })
                        }
                        placeholder="默认推送 UserID（如 @all）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>回调 URL：</span>
                      {renderCopyBadge('wx_url', `${baseOrigin}/api/remote/wechat/webhook`)}
                    </div>
                  </>
                ) : (
                  <>
                    <DraftInput
                      value={config.remote.wechat.webhookUrl}
                      onCommit={(v) =>
                        onSaveConfig({ remote: { ...config.remote, wechat: { ...config.remote.wechat, webhookUrl: v } } })
                      }
                      placeholder="外发 Webhook URL"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <DraftCommaListInput
                      values={config.remote.wechat.allowedSenders || []}
                      onCommit={(list) =>
                        onSaveConfig({
                          remote: { ...config.remote, wechat: { ...config.remote.wechat, allowedSenders: list } },
                        })
                      }
                      placeholder="允许发送者白名单（逗号分隔）"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>桥接入站回调：</span>
                      {renderCopyBadge('wx_url', `${baseOrigin}/api/remote/wechat/webhook`)}
                    </div>
                  </>
                )}
                {pushStatus.wechat && <div className="text-[11.5px] text-[var(--accent-text)]">{pushStatus.wechat}</div>}
              </div>

              {/* 2. QQ Bot (Official + OneBot with accessToken / targetType / allowedUserIds) */}
              {(advancedMode || config.remote.qq.enabled || config.remote.feishu.enabled || config.remote.telegram.enabled || config.remote.openclaw.enabled) && (
                <>
              <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.remote.qq.enabled}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, enabled: e.target.checked } },
                        })
                      }
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    QQ 机器人
                  </label>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={config.remote.qq.mode === 'onebot' ? 'onebot' : (config.remote.qq.transport ?? 'websocket')}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === 'onebot') {
                          void onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, mode: 'onebot' } } });
                        } else {
                          void onSaveConfig({
                            remote: {
                              ...config.remote,
                              qq: { ...config.remote.qq, mode: 'official', transport: v as 'websocket' | 'webhook' },
                            },
                          });
                        }
                      }}
                      className="text-[11px] px-2 py-0.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    >
                      <option value="websocket">WebSocket</option>
                      <option value="webhook">Webhook</option>
                      <option value="onebot">OneBot v11</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => void testPush('qq')}
                      className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                    >
                      测试推送
                    </button>
                  </div>
                </div>

                {config.remote.qq.mode === 'official' ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <DraftInput
                        value={config.remote.qq.appId}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, appId: v } } })
                        }
                        placeholder="AppID (bots.qq.com)"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.qq.clientSecret}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, clientSecret: v } } })
                        }
                        placeholder="ClientSecret"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <DraftInput
                        value={config.remote.qq.defaultOpenid}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, defaultOpenid: v } } })
                        }
                        placeholder="默认推送 OpenID（可选）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftCommaListInput
                        values={config.remote.qq.allowedUserIds || []}
                        onCommit={(list) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, allowedUserIds: list } } })
                        }
                        placeholder="允许的 user_openid（逗号分隔）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    {(config.remote.qq.transport ?? 'websocket') === 'websocket' ? (
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <span
                          className={`w-2 h-2 rounded-full ${
                            qqWs?.connected
                              ? 'bg-[var(--sage)] animate-pulse'
                              : qqWs?.running
                                ? 'bg-[var(--amber-text)]'
                                : 'bg-[var(--text-muted)]/40'
                          }`}
                        />
                        <span>{qqWs?.connected ? '已连接' : qqWs?.running ? '连接中…' : '未连接'}</span>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <span>Webhook：</span>
                        {renderCopyBadge('qq_url', `${baseOrigin}/api/remote/qq/webhook`)}
                      </div>
                    )}
                    {qqWs?.lastError && <div className="text-[11.5px] text-[var(--amber-text)]">{qqWs.lastError}</div>}
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <DraftInput
                        value={config.remote.qq.onebotApiUrl}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, onebotApiUrl: v } } })
                        }
                        placeholder="OneBot API（如 http://127.0.0.1:3000）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.qq.accessToken}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, accessToken: v } } })
                        }
                        placeholder="OneBot Access Token"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <select
                        value={config.remote.qq.targetType || 'private'}
                        onChange={(e) =>
                          void onSaveConfig({
                            remote: {
                              ...config.remote,
                              qq: { ...config.remote.qq, targetType: e.target.value as 'private' | 'group' },
                            },
                          })
                        }
                        className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      >
                        <option value="private">私聊推送</option>
                        <option value="group">群聊推送</option>
                      </select>
                      <DraftInput
                        value={config.remote.qq.targetId}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, targetId: v } } })
                        }
                        placeholder="目标 QQ 号 / 群号"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftCommaListInput
                        values={config.remote.qq.allowedUserIds || []}
                        onCommit={(list) =>
                          onSaveConfig({ remote: { ...config.remote, qq: { ...config.remote.qq, allowedUserIds: list } } })
                        }
                        placeholder="白名单 QQ（逗号分隔）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>OneBot 上报地址：</span>
                      {renderCopyBadge('qq_url', `${baseOrigin}/api/remote/qq/webhook`)}
                    </div>
                  </>
                )}
                {pushStatus.qq && <div className="text-[11.5px] text-[var(--accent-text)]">{pushStatus.qq}</div>}
              </div>

              {/* 3. Feishu */}
              <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.remote.feishu.enabled}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, feishu: { ...config.remote.feishu, enabled: e.target.checked } },
                        })
                      }
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    飞书机器人
                  </label>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={config.remote.feishu.mode}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            feishu: { ...config.remote.feishu, mode: e.target.value as 'app' | 'webhook' },
                          },
                        })
                      }
                      className="text-[11px] px-2 py-0.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    >
                      <option value="app">自建应用</option>
                      <option value="webhook">群机器人</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => void testPush('feishu')}
                      className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                    >
                      测试推送
                    </button>
                  </div>
                </div>

                {config.remote.feishu.mode === 'app' ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <DraftInput
                        value={config.remote.feishu.appId}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, feishu: { ...config.remote.feishu, appId: v } } })
                        }
                        placeholder="App ID (cli_xxx)"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.feishu.appSecret}
                        onCommit={(v) =>
                          onSaveConfig({ remote: { ...config.remote, feishu: { ...config.remote.feishu, appSecret: v } } })
                        }
                        placeholder="App Secret"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <DraftSecretInput
                        value={config.remote.feishu.verificationToken}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, feishu: { ...config.remote.feishu, verificationToken: v } },
                          })
                        }
                        placeholder="Verification Token"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftSecretInput
                        value={config.remote.feishu.encryptKey}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, feishu: { ...config.remote.feishu, encryptKey: v } },
                          })
                        }
                        placeholder="Encrypt Key（可选）"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                      <DraftInput
                        value={config.remote.feishu.defaultReceiveId}
                        onCommit={(v) =>
                          onSaveConfig({
                            remote: { ...config.remote, feishu: { ...config.remote.feishu, defaultReceiveId: v } },
                          })
                        }
                        placeholder="主动推送 open_id"
                        className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>回调地址：</span>
                      {renderCopyBadge('fs_url', `${baseOrigin}/api/remote/feishu/events`)}
                    </div>
                  </>
                ) : (
                  <>
                    <DraftInput
                      value={config.remote.feishu.webhookUrl}
                      onCommit={(v) =>
                        onSaveConfig({ remote: { ...config.remote, feishu: { ...config.remote.feishu, webhookUrl: v } } })
                      }
                      placeholder="飞书群自定义机器人 Webhook URL"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <DraftSecretInput
                      value={config.remote.feishu.signSecret || ''}
                      onCommit={(v) =>
                        onSaveConfig({ remote: { ...config.remote, feishu: { ...config.remote.feishu, signSecret: v } } })
                      }
                      placeholder="签名校验密钥（可选 HMAC-SHA256）"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </>
                )}
                {pushStatus.feishu && <div className="text-[11.5px] text-[var(--accent-text)]">{pushStatus.feishu}</div>}
              </div>

              {/* 4. Telegram */}
              <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.remote.telegram.enabled}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, telegram: { ...config.remote.telegram, enabled: e.target.checked } },
                        })
                      }
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    Telegram 机器人
                  </label>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={config.remote.telegram.transport ?? 'polling'}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            telegram: { ...config.remote.telegram, transport: e.target.value as 'polling' | 'webhook' },
                          },
                        })
                      }
                      className="text-[11px] px-2 py-0.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    >
                      <option value="polling">长轮询</option>
                      <option value="webhook">Webhook</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => void testPush('telegram')}
                      className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                    >
                      测试推送
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <DraftSecretInput
                    value={config.remote.telegram.botToken}
                    onCommit={(v) =>
                      onSaveConfig({ remote: { ...config.remote, telegram: { ...config.remote.telegram, botToken: v } } })
                    }
                    placeholder="Bot Token (BotFather)"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                  />
                  <DraftInput
                    value={config.remote.telegram.chatId}
                    onCommit={(v) =>
                      onSaveConfig({ remote: { ...config.remote, telegram: { ...config.remote.telegram, chatId: v } } })
                    }
                    placeholder="本人 Chat ID（兼作白名单）"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                  />
                </div>
                {(config.remote.telegram.transport ?? 'polling') === 'polling' ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        tgPoll?.running ? 'bg-[var(--sage)] animate-pulse' : 'bg-[var(--text-muted)]/40'
                      }`}
                    />
                    <span>{tgPoll?.running ? '已连接' : '未连接'}</span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>setWebhook 地址：</span>
                    {renderCopyBadge('tg_url', `${baseOrigin}/api/remote/telegram/webhook?token=${config.remote.inboundToken}`)}
                  </div>
                )}
                {tgPoll?.lastError && <div className="text-[11.5px] text-[var(--amber-text)]">{tgPoll.lastError}</div>}
                {pushStatus.telegram && <div className="text-[11.5px] text-[var(--accent-text)]">{pushStatus.telegram}</div>}

                <div className="pt-2 border-t border-[var(--border-soft)] space-y-2">
                  <label className="inline-flex items-center gap-2 font-medium text-[var(--text-main)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.remote.openclaw.enabled}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, openclaw: { ...config.remote.openclaw, enabled: e.target.checked } },
                        })
                      }
                      className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    OpenClaw / iOS 快捷指令通用桥接
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>通用入站：</span>
                    {renderCopyBadge('gen_url', `${baseOrigin}/api/remote/inbound`)}
                  </div>
                </div>
              </div>
                </>
              )}
            </div>

            {!advancedMode && (
              <div className="pt-2 border-t border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                <span>需要接入 Telegram、飞书、QQ 机器人或公网网页访问？</span>
                <button
                  type="button"
                  onClick={() => void onSaveConfig({ advancedMode: true })}
                  className="text-[var(--accent-text)] font-medium hover:underline cursor-pointer"
                >
                  开启高级模式 →
                </button>
              </div>
            )}

            {advancedMode && (
            <div className="pt-3 border-t border-[var(--border-soft)] space-y-2.5">
              <button
                type="button"
                onClick={() => setSimOpen((v) => !v)}
                className="text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Smartphone className="w-3.5 h-3.5" /> {simOpen ? '收起联调模拟器' : '展开联调模拟器'}
              </button>
              {simOpen && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={simChannel}
                      onChange={(e) => setSimChannel(e.target.value as typeof simChannel)}
                      className="text-xs px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    >
                      <option value="generic">通用入站</option>
                      <option value="qq">QQ</option>
                      <option value="wechat">微信</option>
                      <option value="feishu">飞书</option>
                      <option value="telegram">Telegram</option>
                    </select>
                    <input
                      value={simMessage}
                      onChange={(e) => setSimMessage(e.target.value)}
                      className="flex-1 min-w-[200px] px-3 py-1.5 text-xs rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                    />
                    <button
                      type="button"
                      onClick={() => void testRemoteInbound()}
                      disabled={testing}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--sage)] text-white text-xs font-medium hover:opacity-90 cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      <Send className="w-3.5 h-3.5" /> {testing ? '发送中…' : '发送测试'}
                    </button>
                  </div>
                  {simReply && (
                    <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-main)] whitespace-pre-wrap">
                      {simReply}
                    </div>
                  )}
                </div>
              )}
            </div>
            )}
          </div>
        )}

        {/* Tab 3: Web Remote & Proactive Patrol */}
        {remoteTab === 'web' && (
          <div className="space-y-5">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
              <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
                <Globe className="w-4 h-4 text-[var(--accent-text)]" /> 网页远控
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
                <div className="space-y-1.5">
                  <label className="text-[var(--text-secondary)] font-medium block">公网域名</label>
                  <DraftInput
                    value={config.remote.publicBaseUrl || ''}
                    onCommit={(v) => onSaveConfig({ remote: { ...config.remote, publicBaseUrl: v } })}
                    placeholder="https://heron.yourdomain.com"
                    className="w-full h-9 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-[var(--text-secondary)] font-medium inline-flex items-center gap-1">
                    <Lock className="w-3.5 h-3.5 text-[var(--sage-text)]" /> 外网访问 PIN
                  </label>
                  <DraftSecretInput
                    value={config.remote.webAccessPin || ''}
                    onCommit={(v) => onSaveConfig({ remote: { ...config.remote, webAccessPin: v } })}
                    placeholder="留空不锁屏"
                    allowClear
                    className="w-full h-9 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs space-y-2">
                <div className="flex flex-wrap gap-2 items-center">
                  <span className="text-[var(--text-muted)]">Cloudflare：</span>
                  {renderCopyBadge('cf', 'cloudflared tunnel --url http://127.0.0.1:3800')}
                </div>
                <div className="flex flex-wrap gap-2 items-center">
                  <span className="text-[var(--text-muted)]">Tailscale：</span>
                  {renderCopyBadge('ts', 'tailscale serve 3800')}
                </div>
                <div className="flex flex-wrap gap-2 items-center pt-1 border-t border-[var(--border-soft)]">
                  <span className="text-[var(--text-muted)]">入站 Token：</span>
                  {renderCopyBadge('token', config.remote.inboundToken)}
                </div>
              </div>
            </div>

            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
                  <Bell className="w-4 h-4 text-[var(--accent-text)]" /> 定时主动巡检
                </div>
                <button
                  type="button"
                  onClick={() => void onPatrolNow()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> 立即巡检一次
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-main)]">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.proactive.enabled}
                    onChange={(e) =>
                      void onSaveConfig({ proactive: { ...config.proactive, enabled: e.target.checked } })
                    }
                    className="accent-[var(--accent)] w-3.5 h-3.5 cursor-pointer"
                  />
                  启用定时巡检
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-[var(--text-muted)]">巡检间隔（分钟）：</span>
                  <input
                    type="number"
                    min={5}
                    value={config.proactive.intervalMinutes}
                    onChange={(e) =>
                      void onSaveConfig({
                        proactive: { ...config.proactive, intervalMinutes: Number(e.target.value) || 60 },
                      })
                    }
                    className="w-20 px-2.5 py-1 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--text-main)]">日常关注的主题：</div>
                <div className="flex flex-wrap gap-2">
                  {config.proactive.watchedTopics.map((topic, idx) => (
                    <span
                      key={idx}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-main)]"
                    >
                      {topic}
                      <button
                        type="button"
                        onClick={() => void removeTopic(idx)}
                        aria-label={`移除主题 ${topic}`}
                        className="text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-2 max-w-md pt-1">
                  <input
                    value={newTopic}
                    onChange={(e) => setNewTopic(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void addTopic();
                      }
                    }}
                    placeholder="新增关注主题，如：机票降价 / 行业动态"
                    className="flex-1 min-w-0 px-3 py-1.5 text-xs rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                  <button
                    type="button"
                    onClick={() => void addTopic()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[var(--text-main)] text-[var(--bg-surface)] text-xs cursor-pointer hover:opacity-85 shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" /> 添加
                  </button>
                </div>
              </div>

              {ideas.length > 0 && (
                <div className="pt-3 border-t border-[var(--border-soft)] space-y-2">
                  <div className="text-xs font-medium text-[var(--text-muted)]">当前待处理提议 ({ideas.length})：</div>
                  {ideas.map((i) => (
                    <div
                      key={i.id}
                      className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-secondary)]"
                    >
                      <span className="font-semibold text-[var(--text-main)]">{i.title}</span> — {i.description}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Tab 4: FEAT-6 0-Token Watchers */}
        {remoteTab === 'watchers' && (
          <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
                <Eye className="w-4 h-4 text-[var(--accent-text)]" /> 哨兵监控
              </div>
              <span className="text-[11.5px] text-[var(--text-muted)]">无变化 0 Token</span>
            </div>

            {wNotice && (
              <div className="px-3.5 py-2 rounded-xl bg-[var(--sage-soft)] text-[var(--sage-text)] text-xs flex items-center justify-between">
                <span>{wNotice}</span>
                <button type="button" onClick={() => setWNotice('')} className="cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            {wError && (
              <div className="px-3.5 py-2 rounded-xl bg-[var(--danger-soft)] text-[var(--danger-text)] text-xs flex items-center justify-between">
                <span>{wError}</span>
                <button type="button" onClick={() => setWError('')} className="cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {watchers.length === 0 ? (
              <div className="p-6 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-center text-[var(--text-muted)]">
                暂无哨兵规则
              </div>
            ) : (
              <div className="space-y-2.5">
                {watchers.map((rule) => {
                  const isEditing = editingWatcherId === rule.id;
                  if (isEditing) {
                    return (
                      <div
                        key={rule.id}
                        className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--accent-ring)] space-y-2.5 text-xs"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                          <input
                            value={editWatcherDraft.name}
                            onChange={(e) => setEditWatcherDraft((p) => ({ ...p, name: e.target.value }))}
                            placeholder="名称"
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                          />
                          <select
                            value={editWatcherDraft.kind}
                            onChange={(e) =>
                              setEditWatcherDraft((p) => ({ ...p, kind: e.target.value as 'folder' | 'webpage' }))
                            }
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                          >
                            <option value="folder">文件夹</option>
                            <option value="webpage">网页</option>
                          </select>
                          <input
                            value={editWatcherDraft.target}
                            onChange={(e) => setEditWatcherDraft((p) => ({ ...p, target: e.target.value }))}
                            placeholder={editWatcherDraft.kind === 'folder' ? '~/Downloads' : 'https://...'}
                            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono"
                          />
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={1}
                              value={editWatcherDraft.intervalMinutes}
                              onChange={(e) =>
                                setEditWatcherDraft((p) => ({ ...p, intervalMinutes: Number(e.target.value) || 15 }))
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                            />
                            <span className="text-[var(--text-muted)] shrink-0">分钟</span>
                          </div>
                        </div>
                        {editWatcherDraft.kind === 'folder' && (
                          <input
                            value={editWatcherDraft.pattern}
                            onChange={(e) => setEditWatcherDraft((p) => ({ ...p, pattern: e.target.value }))}
                            placeholder="文件过滤（如 *.pdf,*.png 或 *）"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-mono"
                          />
                        )}
                        <input
                          value={editWatcherDraft.prompt}
                          onChange={(e) => setEditWatcherDraft((p) => ({ ...p, prompt: e.target.value }))}
                          placeholder="变化后执行的指令"
                          className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                        />
                        <div className="flex items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editWatcherDraft.pushRemote}
                              onChange={(e) => setEditWatcherDraft((p) => ({ ...p, pushRemote: e.target.checked }))}
                              className="accent-[var(--accent)]"
                            />
                            触发后推送手机
                          </label>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingWatcherId(null)}
                              className="h-7 px-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] cursor-pointer"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void saveEditWatcher(rule.id)}
                              className="h-7 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press"
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={rule.id}
                      className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-wrap items-start justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              rule.enabled ? 'bg-[var(--sage)]' : 'bg-[var(--text-muted)]/40'
                            }`}
                          />
                          <span className="font-semibold text-[var(--text-main)]">{rule.name}</span>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] text-[11px] font-medium">
                            {rule.kind === 'folder' ? <Folder className="w-3 h-3" /> : <Globe className="w-3 h-3" />}
                            {rule.kind === 'folder' ? '文件夹' : '网页'}
                          </span>
                          <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[11px] tabular-nums">
                            每 {rule.intervalMinutes} 分钟
                          </span>
                          {rule.kind === 'folder' && rule.pattern && rule.pattern !== '*' && (
                            <span className="px-2 py-0.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-soft)] font-mono text-[10.5px] text-[var(--text-secondary)]">
                              {rule.pattern}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11.5px] text-[var(--text-secondary)] truncate" title={rule.target}>
                          {rule.target}
                        </div>
                        <div className="text-[var(--text-secondary)] break-words">{rule.prompt}</div>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)] tabular-nums">
                          <span>已触发 {rule.triggerCount || 0} 次</span>
                          {rule.lastCheckedAt && <span>最近检测：{new Date(rule.lastCheckedAt).toLocaleString('zh-CN')}</span>}
                          {rule.lastTriggeredAt && (
                            <span>最近触发：{new Date(rule.lastTriggeredAt).toLocaleString('zh-CN')}</span>
                          )}
                        </div>
                        {rule.lastError && <div className="text-[11.5px] text-[var(--danger-text)]">{rule.lastError}</div>}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          disabled={wRunningId === rule.id}
                          onClick={() => void runWatcherNow(rule.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-main)] cursor-pointer disabled:opacity-40"
                        >
                          <Play className="w-3 h-3" /> {wRunningId === rule.id ? '检测中…' : '立即检测'}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEditWatcher(rule)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" /> 编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleWatcher(rule.id, !rule.enabled)}
                          className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-secondary)] cursor-pointer"
                        >
                          {rule.enabled ? '暂停' : '启用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete({ kind: 'watcher', id: rule.id, name: rule.name })}
                          aria-label={`删除哨兵 ${rule.name}`}
                          className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                          title="删除"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Add Watcher Form */}
            <div className="p-3.5 rounded-xl border border-dashed border-[var(--border-strong)] space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>快速套用模板：</span>
                <button
                  type="button"
                  onClick={() => {
                    setWName('下载目录新文档');
                    setWKind('folder');
                    setWTarget('~/Downloads');
                    setWPattern('*.pdf,*.docx,*.xlsx');
                    setWInterval(15);
                    setWPrompt('汇总新增或修改的文档核心要点');
                  }}
                  className="px-2 py-0.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[var(--text-secondary)] cursor-pointer"
                >
                  监听下载目录新文档
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWName('网页变化监控');
                    setWKind('webpage');
                    setWTarget('https://');
                    setWInterval(30);
                    setWPrompt('对比本次网页正文变化，提炼核心变动发给我');
                  }}
                  className="px-2 py-0.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[var(--text-secondary)] cursor-pointer"
                >
                  监听网页更新
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <input
                  value={wName}
                  onChange={(e) => setWName(e.target.value)}
                  placeholder="哨兵名称（如：发票目录）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                />
                <select
                  value={wKind}
                  onChange={(e) => setWKind(e.target.value as 'folder' | 'webpage')}
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                >
                  <option value="folder">文件夹哨兵</option>
                  <option value="webpage">网页哨兵</option>
                </select>
                <div className="flex items-center gap-1.5">
                  <input
                    value={wTarget}
                    onChange={(e) => setWTarget(e.target.value)}
                    placeholder={wKind === 'folder' ? '~/Downloads/invoices' : 'https://example.com/pricing'}
                    className="w-full min-w-0 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono"
                  />
                  {wKind === 'folder' && window.timeheronDesktop?.selectFolder && (
                    <button
                      type="button"
                      onClick={async () => {
                        const picked = await window.timeheronDesktop?.selectFolder?.();
                        if (picked) setWTarget(picked);
                      }}
                      className="px-2 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0 cursor-pointer"
                    >
                      选目录
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={wInterval}
                    onChange={(e) => setWInterval(Number(e.target.value) || 15)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                  />
                  <span className="text-[var(--text-muted)] whitespace-nowrap">分钟</span>
                </div>
              </div>
              {wKind === 'folder' && (
                <div className="flex items-center gap-2">
                  <span className="text-[11.5px] text-[var(--text-secondary)] whitespace-nowrap shrink-0">文件过滤：</span>
                  <input
                    value={wPattern}
                    onChange={(e) => setWPattern(e.target.value)}
                    placeholder="默认 * 匹配全部；可填 *.pdf,*.docx,*.xlsx"
                    aria-label="文件过滤规则"
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono"
                  />
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={wPrompt}
                  onChange={(e) => setWPrompt(e.target.value)}
                  placeholder="检测到变化时要执行的任务…"
                  className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
                />
                <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={wPushRemote}
                    onChange={(e) => setWPushRemote(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  推送手机
                </label>
                <button
                  type="button"
                  onClick={() => void createWatcher()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer apple-press shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" /> 添加
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title={
          confirmDelete?.kind === 'schedule'
            ? `删除定时任务「${confirmDelete.title}」？`
            : confirmDelete
              ? `删除哨兵「${confirmDelete.name}」？`
              : ''
        }
        description="删除后将立即停止对应的定时触发或变化监控。"
        confirmLabel="确认删除"
        tone="danger"
        busy={confirmBusy}
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}
