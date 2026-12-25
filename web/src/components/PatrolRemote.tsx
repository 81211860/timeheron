import { useEffect, useState } from 'react';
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
} from 'lucide-react';
import type { AppConfig, IdeaCard, ScheduleJob } from '../types';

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

export function PatrolRemote({
  config,
  ideas,
  onSaveConfig,
  onPatrolNow,
  onRefreshAll,
}: {
  config: AppConfig | null;
  ideas: IdeaCard[];
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onPatrolNow: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
}) {
  const [remoteTab, setRemoteTab] = useState<'channels' | 'schedule' | 'web'>('channels');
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

  // Natural Language Scheduler state
  const [schedules, setSchedules] = useState<ScheduleJob[]>([]);
  const [schTitle, setSchTitle] = useState('');
  const [schKind, setSchKind] = useState<'once' | 'cron'>('cron');
  const [schCron, setSchCron] = useState('30 8 * * *');
  const [schDelayMin, setSchDelayMin] = useState(20);
  const [schAction, setSchAction] = useState<'reminder' | 'agent_task'>('agent_task');
  const [schPrompt, setSchPrompt] = useState('');
  const [schError, setSchError] = useState('');
  const [schRunningId, setSchRunningId] = useState<string | null>(null);

  const fetchSchedules = async () => {
    try {
      const r = await fetch('/api/schedules');
      const d = await r.json();
      if (Array.isArray(d.jobs)) setSchedules(d.jobs);
    } catch {
      // ignore
    }
  };

  const createSchedule = async () => {
    setSchError('');
    if (!schPrompt.trim()) {
      setSchError('请填写提醒文案或到点要执行的任务内容');
      return;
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
    if (!d.ok) {
      setSchError(d.error || '创建失败');
      return;
    }
    setSchTitle('');
    setSchPrompt('');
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

  const deleteSchedule = async (id: string) => {
    await fetch(`/api/schedules/${id}`, { method: 'DELETE' });
    await fetchSchedules();
  };

  const fetchBridgeStatus = async () => {
    try {
      const r = await fetch('/api/remote/bridges/status');
      const d = await r.json();
      if (d.ok && d.status) setBridgeStatus(d.status);
    } catch {
      // ignore transient network errors
    }
  };

  useEffect(() => {
    void fetchBridgeStatus();
    void fetchSchedules();
    const iv = setInterval(() => void fetchBridgeStatus(), 2500);
    return () => clearInterval(iv);
  }, []);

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
          if (config.remote.qq.accessToken) headers.Authorization = `Bearer ${config.remote.qq.accessToken}`;
          body = { post_type: 'message', user_id: config.remote.qq.targetId || '10001', raw_message: simMessage };
        }
      } else if (simChannel === 'wechat') {
        url = '/api/remote/wechat/webhook';
        body = { sender: 'owner', content: simMessage, token: config.remote.wechat.token || config.remote.inboundToken };
      } else if (simChannel === 'feishu') {
        url = '/api/remote/feishu/events?sync=1';
        body = {
          header: { event_id: `sim_${Date.now()}`, token: config.remote.feishu.verificationToken || config.remote.inboundToken },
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
      {copiedKey === key ? <Check className="w-3 h-3 text-[var(--sage-text)] shrink-0" /> : <Copy className="w-3 h-3 shrink-0 opacity-65" />}
    </button>
  );

  const claw = bridgeStatus?.wechatClawbot;
  const qqWs = bridgeStatus?.qqWebsocket;
  const tgPoll = bridgeStatus?.telegramPolling;

  return (
    <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">远程与定时</h1>
          <div role="tablist" aria-label="远程与定时分组" className="apple-segmented">
            {(
              [
                ['channels', '消息通道'],
                ['schedule', '定时任务'],
                ['web', '网页与巡检'],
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

        {remoteTab === 'schedule' && (
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <AlarmClock className="w-4 h-4 text-[var(--accent-text)]" /> 定时任务
            </div>
          </div>

          {schedules.length === 0 ? (
            <div className="p-6 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-center text-[var(--text-muted)]">
              暂无定时任务
            </div>
          ) : (
            <div className="space-y-2">
              {schedules.map((job) => (
                <div
                  key={job.id}
                  className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-[var(--text-main)]">{job.title}</span>
                      <span className="px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] text-[11px] font-medium">
                        {job.humanSchedule || job.cron || job.runAt}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[11px]">
                        {job.action === 'agent_task' ? '自动干活并汇报' : '定时提醒'}
                      </span>
                      {!job.enabled && (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] text-[11px]">
                          已暂停/完成
                        </span>
                      )}
                    </div>
                    <div className="text-[var(--text-secondary)] truncate">{job.prompt}</div>
                    {job.lastRunAt && (
                      <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                        已触发 {job.runCount} 次 · 最近：{new Date(job.lastRunAt).toLocaleString('zh-CN')}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void runScheduleNow(job.id)}
                      disabled={schRunningId === job.id}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-main)] cursor-pointer disabled:opacity-40"
                      title="立即测试触发一次"
                    >
                      <Play className="w-3 h-3" /> {schRunningId === job.id ? '执行中…' : '试跑'}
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
                      onClick={() => void deleteSchedule(job.id)}
                      aria-label={`删除定时任务 ${job.title}`}
                      className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                      title="删除"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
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
                <input
                  value={schCron}
                  onChange={(e) => setSchCron(e.target.value)}
                  placeholder="30 8 * * *"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] font-mono"
                />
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
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={schPrompt}
                onChange={(e) => setSchPrompt(e.target.value)}
                placeholder="定时内容…"
                className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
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
            {/* 1. Personal WeChat ClawBot (Default — 1-Click QR Scan, Zero Tunnel!) */}
            <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-3">
              <div className="flex items-center justify-between gap-2">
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
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 font-medium text-[var(--text-main)]">
                        <span
                          className={`w-2 h-2 rounded-full ${
                            claw?.running ? 'bg-[var(--sage)] animate-pulse' : claw?.connected ? 'bg-amber-500' : 'bg-[var(--text-muted)]/40'
                          }`}
                        />
                        {claw?.running
                          ? '已连接'
                          : claw?.connected
                            ? '已绑定（未开启）'
                            : '未绑定'}
                      </div>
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
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      value={config.remote.wechat.corpId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, wechat: { ...config.remote.wechat, corpId: e.target.value } },
                        })
                      }
                      placeholder="企业 CorpID"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={config.remote.wechat.agentId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, wechat: { ...config.remote.wechat, agentId: e.target.value } },
                        })
                      }
                      placeholder="应用 AgentId"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={config.remote.wechat.corpSecret}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, wechat: { ...config.remote.wechat, corpSecret: e.target.value } },
                        })
                      }
                      placeholder="应用 Secret"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      value={config.remote.wechat.callbackToken}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            wechat: { ...config.remote.wechat, callbackToken: e.target.value },
                          },
                        })
                      }
                      placeholder="接收消息 Token"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={config.remote.wechat.encodingAesKey}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            wechat: { ...config.remote.wechat, encodingAesKey: e.target.value },
                          },
                        })
                      }
                      placeholder="43位 EncodingAESKey"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={config.remote.wechat.defaultToUser}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            wechat: { ...config.remote.wechat, defaultToUser: e.target.value },
                          },
                        })
                      }
                      placeholder="默认推送 UserID（如 @all）"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>回调 URL：</span>
                    {renderCopyBadge('wx_url', `${baseOrigin}/api/remote/wechat/webhook`)}
                  </div>
                </>
              ) : (
                <>
                  <input
                    value={config.remote.wechat.webhookUrl}
                    onChange={(e) =>
                      void onSaveConfig({
                        remote: { ...config.remote, wechat: { ...config.remote.wechat, webhookUrl: e.target.value } },
                      })
                    }
                    placeholder="外发 Webhook URL"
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

            {/* 2. QQ Official Bot (Default: Zero-Tunnel Official WebSocket Gateway!) */}
            <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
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
                  QQ 官方机器人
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
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={config.remote.qq.appId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, appId: e.target.value } },
                        })
                      }
                      placeholder="AppID (bots.qq.com)"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={config.remote.qq.clientSecret}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, clientSecret: e.target.value } },
                        })
                      }
                      placeholder="ClientSecret"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={config.remote.qq.defaultOpenid}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, defaultOpenid: e.target.value } },
                        })
                      }
                      placeholder="默认推送 OpenID（可选）"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={config.remote.qq.allowedUserIds.join(',')}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            qq: {
                              ...config.remote.qq,
                              allowedUserIds: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                            },
                          },
                        })
                      }
                      placeholder="允许操控的 user_openid 白名单"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  {(config.remote.qq.transport ?? 'websocket') === 'websocket' ? (
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          qqWs?.connected ? 'bg-[var(--sage)] animate-pulse' : qqWs?.running ? 'bg-amber-500' : 'bg-[var(--text-muted)]/40'
                        }`}
                      />
                      <span>
                        {qqWs?.connected
                          ? '已连接'
                          : qqWs?.running
                            ? '连接中…'
                            : '未连接'}
                      </span>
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
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={config.remote.qq.onebotApiUrl}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, onebotApiUrl: e.target.value } },
                        })
                      }
                      placeholder="OneBot API（如 http://127.0.0.1:3000）"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={config.remote.qq.targetId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, qq: { ...config.remote.qq, targetId: e.target.value } },
                        })
                      }
                      placeholder="目标 QQ 号 / 群号"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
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

            {/* 3. Feishu Official Self-Built App + Custom Group Webhook */}
            <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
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
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={config.remote.feishu.appId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, feishu: { ...config.remote.feishu, appId: e.target.value } },
                        })
                      }
                      placeholder="App ID (cli_xxx)"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={config.remote.feishu.appSecret}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, feishu: { ...config.remote.feishu, appSecret: e.target.value } },
                        })
                      }
                      placeholder="App Secret"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      value={config.remote.feishu.verificationToken}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            feishu: { ...config.remote.feishu, verificationToken: e.target.value },
                          },
                        })
                      }
                      placeholder="Verification Token"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      type="password"
                      value={config.remote.feishu.encryptKey}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: { ...config.remote, feishu: { ...config.remote.feishu, encryptKey: e.target.value } },
                        })
                      }
                      placeholder="Encrypt Key（可选）"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                    <input
                      value={config.remote.feishu.defaultReceiveId}
                      onChange={(e) =>
                        void onSaveConfig({
                          remote: {
                            ...config.remote,
                            feishu: { ...config.remote.feishu, defaultReceiveId: e.target.value },
                          },
                        })
                      }
                      placeholder="主动推送 open_id"
                      className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>回调地址：</span>
                    {renderCopyBadge('fs_url', `${baseOrigin}/api/remote/feishu/events`)}
                  </div>
                </>
              ) : (
                <>
                  <input
                    value={config.remote.feishu.webhookUrl}
                    onChange={(e) =>
                      void onSaveConfig({
                        remote: { ...config.remote, feishu: { ...config.remote.feishu, webhookUrl: e.target.value } },
                      })
                    }
                    placeholder="飞书群自定义机器人 Webhook URL"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                  />
                  <input
                    type="password"
                    value={config.remote.feishu.signSecret || ''}
                    onChange={(e) =>
                      void onSaveConfig({
                        remote: { ...config.remote, feishu: { ...config.remote.feishu, signSecret: e.target.value } },
                      })
                    }
                    placeholder="签名校验密钥（可选 HMAC-SHA256）"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                  />
                </>
              )}
              {pushStatus.feishu && <div className="text-[11.5px] text-[var(--accent-text)]">{pushStatus.feishu}</div>}
            </div>

            {/* 4. Telegram Official Bot API (Default: Zero-Tunnel Long Polling!) */}
            <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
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
                  Telegram 官方机器人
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
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="password"
                  value={config.remote.telegram.botToken}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, telegram: { ...config.remote.telegram, botToken: e.target.value } },
                    })
                  }
                  placeholder="Bot Token (BotFather)"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
                <input
                  value={config.remote.telegram.chatId}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, telegram: { ...config.remote.telegram, chatId: e.target.value } },
                    })
                  }
                  placeholder="本人 Chat ID（兼作白名单）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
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
          </div>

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
        </div>
        )}

        {remoteTab === 'web' && (
          <div className="space-y-5">
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
            <Globe className="w-4 h-4 text-[var(--accent-text)]" /> 网页远控
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
            <div className="space-y-1.5">
              <label className="text-[var(--text-secondary)] font-medium block">公网域名</label>
              <input
                value={config.remote.publicBaseUrl || ''}
                onChange={(e) =>
                  void onSaveConfig({ remote: { ...config.remote, publicBaseUrl: e.target.value } })
                }
                placeholder="https://heron.yourdomain.com"
                className="w-full h-9 px-3 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-[var(--text-secondary)] font-medium inline-flex items-center gap-1">
                <Lock className="w-3.5 h-3.5 text-[var(--sage-text)]" /> 外网访问 PIN
              </label>
              <input
                type="password"
                value={config.remote.webAccessPin || ''}
                onChange={(e) =>
                  void onSaveConfig({ remote: { ...config.remote, webAccessPin: e.target.value } })
                }
                placeholder="留空不锁屏"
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

        {/* Proactive Patrol */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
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
                className="flex-1 px-3 py-1.5 text-xs rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <button
                type="button"
                onClick={() => void addTopic()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[var(--text-main)] text-[var(--bg-surface)] text-xs cursor-pointer hover:opacity-85"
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
      </div>
    </div>
  );
}
