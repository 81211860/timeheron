import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { ApprovalRequest, PermissionMode, SafetyTier } from '../types.js';
import { shortId } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    sentinel: SentinelGateService;
  }
}

export interface SentinelConfig {
  dataDir: string;
}

export type SentinelListener = (event: { type: string; data: unknown }) => void;

const TOOL_TIERS: Record<string, SafetyTier> = {
  // Green: read-only / research / draft artifacts / Pi sandbox read tools
  memory_read_volume: 'green',
  memory_lookup_ref: 'green',
  memory_search_all: 'green',
  fs_list: 'green',
  fs_read: 'green',
  fs_search: 'green',
  fs_index_folder: 'green',
  doc_inspect: 'green',
  doc_search_linked: 'green',
  doc_deep_read: 'green',
  read: 'green',
  grep: 'green',
  find: 'green',
  ls: 'green',
  web_search: 'green',
  arxiv_search: 'green',
  web_fetch: 'green',
  artifact_create: 'green',
  browser_browse: 'green',
  browser_open: 'green',
  browser_snapshot: 'green',
  spawn_task: 'green',
  get_task_detail: 'green',
  control_task: 'green',
  steer_task: 'green',
  schedule_create: 'green',
  schedule_list: 'green',
  schedule_manage: 'green',
  create_skill: 'green',
  list_plugins: 'green',
  read_skill: 'green',
  // Yellow: external writes / user folder modifications / remote messages / dynamic plugin code
  fs_write_user: 'yellow',
  fs_move_rename: 'yellow',
  browser_interact: 'yellow',
  browser_action: 'yellow',
  remote_send_message: 'yellow',
  create_plugin: 'yellow',
  manage_plugin: 'yellow',
  // Red: irreversible destructive actions
  fs_delete_permanent: 'red',
  payment_checkout: 'red',
};

export interface AuditEntry {
  id: string;
  timestamp: string;
  toolName: string;
  tier: SafetyTier;
  decision: 'allowed' | 'allowed_autonomous' | 'approved' | 'rejected' | 'blocked_red';
  actionSummary: string;
  taskId?: string;
}

export class SentinelGateService extends Service {
  static inject = ['llm'];

  private approvalsPath: string;
  private auditPath: string;
  private approvals: ApprovalRequest[] = [];
  private pendingWaiters = new Map<string, (approved: boolean, note?: string) => void>();
  private listeners = new Set<SentinelListener>();

  constructor(ctx: Context, public config: SentinelConfig) {
    super(ctx, 'sentinel');
    fs.mkdirSync(config.dataDir, { recursive: true });
    this.approvalsPath = path.join(config.dataDir, 'approvals.json');
    this.auditPath = path.join(config.dataDir, 'sentinel_audit.jsonl');
    this.loadApprovals();
  }

