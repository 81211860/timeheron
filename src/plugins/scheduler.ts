import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { ScheduleJob } from '../types.js';
import { shortId } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    scheduler: SchedulerService;
  }
}

export interface SchedulerConfig {
  dataDir: string;
}

function matchCronField(expr: string, value: number, min: number, max: number, isDow = false): boolean {
  const normVal = isDow && value === 7 ? 0 : value;
  for (const rawPart of expr.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const [rangePart, stepStr] = part.split('/');
    const step = stepStr ? parseInt(stepStr, 10) : 1;
    if (!Number.isFinite(step) || step <= 0) continue;

    if (rangePart === '*') {
      if ((normVal - min) % step === 0) return true;
      continue;
    }

    if (rangePart.includes('-')) {
      const [aStr, bStr] = rangePart.split('-');
      let a = parseInt(aStr, 10);
      let b = parseInt(bStr, 10);
      if (isDow && a === 7) a = 0;
      if (isDow && b === 7) b = 0;
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      if (a <= b) {
        if (normVal >= a && normVal <= b && (normVal - a) % step === 0) return true;
      } else {
        // Wrap-around e.g. 5-1
        if ((normVal >= a || normVal <= b) && (normVal >= a ? (normVal - a) % step === 0 : true)) return true;
      }
      continue;
    }

    let single = parseInt(rangePart, 10);
    if (isDow && single === 7) single = 0;
    if (Number.isFinite(single) && single >= min && single <= max && normVal === single) {
      return true;
    }
  }
  return false;
}

export function isValidCronExpr(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((p) => /^[\d*,\-/]+$/.test(p));
}

export function matchesCronNow(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [m, h, dom, mon, dow] = parts;
  return (
    matchCronField(m, date.getMinutes(), 0, 59) &&
    matchCronField(h, date.getHours(), 0, 23) &&
    matchCronField(dom, date.getDate(), 1, 31) &&
    matchCronField(mon, date.getMonth() + 1, 1, 12) &&
    matchCronField(dow, date.getDay(), 0, 7, true)
  );
}

export function describeScheduleHuman(job: Pick<ScheduleJob, 'kind' | 'cron' | 'runAt'>): string {
  if (job.kind === 'once' && job.runAt) {
    const d = new Date(job.runAt);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    return job.runAt;
  }
  if (job.kind === 'cron' && job.cron) {
    const parts = job.cron.trim().split(/\s+/);
    if (parts.length === 5) {
      const [m, h, dom, mon, dow] = parts;
      const pad = (x: string) => x.padStart(2, '0');
      if (m.startsWith('*/') && h === '*' && dom === '*' && mon === '*' && dow === '*') {
        return `每 ${m.slice(2)} 分钟`;
      }
      if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*') {
        const hm = `${pad(h)}:${pad(m)}`;
        if (dow === '*') return `每天 ${hm}`;
        if (dow === '1-5') return `工作日 ${hm}`;
        const dowMap: Record<string, string> = { '0': '周日', '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六', '7': '周日' };
        if (dowMap[dow]) return `每${dowMap[dow]} ${hm}`;
      }
    }
    return `Cron: ${job.cron}`;
  }
  return '未设定时间';
}

