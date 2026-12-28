import { useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  tone = 'danger',
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'accent';
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby={description ? 'confirm-dialog-desc' : undefined}
      className="fixed inset-0 z-[70] bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className="w-full max-w-[360px] rounded-[20px] bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-float)] p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
              tone === 'danger'
                ? 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                : 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
            }`}
          >
            <AlertTriangle className="w-[18px] h-[18px]" />
          </div>
          <div className="min-w-0 space-y-1">
            <h3
              id="confirm-dialog-title"
              className="font-editorial text-[15px] font-semibold text-[var(--text-main)] leading-snug"
            >
              {title}
            </h3>
            {description && (
              <p
                id="confirm-dialog-desc"
                className="text-[12.5px] text-[var(--text-secondary)] leading-relaxed break-words"
              >
                {description}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="h-8 px-3.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs font-medium text-[var(--text-main)] cursor-pointer disabled:opacity-45 apple-press"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirm()}
            className={`h-8 px-3.5 rounded-[10px] text-white text-xs font-medium cursor-pointer disabled:opacity-45 apple-press ${
              tone === 'danger'
                ? 'bg-[var(--danger)] hover:opacity-90'
                : 'bg-[var(--accent)] hover:bg-[var(--accent-hover)]'
            }`}
          >
            {busy ? '处理中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
