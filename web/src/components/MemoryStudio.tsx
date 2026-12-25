import { useState } from 'react';
import {
  FolderSearch,
  GitBranch,
  RotateCcw,
  Sparkles,
  Search,
  Code2,
  LayoutGrid,
  Quote,
  AlertTriangle,
  History,
  X,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { MemorySnapshot, VolumeName } from '../types';

const VOLUME_LABELS: Array<{ key: VolumeName; label: string }> = [
  { key: 'preferences', label: '偏好与习惯' },
  { key: 'people', label: '人脉关系' },
  { key: 'projects', label: '项目事务' },
  { key: 'episodes', label: '重要经历' },
  { key: 'assets', label: '本地文件' },
];

interface ParsedFactCard {
  subject: string;
  scope?: string;
  relation: string;
  fact: string;
  constraint: string;
  ref: string;
  superseded: boolean;
  replacedDate?: string;
}

function extractUserSketch(rootMd: string): string {
  const m = rootMd.match(/##\s*我对他的了解[^\n]*\n+([\s\S]*?)(?=\n##\s|$)/);
  return m ? m[1].trim() : '';
}

const SCOPE_LABELS: Record<string, string> = {
  diet: '饮食红线',
  travel_budget: '差旅预算',
  purchase_budget: '家庭采购',
  report_style: '沟通风格',
  file_handling: '文件习惯',
  travel_preference: '出行偏好',
  entertainment_preference: '影音偏好',
  research_deliverable: '交付标准',
};

function parseVolumeCards(md: string): ParsedFactCard[] {
  const cards: ParsedFactCard[] = [];
  for (const rawLine of md.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('>') || line.startsWith('#') || !line.includes('[F:')) continue;
    const superseded = line.startsWith('~~');
    const replacedMatch = line.match(/\[已替换:\s*([^\]]+)\]/);
    const cleaned = line
      .replace(/^~~/, '')
      .replace(/~~\s*\[已替换:[^\]]+\]\s*$/, '')
      .replace(/^-\s*/, '')
      .trim();

    const fMatch = cleaned.match(/\[F:\s*([^\]]+)\]/);
    const rMatch = cleaned.match(/\[R:\s*([^\]]+)\]/);
    const aMatch = cleaned.match(/\[A:\s*([^\]]+)\]/);
    const sMatch = cleaned.match(/\[S:\s*([^\]]+)\]/);
    const refMatch = cleaned.match(/\[ref:\s*([^\]]+)\]/);

    if (!fMatch || !aMatch) continue;
    let subject = fMatch[1].trim();
    if (subject === '对象') continue;
    let scope: string | undefined;
    const scopeM = subject.match(/^(.+?)\s*\(([^)]+)\)$/);
    if (scopeM) {
      subject = scopeM[1].trim();
      const rawScope = scopeM[2].trim();
      scope = SCOPE_LABELS[rawScope] || rawScope;
    }

    cards.push({
      subject,
      scope,
      relation: (rMatch?.[1] || '').trim(),
      fact: aMatch[1].trim(),
      constraint: (sMatch?.[1] || '').trim(),
      ref: (refMatch?.[1] || '').trim(),
      superseded,
      replacedDate: replacedMatch?.[1]?.trim(),
    });
  }
  return cards;
}