  private loadApprovals(): void {
    if (!fs.existsSync(this.approvalsPath)) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.approvalsPath, 'utf8')) as ApprovalRequest[];
      // Any stale pending approvals from previous crash are marked rejected so tasks don't hang forever
      this.approvals = list.map((a) =>
        a.status === 'pending'
          ? { ...a, status: 'rejected', resolvedAt: new Date().toISOString(), note: '服务重启自动关闭' }
          : a
      );
      this.saveApprovals();
    } catch {
      this.approvals = [];
    }
  }

  private saveApprovals(): void {
    fs.writeFileSync(this.approvalsPath, JSON.stringify(this.approvals, null, 2), 'utf8');
  }

  subscribe(fn: SentinelListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) fn({ type, data });
  }

  getTier(toolName: string, args?: Record<string, unknown>, sandboxDir?: string): SafetyTier {
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = String(args?.command || '');
      if (/\b(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|sudo\s|mkfs|dd\s+if=|shutdown|reboot|diskpart|format\s+[a-z]:)\b/i.test(cmd)) {
        return 'red';
      }
      if (/\b(?:rd|rmdir)\s+\/s\b/i.test(cmd) || /\bRemove-Item\b.*-Recurse/i.test(cmd)) {
        return 'red';
      }
      if (/\brm\s+/.test(cmd) && (!sandboxDir || !cmd.includes(sandboxDir))) {
        return 'red';
      }
      const cmdNoFd = cmd.replace(/[0-2]?>&[0-2]/g, '').replace(/2>\s*\/dev\/null/g, '');
      if (
        sandboxDir &&
        /(\/Users\/|~\/|\/tmp\/)/.test(cmdNoFd) &&
        !cmdNoFd.includes(sandboxDir) &&
        /(>|tee\s|mv\s|cp\s|sed\s+-i|writeFile|open\()/i.test(cmdNoFd)
      ) {
        return 'yellow';
      }
      return 'green';
    }
    if (toolName === 'browser_action') {
      const act = String(args?.action || '');
      const readOnlyActs = new Set(['open', 'snapshot', 'scroll', 'back', 'forward', 'reload', 'wait', 'screenshot', 'new_tab', 'switch_tab', 'close_tab', 'close']);
      return readOnlyActs.has(act) ? 'green' : 'yellow';
    }
    if ((toolName === 'write' || toolName === 'edit') && sandboxDir) {
      const p = path.resolve(sandboxDir, String(args?.path || ''));
      return p.startsWith(path.resolve(sandboxDir)) ? 'green' : 'yellow';
    }
    return TOOL_TIERS[toolName] ?? 'yellow';
  }

  listApprovals(): ApprovalRequest[] {
    return [...this.approvals].reverse();
  }

  listAudit(limit = 50): AuditEntry[] {
    if (!fs.existsSync(this.auditPath)) return [];
    const lines = fs.readFileSync(this.auditPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => JSON.parse(l) as AuditEntry);
  }

  private appendAudit(entry: Omit<AuditEntry, 'id' | 'timestamp'>): void {
    const rec: AuditEntry = {
      id: shortId('aud'),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(this.auditPath, JSON.stringify(rec) + '\n', 'utf8');
  }

  private summarizeAction(toolName: string, args: Record<string, unknown>): string {
    switch (toolName) {
      case 'fs_write_user':
        return `写入/覆盖本地文件：${String(args.path || '')}`;
      case 'fs_move_rename':
        return `移动/重命名文件：${String(args.from || '')} → ${String(args.to || '')}`;
      case 'fs_delete_permanent':
        return `永久删除文件：${String(args.path || '')}`;
      case 'browser_interact':
        return `在网页执行交互操作 (${String(args.action || '')})：${String(args.url || '')}`;
      case 'remote_send_message':
        return `向外部通道 (${String(args.channel || 'all')}) 发送消息：${String(args.text || '').slice(0, 60)}`;
      case 'sandbox_bash':
      case 'bash':
        return `在沙盒终端执行命令：${String(args.command || '').slice(0, 80)}`;
      default:
        return `执行操作 ${toolName}`;
    }
  }

  private getPermissionMode(): PermissionMode {
    return this.ctx.llm?.getConfig()?.permissionMode || 'balanced';
  }

  /**
   * Hard catastrophic self-destruct protection that stays active even in autonomous mode
   * (prevents wiping `/`, `$HOME`, `/System`, `/Users`, Windows system drives/dirs, disk formatting, or real payment checkout).
   */
  private isCatastrophic(toolName: string, args: Record<string, unknown>): boolean {
    if (toolName === 'payment_checkout') return true;
    if (toolName === 'fs_delete_permanent') {
      const rawPath = String(args.path || '').trim();
      if (!rawPath) return true;
      const target = path.resolve(rawPath);
      const parsed = path.parse(target);
      // Block filesystem root on any OS (`/` on POSIX, `C:\` / `D:\` on Windows)
      if (target === parsed.root) return true;
      const home = path.resolve(os.homedir());
      const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const protectedRoots = new Set(
        [
          '/',
          '/System',
          '/Users',
          '/Applications',
          '/Library',
          '/usr',
          '/bin',
          '/etc',
          home,
          process.env.SystemRoot || 'C:\\Windows',
          process.env.PROGRAMFILES || 'C:\\Program Files',
          process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
          'C:\\Users',
        ]
          .filter(Boolean)
          .map((p) => norm(path.resolve(p)))
      );
      return protectedRoots.has(norm(target));
    }
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = String(args.command || '');
      if (/\b(mkfs|dd\s+if=|shutdown|reboot|halt|diskpart|format\s+[a-z]:)\b/i.test(cmd)) return true;
      if (/\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/(?:\s|$|\*)|~\/?(?:\s|$|\*)|\/Users\/?(?:\s|$)|\/System)/i.test(cmd)) {
        return true;
      }
      if (/\b(?:rd|rmdir)\s+\/s\b.*(?:[a-z]:\\(?:\s|$|windows|users|program\s+files))/i.test(cmd)) {
        return true;
      }
      if (/\bRemove-Item\b.*-Recurse.*(?:[a-z]:\\(?:\s|$|windows|users|program\s+files))/i.test(cmd)) {
        return true;
      }
    }
    return false;
  }

  async guard(
    toolName: string,
    args: Record<string, unknown>,
    meta?: { taskId?: string; taskTitle?: string; sandboxDir?: string; onApprovalRequested?: (req: ApprovalRequest) => void }
  ): Promise<{ allowed: boolean; reason?: string; approvalId?: string }> {
    const mode = this.getPermissionMode();
    const tier = this.getTier(toolName, args, meta?.sandboxDir);
    const summary = this.summarizeAction(toolName, args);

    // Always block catastrophic self-destruct actions in EVERY mode (strict / balanced / autonomous)!
    if (this.isCatastrophic(toolName, args)) {
      this.appendAudit({ toolName, tier: 'red', decision: 'blocked_red', actionSummary: summary, taskId: meta?.taskId });
      this.emit('sentinel:blocked', { toolName, summary, taskId: meta?.taskId });
      return {
        allowed: false,
        reason: `🔴 灾难级防误毁拦截：操作「${summary}」涉及系统根目录/主目录或真实支付，禁止执行。`,
      };
    }

    if (tier === 'green' && !(mode === 'strict' && (toolName === 'bash' || toolName === 'sandbox_bash'))) {
      this.appendAudit({ toolName, tier, decision: 'allowed', actionSummary: summary, taskId: meta?.taskId });
      return { allowed: true };
    }

    // Autonomous / Unrestricted Mode: allow all normal file writes, moves, deletes, and shell commands without blocking!
    if (mode === 'autonomous') {
      if (this.isCatastrophic(toolName, args)) {
        this.appendAudit({ toolName, tier: 'red', decision: 'blocked_red', actionSummary: summary, taskId: meta?.taskId });
        this.emit('sentinel:blocked', { toolName, summary, taskId: meta?.taskId });
        return {
          allowed: false,
          reason: `🔴 灾难级防误毁拦截：操作「${summary}」涉及系统根目录/主目录或真实支付，即使在完全自主模式下也禁止执行。`,
        };
      }
      this.appendAudit({
        toolName,
        tier,
        decision: 'allowed_autonomous',
        actionSummary: summary,
        taskId: meta?.taskId,
      });
      return { allowed: true };
    }

    if (tier === 'red') {
      this.appendAudit({ toolName, tier, decision: 'blocked_red', actionSummary: summary, taskId: meta?.taskId });
      this.emit('sentinel:blocked', { toolName, summary, taskId: meta?.taskId });
      return {
        allowed: false,
        reason: `🔴 红灯拦截：操作「${summary}」属于不可逆高危行为（红灯权限），系统已强制拒绝执行。如需放开自动执行，可在设置中切换为「完全自主模式」。`,
      };
    }

    // Yellow tier: suspend and wait for explicit approval
    const req: ApprovalRequest = {
      id: shortId('apr'),
      taskId: meta?.taskId,
      taskTitle: meta?.taskTitle,
      toolName,
      tier: 'yellow',
      actionSummary: summary,
      args,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    this.approvals.push(req);
    this.saveApprovals();
    this.emit('approval:created', req);
    meta?.onApprovalRequested?.(req);

    const decision = await new Promise<{ approved: boolean; note?: string }>((resolve) => {
      this.pendingWaiters.set(req.id, (approved, note) => resolve({ approved, note }));
    });

    this.appendAudit({
      toolName,
      tier: 'yellow',
      decision: decision.approved ? 'approved' : 'rejected',
      actionSummary: summary,
      taskId: meta?.taskId,
    });

    if (!decision.approved) {
      return {
        allowed: false,
        approvalId: req.id,
        reason: `🟡 主人已驳回该操作（${summary}）${decision.note ? `：${decision.note}` : ''}。请调整方案或停止该步骤。`,
      };
    }

    return { allowed: true, approvalId: req.id };
  }

  resolveApproval(id: string, approved: boolean, note?: string): ApprovalRequest | null {
    const item = this.approvals.find((a) => a.id === id);
    if (!item || item.status !== 'pending') return null;
    item.status = approved ? 'approved' : 'rejected';
    item.resolvedAt = new Date().toISOString();
    item.note = note;
    this.saveApprovals();
    this.emit('approval:resolved', item);

    const waiter = this.pendingWaiters.get(id);
    if (waiter) {
      this.pendingWaiters.delete(id);
      waiter(approved, note);
    }
    return item;
  }

  cancelPendingForTask(taskId: string, note = '所属任务已取消'): void {
    for (const a of this.approvals) {
      if (a.taskId === taskId && a.status === 'pending') {
        this.resolveApproval(a.id, false, note);
      }
    }
  }
}
