import { useState } from 'react';
import {
  Check,
  X,
  FileText,
  Clock,
  Cpu,
  ChevronDown,
  ChevronUp,
  Ban,
  Activity,
  Send,
  CornerDownRight,
  RotateCcw,
  ShieldAlert,
  History,
  Undo2,
  ArrowRight,
  AlertCircle,
} from 'lucide-react';
import type { ApprovalRequest, ArtifactRecord, FileSnapshotRecord, TaskRecord } from '../types';
import { ConfirmDialog } from './ConfirmDialog';

export function DiffPreviewBlock({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <pre className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] p-2.5 text-[11px] font-mono leading-relaxed overflow-x-auto max-h-48 overflow-y-auto muse-scroll">
      {lines.map((line, i) => {
        const cls =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'bg-[var(--sage-soft)] text-[var(--sage-text)]'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
              : line.startsWith('@@')
                ? 'text-[var(--accent-text)] font-medium'
                : 'text-[var(--text-secondary)]';
        return (
          <div key={i} className={`px-1 rounded-xs whitespace-pre ${cls}`}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

export function ApprovalCard({
  apr,
  onApprove,
  onReject,
}: {
  apr: ApprovalRequest;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
}) {
  return (
    <div className="bg-[var(--amber-bg)] border border-[var(--amber-border)] rounded-2xl p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-[var(--amber-text)]">权限确认</span>
          {apr.shortCode && (
            <span className="px-1.5 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--amber-border)] font-mono text-[11px] font-semibold text-[var(--amber-text)]">
              #{apr.shortCode}
            </span>
          )}
        </div>
        {apr.taskTitle && (
          <span className="text-[11.5px] text-[var(--amber-text)] truncate max-w-[180px]">
            {apr.taskTitle}
          </span>
        )}
      </div>

      {apr.taintReason && (
        <div className="flex items-start gap-1.5 px-2.5 py-1.5 rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-text)]/25 text-[11.5px] text-[var(--danger-text)] leading-snug">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="break-words">{apr.taintReason}</span>
        </div>
      )}

      <p className="text-xs text-[var(--text-main)] leading-relaxed break-all">
        {apr.actionSummary}
      </p>

      {apr.diffPreview && <DiffPreviewBlock diff={apr.diffPreview} />}

      <div className="flex items-center gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => onApprove(apr.id)}
          className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2.5 rounded-[10px] bg-[var(--sage)] text-white text-xs font-medium hover:opacity-90 cursor-pointer apple-press"
        >
          <Check className="w-3.5 h-3.5" /> 批准执行
        </button>
        <button
          type="button"
          onClick={() => onReject(apr.id)}
          className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2.5 rounded-[10px] bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[var(--text-secondary)] text-xs font-medium hover:bg-[var(--bg-subtle)] cursor-pointer apple-press"
        >
          <X className="w-3.5 h-3.5" /> 驳回
        </button>
      </div>
    </div>
  );
}

export function TaskSnapshotsSection({
  task,
  onRollbackTask,
}: {
  task: TaskRecord;
  onRollbackTask: (id: string) => Promise<{ ok: boolean; error?: string; restoredCount?: number }>;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [snapshots, setSnapshots] = useState<FileSnapshotRecord[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [msg, setMsg] = useState('');

  if (!task.snapshotCount || task.snapshotCount <= 0) return null;

  const toggleSnapshots = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setLoading(true);
    try {
      const r = await fetch(`/api/tasks/${task.id}/snapshots`);
      const d = await r.json();
      setSnapshots(Array.isArray(d.snapshots) ? d.snapshots : []);
    } catch {
      setSnapshots([]);
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmRollback = async () => {
    setRollingBack(true);
    setMsg('');
    try {
      const res = await onRollbackTask(task.id);
      if (res.ok) {
        setMsg(`已撤回 ${res.restoredCount ?? task.snapshotCount} 处文件改动`);
      } else {
        setMsg(res.error || '撤回失败');
      }
    } finally {
      setRollingBack(false);
      setConfirmOpen(false);
    }
  };

  return (
    <div className="space-y-2 pt-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => void toggleSnapshots()}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] bg-[var(--bg-canvas)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-main)] cursor-pointer apple-press"
        >
          <History className="w-3 h-3 text-[var(--accent-text)]" />
          查看改动 ({task.snapshotCount})
        </button>
        {task.rolledBack ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] bg-[var(--bg-subtle)] text-[11.5px] text-[var(--text-muted)]">
            <Undo2 className="w-3 h-3" /> 已撤回
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmOpen(true)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] bg-[var(--danger-soft)] text-[var(--danger-text)] hover:opacity-90 text-[11.5px] font-medium cursor-pointer apple-press"
          >
            <Undo2 className="w-3 h-3" /> 一键撤回文件改动
          </button>
        )}
      </div>

      {msg && <div className="text-[11.5px] text-[var(--accent-text)]">{msg}</div>}

      {open && (
        <div className="space-y-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] p-2.5">
          {loading ? (
            <div className="text-[11.5px] text-[var(--text-muted)]">加载改动记录…</div>
          ) : snapshots.length === 0 ? (
            <div className="text-[11.5px] text-[var(--text-muted)]">暂无快照详情</div>
          ) : (
            snapshots.map((snap) => (
              <div key={snap.id} className="space-y-1.5 pb-2 border-b border-[var(--border-soft)] last:border-b-0 last:pb-0">
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span className="font-mono text-[var(--text-main)] truncate" title={snap.targetPath}>
                    {snap.targetPath}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[10.5px] shrink-0 uppercase">
                    {snap.action}
                  </span>
                </div>
                {snap.diffPreview && <DiffPreviewBlock diff={snap.diffPreview} />}
              </div>
            ))
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title="撤回文件改动"
        description={`将把任务「${task.title}」修改过的 ${task.snapshotCount} 个文件恢复到执行前的快照状态。`}
        confirmLabel="确认撤回"
        tone="danger"
        busy={rollingBack}
        onConfirm={handleConfirmRollback}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}

function statusBadge(status: TaskRecord['status']) {
  const map: Record<TaskRecord['status'], { label: string; cls: string }> = {
    queued: { label: '排队中', cls: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]' },
    running: { label: '进行中', cls: 'bg-[var(--accent-soft)] text-[var(--accent-text)]' },
    waiting_approval: { label: '待你拍板', cls: 'bg-[var(--amber-bg)] text-[var(--amber-text)]' },
    paused: { label: '已暂停', cls: 'bg-[var(--bg-subtle)] text-[var(--text-muted)]' },
    completed: { label: '已办妥', cls: 'bg-[var(--sage-soft)] text-[var(--sage-text)]' },
    failed: { label: '未完成', cls: 'bg-[var(--danger-soft)] text-[var(--danger-text)]' },
    cancelled: { label: '已取消', cls: 'bg-[var(--bg-subtle)] text-[var(--text-muted)]' },
  };
  const item = map[status];
  return (
    <span className={`px-2 py-0.5 text-[11.5px] font-medium rounded-full shrink-0 ${item.cls}`}>
      {item.label}
    </span>
  );
}

export function TaskDrawer({
  tasks,
  approvals,
  softCap = 24000,
  advancedMode = false,
  onClose,
  onApprove,
  onReject,
  onCancelTask,
  onRetryTask,
  onRollbackTask,
  onSteerTask,
  onOpenArtifact,
  onViewAllTasks,
}: {
  tasks: TaskRecord[];
  approvals: ApprovalRequest[];
  softCap?: number;
  advancedMode?: boolean;
  onClose: () => void;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onCancelTask: (id: string) => void;
  onRetryTask: (id: string) => Promise<void>;
  onRollbackTask: (id: string) => Promise<{ ok: boolean; error?: string; restoredCount?: number }>;
  onSteerTask: (id: string, instruction: string) => Promise<void>;
  onOpenArtifact: (art: ArtifactRecord) => void;
  onViewAllTasks?: () => void;
}) {
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const [steerInputs, setSteerInputs] = useState<Record<string, string>>({});
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  const submitSteer = async (taskId: string) => {
    const text = (steerInputs[taskId] || '').trim();
    if (!text) return;
    setSteeringId(taskId);
    try {
      await onSteerTask(taskId, text);
      setSteerInputs((prev) => ({ ...prev, [taskId]: '' }));
    } finally {
      setSteeringId(null);
    }
  };

  const handleRetry = async (taskId: string) => {
    setRetryingId(taskId);
    try {
      await onRetryTask(taskId);
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <aside
      aria-label="后台任务面板"
      className="absolute right-3 top-3 bottom-3 w-[364px] max-w-[calc(100vw-80px)] rounded-[20px] border border-[var(--border-soft)] apple-glass shadow-[var(--shadow-float)] flex flex-col z-30 overflow-hidden"
    >
      <div className="px-4 py-3.5 border-b border-[var(--border-soft)] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-[var(--accent-text)]" />
          <h2 className="text-[14px] font-semibold text-[var(--text-main)]">后台任务</h2>
          {tasks.length > 0 && (
            <span className="text-xs text-[var(--text-muted)] tabular-nums">{tasks.length}</span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起后台任务面板"
          className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)] cursor-pointer transition-colors"
          title="收起 (Esc)"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-3 muse-scroll">
        {pendingApprovals.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-[var(--amber-text)] px-1 tabular-nums">
              需要你拍板 ({pendingApprovals.length})
            </div>
            {pendingApprovals.map((apr) => (
              <ApprovalCard key={apr.id} apr={apr} onApprove={onApprove} onReject={onReject} />
            ))}
          </div>
        )}

        {tasks.length === 0 ? (
          <div className="text-center py-14 px-5 text-xs text-[var(--text-muted)]">
            暂无后台任务
          </div>
        ) : (
          <>
            {tasks.slice(0, 15).map((t) => {
              const isExpanded = expandedTask === t.id;
              const pct = Math.min(100, Math.round((t.activeContextTokens / softCap) * 100));
              const isBurst = t.activeContextTokens > softCap;
              const softCapLabel = `${Math.round(softCap / 1000)}K`;
              const canCancel = t.status === 'running' || t.status === 'waiting_approval' || t.status === 'queued';
              const canRetry = t.status === 'failed' || t.status === 'cancelled' || t.status === 'paused';

              return (
                <div
                  key={t.id}
                  className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-3.5 space-y-2.5 shadow-[var(--shadow-card)]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-medium text-[13.5px] text-[var(--text-main)] leading-snug">
                      {t.title}
                    </div>
                    {statusBadge(t.status)}
                  </div>

                  <p className="text-xs text-[var(--text-muted)] line-clamp-2 break-all">
                    {t.currentAction}
                  </p>

                  {t.error && (
                    <div className="flex items-start gap-1.5 px-2.5 py-2 rounded-xl bg-[var(--danger-soft)] text-[11.5px] text-[var(--danger-text)] leading-relaxed break-words">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{t.error}</span>
                    </div>
                  )}

                  {advancedMode ? (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)] tabular-nums">
                        <span className="inline-flex items-center gap-1">
                          <Cpu className="w-3 h-3" />
                          {(t.activeContextTokens / 1000).toFixed(1)}K / {softCapLabel}
                          {t.compactionCount > 0 ? ` · 压缩 ${t.compactionCount} 次` : ''}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" /> 第 {t.currentStep} 步
                        </span>
                      </div>
                      <div className="h-1.5 bg-[var(--bg-subtle)] rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${isBurst ? 'bg-[var(--amber-text)]' : 'bg-[var(--accent-ring)]'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)] tabular-nums">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" /> 已处理 {Math.max(0, t.currentStep)} 步
                      </span>
                    </div>
                  )}

                  {t.steeringLog && t.steeringLog.length > 0 && (
                    <div className="space-y-1 pt-0.5">
                      {t.steeringLog.slice(-3).map((st, idx) => (
                        <div
                          key={`${st.timestamp}_${idx}`}
                          className="flex items-start gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--accent-soft)] text-[11.5px] text-[var(--text-main)]"
                        >
                          <CornerDownRight className="w-3 h-3 text-[var(--accent-text)] mt-0.5 shrink-0" />
                          <span className="flex-1 break-words">{st.text}</span>
                          <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                            {st.delivered ? '已生效' : '下一步生效'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {canCancel && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitSteer(t.id);
                      }}
                      className="flex items-center gap-1.5 pt-1"
                    >
                      <input
                        value={steerInputs[t.id] || ''}
                        onChange={(e) => setSteerInputs((prev) => ({ ...prev, [t.id]: e.target.value }))}
                        placeholder="中途补充要求…"
                        aria-label="中途补充要求"
                        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                      />
                      <button
                        type="submit"
                        disabled={steeringId === t.id || !(steerInputs[t.id] || '').trim()}
                        aria-label="发送中途纠偏指示"
                        className="h-7 px-2.5 rounded-[10px] bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-35 inline-flex items-center justify-center cursor-pointer shrink-0 apple-press"
                        title="发送中途纠偏指示"
                      >
                        <Send className="w-3 h-3" />
                      </button>
                    </form>
                  )}

                  {t.artifacts.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {t.artifacts.map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => onOpenArtifact(art)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] bg-[var(--bg-canvas)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] text-xs text-[var(--text-main)] cursor-pointer transition-colors apple-press"
                        >
                          <FileText className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                          <span className="truncate max-w-[200px]">{art.title}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <TaskSnapshotsSection task={t} onRollbackTask={onRollbackTask} />

                  <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--border-soft)]">
                    <button
                      type="button"
                      onClick={() => setExpandedTask(isExpanded ? null : t.id)}
                      aria-expanded={isExpanded}
                      className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      {isExpanded ? '收起过程' : '查看过程'}
                    </button>
                    <div className="flex items-center gap-2.5">
                      {canRetry && (
                        <button
                          type="button"
                          disabled={retryingId === t.id}
                          onClick={() => void handleRetry(t.id)}
                          className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--accent-text)] hover:opacity-80 disabled:opacity-40 cursor-pointer"
                        >
                          <RotateCcw className={`w-3 h-3 ${retryingId === t.id ? 'animate-spin' : ''}`} />
                          {retryingId === t.id ? '重试中…' : '重新执行'}
                        </button>
                      )}
                      {canCancel && (
                        <button
                          type="button"
                          onClick={() => onCancelTask(t.id)}
                          className="inline-flex items-center gap-1 text-[11.5px] text-[var(--danger-text)] hover:opacity-80 cursor-pointer"
                        >
                          <Ban className="w-3 h-3" /> {t.status === 'queued' ? '取消排队' : '停止'}
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="text-[11.5px] bg-[var(--bg-canvas)] rounded-xl p-2.5 text-[var(--text-secondary)] space-y-1.5 max-h-52 overflow-y-auto muse-scroll">
                      <div className="font-medium text-[var(--text-main)]">目标：{t.goal}</div>
                      {t.summary && (
                        <div className="whitespace-pre-wrap leading-relaxed">{t.summary.slice(0, 700)}</div>
                      )}
                      {advancedMode && t.latestHandover && (
                        <pre className="whitespace-pre-wrap font-mono text-[10.5px] text-[var(--text-muted)]">
                          {t.latestHandover.rawMarkdown.slice(0, 900)}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {tasks.length > 15 && onViewAllTasks && (
              <button
                type="button"
                onClick={onViewAllTasks}
                className="w-full py-2.5 px-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:border-[var(--accent-ring)] text-xs font-medium text-[var(--accent-text)] inline-flex items-center justify-center gap-1.5 cursor-pointer apple-press"
              >
                <span>查看全部交付 ({tasks.length})</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
