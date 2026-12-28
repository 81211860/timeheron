import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { X, Download, FileText, Table2, Globe, Braces, Copy, Check } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ArtifactRecord } from '../types';
import { parseCsvRfc4180 } from '../utils';

function highlightJsonLine(line: string, lineIdx: number): ReactNode {
  const tokenRegex =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(
        <span key={`${lineIdx}_p_${k++}`} className="text-[var(--text-muted)]">
          {line.slice(lastIndex, match.index)}
        </span>
      );
    }
    const [full, strToken, colonSuffix, boolOrNull] = match;
    if (strToken && colonSuffix) {
      parts.push(
        <span key={`${lineIdx}_k_${k++}`} className="text-[var(--accent-text)] font-medium">
          {strToken}
        </span>
      );
      parts.push(
        <span key={`${lineIdx}_c_${k++}`} className="text-[var(--text-muted)]">
          {colonSuffix}
        </span>
      );
    } else if (strToken) {
      parts.push(
        <span key={`${lineIdx}_s_${k++}`} className="text-[var(--sage-text)]">
          {strToken}
        </span>
      );
    } else if (boolOrNull) {
      parts.push(
        <span key={`${lineIdx}_b_${k++}`} className="text-[var(--danger-text)] font-medium">
          {boolOrNull}
        </span>
      );
    } else {
      parts.push(
        <span key={`${lineIdx}_n_${k++}`} className="text-[var(--amber-text)]">
          {full}
        </span>
      );
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < line.length) {
    parts.push(
      <span key={`${lineIdx}_e_${k++}`} className="text-[var(--text-muted)]">
        {line.slice(lastIndex)}
      </span>
    );
  }
  return parts.length > 0 ? parts : line;
}

export function ArtifactModal({
  artifact,
  onClose,
}: {
  artifact: ArtifactRecord | null;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!artifact) return;
    setLoading(true);
    setCopied(false);
    fetch(`/api/artifacts/${artifact.id}`)
      .then((r) => r.json())
      .then((d) => setContent(d.content || ''))
      .catch(() => setContent('读取文档内容失败'))
      .finally(() => setLoading(false));
  }, [artifact]);

  const isJson = Boolean(
    artifact && (artifact.kind === 'json' || artifact.relativePath.toLowerCase().endsWith('.json'))
  );

  const formattedJson = useMemo(() => {
    if (!isJson || !content) return { text: content, valid: false };
    try {
      return { text: JSON.stringify(JSON.parse(content), null, 2), valid: true };
    } catch {
      return { text: content, valid: false };
    }
  }, [isJson, content]);

  const csvRows = useMemo(() => {
    if (!artifact || artifact.kind !== 'csv' || !content) return [];
    return parseCsvRfc4180(content);
  }, [artifact, content]);

  if (!artifact) return null;

  const handleCopyContent = () => {
    const textToCopy = isJson ? formattedJson.text : content;
    void navigator.clipboard?.writeText(textToCopy).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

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
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--border-soft)] flex items-center justify-between gap-3 bg-[var(--bg-canvas)]/70">
          <div className="flex items-center gap-2.5 min-w-0">
            {artifact.kind === 'csv' ? (
              <Table2 className="w-5 h-5 text-[var(--sage-text)] shrink-0" />
            ) : artifact.kind === 'html' ? (
              <Globe className="w-5 h-5 text-[var(--accent-text)] shrink-0" />
            ) : isJson ? (
              <Braces className="w-5 h-5 text-[var(--accent-text)] shrink-0" />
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
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {artifact.kind !== 'image' && !loading && content && (
              <button
                type="button"
                onClick={handleCopyContent}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] cursor-pointer apple-press"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[var(--sage-text)]" /> 已复制
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" /> 复制
                  </>
                )}
              </button>
            )}
            <a
              href={`/api/artifacts/${artifact.id}/raw`}
              download
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] apple-press"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">下载原件</span>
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

        <div className="flex-1 overflow-y-auto p-5 sm:p-6 muse-scroll">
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
              <table className="w-full text-sm text-left border-collapse">
                <tbody>
                  {csvRows.map((cols, rIdx) => (
                    <tr
                      key={rIdx}
                      className={
                        rIdx === 0
                          ? 'bg-[var(--bg-subtle)] font-semibold border-b border-[var(--border-soft)]'
                          : 'border-b border-[var(--border-soft)]/60'
                      }
                    >
                      {cols.map((c, cIdx) => (
                        <td
                          key={cIdx}
                          className="px-3.5 py-2.5 text-[var(--text-main)] whitespace-pre-wrap align-top border-r border-[var(--border-soft)]/40 last:border-r-0"
                        >
                          {c}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : isJson ? (
            <div className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-canvas)] overflow-hidden">
              <div className="px-3.5 py-2 border-b border-[var(--border-soft)] flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
                <span className="font-mono">JSON {!formattedJson.valid ? '（原始文本）' : ''}</span>
                <span className="tabular-nums">{formattedJson.text.split('\n').length} 行</span>
              </div>
              <pre className="p-4 text-[12.5px] leading-relaxed font-mono overflow-x-auto muse-scroll text-[var(--text-main)]">
                {formattedJson.text.split('\n').map((line, idx) => (
                  <div key={idx} className="flex">
                    <span className="select-none w-10 pr-3 text-right text-[var(--text-muted)] opacity-60 shrink-0 tabular-nums">
                      {idx + 1}
                    </span>
                    <span className="whitespace-pre">{formattedJson.valid ? highlightJsonLine(line, idx) : line}</span>
                  </div>
                ))}
              </pre>
            </div>
          ) : artifact.kind === 'text' ? (
            <pre className="text-[13px] leading-relaxed font-mono whitespace-pre-wrap break-words bg-[var(--bg-canvas)] border border-[var(--border-soft)] rounded-xl p-4 text-[var(--text-main)]">
              {content}
            </pre>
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
