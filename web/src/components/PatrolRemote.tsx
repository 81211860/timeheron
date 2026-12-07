import { useState } from 'react';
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
} from 'lucide-react';
import type { AppConfig, IdeaCard } from '../types';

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
      let headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-timeheron-token': config.remote.inboundToken,
      };
      let body: Record<string, unknown> = { channel: 'mobile-preview', message: simMessage };

      if (simChannel === 'qq') {
        url = '/api/remote/qq/webhook?sync=1';
        if (config.remote.qq.accessToken) headers.Authorization = `Bearer ${config.remote.qq.accessToken}`;
        body = { post_type: 'message', user_id: config.remote.qq.targetId || '10001', raw_message: simMessage };
      } else if (simChannel === 'wechat') {
        url = '/api/remote/wechat/webhook';
        body = { sender: 'owner', content: simMessage, token: config.remote.wechat.token || config.remote.inboundToken };
      } else if (simChannel === 'feishu') {
        url = '/api/remote/feishu/events?sync=1';
        body = {
          header: { event_id: `sim_${Date.now()}`, token: config.remote.feishu.verificationToken || config.remote.inboundToken },
          event: { message: { content: JSON.stringify({ text: simMessage }) } },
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

  return (
    <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div>
          <h1 className="font-editorial text-2xl font-bold text-[var(--text-main)]">远程派活与主动巡检</h1>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            支持手机网页内网穿透直连，以及 QQ Bot、微信 / 企业微信、飞书、Telegram、OpenClaw / 快捷指令双向派活
          </p>
        </div>

        {/* Web Remote & Tunnel Access (Self-hosted Cloudflare Tunnel / Tailscale / frp) */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
              <Globe className="w-4 h-4 text-[var(--accent)]" /> 手机网页远程控制（支持内网穿透 + 口令保护）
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

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
            <div className="space-y-1.5">
              <label className="text-[var(--text-secondary)] font-medium block">
                你的公网穿透域名（可选，填了自动生成所有机器人回调地址）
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
            <div className="font-medium text-[var(--text-main)]">一键内网穿透参考命令（任选其一，装好即可用手机浏览器访问本页）：</div>
            <div className="flex flex-wrap gap-2 items-center">
              <span className="text-[var(--text-muted)]">Cloudflare 免费穿透：</span>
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

        {/* Multi-Channel Bot Bridges */}
        <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-5 space-y-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center gap-2 font-semibold text-sm text-[var(--text-main)]">
            <MessageCircle className="w-4 h-4 text-[var(--sage)]" /> 即时通讯机器人双向接入（QQ / 微信 / 飞书 / Telegram / OpenClaw）
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
            {/* QQ Bot (OneBot v11 / NapCat / Lagrange) */}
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
                  QQ 机器人（OneBot v11 / NapCat / Lagrange）
                </label>
                <button
                  type="button"
                  onClick={() => void testPush('qq')}
                  className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                >
                  测试推送
                </button>
              </div>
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
                  value={config.remote.qq.accessToken}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, qq: { ...config.remote.qq, accessToken: e.target.value } },
                    })
                  }
                  placeholder="Access Token（可选）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={config.remote.qq.targetType}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: {
                        ...config.remote,
                        qq: { ...config.remote.qq, targetType: e.target.value as 'private' | 'group' },
                      },
                    })
                  }
                  className="px-2 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                >
                  <option value="private">私聊推送</option>
                  <option value="group">群聊推送</option>
                </select>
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
                  placeholder="允许操控 QQ 白名单"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>OneBot HTTP 上报地址：</span>
                {renderCopyBadge('qq_url', `${baseOrigin}/api/remote/qq/webhook`)}
              </div>
              {pushStatus.qq && <div className="text-[11px] text-[var(--accent)]">{pushStatus.qq}</div>}
            </div>

            {/* WeChat / WeCom / Gewechat */}
            <div className="p-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] space-y-2.5">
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
                  微信 / 企业微信机器人
                </label>
                <button
                  type="button"
                  onClick={() => void testPush('wechat')}
                  className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                >
                  测试推送
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={config.remote.wechat.mode}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: {
                        ...config.remote,
                        wechat: { ...config.remote.wechat, mode: e.target.value as 'wecom' | 'gewechat' | 'webhook' },
                      },
                    })
                  }
                  className="px-2 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                >
                  <option value="wecom">企业微信群机器人</option>
                  <option value="gewechat">Gewechat / 个人微信桥接</option>
                  <option value="webhook">通用微信 Webhook</option>
                </select>
                <input
                  value={config.remote.wechat.webhookUrl}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, wechat: { ...config.remote.wechat, webhookUrl: e.target.value } },
                    })
                  }
                  placeholder="外发 Webhook URL"
                  className="col-span-2 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={config.remote.wechat.token}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, wechat: { ...config.remote.wechat, token: e.target.value } },
                    })
                  }
                  placeholder="鉴权 Token（留空默认复用全局 Token）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
                <input
                  value={config.remote.wechat.allowedSenders.join(',')}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: {
                        ...config.remote,
                        wechat: {
                          ...config.remote.wechat,
                          allowedSenders: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                        },
                      },
                    })
                  }
                  placeholder="允许操控的微信号白名单（逗号分隔）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>桥接入站回调地址：</span>
                {renderCopyBadge('wx_url', `${baseOrigin}/api/remote/wechat/webhook`)}
              </div>
              {pushStatus.wechat && <div className="text-[11px] text-[var(--accent)]">{pushStatus.wechat}</div>}
            </div>

            {/* Feishu / Lark */}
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
                  飞书机器人（支持事件订阅 + 签名校验）
                </label>
                <button
                  type="button"
                  onClick={() => void testPush('feishu')}
                  className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                >
                  测试推送
                </button>
              </div>
              <input
                value={config.remote.feishu.webhookUrl}
                onChange={(e) =>
                  void onSaveConfig({
                    remote: { ...config.remote, feishu: { ...config.remote.feishu, webhookUrl: e.target.value } },
                  })
                }
                placeholder="飞书群机器人 Webhook URL"
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={config.remote.feishu.signSecret || ''}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, feishu: { ...config.remote.feishu, signSecret: e.target.value } },
                    })
                  }
                  placeholder="Webhook 签名校验密钥（可选）"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
                <input
                  value={config.remote.feishu.verificationToken || ''}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: {
                        ...config.remote,
                        feishu: { ...config.remote.feishu, verificationToken: e.target.value },
                      },
                    })
                  }
                  placeholder="事件订阅 Verification Token"
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>飞书事件请求地址（自动过 Challenge）：</span>
                {renderCopyBadge('fs_url', `${baseOrigin}/api/remote/feishu/events`)}
              </div>
              {pushStatus.feishu && <div className="text-[11px] text-[var(--accent)]">{pushStatus.feishu}</div>}
            </div>

            {/* Telegram + OpenClaw */}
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
                  Telegram 机器人（双向）
                </label>
                <button
                  type="button"
                  onClick={() => void testPush('telegram')}
                  className="text-[11px] px-2 py-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent)] text-[var(--text-secondary)] cursor-pointer"
                >
                  测试推送
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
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
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>Telegram Webhook：</span>
                {renderCopyBadge('tg_url', `${baseOrigin}/api/remote/telegram/webhook?token=${config.remote.inboundToken}`)}
              </div>
              {pushStatus.telegram && <div className="text-[11px] text-[var(--accent)]">{pushStatus.telegram}</div>}

              <div className="pt-2 border-t border-[var(--border-soft)] space-y-2">
                <div className="flex items-center justify-between gap-2">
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
                </div>
                <input
                  value={config.remote.openclaw.webhookUrl}
                  onChange={(e) =>
                    void onSaveConfig({
                      remote: { ...config.remote, openclaw: { ...config.remote.openclaw, webhookUrl: e.target.value } },
                    })
                  }
                  placeholder="OpenClaw / 自定义外发回调 URL（可选）"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                />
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
                <option value="qq">模拟 QQ (OneBot v11)</option>
                <option value="wechat">模拟微信 / 企业微信</option>
                <option value="feishu">模拟飞书事件回调</option>
                <option value="telegram">模拟 Telegram 消息</option>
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