export function MemoryStudio({
  memory,
  onRefresh,
}: {
  memory: MemorySnapshot | null;
  onRefresh: () => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<VolumeName | 'recap' | 'details' | 'git'>('preferences');
  const [rawMode, setRawMode] = useState(false);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [folderInput, setFolderInput] = useState('');
  const [indexing, setIndexing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [notice, setNotice] = useState('');
  const [refQuery, setRefQuery] = useState('');
  const [refResult, setRefResult] = useState('');
  const [refTitle, setRefTitle] = useState('');
  const [selectedDetailName, setSelectedDetailName] = useState('');
  const [selectedDetail, setSelectedDetail] = useState('');
  const [selectedCommitHash, setSelectedCommitHash] = useState('');
  const [selectedDiff, setSelectedDiff] = useState('');
  const [toolsOpen, setToolsOpen] = useState(false);

  const handleFlush = async () => {
    setFlushing(true);
    setNotice('');
    try {
      const r = await fetch('/api/memory/librarian/flush', { method: 'POST' });
      const d = await r.json();
      setNotice(`已整理 ${d.processedTurns || 0} 轮新对话，沉淀 ${d.updatedEntries || 0} 条记忆。`);
      await onRefresh();
    } finally {
      setFlushing(false);
    }
  };

  const handleIndexFolder = async () => {
    if (!folderInput.trim()) return;
    setIndexing(true);
    setNotice('');
    try {
      const r = await fetch('/api/memory/index-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: folderInput.trim() }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '索引失败');
      setNotice(`已为「${d.folder}」的 ${d.indexedCount} 个文件建立索引。`);
      setActiveTab('assets');
      await onRefresh();
    } catch (e) {
      setNotice(`索引失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setIndexing(false);
    }
  };

  const handleLookupRef = async (explicitRef?: string) => {
    const q = (explicitRef ?? refQuery).trim();
    if (!q) return;
    setRefQuery(q);
    setRefTitle(q);
    const r = await fetch(`/api/memory/ref?ref=${encodeURIComponent(q)}`);
    const d = await r.json();
    if (d.found && Array.isArray(d.turns)) {
      setRefResult(
        d.turns.map((t: any) => `[${t.turnId}] (${t.role === 'user' ? '你' : 'TimeHeron'}) ${t.content}`).join('\n\n---\n\n')
      );
    } else {
      setRefResult(d.note || '未找到对应历史原话');
    }
  };

  const handleOpenDetail = async (name: string) => {
    setSelectedDetailName(name);
    const r = await fetch(`/api/memory/detail/${encodeURIComponent(name)}`);
    const d = await r.json();
    setSelectedDetail(d.content || '');
  };

  const handleViewDiff = async (hash: string) => {
    setSelectedCommitHash(hash);
    const r = await fetch(`/api/memory/git/diff/${hash}`);
    const d = await r.json();
    setSelectedDiff(d.diff || '');
  };

  const handleRollback = async (hash: string) => {
    const r = await fetch('/api/memory/git/rollback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hash }),
    });
    const d = await r.json();
    if (d.ok) {
      setNotice(`已通过时光机回滚至版本 ${hash}。`);
      await onRefresh();
    }
  };

  const userSketch = memory ? extractUserSketch(memory.root) : '';
  const isVolumeTab = VOLUME_LABELS.some((v) => v.key === activeTab);
  const parsedCards = memory && isVolumeTab ? parseVolumeCards(memory.volumes[activeTab as VolumeName] || '') : [];
  const activeCards = parsedCards.filter((c) => !c.superseded);
  const supersededCards = parsedCards.filter((c) => c.superseded);

  return (
    <div className="flex-1 overflow-y-auto px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">记忆</h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setToolsOpen((v) => !v)}
              aria-expanded={toolsOpen}
              className={`px-3 py-1.5 rounded-[10px] border text-xs font-medium cursor-pointer transition-colors apple-press ${
                toolsOpen
                  ? 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-main)]'
                  : 'border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-main)]'
              }`}
            >
              工具
            </button>
            <button
              type="button"
              onClick={handleFlush}
              disabled={flushing}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50 apple-press"
            >
              <Sparkles className={`w-3.5 h-3.5 ${flushing ? 'animate-spin' : ''}`} />
              {flushing ? '整理中…' : '整理记忆'}
            </button>
          </div>
        </div>

        {notice && (
          <div className="px-4 py-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--accent-ring)]/40 text-xs text-[var(--text-main)] flex items-center justify-between">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice('')}
              aria-label="关闭提示"
              className="text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] p-5 space-y-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[var(--accent-ring)]" />
            <span className="text-[14px] font-semibold text-[var(--text-main)]">关于你</span>
          </div>
          <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
            {userSketch || '随着聊天增多，这里会逐渐记住你的偏好和习惯。'}
          </p>
        </div>

        {/* Inline Original Turn Drawer (when user clicks "原话" on any card or searches ref) */}
        {refResult && (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--accent-ring)]/35 p-4 space-y-2 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5">
                <Quote className="w-3.5 h-3.5" /> 历史原话溯源 · {refTitle}
              </span>
              <button
                type="button"
                onClick={() => setRefResult('')}
                aria-label="关闭溯源面板"
                className="text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)] bg-[var(--bg-canvas)] p-3.5 rounded-xl border border-[var(--border-soft)] max-h-48 overflow-y-auto muse-scroll">
              {refResult}
            </pre>
          </div>
        )}

        {/* Main Archive Tabs + Gallery */}
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-[var(--border-soft)] bg-[var(--bg-canvas)]/55">
            <div role="tablist" aria-label="记忆分类" className="flex flex-wrap gap-1">
              {VOLUME_LABELS.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === v.key}
                  onClick={() => setActiveTab(v.key)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
                    activeTab === v.key
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  {v.label}
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'recap'}
                onClick={() => setActiveTab('recap')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
                  activeTab === 'recap'
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                }`}
              >
                对话回顾
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'details'}
                onClick={() => setActiveTab('details')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer tabular-nums ${
                  activeTab === 'details'
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                }`}
              >
                任务详单 ({memory?.details.length || 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'git'}
                onClick={() => setActiveTab('git')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  activeTab === 'git'
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                }`}
              >
                <GitBranch className="w-3.5 h-3.5" /> 时光机
              </button>
            </div>

            {(isVolumeTab || activeTab === 'recap') && (
              <button
                type="button"
                onClick={() => setRawMode((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-xs text-[var(--text-secondary)] cursor-pointer apple-press"
              >
                {rawMode ? (
                  <>
                    <LayoutGrid className="w-3 h-3" /> 卡片视图
                  </>
                ) : (
                  <>
                    <Code2 className="w-3 h-3" /> 源码视图
                  </>
                )}
              </button>
            )}
          </div>

          <div className="p-5">
            {!memory ? (
              <div className="text-xs text-[var(--text-muted)]">加载记忆档案中…</div>
            ) : isVolumeTab ? (
              rawMode ? (
                <pre className="text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-main)] font-mono bg-[var(--bg-canvas)] p-4 rounded-xl border border-[var(--border-soft)]">
                  {memory.volumes[activeTab as VolumeName]}
                </pre>
              ) : (
                <div className="space-y-5">
                  {activeCards.length === 0 ? (
                    <div className="py-12 text-center text-xs text-[var(--text-muted)]">暂无记录</div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                      {activeCards.map((card, idx) => (
                        <div
                          key={`${card.subject}_${idx}`}
                          className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-col justify-between gap-2.5"
                        >
                          <div className="space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="font-semibold text-sm text-[var(--text-main)]">{card.subject}</div>
                              {card.scope && card.scope !== 'general' && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
                                  {card.scope}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{card.fact}</p>
                            {card.constraint && card.constraint !== '无' && (
                              <div className="inline-flex items-start gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--accent-soft)] text-[11.5px] text-[var(--accent-text)] leading-snug">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>{card.constraint}</span>
                              </div>
                            )}
                          </div>

                          <div className="flex items-center justify-between pt-2 border-t border-[var(--border-soft)] text-[11.5px] text-[var(--text-muted)]">
                            <span className="truncate">
                              {card.relation && card.relation !== '无' ? card.relation : '已长期记住'}
                            </span>
                            {card.ref && (
                              <button
                                type="button"
                                onClick={() => void handleLookupRef(card.ref)}
                                className="inline-flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--accent-text)] shrink-0 cursor-pointer"
                              >
                                <Quote className="w-3 h-3" /> 原话
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {supersededCards.length > 0 && (
                    <div className="pt-2 border-t border-[var(--border-soft)] space-y-2.5">
                      <button
                        type="button"
                        onClick={() => setShowSuperseded((v) => !v)}
                        className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                      >
                        <History className="w-3.5 h-3.5" />
                        {showSuperseded ? '收起' : '查看'}已更新替换的旧记录 ({supersededCards.length})
                      </button>
                      {showSuperseded && (
                        <div className="space-y-2">
                          {supersededCards.map((c, idx) => (
                            <div
                              key={`old_${idx}`}
                              className="p-3 rounded-xl bg-[var(--bg-canvas)]/60 border border-[var(--border-soft)] text-xs text-[var(--text-muted)] flex flex-wrap items-center justify-between gap-2"
                            >
                              <span className="line-through">
                                {c.subject}：{c.fact}
                              </span>
                              {c.replacedDate && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-[var(--bg-subtle)]">
                                  已于 {c.replacedDate} 替换
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            ) : activeTab === 'recap' ? (
              rawMode ? (
                <pre className="text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-main)] font-mono bg-[var(--bg-canvas)] p-4 rounded-xl border border-[var(--border-soft)]">
                  {memory.recap}
                </pre>
              ) : (
                <div className="prose max-w-none bg-[var(--bg-canvas)] p-5 rounded-xl border border-[var(--border-soft)]">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{memory.recap}</ReactMarkdown>
                </div>
              )
            ) : activeTab === 'details' ? (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="space-y-1.5 max-h-80 overflow-y-auto muse-scroll">
                  {memory.details.length === 0 ? (
                    <div className="text-xs text-[var(--text-muted)]">暂无后台任务详单</div>
                  ) : (
                    memory.details.map((d) => (
                      <button
                        key={d.name}
                        type="button"
                        onClick={() => void handleOpenDetail(d.name)}
                        className={`w-full text-left px-3 py-2 rounded-xl border text-xs cursor-pointer transition-colors ${
                          selectedDetailName === d.name
                            ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)] text-[var(--text-main)]'
                            : 'border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)]/40 text-[var(--text-secondary)]'
                        }`}
                      >
                        <div className="font-medium truncate">{d.name}</div>
                        <div className="text-[10px] text-[var(--text-muted)]">{(d.size / 1024).toFixed(1)} KB</div>
                      </button>
                    ))
                  )}
                </div>
                <pre className="md:col-span-2 text-xs leading-relaxed whitespace-pre-wrap font-mono bg-[var(--bg-canvas)] p-4 rounded-xl border border-[var(--border-soft)] text-[var(--text-secondary)] max-h-80 overflow-y-auto muse-scroll">
                  {selectedDetail || '点击左侧任意详单查看记录'}
                </pre>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2 max-h-96 overflow-y-auto muse-scroll">
                  {memory.history.map((h) => (
                    <div
                      key={h.hash}
                      className={`p-3 rounded-xl border flex items-center justify-between gap-2 transition-colors ${
                        selectedCommitHash === h.hash
                          ? 'border-[var(--accent-ring)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-soft)] bg-[var(--bg-canvas)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--text-main)] truncate">{h.message}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {h.hash} · {h.date.slice(0, 19)}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleViewDiff(h.hash)}
                          className="px-2.5 py-1 text-[11px] rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[var(--text-main)] cursor-pointer"
                        >
                          改动
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRollback(h.hash)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] rounded-lg bg-[var(--text-main)] text-[var(--bg-surface)] hover:opacity-85 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" /> 回滚
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <pre className="text-[11px] font-mono whitespace-pre-wrap bg-[var(--bg-canvas)] p-4 rounded-xl border border-[var(--border-soft)] text-[var(--text-secondary)] max-h-96 overflow-y-auto muse-scroll">
                  {selectedDiff || '点击左侧任意版本查看精确变更'}
                </pre>
              </div>
            )}
          </div>
        </div>

        {toolsOpen && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 space-y-2.5 shadow-[var(--shadow-card)]">
              <div className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                <FolderSearch className="w-4 h-4 text-[var(--sage-text)]" /> 索引文件夹
              </div>
              <div className="flex gap-2">
                <input
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleIndexFolder();
                    }
                  }}
                  placeholder="/path/to/folder"
                  aria-label="文件夹路径"
                  className="flex-1 px-3 py-2 text-xs rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                />
                <button
                  type="button"
                  onClick={() => void handleIndexFolder()}
                  disabled={indexing || !folderInput.trim()}
                  className="px-3.5 py-2 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] text-xs font-medium hover:opacity-85 disabled:opacity-40 cursor-pointer shrink-0 apple-press"
                >
                  {indexing ? '索引中…' : '索引'}
                </button>
              </div>
            </div>

            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 space-y-2.5 shadow-[var(--shadow-card)]">
              <div className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                <Search className="w-4 h-4 text-[var(--accent-text)]" /> 原话溯源
              </div>
              <div className="flex gap-2">
                <input
                  value={refQuery}
                  onChange={(e) => setRefQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleLookupRef();
                    }
                  }}
                  placeholder="boss#turn_0001"
                  aria-label="对话编号"
                  className="flex-1 px-3 py-2 text-xs rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                />
                <button
                  type="button"
                  onClick={() => void handleLookupRef()}
                  className="px-3.5 py-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs font-medium text-[var(--text-main)] cursor-pointer shrink-0 apple-press"
                >
                  查询
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
