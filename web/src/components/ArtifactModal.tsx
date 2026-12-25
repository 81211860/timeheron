import { useEffect, useState } from 'react';
import { X, Download, FileText, Table2, Globe } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ArtifactRecord } from '../types';

export function ArtifactModal({
  artifact,
  onClose,
}: {
  artifact: ArtifactRecord | null;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!artifact) return;
    setLoading(true);
    fetch(`/api/artifacts/${artifact.id}`)
      .then((r) => r.json())
      .then((d) => setContent(d.content || ''))
      .catch(() => setContent('读取文档内容失败'))
      .finally(() => setLoading(false));
  }, [artifact]);

  if (!artifact) return null;

  const parseCsv = (raw: string) =>
    raw
      .trim()
      .split('\n')
      .map((row) => row.split(',').map((c) => c.replace(/^"|"$/g, '').trim()));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="artifact-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[86vh] bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-[22px] shadow-[var(--shadow-float)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-[var(--border-soft)] flex items-center justify-between bg-[var(--bg-canvas)]/70">
          <div className="flex items-center gap-2.5 min-w-0">
            {artifact.kind === 'csv' ? (
              <Table2 className="w-5 h-5 text-[var(--sage-text)] shrink-0" />
            ) : artifact.kind === 'html' ? (
              <Globe className="w-5 h-5 text-[var(--accent-text)] shrink-0" />
            ) : (
              <FileText className="w-5 h-5 text-[var(--accent-text)] shrink-0" />
            )}
            <div className="min-w-0">
              <h3 id="artifact-modal-title" className="font-editorial font-semibold text-base text-[var(--text-main)] truncate">
                {artifact.title}
              </h3>
              <p className="text-xs text-[var(--text-muted)] truncate">{artifact.relativePath}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={`/api/artifacts/${artifact.id}/raw`}
              download
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] apple-press"
            >
              <Download className="w-3.5 h-3.5" />
              下载原件
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭文档预览"
              title="关闭 (Esc)"
              className="p-1.5 rounded-lg hover:bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 muse-scroll">
          {loading ? (
            <div className="text-sm text-[var(--text-muted)]">正在加载文档内容…</div>
          ) : artifact.kind === 'image' ? (
            <img
              src={`/api/artifacts/${artifact.id}/raw`}
              alt={artifact.title}
              className="max-w-full rounded-xl border border-[var(--border-soft)] mx-auto"
            />
          ) : artifact.kind === 'html' ? (
            <iframe
              title={artifact.title}
              sandbox="allow-scripts"
              srcDoc={content}
              className="w-full h-[65vh] rounded-xl border border-[var(--border-soft)] bg-white"
            />
          ) : artifact.kind === 'csv' ? (
            <div className="overflow-x-auto border border-[var(--border-soft)] rounded-xl">
              <table className="w-full text-sm text-left">
                <tbody>
                  {parseCsv(content).map((cols, rIdx) => (
                    <tr
                      key={rIdx}
                      className={
                        rIdx === 0
                          ? 'bg-[var(--bg-subtle)] font-semibold border-b border-[var(--border-soft)]'
                          : 'border-b border-[var(--border-soft)]/60'
                      }
                    >
                      {cols.map((c, cIdx) => (
                        <td key={cIdx} className="px-3.5 py-2.5 text-[var(--text-main)]">
                          {c}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="prose max-w-none leading-relaxed">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ node: _node, ...props }) => (
                    <a
                      {...props}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[var(--accent-text)] underline hover:opacity-80"
                    />
                  ),
                }}
              >
                {content}
              </ReactMarkdown>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
