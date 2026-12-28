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

const CRON_FIELD_SPECS: ReadonlyArray<{ label: string; min: number; max: number; isDow?: boolean }> = [
  { label: '分钟', min: 0, max: 59 },
  { label: '小时', min: 0, max: 23 },
  { label: '日期', min: 1, max: 31 },
  { label: '月份', min: 1, max: 12 },
  { label: '星期', min: 0, max: 7, isDow: true },
];

const MAX_DAYS_IN_MONTH: Record<number, number> = {
  1: 31,
  2: 29,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
};

function validateCronField(
  expr: string,
  spec: { label: string; min: number; max: number; isDow?: boolean }
): { valid: boolean; error?: string } {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { valid: false, error: `${spec.label}字段不能为空` };
  }
  const segments = trimmed.split(',');
  for (const seg of segments) {
    if (!seg) {
      return { valid: false, error: `${spec.label}字段存在空逗号分段：${expr}` };
    }
    const slashParts = seg.split('/');
    if (slashParts.length > 2) {
      return { valid: false, error: `${spec.label}字段步长格式无效：${seg}` };
    }
    const [rangePart, stepStr] = slashParts;
    if (!rangePart) {
      return { valid: false, error: `${spec.label}字段缺少范围值：${seg}` };
    }

    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        return { valid: false, error: `${spec.label}字段步长必须为正整数：${seg}` };
      }
      const step = Number(stepStr);
      const maxStep = spec.max - spec.min + 1;
      if (!Number.isInteger(step) || step < 1 || step > maxStep) {
        return { valid: false, error: `${spec.label}字段步长超出范围 (1-${maxStep})：${seg}` };
      }
    }

    if (rangePart === '*') {
      continue;
    }

    if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return { valid: false, error: `${spec.label}字段范围格式无效：${rangePart}` };
      }
      const a = Number(bounds[0]);
      const b = Number(bounds[1]);
      if (a < spec.min || a > spec.max || b < spec.min || b > spec.max) {
        return {
          valid: false,
          error: `${spec.label}字段超出合法范围 (${spec.min}-${spec.max})：${rangePart}`,
        };
      }
      if (!spec.isDow && a > b) {
        return {
          valid: false,
          error: `${spec.label}字段范围起止倒置：${rangePart}`,
        };
      }
      continue;
    }

    if (!/^\d+$/.test(rangePart)) {
      return { valid: false, error: `${spec.label}字段包含非法字符：${rangePart}` };
    }
    const num = Number(rangePart);
    if (num < spec.min || num > spec.max) {
      return {
        valid: false,
        error: `${spec.label}字段超出合法范围 (${spec.min}-${spec.max})：${rangePart}`,
      };
    }
  }
  return { valid: true };
}

/**
 * Strict 5-field Cron validator (minute 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-7).
 * Rejects impossible expressions such as `60 25 * * *`, `* * 0 * *`, `0 9 31 2 *`, or zero-step expressions.
 */
export function validateCronExpr(cron: string): { valid: boolean; error?: string } {
  const parts = String(cron || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length !== 5) {
    return { valid: false, error: `Cron 必须为标准 5 位（分 时 日 月 周），当前有 ${parts.length} 位` };
  }
  for (let i = 0; i < 5; i++) {
    const check = validateCronField(parts[i], CRON_FIELD_SPECS[i]);
    if (!check.valid) return check;
  }
  // Reject obviously impossible fixed calendar date (e.g. Feb 30/31, Apr 31)
  if (/^\d+$/.test(parts[2]) && /^\d+$/.test(parts[3])) {
    const dom = Number(parts[2]);
    const mon = Number(parts[3]);
    const maxDay = MAX_DAYS_IN_MONTH[mon] ?? 31;
    if (dom > maxDay) {
      return { valid: false, error: `${mon} 月不存在 ${dom} 日` };
    }
  }
  return { valid: true };
}

export function isValidCronExpr(cron: string): boolean {
  return validateCronExpr(cron).valid;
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
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < min || a > max || b < min || b > max) continue;
      if (isDow && a === 7) a = 0;
      if (isDow && b === 7) b = 0;
      if (a <= b) {
        if (normVal >= a && normVal <= b && (normVal - a) % step === 0) return true;
      } else {
        // Wrap-around (e.g. DOW 5-1 -> Fri, Sat, Sun, Mon)
        if (normVal >= a) {
          if ((normVal - a) % step === 0) return true;
        } else if (normVal <= b) {
          const span = (isDow ? 7 : max - min + 1);
          const dist = span - a + normVal;
          if (dist % step === 0) return true;
        }
      }
      continue;
    }

    let single = parseInt(rangePart, 10);
    if (!Number.isFinite(single) || single < min || single > max) continue;
    if (isDow && single === 7) single = 0;
    if (stepStr) {
      if (normVal >= single && (normVal - single) % step === 0) return true;
    } else if (normVal === single) {
      return true;
    }
  }
  return false;
}

