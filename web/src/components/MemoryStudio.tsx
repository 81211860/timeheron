import { useCallback, useEffect, useState } from 'react';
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
  Pencil,
  Trash2,
  Check,
  Calendar,
  Link2,
  MoonStar,
  Download,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AppConfig, MemoryFactItem, MemorySnapshot, VolumeName } from '../types';
import { ConfirmDialog } from './ConfirmDialog';

const VOLUME_LABELS: Array<{ key: VolumeName; label: string }> = [
  { key: 'preferences', label: '偏好与习惯' },
  { key: 'people', label: '人脉关系' },
  { key: 'projects', label: '项目事务' },
  { key: 'episodes', label: '重要经历' },
  { key: 'assets', label: '本地文件' },
];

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

function extractUserSketch(rootMd: string): string {
  const m = rootMd.match(/##\s*我对他的了解[^\n]*\n+([\s\S]*?)(?=\n##\s|$)/);
  return m ? m[1].trim() : '';
}

function formatScope(scope?: string): string | null {
  if (!scope || scope === 'general') return null;
  return SCOPE_LABELS[scope] || scope;
}

export function MemoryStudio({
  memory,
  advancedMode = false,
  onSaveConfig,
  onRefresh,
}: {
  memory: MemorySnapshot | null;
  advancedMode?: boolean;
  onSaveConfig?: (patch: Partial<AppConfig>) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<VolumeName | 'recap' | 'details' | 'git'>('preferences');

  useEffect(() => {
    if (!advancedMode && (activeTab === 'recap' || activeTab === 'details' || activeTab === 'git')) {
      setActiveTab('preferences');
    }
    if (!advancedMode) {
      setRawMode(false);
      setToolsOpen(false);
    }
  }, [advancedMode, activeTab]);
  const [rawMode, setRawMode] = useState(false);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [facts, setFacts] = useState<MemoryFactItem[]>([]);
  const [loadingFacts, setLoadingFacts] = useState(false);

  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<{
    subject: string;
    fact: string;
    relation: string;
    constraintText: string;
    validTo: string;
  }>({ subject: '', fact: '', relation: '', constraintText: '', validTo: '' });
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmState, setConfirmState] = useState<
    | null
    | { kind: 'delete_fact'; id: number; subject: string }
    | { kind: 'rollback_git'; hash: string; message: string }
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [folderInput, setFolderInput] = useState('');
  const [indexing, setIndexing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean; warnings?: string[] } | null>(null);

  const [refQuery, setRefQuery] = useState('');
  const [refResult, setRefResult] = useState('');
  const [refTitle, setRefTitle] = useState('');
  const [selectedDetailName, setSelectedDetailName] = useState('');
  const [selectedDetail, setSelectedDetail] = useState('');
  const [selectedCommitHash, setSelectedCommitHash] = useState('');
  const [selectedDiff, setSelectedDiff] = useState('');
  const [toolsOpen, setToolsOpen] = useState(false);
  const [indexedSummary, setIndexedSummary] = useState<{
    totalIndexedDocs: number;
    folders: Array<{ folder: string; docCount: number; lastIndexedAt: string | null }>;
  }>({ totalIndexedDocs: 0, folders: [] });
  const [reindexingFolder, setReindexingFolder] = useState<string | null>(null);
  const folderBusy = indexing || reindexingFolder !== null;

  const isVolumeTab = VOLUME_LABELS.some((v) => v.key === activeTab);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(searchQuery.trim()), 200);
    return () => window.clearTimeout(t);
  }, [searchQuery]);

  const loadFacts = useCallback(async () => {
    if (!isVolumeTab) return;
    setLoadingFacts(true);
    try {
      const params = new URLSearchParams();
      params.set('volume', activeTab);
      params.set('includeSuperseded', showSuperseded ? '1' : '0');
      if (debouncedQuery) params.set('q', debouncedQuery);
      const r = await fetch(`/api/memory/facts?${params.toString()}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      const list = Array.isArray(d.facts) ? d.facts : Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [];
      setFacts(list as MemoryFactItem[]);
    } catch {
      setFacts([]);
    } finally {
      setLoadingFacts(false);
    }
  }, [activeTab, isVolumeTab, showSuperseded, debouncedQuery]);

  const loadIndexedSummary = useCallback(async () => {
    try {
      const r = await fetch('/api/docs/indexed');
      if (!r.ok) return;
      const d = await r.json();
      if (d && Array.isArray(d.folders)) {
        setIndexedSummary({
          totalIndexedDocs: Number(d.totalIndexedDocs || 0),
          folders: d.folders,
        });
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadFacts();
  }, [loadFacts, memory?.state?.lastUpdatedAt]);

  useEffect(() => {
    void loadIndexedSummary();
  }, [loadIndexedSummary]);

  useEffect(() => {
    if (toolsOpen || activeTab === 'assets') {
      void loadIndexedSummary();
    }
  }, [toolsOpen, activeTab, loadIndexedSummary]);

  const handlePickFolder = async () => {
    const picked = await window.timeheronDesktop?.selectFolder?.();
    if (picked) {
      setFolderInput(picked);
    }
  };

  const handleFlush = async () => {
    setFlushing(true);
    setNotice(null);
    try {
      const r = await fetch('/api/memory/librarian/flush', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error((d as { error?: string }).error || `整理失败 (${r.status})`);
      }
      setNotice({
        text: `已整理 ${(d as { processedTurns?: number }).processedTurns || 0} 轮新对话，沉淀 ${(d as { updatedEntries?: number }).updatedEntries || 0} 条记忆。`,
      });
      await onRefresh();
      await loadFacts();
    } catch (e) {
      setNotice({ text: `整理失败：${e instanceof Error ? e.message : String(e)}`, isError: true });
    } finally {
      setFlushing(false);
    }
  };

  const handleConsolidate = async () => {
    setConsolidating(true);
    setNotice(null);
    try {
      const r = await fetch('/api/memory/consolidate', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error((d as { error?: string }).error || `巩固失败 (${r.status})`);
      }
      const res = (d as { result?: { deduped?: number; expired?: number; linked?: number } }).result || d;
      setNotice({
        text: `睡眠巩固完成：去重 ${res.deduped ?? 0} 条 · 清理过期 ${res.expired ?? 0} 条 · 建立关联 ${res.linked ?? 0} 条。`,
      });
      await onRefresh();
      await loadFacts();
    } catch (e) {
      setNotice({ text: `睡眠巩固失败：${e instanceof Error ? e.message : String(e)}`, isError: true });
    } finally {
      setConsolidating(false);
    }
  };

  const handleExportBackup = async () => {
    setExporting(true);
    setNotice(null);
    try {
      const r = await fetch('/api/memory/export');
      if (!r.ok) throw new Error(`导出失败 (${r.status})`);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `timeheron-memory-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice({ text: '已导出完整记忆备份。' });
    } catch (e) {
      setNotice({ text: `导出失败：${e instanceof Error ? e.message : String(e)}`, isError: true });
    } finally {
      setExporting(false);
    }
  };

  const handleIndexFolder = async (overridePath?: string) => {
    const target = (overridePath ?? folderInput).trim();
    if (!target || folderBusy) return;
    if (overridePath) {
      setReindexingFolder(target);
    } else {
      setIndexing(true);
    }
    setNotice(null);
    try {
      const r = await fetch('/api/memory/index-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '索引失败');
      const ft = typeof d.fullTextIndexed === 'number' ? d.fullTextIndexed : d.indexedCount;
      setNotice({
        text: `「${d.folder}」已索引 ${ft} 篇文档。`,
        warnings: [...(d.warnings || []), ...(d.fullTextWarnings || [])],
      });
      if (!overridePath) {
        setFolderInput('');
        setActiveTab('assets');
      }
      await Promise.all([onRefresh(), loadIndexedSummary(), loadFacts()]);
    } catch (e) {
      setNotice({ text: `索引失败：${e instanceof Error ? e.message : String(e)}`, isError: true });
    } finally {
      setIndexing(false);
      setReindexingFolder(null);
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
        d.turns
          .map((t: { turnId: string; role: string; content: string }) =>
            `[${t.turnId}] (${t.role === 'user' ? '你' : 'TimeHeron'}) ${t.content}`
          )
          .join('\n\n---\n\n')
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

  const startEdit = (card: MemoryFactItem) => {
    setEditingId(card.id);
    setEditDraft({
      subject: card.subject,
      fact: card.fact,
      relation: card.relation || '',
      constraintText: card.constraintText || '',
      validTo: card.validTo || '',
    });
  };

  const handleSaveEdit = async (id: number) => {
    if (!editDraft.subject.trim() || !editDraft.fact.trim()) return;
    setSavingEdit(true);
    setNotice(null);
    try {
      const r = await fetch(`/api/memory/facts/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: editDraft.subject.trim(),
          fact: editDraft.fact.trim(),
          relation: editDraft.relation.trim(),
          constraintText: editDraft.constraintText.trim(),
          validTo: editDraft.validTo.trim(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error((d as { error?: string }).error || `保存失败 (${r.status})`);
      }
      setEditingId(null);
      await loadFacts();
      await onRefresh();
    } catch (e) {
      setNotice({ text: `编辑失败：${e instanceof Error ? e.message : String(e)}`, isError: true });
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmState) return;
    setConfirmBusy(true);
    setNotice(null);
    try {
      if (confirmState.kind === 'delete_fact') {
        const r = await fetch(`/api/memory/facts/${confirmState.id}`, { method: 'DELETE' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((d as { error?: string }).error || '删除失败');
        setNotice({ text: `已删除记忆「${confirmState.subject}」。` });
        if (editingId === confirmState.id) setEditingId(null);
        await loadFacts();
        await onRefresh();
      } else {
        const r = await fetch('/api/memory/git/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: confirmState.hash }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.error || '回滚失败');
        setNotice({ text: `已通过时光机回滚至版本 ${confirmState.hash}。` });
        await onRefresh();
        await loadFacts();
      }
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : String(e), isError: true });
    } finally {
      setConfirmBusy(false);
      setConfirmState(null);
    }
  };

  const userSketch = memory ? extractUserSketch(memory.root) : '';
  const activeFacts = facts.filter((c) => !c.superseded);
  const supersededFacts = facts.filter((c) => c.superseded);

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-7 muse-scroll">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-editorial text-[22px] font-semibold text-[var(--text-main)]">记忆</h1>
          <div className="flex items-center gap-2">
            {advancedMode && (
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
            )}
            <button
              type="button"
              onClick={() => void handleFlush()}
              disabled={flushing}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50 apple-press"
            >
              <Sparkles className={`w-3.5 h-3.5 ${flushing ? 'animate-spin' : ''}`} />
              {flushing ? '整理中…' : '整理记忆'}
            </button>
          </div>
        </div>

        {notice && (
          <div
            className={`px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 ${
              notice.isError
                ? 'bg-[var(--danger-soft)] border-[var(--danger-text)]/25 text-[var(--danger-text)]'
                : 'bg-[var(--bg-surface)] border-[var(--accent-ring)]/40 text-[var(--text-main)]'
            }`}
          >
            <div role="status" className="min-w-0 break-words">
              {notice.text}
              {!!notice.warnings?.length && (
                <ul className="mt-1 max-h-32 overflow-y-auto text-[var(--amber-text)]">
                  {notice.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
                </ul>
              )}
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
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

        {/* Main Archive Tabs + Search + Gallery */}
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-soft)] shadow-[var(--shadow-card)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-[var(--border-soft)] bg-[var(--bg-canvas)]/55">
            <div role="tablist" aria-label="记忆分类" className="flex flex-wrap gap-1">
              {VOLUME_LABELS.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === v.key}
                  onClick={() => {
                    setActiveTab(v.key);
                    setEditingId(null);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
                    activeTab === v.key
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-main)]'
                  }`}
                >
                  {v.label}
                </button>
              ))}
              {advancedMode && (
                <>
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
                </>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {isVolumeTab && !rawMode && (
                <div className="relative flex items-center">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 pointer-events-none" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="筛选记忆…"
                    aria-label="筛选记忆"
                    className="h-7 pl-8 pr-7 w-40 sm:w-48 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="清除搜索"
                      className="absolute right-2 text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              )}

              {advancedMode && (isVolumeTab || activeTab === 'recap') && (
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
          </div>

          <div className="p-4 sm:p-5">
            {!memory ? (
              <div className="text-xs text-[var(--text-muted)]">加载记忆档案中…</div>
            ) : isVolumeTab ? (
              rawMode ? (
                <pre className="text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-main)] font-mono bg-[var(--bg-canvas)] p-4 rounded-xl border border-[var(--border-soft)]">
                  {memory.volumes[activeTab as VolumeName]}
                </pre>
              ) : (
                <div className="space-y-4">
                  {activeTab === 'assets' && (
                    <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                          <FolderSearch className="w-4 h-4 text-[var(--sage-text)]" />
                          {advancedMode ? '本地文件夹全文知识库（纯本地 FTS5 · 零向量库）' : '本地文件夹知识库（纯本地检索，不上传云端）'}
                        </div>
                        {indexedSummary.totalIndexedDocs > 0 && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--sage-soft)] text-[var(--sage-text)] font-medium">
                            已全文索引 {indexedSummary.totalIndexedDocs} 篇文档
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <input
                          value={folderInput}
                          onChange={(e) => setFolderInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                              e.preventDefault();
                              void handleIndexFolder();
                            }
                          }}
                          placeholder="输入或选择本地文件夹路径（如 ~/Documents），对话即可跨文件秒搜 Word/Excel/PPT/PDF"
                          aria-label="知识库文件夹路径"
                          className="flex-1 min-w-[220px] px-3 py-2 text-xs rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)] font-mono"
                        />
                        {window.timeheronDesktop?.selectFolder && (
                          <button
                            type="button"
                            disabled={folderBusy}
                            onClick={() => void handlePickFolder()}
                            className="px-3 py-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-xs font-medium text-[var(--text-main)] disabled:opacity-40 cursor-pointer shrink-0 apple-press"
                          >
                            选择文件夹
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleIndexFolder()}
                          disabled={folderBusy || !folderInput.trim()}
                          className="px-3.5 py-2 rounded-[10px] bg-[var(--accent)] text-white text-xs font-medium hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer shrink-0 apple-press"
                        >
                          {indexing ? '索引中…' : '建立全文索引'}
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <span>快捷填入：</span>
                        {['~/Desktop', '~/Documents', '~/Downloads'].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => setFolderInput(preset)}
                            className="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-soft)] hover:border-[var(--accent-ring)] font-mono text-[var(--text-secondary)] cursor-pointer"
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                      {indexedSummary.folders.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          {indexedSummary.folders.map((item) => (
                            <div
                              key={item.folder}
                              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-soft)] text-[11px]"
                            >
                              <span className="truncate font-mono text-[var(--text-secondary)]" title={item.folder}>
                                {item.folder}
                              </span>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="text-[var(--text-muted)]">{item.docCount} 篇</span>
                                <button
                                  type="button"
                                  disabled={folderBusy}
                                  onClick={() => void handleIndexFolder(item.folder)}
                                  className="text-[var(--accent-text)] hover:underline disabled:opacity-45 cursor-pointer"
                                >
                                  {reindexingFolder === item.folder ? '刷新中…' : '刷新索引'}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {loadingFacts && facts.length === 0 ? (
                    <div className="py-12 text-center text-xs text-[var(--text-muted)]">加载记忆中…</div>
                  ) : activeFacts.length === 0 ? (
                    <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                      {debouncedQuery ? `未找到包含「${debouncedQuery}」的记忆` : '暂无记录'}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                      {activeFacts.map((card) => {
                        const isEditing = editingId === card.id;
                        const scopeLabel = formatScope(card.scope);
                        const linkedCount = card.linkedFactIds?.length || 0;

                        if (isEditing) {
                          return (
                            <div
                              key={card.id}
                              className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--accent-ring)] space-y-2.5 text-xs"
                            >
                              <input
                                value={editDraft.subject}
                                onChange={(e) => setEditDraft((p) => ({ ...p, subject: e.target.value }))}
                                placeholder="主体名称"
                                aria-label="主体名称"
                                className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] font-medium"
                              />
                              <textarea
                                rows={3}
                                value={editDraft.fact}
                                onChange={(e) => setEditDraft((p) => ({ ...p, fact: e.target.value }))}
                                placeholder="记忆内容"
                                aria-label="记忆内容"
                                className="w-full p-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)] resize-y"
                              />
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <input
                                  value={editDraft.relation}
                                  onChange={(e) => setEditDraft((p) => ({ ...p, relation: e.target.value }))}
                                  placeholder="关系（选填）"
                                  aria-label="关系"
                                  className="h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                                />
                                <input
                                  value={editDraft.validTo}
                                  onChange={(e) => setEditDraft((p) => ({ ...p, validTo: e.target.value }))}
                                  placeholder="有效期至（如 2026-12-31）"
                                  aria-label="有效期"
                                  className="h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                                />
                              </div>
                              <input
                                value={editDraft.constraintText}
                                onChange={(e) => setEditDraft((p) => ({ ...p, constraintText: e.target.value }))}
                                placeholder="约束或禁忌（选填）"
                                aria-label="约束或禁忌"
                                className="w-full h-8 px-2.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-main)]"
                              />
                              <div className="flex items-center justify-end gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={() => setEditingId(null)}
                                  className="h-7 px-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  disabled={savingEdit || !editDraft.subject.trim() || !editDraft.fact.trim()}
                                  onClick={() => void handleSaveEdit(card.id)}
                                  className="inline-flex items-center gap-1 h-7 px-3 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer apple-press"
                                >
                                  <Check className="w-3 h-3" /> {savingEdit ? '保存中…' : '保存'}
                                </button>
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div
                            key={card.id}
                            className="group p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-soft)] flex flex-col justify-between gap-2.5"
                          >
                            <div className="space-y-2">
                              <div className="flex items-start justify-between gap-2">
                                <div className="font-semibold text-sm text-[var(--text-main)] break-words">
                                  {card.subject}
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {scopeLabel && (
                                    <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                                      {scopeLabel}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => startEdit(card)}
                                    aria-label={`编辑记忆 ${card.subject}`}
                                    title="编辑"
                                    className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--accent-text)] hover:bg-[var(--bg-subtle)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmState({ kind: 'delete_fact', id: card.id, subject: card.subject })
                                    }
                                    aria-label={`删除记忆 ${card.subject}`}
                                    title="删除"
                                    className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--danger-text)] hover:bg-[var(--bg-subtle)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>

                              <p className="text-xs text-[var(--text-secondary)] leading-relaxed break-words">
                                {card.fact}
                              </p>

                              {card.constraintText && card.constraintText !== '无' && (
                                <div className="inline-flex items-start gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--accent-soft)] text-[11.5px] text-[var(--accent-text)] leading-snug">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <span>{card.constraintText}</span>
                                </div>
                              )}

                              {(card.validTo || linkedCount > 0) && (
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                  {card.validTo && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--amber-bg)] text-[var(--amber-text)] text-[11px] tabular-nums">
                                      <Calendar className="w-3 h-3" /> 有效期至 {card.validTo}
                                    </span>
                                  )}
                                  {linkedCount > 0 && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[11px] tabular-nums">
                                      <Link2 className="w-3 h-3 text-[var(--accent-text)]" /> 关联 {linkedCount} 条
                                    </span>
                                  )}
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
                        );
                      })}
                    </div>
                  )}

                  <div className="pt-2 border-t border-[var(--border-soft)] space-y-2.5">
                    <button
                      type="button"
                      onClick={() => setShowSuperseded((v) => !v)}
                      className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer"
                    >
                      <History className="w-3.5 h-3.5" />
                      {showSuperseded
                        ? `收起已替换旧记录 (${supersededFacts.length})`
                        : '查看已更新替换的旧记录'}
                    </button>
                    {showSuperseded && (
                      <div className="space-y-2">
                        {supersededFacts.length === 0 ? (
                          <div className="text-xs text-[var(--text-muted)] py-1">暂无旧记录</div>
                        ) : (
                          supersededFacts.map((c) => (
                            <div
                              key={c.id}
                              className="p-3 rounded-xl bg-[var(--bg-canvas)]/60 border border-[var(--border-soft)] text-xs text-[var(--text-muted)] flex flex-wrap items-center justify-between gap-2"
                            >
                              <span className="line-through">
                                {c.subject}：{c.fact}
                              </span>
                              <div className="flex items-center gap-2 shrink-0">
                                {c.replacedDate && (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                                    已于 {c.replacedDate} 替换
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmState({ kind: 'delete_fact', id: c.id, subject: c.subject })
                                  }
                                  aria-label={`删除旧记忆 ${c.subject}`}
                                  className="p-1 text-[var(--text-muted)] hover:text-[var(--danger-text)] cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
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
                        <div className="text-[10.5px] text-[var(--text-muted)]">{(d.size / 1024).toFixed(1)} KB</div>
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
                        <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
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
                          onClick={() =>
                            setConfirmState({ kind: 'rollback_git', hash: h.hash, message: h.message })
                          }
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

        {!advancedMode && onSaveConfig && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[var(--text-muted)]">
            <span>需要记忆时光机回滚、对话回顾或 JSON 导入导出？</span>
            <button
              type="button"
              onClick={() => void onSaveConfig({ advancedMode: true })}
              className="text-[var(--accent-text)] font-medium hover:underline cursor-pointer"
            >
              开启高级模式 →
            </button>
          </div>
        )}

        {toolsOpen && advancedMode && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 space-y-2.5 shadow-[var(--shadow-card)]">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5">
                  <FolderSearch className="w-4 h-4 text-[var(--sage-text)]" /> 索引文件夹（纯本地全文检索）
                </div>
                {indexedSummary.totalIndexedDocs > 0 && (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    已索引 {indexedSummary.totalIndexedDocs} 篇
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                <input
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      void handleIndexFolder();
                    }
                  }}
                  placeholder="/path/to/folder"
                  aria-label="文件夹路径"
                  className="flex-1 min-w-0 px-3 py-2 text-xs rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
                />
                {window.timeheronDesktop?.selectFolder && (
                  <button
                    type="button"
                    disabled={folderBusy}
                    onClick={() => void handlePickFolder()}
                    className="px-3 py-2 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-xs font-medium text-[var(--text-main)] disabled:opacity-40 cursor-pointer shrink-0 apple-press"
                  >
                    选目录
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleIndexFolder()}
                  disabled={folderBusy || !folderInput.trim()}
                  className="px-3.5 py-2 rounded-[10px] bg-[var(--text-main)] text-[var(--bg-surface)] text-xs font-medium hover:opacity-85 disabled:opacity-40 cursor-pointer shrink-0 apple-press"
                >
                  {indexing ? '索引中…' : '索引'}
                </button>
              </div>
              {indexedSummary.folders.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {indexedSummary.folders.map((item) => (
                    <div
                      key={item.folder}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-soft)] text-[11px]"
                    >
                      <span className="truncate font-mono text-[var(--text-secondary)]" title={item.folder}>
                        {item.folder}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[var(--text-muted)]">{item.docCount} 篇</span>
                        <button
                          type="button"
                          disabled={folderBusy}
                          onClick={() => void handleIndexFolder(item.folder)}
                          className="text-[var(--accent-text)] hover:underline disabled:opacity-45 cursor-pointer"
                        >
                          {reindexingFolder === item.folder ? '刷新中…' : '刷新'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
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
                  className="flex-1 min-w-0 px-3 py-2 text-xs rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] text-[var(--text-main)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-ring)]"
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

            <div className="md:col-span-2 bg-[var(--bg-surface)] border border-[var(--border-soft)] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 shadow-[var(--shadow-card)]">
              <div className="text-xs font-semibold text-[var(--text-main)]">维护与备份</div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={consolidating}
                  onClick={() => void handleConsolidate()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)] text-xs font-medium text-[var(--text-main)] disabled:opacity-45 cursor-pointer apple-press"
                >
                  <MoonStar className={`w-3.5 h-3.5 text-[var(--accent-text)] ${consolidating ? 'animate-spin' : ''}`} />
                  {consolidating ? '巩固中…' : '立即睡眠巩固'}
                </button>
                <button
                  type="button"
                  disabled={exporting}
                  onClick={() => void handleExportBackup()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[10px] border border-[var(--border-soft)] bg-[var(--bg-canvas)] hover:border-[var(--accent-ring)] text-xs font-medium text-[var(--text-main)] disabled:opacity-45 cursor-pointer apple-press"
                >
                  <Download className="w-3.5 h-3.5 text-[var(--sage-text)]" />
                  {exporting ? '导出中…' : '一键导出备份'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.kind === 'delete_fact' ? '删除这条记忆？' : '回滚记忆到历史版本？'}
        description={
          confirmState?.kind === 'delete_fact'
            ? `将永久移除「${confirmState.subject}」并同步更新记忆卷。`
            : confirmState
              ? `将恢复记忆库至提交 ${confirmState.hash}（${confirmState.message}）。`
              : undefined
        }
        confirmLabel={confirmState?.kind === 'delete_fact' ? '确认删除' : '确认回滚'}
        tone="danger"
        busy={confirmBusy}
        onConfirm={handleConfirmAction}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}