function minuteKeyOf(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}-${date.getHours()}-${date.getMinutes()}`;
}

/**
 * Natural Language Scheduler (One-shot Reminders + Standard 5-Field Local Cron Automation).
 * - Persists schedules to `<dataDir>/schedules.json`.
 * - Delivers reminders & automated agent reports to BOTH Web chat timeline AND connected remote channels (WeChat/Telegram/etc.).
 * - Uses Cordis `ctx.effect()` so the polling timer cleans up automatically on disposal.
 */
export class SchedulerService extends Service {
  static inject = ['llm', 'orchestrator', 'tools'];

  private storePath: string;
  private jobs: ScheduleJob[] = [];
  private lastFiredMinute = new Map<string, string>();
  private runningIds = new Set<string>();
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();

  constructor(ctx: Context, public pluginConfig: SchedulerConfig) {
    super(ctx, 'scheduler');
    this.storePath = path.join(pluginConfig.dataDir, 'schedules.json');
    this.loadJobs();

    ctx.effect(() => {
      const tid = setInterval(() => {
        void this.tick(new Date());
      }, 15_000);
      return () => clearInterval(tid);
    });
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) {
      try {
        fn({ type, data });
      } catch {
        // ignore listener errors
      }
    }
  }

  private loadJobs(): void {
    try {
      if (fs.existsSync(this.storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
        if (Array.isArray(parsed)) {
          this.jobs = parsed as ScheduleJob[];
        }
      }
    } catch {
      this.jobs = [];
    }
  }

  private saveJobs(): void {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(this.storePath, JSON.stringify(this.jobs, null, 2), 'utf8');
    } catch {
      // ignore disk errors
    }
    this.emit('schedules:updated', this.listJobs());
  }

  listJobs(): ScheduleJob[] {
    return this.jobs.map((j) => ({
      ...j,
      humanSchedule: describeScheduleHuman(j),
    }));
  }

  createJob(input: {
    title: string;
    kind: 'once' | 'cron';
    cron?: string;
    runAt?: string;
    delayMinutes?: number;
    action?: 'reminder' | 'agent_task';
    prompt: string;
    pushRemote?: boolean;
  }): { ok: boolean; job?: ScheduleJob; error?: string } {
    const title = String(input.title || '').trim() || '定时任务';
    const prompt = String(input.prompt || '').trim();
    if (!prompt) {
      return { ok: false, error: '提醒内容或任务指令不能为空' };
    }

    const kind: 'once' | 'cron' = input.kind === 'cron' ? 'cron' : 'once';
    let cron = input.cron?.trim();
    let runAt = input.runAt?.trim();

    if (kind === 'cron') {
      if (!cron || !isValidCronExpr(cron)) {
        return { ok: false, error: '无效的 5 位 Cron 表达式（例如 "30 8 * * *" 代表每天早上 8:30）' };
      }
      runAt = undefined;
    } else {
      if (typeof input.delayMinutes === 'number' && Number.isFinite(input.delayMinutes) && input.delayMinutes > 0) {
        runAt = new Date(Date.now() + input.delayMinutes * 60_000).toISOString();
      } else if (runAt) {
        const d = new Date(runAt);
        if (Number.isNaN(d.getTime())) {
          return { ok: false, error: `无法解析触发时间：${runAt}` };
        }
        runAt = d.toISOString();
      } else {
        return { ok: false, error: '一次性定时任务需要提供 delayMinutes（分钟数）或 runAt（ISO 时间）' };
      }
      cron = undefined;
    }

    const job: ScheduleJob = {
      id: shortId('sch'),
      title,
      kind,
      cron,
      runAt,
      action: input.action === 'agent_task' ? 'agent_task' : 'reminder',
      prompt,
      pushRemote: input.pushRemote !== false,
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
      humanSchedule: describeScheduleHuman({ kind, cron, runAt }),
    };

    this.jobs.unshift(job);
    this.saveJobs();
    return { ok: true, job };
  }

  toggleJob(idOrTitle: string, enabled: boolean): { ok: boolean; job?: ScheduleJob; error?: string } {
    const job = this.findJob(idOrTitle);
    if (!job) return { ok: false, error: `未找到定时任务：${idOrTitle}` };
    job.enabled = enabled;
    this.saveJobs();
    return { ok: true, job: { ...job, humanSchedule: describeScheduleHuman(job) } };
  }

  deleteJob(idOrTitle: string): { ok: boolean; error?: string } {
    const job = this.findJob(idOrTitle);
    if (!job) return { ok: false, error: `未找到定时任务：${idOrTitle}` };
    this.jobs = this.jobs.filter((j) => j.id !== job.id);
    this.lastFiredMinute.delete(job.id);
    this.saveJobs();
    return { ok: true };
  }

  private findJob(query: string): ScheduleJob | undefined {
    const q = query.trim().toLowerCase();
    return this.jobs.find((j) => j.id === query.trim() || j.title.toLowerCase().includes(q));
  }

  async tick(now: Date): Promise<string[]> {
    const firedIds: string[] = [];
    const mKey = minuteKeyOf(now);

    for (const job of [...this.jobs]) {
      if (!job.enabled || this.runningIds.has(job.id)) continue;

      let shouldFire = false;
      if (job.kind === 'once' && job.runAt) {
        const targetTs = new Date(job.runAt).getTime();
        if (Number.isFinite(targetTs) && now.getTime() >= targetTs) {
          shouldFire = true;
        }
      } else if (job.kind === 'cron' && job.cron) {
        if (this.lastFiredMinute.get(job.id) !== mKey && matchesCronNow(job.cron, now)) {
          shouldFire = true;
        }
      }

      if (shouldFire) {
        this.lastFiredMinute.set(job.id, mKey);
        firedIds.push(job.id);
        void this.executeJob(job);
      }
    }

    return firedIds;
  }

  async runJobNow(idOrTitle: string): Promise<{ ok: boolean; summary?: string; error?: string }> {
    const job = this.findJob(idOrTitle);
    if (!job) return { ok: false, error: `未找到定时任务：${idOrTitle}` };
    return this.executeJob(job);
  }

  private async executeJob(job: ScheduleJob): Promise<{ ok: boolean; summary?: string; error?: string }> {
    if (this.runningIds.has(job.id)) {
      return { ok: false, error: '该定时任务正在执行中' };
    }
    this.runningIds.add(job.id);
    try {
      let summary = '';
      if (job.action === 'reminder') {
        const msg = `⏰ **定时提醒 · ${job.title}**\n\n${job.prompt}`;
        await this.ctx.orchestrator.postProactiveAssistantMessage(msg, ['定时提醒触发']);
        summary = `已发送提醒：${job.prompt.slice(0, 80)}`;
        if (job.pushRemote) {
          await this.ctx.tools.sendRemoteNotification('all', `⏰ 定时提醒：${job.title}\n${job.prompt}`).catch(() => undefined);
        }
      } else {
        const out = await this.ctx.orchestrator.handleUserMessage(
          `[定时自动任务：${job.title}] ${job.prompt}`,
          { source: 'idea' }
        );
        summary = out.reply.slice(0, 180);
        if (job.pushRemote && out.reply) {
          await this.ctx.tools
            .sendRemoteNotification('all', `📌 定时任务完成：${job.title}\n\n${out.reply.slice(0, 1200)}`)
            .catch(() => undefined);
        }
      }

      job.lastRunAt = new Date().toISOString();
      job.lastRunSummary = summary;
      job.runCount = (job.runCount || 0) + 1;
      if (job.kind === 'once') {
        job.enabled = false;
      }
      this.saveJobs();
      return { ok: true, summary };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      job.lastRunAt = new Date().toISOString();
      job.lastRunSummary = `执行失败：${errMsg}`;
      this.saveJobs();
      return { ok: false, error: errMsg };
    } finally {
      this.runningIds.delete(job.id);
    }
  }
}