export function matchesCronNow(cron: string, date: Date): boolean {
  if (!isValidCronExpr(cron)) return false;
  const parts = cron.trim().split(/\s+/);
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
        const dowMap: Record<string, string> = {
          '0': '周日',
          '1': '周一',
          '2': '周二',
          '3': '周三',
          '4': '周四',
          '5': '周五',
          '6': '周六',
          '7': '周日',
        };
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

export type ScheduleJobUpdatePatch = Partial<
  Pick<ScheduleJob, 'title' | 'kind' | 'cron' | 'runAt' | 'action' | 'prompt' | 'pushRemote' | 'enabled'>
> & {
  delayMinutes?: number;
};

/**
 * Natural Language Scheduler (One-shot Reminders + Standard 5-Field Local Cron Automation).
 * - Persists schedules atomically to `<dataDir>/schedules.json`.
 * - Enforces strict 5-field Cron range validation.
 * - Broadcasts `schedules:updated` to both local subscribers and Cordis `ctx.emit` on every change/trigger.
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
      tid.unref?.();
      return () => clearInterval(tid);
    });
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private broadcastUpdate(): void {
    const snapshot = this.listJobs();
    for (const fn of this.listeners) {
      try {
        fn({ type: 'schedules:updated', data: snapshot });
      } catch {
        // ignore listener errors
      }
    }
    try {
      (this.ctx as any).emit?.('schedules:updated', snapshot);
    } catch {
      // ignore Cordis event bus errors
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
      const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.jobs, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.storePath);
    } catch {
      // ignore disk errors
    }
    this.broadcastUpdate();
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
      const check = validateCronExpr(cron || '');
      if (!check.valid) {
        return {
          ok: false,
          error: `无效的 5 位 Cron 表达式（${check.error}），例如 "30 8 * * *" 代表每天早上 8:30`,
        };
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

  /**
   * Edit an existing scheduled job's title, schedule (cron/runAt/delayMinutes), prompt, action, pushRemote, or enabled state.
   */
  updateJob(idOrTitle: string, patch: ScheduleJobUpdatePatch): { ok: boolean; job?: ScheduleJob; error?: string } {
    const job = this.findJob(idOrTitle);
    if (!job) return { ok: false, error: `未找到定时任务：${idOrTitle}` };

    const nextTitle = patch.title !== undefined ? String(patch.title).trim() || job.title : job.title;
    const nextPrompt = patch.prompt !== undefined ? String(patch.prompt).trim() : job.prompt;
    if (!nextPrompt) {
      return { ok: false, error: '提醒内容或任务指令不能为空' };
    }

    const nextKind: 'once' | 'cron' =
      patch.kind !== undefined ? (patch.kind === 'cron' ? 'cron' : 'once') : job.kind;
    let nextCron = patch.cron !== undefined ? String(patch.cron).trim() : job.cron;
    let nextRunAt = patch.runAt !== undefined ? String(patch.runAt).trim() : job.runAt;

    if (nextKind === 'cron') {
      const check = validateCronExpr(nextCron || '');
      if (!check.valid) {
        return {
          ok: false,
          error: `无效的 5 位 Cron 表达式（${check.error}），例如 "30 8 * * *" 代表每天早上 8:30`,
        };
      }
      nextRunAt = undefined;
    } else {
      if (typeof patch.delayMinutes === 'number' && Number.isFinite(patch.delayMinutes) && patch.delayMinutes > 0) {
        nextRunAt = new Date(Date.now() + patch.delayMinutes * 60_000).toISOString();
      } else if (nextRunAt) {
        const d = new Date(nextRunAt);
        if (Number.isNaN(d.getTime())) {
          return { ok: false, error: `无法解析触发时间：${nextRunAt}` };
        }
        nextRunAt = d.toISOString();
      } else {
        return { ok: false, error: '一次性定时任务需要提供有效的 runAt 或 delayMinutes' };
      }
      nextCron = undefined;
    }

    const scheduleChanged = nextKind !== job.kind || nextCron !== job.cron || nextRunAt !== job.runAt;

    job.title = nextTitle;
    job.prompt = nextPrompt;
    job.kind = nextKind;
    job.cron = nextCron;
    job.runAt = nextRunAt;
    if (patch.action !== undefined) {
      job.action = patch.action === 'agent_task' ? 'agent_task' : 'reminder';
    }
    if (patch.pushRemote !== undefined) {
      job.pushRemote = Boolean(patch.pushRemote);
    }
    if (patch.enabled !== undefined) {
      job.enabled = Boolean(patch.enabled);
    }
    job.humanSchedule = describeScheduleHuman(job);

    if (scheduleChanged) {
      this.lastFiredMinute.delete(job.id);
    }

    this.saveJobs();
    return { ok: true, job: { ...job } };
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
          await this.ctx.tools
            .sendRemoteNotification('all', `⏰ 定时提醒：${job.title}\n${job.prompt}`)
            .catch(() => undefined);
        }
      } else {
        const out = await this.ctx.orchestrator.handleUserMessage(`[定时自动任务：${job.title}] ${job.prompt}`, {
          source: 'idea',
        });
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
