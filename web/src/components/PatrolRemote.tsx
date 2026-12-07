import { useEffect, useState } from 'react';
import {
  Bell,
  Smartphone,
  Send,
  RefreshCw,
  Plus,
  X,
  Save,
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
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)]/50 text-[11px] text-[var(--text-secondary)] cursor-pointer max-w-full"
      title={`点击复制: ${value}`}
    >
      <span className="truncate font-mono">{label || value}</span>
      {copiedKey === key ? <Check className="w-3 h-3 text-[var(--sage)] shrink-0" /> : <Copy className="w-3 h-3 shrink-0 opacity-65" />}
    </button>
  );

  const claw = bridgeStatus?.wechatClawbot;
  const qqWs = bridgeStatus?.qqWebsocket;
  const tgPoll = bridgeStatus?.telegramPolling;

  return (
    <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div>
          <h1 className="font-editorial text-2xl font-bold text-[var(--text-main)]">远程派活、定时闹钟与主动巡检</h1>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            一句话设定定时提醒与周期任务，到点自动推送到网页和微信；同时支持个人微信扫码直连、QQ WebSocket、Telegram 与飞书
          </p>
        </div>

        {/* Natural Language Cron & Reminder Scheduler */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <AlarmClock className="w-4 h-4 text-[var(--accent)]" /> 定时提醒与周期自动任务（Cron / 闹钟）
            </div>
            <span className="text-[11px] text-[var(--text-muted)]">
              也可以直接在聊天框或微信说：“每天早上 8:30 总结 AI 新闻发我微信”
            </span>
          </div>

          {schedules.length === 0 ? (
            <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-muted)]">
              暂无定时任务。你可以直接跟时间鹤口头定闹钟，或在下方快速添加一条周期例行任务。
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
                      <span className="px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] text-[10.5px] font-medium">
                        {job.humanSchedule || job.cron || job.runAt}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[10.5px]">
                        {job.action === 'agent_task' ? '自动干活并汇报' : '定时提醒'}
                      </span>
                      {!job.enabled && (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] text-[10.5px]">
                          已暂停/完成
                        </span>
                      )}
                    </div>
                    <div className="text-[var(--text-secondary)] truncate">{job.prompt}</div>
                    {job.lastRunAt && (
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        已触发 {job.runCount} 次 · 最近：{new Date(job.lastRunAt).toLocaleString('zh-CN')}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void runScheduleNow(job.id)}
                      disabled={schRunningId === job.id}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[11px] text-[var(--text-main)] cursor-pointer disabled:opacity-40"
                      title="立即测试触发一次"
                    >
                      <Play className="w-3 h-3" /> {schRunningId === job.id ? '执行中…' : '试跑'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleSchedule(job.id, !job.enabled)}
                      className="px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:bg-[var(--bg-subtle)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                    >
                      {job.enabled ? '暂停' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteSchedule(job.id)}
                      className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-red-500 cursor-pointer"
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
                placeholder="任务标题（如：晨间 AI 简报）"
                className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <select
                value={schKind}
                onChange={(e) => setSchKind(e.target.value as 'once' | 'cron')}
                className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              >
                <option value="cron">周期循环 (Cron)</option>
                <option value="once">一次性倒计时</option>
              </select>
              {schKind === 'cron' ? (
                <input
                  value={schCron}
                  onChange={(e) => setSchCron(e.target.value)}
                  placeholder="分 时 日 月 周 (如 30 8 * * *)"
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
                <option value="agent_task">自动干活并推送</option>
                <option value="reminder">纯文字提醒</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={schPrompt}
                onChange={(e) => setSchPrompt(e.target.value)}
                placeholder="到点提醒什么或让助理自动做什么（如：总结今天最值得看的 3 条 AI 动态）"
                className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <button
                type="button"
                onClick={() => void createSchedule()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> 添加定时
              </button>
            </div>
            {schError && <div className="text-red-500 text-[11px]">{schError}</div>}
          </div>
        </div>

        {/* Official Multi-Channel Bot Bridges */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <MessageCircle className="w-4 h-4 text-[var(--sage)]" /> 微信 / QQ / 飞书 / Telegram 官方双向机器人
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
              开启远程派活总开关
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
                    <option value="clawbot">个人微信 ClawBot（扫码直连 · 免穿透）</option>
                    <option value="wecom_app">企业微信官方自建应用</option>
                    <option value="wecom_webhook">企业微信群机器人（仅推送）</option>
                    <option value="bridge">第三方微信桥接</option>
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
                          ? '已扫码绑定 · 个人微信实时监听中'
                          : claw?.connected
                            ? '已保存微信凭证（勾选开启即可监听）'
                            : '未绑定个人微信'}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        基于腾讯官方 iLink 协议，无需公网 IP / 内网穿透，手机微信扫码即用
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void startWechatQr()}
                        disabled={qrLoading}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
                      >
                        <QrCode className="w-3.5 h-3.5" />
                        {qrLoading ? '获取中…' : claw?.connected ? '重新扫码' : '微信扫码登录'}
                      </button>
                      {claw?.connected && (
                        <button
                          type="button"
                          onClick={() => void disconnectClawbot()}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-[var(--border-soft)] text-[var(--text-muted)] hover:text-red-500 cursor-pointer"
                          title="解除微信绑定"
                        >
                          <Unlink className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {claw?.qrSession && claw.qrSession.status !== 'confirmed' && (
                    <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--accent)]/30 flex flex-col items-center gap-2.5 text-center">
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
                            className="px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white cursor-pointer"
                          >
                            提交
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {qrError && <div className="text-[11px] text-red-500">{qrError}</div>}
                  {claw?.lastError && <div className="text-[11px] text-amber-600 dark:text-amber-400">{claw.lastError}</div>}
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
                    <span>官方回调 URL（WXBizMsgCrypt XML+AES）：</span>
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
              {pushStatus.wechat && <div className="text-[11px] text-[var(--accent)]">{pushStatus.wechat}</div>}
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
                    <option value="websocket">官方 WebSocket（免穿透 · 填 AppID 直连）</option>
                    <option value="webhook">官方 Webhook（Ed25519 · 需公网 HTTPS）</option>
                    <option value="onebot">OneBot v11 (NapCat/Lagrange)</option>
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
                          ? 'QQ 官方 WebSocket 已在线（免公网穿透，直接私聊/@机器人即可）'
                          : qqWs?.running
                            ? '正在连接 QQ 官方 WebSocket 网关…'
                            : '填好 AppID + ClientSecret 并勾选开启，无需公网 IP 自动直连'}
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>官方 Webhook（内置 op:13 Ed25519 验签）：</span>
                      {renderCopyBadge('qq_url', `${baseOrigin}/api/remote/qq/webhook`)}
                    </div>
                  )}
                  {qqWs?.lastError && <div className="text-[11px] text-amber-600 dark:text-amber-400">{qqWs.lastError}</div>}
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
              {pushStatus.qq && <div className="text-[11px] text-[var(--accent)]">{pushStatus.qq}</div>}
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
                    <option value="app">企业自建应用（1v1 私聊+群双向）</option>
                    <option value="webhook">自定义群机器人（仅推送）</option>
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
                    <span>事件订阅地址（自动过 Challenge + AES）：</span>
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
              {pushStatus.feishu && <div className="text-[11px] text-[var(--accent)]">{pushStatus.feishu}</div>}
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
                    <option value="polling">长轮询（免穿透 · 推荐）</option>
                    <option value="webhook">Webhook（需 HTTPS）</option>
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
                  <span>{tgPoll?.running ? 'Telegram 长轮询已在线（免公网穿透）' : '填好 Bot Token 并勾选开启，自动长轮询收发'}</span>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <span>setWebhook 地址：</span>
                  {renderCopyBadge('tg_url', `${baseOrigin}/api/remote/telegram/webhook?token=${config.remote.inboundToken}`)}
                </div>
              )}
              {tgPoll?.lastError && <div className="text-[11px] text-amber-600 dark:text-amber-400">{tgPoll.lastError}</div>}
              {pushStatus.telegram && <div className="text-[11px] text-[var(--accent)]">{pushStatus.telegram}</div>}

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

          {/* Multi-Channel Local Simulator */}
          <div className="pt-3 border-t border-[var(--border-soft)] space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-[var(--text-main)] inline-flex items-center gap-1.5">
                <Smartphone className="w-3.5 h-3.5 text-[var(--accent)]" /> 模拟手机端远程发指令实测：
              </div>
              <select
                value={simChannel}
                onChange={(e) => setSimChannel(e.target.value as typeof simChannel)}
                className="text-xs px-2.5 py-1 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              >
                <option value="generic">通用 Webhook / 快捷指令</option>
                <option value="qq">模拟 QQ 机器人入站</option>
                <option value="wechat">模拟微信桥接入站</option>
                <option value="feishu">模拟飞书事件订阅入站</option>
                <option value="telegram">模拟 Telegram Webhook 入站</option>
              </select>
            </div>
            <div className="flex gap-2">
              <input
                value={simMessage}
                onChange={(e) => setSimMessage(e.target.value)}
                className="flex-1 px-3 py-2 text-xs rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
              <button
                type="button"
                onClick={() => void testRemoteInbound()}
                disabled={testing}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[var(--sage)] text-white text-xs font-medium hover:opacity-90 cursor-pointer disabled:opacity-50 shrink-0"
              >
                <Send className="w-3.5 h-3.5" /> {testing ? '派发中…' : '模拟派活'}
              </button>
            </div>
            {simReply && (
              <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs text-[var(--text-main)] whitespace-pre-wrap">
                远程回执：{simReply}
              </div>
            )}
          </div>
        </div>

        {/* Web Remote & Tunnel Access */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
            <Globe className="w-4 h-4 text-[var(--accent)]" /> 手机网页远程控制（可选内网穿透 + 公网 PIN 锁屏）
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
            <div className="space-y-1.5">
              <label className="text-[var(--text-secondary)] font-medium block">
                你的公网 HTTPS 穿透域名（仅使用网页远控或 Webhook 模式时需要）
              </label>
              <input
                value={config.remote.publicBaseUrl || ''}
                onChange={(e) =>
                  void onSaveConfig({ remote: { ...config.remote, publicBaseUrl: e.target.value } })
                }
                placeholder="例如：https://heron.yourdomain.com"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-[var(--text-secondary)] font-medium inline-flex items-center gap-1">
                <Lock className="w-3.5 h-3.5 text-[var(--sage)]" /> 远程网页访问口令 PIN（本机免输，外网打开自动锁屏）
              </label>
              <input
                type="password"
                value={config.remote.webAccessPin || ''}
                onChange={(e) =>
                  void onSaveConfig({ remote: { ...config.remote, webAccessPin: e.target.value } })
                }
                placeholder="留空则不设口令；建议外网穿透时设置 6 位以上口令"
                className="w-full h-9 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)]"
              />
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-xs space-y-2">
            <div className="font-medium text-[var(--text-main)]">一键内网穿透命令参考：</div>
            <div className="flex flex-wrap gap-2 items-center">
              <span className="text-[var(--text-muted)]">Cloudflare 免费 HTTPS 穿透：</span>
              {renderCopyBadge('cf', 'cloudflared tunnel --url http://127.0.0.1:3800')}
            </div>
            <div className="flex flex-wrap gap-2 items-center">
              <span className="text-[var(--text-muted)]">Tailscale 私有组网：</span>
              {renderCopyBadge('ts', 'tailscale serve 3800')}
            </div>
            <div className="flex flex-wrap gap-2 items-center pt-1 border-t border-[var(--border-soft)]">
              <span className="text-[var(--text-muted)]">通用远程鉴权 Token：</span>
              {renderCopyBadge('token', config.remote.inboundToken)}
            </div>
          </div>
        </div>

        {/* Proactive Patrol */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <Bell className="w-4 h-4 text-[var(--accent)]" /> 定时主动巡检
            </div>
            <button
              type="button"
              onClick={() => void onPatrolNow()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer"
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
                    className="text-[var(--text-muted)] hover:text-red-500 cursor-pointer"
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

          <div className="flex justify-end">
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
              <Save className="w-3 h-3" /> 所有改动自动实时保存至本地安全配置
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
