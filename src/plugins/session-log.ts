import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { SessionTurn } from '../types.js';
import { estimateTokens } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionLogService;
  }
}

export interface SessionLogConfig {
  dataDir: string;
}

/**
 * DSH-style immutable append-only JSONL session logger (Layer L3 lossless archive).
 */
export class SessionLogService extends Service {
  private sessionsDir: string;
  private tasksDir: string;
  private locks = new Map<string, Promise<void>>();
  private seqCache = new Map<string, number>();
  private turnsCache = new Map<string, SessionTurn[]>();
  private turnListeners = new Set<(turn: SessionTurn) => void>();

  constructor(ctx: Context, public config: SessionLogConfig) {
    super(ctx, 'sessions');
    this.sessionsDir = path.join(config.dataDir, 'sessions');
    this.tasksDir = path.join(this.sessionsDir, 'tasks');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.tasksDir, { recursive: true });
  }

  onTurnAppended(fn: (turn: SessionTurn) => void): () => void {
    this.turnListeners.add(fn);
    return () => this.turnListeners.delete(fn);
  }

  private getFilePath(sessionId: string): string {
    if (sessionId === 'boss') {
      return path.join(this.sessionsDir, 'boss.jsonl');
    }
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.tasksDir, `${safe}.jsonl`);
  }

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(sessionId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  readAll(sessionId: string): SessionTurn[] {
    const cached = this.turnsCache.get(sessionId);
    if (cached) return cached;
    const file = this.getFilePath(sessionId);
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, 'utf8');
    const turns: SessionTurn[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        turns.push(JSON.parse(trimmed) as SessionTurn);
      } catch {
        // Ignore malformed trailing line if any
      }
    }
    this.turnsCache.set(sessionId, turns);
    if (turns.length > 0) {
      this.seqCache.set(sessionId, turns[turns.length - 1].seq);
    }
    return turns;
  }

  async appendTurn(
    sessionId: string,
    partial: Omit<SessionTurn, 'turnId' | 'seq' | 'timestamp' | 'sessionId' | 'tokensEstimate'>
  ): Promise<SessionTurn> {
    return this.withLock(sessionId, async () => {
      const existing = this.readAll(sessionId);
      const lastSeq = this.seqCache.get(sessionId) ?? (existing.length > 0 ? existing[existing.length - 1].seq : 0);
      const seq = lastSeq + 1;
      const turnId = `turn_${String(seq).padStart(4, '0')}`;
      const turn: SessionTurn = {
        ...partial,
        turnId,
        seq,
        timestamp: new Date().toISOString(),
        sessionId,
        tokensEstimate: estimateTokens(partial.content),
      };
      const file = this.getFilePath(sessionId);
      fs.appendFileSync(file, JSON.stringify(turn) + '\n', 'utf8');
      this.seqCache.set(sessionId, seq);
      if (this.turnsCache.has(sessionId)) {
        this.turnsCache.get(sessionId)!.push(turn);
      } else {
        this.turnsCache.set(sessionId, [...existing, turn]);
      }
      for (const fn of this.turnListeners) {
        try {
          fn(turn);
        } catch {
          // Listener failure must never break session persistence
        }
      }
      return turn;
    });
  }

  getTurnsAfter(sessionId: string, afterSeq: number): SessionTurn[] {
    return this.readAll(sessionId).filter((t) => t.seq > afterSeq);
  }

  readRange(sessionId: string, fromSeq: number, toSeq: number): SessionTurn[] {
    return this.readAll(sessionId).filter((t) => t.seq >= fromSeq && t.seq <= toSeq);
  }

  getRecentTurns(sessionId: string, limit = 40): SessionTurn[] {
    const all = this.readAll(sessionId);
    if (all.length <= limit) return all;
    return all.slice(all.length - limit);
  }

  /**
   * Selective Reading lookup by ref format:
   * - boss#turn_0007 or boss#7
   * - task_xxx#turn_0003 or task_xxx#step_3
   */
  lookupRef(ref: string, windowRadius = 2): { found: boolean; ref: string; turns: SessionTurn[]; note?: string } {
    const cleaned = ref.replace(/^\[?ref:\s*/i, '').replace(/\]$/, '').trim();
    const hashIdx = cleaned.indexOf('#');
    if (hashIdx === -1) {
      return { found: false, ref: cleaned, turns: [], note: 'Invalid ref format; expected sessionId#turn_XXXX' };
    }
    const sessionId = cleaned.slice(0, hashIdx).trim();
    const target = cleaned.slice(hashIdx + 1).trim();

    let seqNum = -1;
    const numMatch = target.match(/(\d+)/);
    if (numMatch) {
      seqNum = parseInt(numMatch[1], 10);
    }

    const all = this.readAll(sessionId);
    if (all.length === 0) {
      return { found: false, ref: cleaned, turns: [], note: `No session log found for ${sessionId}` };
    }

    const matched = all.find((t) => t.turnId === target || (seqNum > 0 && t.seq === seqNum));
    if (!matched) {
      return { found: false, ref: cleaned, turns: [], note: `未找到对应门牌号：${cleaned}` };
    }

    const minSeq = Math.max(1, matched.seq - windowRadius);
    const maxSeq = matched.seq + windowRadius;
    const slice = all.filter((t) => t.seq >= minSeq && t.seq <= maxSeq);
    return { found: true, ref: `${sessionId}#${matched.turnId}`, turns: slice };
  }

  searchLogs(query: string, limit = 15): Array<{ sessionId: string; turnId: string; seq: number; timestamp: string; role: string; snippet: string }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const results: Array<{ sessionId: string; turnId: string; seq: number; timestamp: string; role: string; snippet: string }> = [];

    const sessionIds = ['boss'];
    if (fs.existsSync(this.tasksDir)) {
      for (const f of fs.readdirSync(this.tasksDir)) {
        if (f.endsWith('.jsonl')) {
          sessionIds.push(f.slice(0, -6));
        }
      }
    }

    for (const sid of sessionIds) {
      const turns = this.readAll(sid);
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        const idx = t.content.toLowerCase().indexOf(q);
        if (idx !== -1) {
          const start = Math.max(0, idx - 80);
          const end = Math.min(t.content.length, idx + q.length + 140);
          results.push({
            sessionId: sid,
            turnId: t.turnId,
            seq: t.seq,
            timestamp: t.timestamp,
            role: t.role,
            snippet: (start > 0 ? '...' : '') + t.content.slice(start, end) + (end < t.content.length ? '...' : ''),
          });
          if (results.length >= limit) return results;
        }
      }
    }
    return results;
  }

  listTaskSessionIds(): string[] {
    if (!fs.existsSync(this.tasksDir)) return [];
    return fs
      .readdirSync(this.tasksDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -6));
  }
}
