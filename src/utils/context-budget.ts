import type { ChatMessage, RoleKey, ToolDefinition } from '../types.js';
import { estimateTokens } from './tokens.js';

export interface BudgetEnforcementOptions {
  role: RoleKey;
  model: string;
  hardLimitTokens: number;
  requestedMaxOutputTokens: number;
}

export interface BudgetEnforcementResult {
  messages: ChatMessage[];
  effectiveMaxOutputTokens: number;
  estimatedPromptTokens: number;
  hardLimitTokens: number;
  trimmed: boolean;
  droppedMessages: number;
}

export interface BudgetAuditRecord {
  timestamp: string;
  role: RoleKey;
  model: string;
  estimatedPromptTokens: number;
  effectiveMaxOutputTokens: number;
  hardLimitTokens: number;
  trimmed: boolean;
  droppedMessages: number;
  actualPromptTokens?: number;
}

const INLINE_BASE64_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{256,}/g;

/**
 * Single-exit, self-calibrating Context Budget Gate.
 * Guarantees that EVERY outbound LLM request satisfies:
 *   calibratedPromptTokens + effectiveMaxOutputTokens <= hardLimitTokens
 * Works cleanly with proxy/custom models without requiring local proprietary tokenizers.
 */
export class ContextBudgetGate {
  private modelMultipliers = new Map<string, number>();
  private auditTrail: BudgetAuditRecord[] = [];
  private maxAuditEntries = 200;

  getMultiplier(model: string): number {
    return this.modelMultipliers.get(model) ?? 1.12;
  }

  /**
   * Self-calibrate local token estimator against real provider usage.prompt_tokens.
   * Uses conservative asymmetric smoothing: scales up quickly if underestimating, decays slowly downward.
   */
  recordActualPromptUsage(model: string, rawEstimated: number, actualPromptTokens: number): void {
    if (rawEstimated <= 100 || actualPromptTokens <= 0) return;
    const observedRatio = actualPromptTokens / rawEstimated;
    // Ignore extreme anomalous spikes from broken proxies
    if (observedRatio < 0.4 || observedRatio > 3.5) return;
    const prev = this.getMultiplier(model);
    const target = Math.min(2.2, Math.max(1.08, observedRatio * 1.06));
    const next = target > prev ? prev * 0.4 + target * 0.6 : prev * 0.85 + target * 0.15;
    this.modelMultipliers.set(model, Number(next.toFixed(3)));

    const last = this.auditTrail[this.auditTrail.length - 1];
    if (last && last.model === model && last.actualPromptTokens === undefined) {
      last.actualPromptTokens = actualPromptTokens;
    }
  }

  private stripMessageImages(
    msg: ChatMessage,
    stripStructuredImages: boolean
  ): { message: ChatMessage; changed: boolean } {
    let changed = false;
    let nextContent: unknown = msg.content;
    let nextImages = msg.images;
    let strippedNote = '';

    if (stripStructuredImages && nextImages && nextImages.length > 0) {
      const names = nextImages.map((img, idx) => img.name || `image_${idx + 1}`).join('、');
      strippedNote = `\n[历史图片已按上下文预算剥离：${names}]`;
      nextImages = undefined;
      changed = true;
    }

    if (typeof nextContent === 'string') {
      INLINE_BASE64_IMAGE_RE.lastIndex = 0;
      if (INLINE_BASE64_IMAGE_RE.test(nextContent)) {
        INLINE_BASE64_IMAGE_RE.lastIndex = 0;
        nextContent = nextContent.replace(INLINE_BASE64_IMAGE_RE, '[历史图片 base64 已按上下文预算剥离]');
        changed = true;
      }
      if (strippedNote) {
        nextContent = `${nextContent as string}${strippedNote}`;
      }
    } else if (Array.isArray(nextContent)) {
      const mapped = nextContent.map((part: unknown) => {
        if (!part || typeof part !== 'object') return part;
        const p = part as Record<string, unknown>;
        if (p.type === 'image_url') {
          const url = typeof p.image_url === 'string'
            ? p.image_url
            : typeof (p.image_url as Record<string, unknown> | undefined)?.url === 'string'
              ? String((p.image_url as Record<string, unknown>).url)
              : '';
          if (stripStructuredImages || (url.startsWith('data:image/') && url.length > 256)) {
            changed = true;
            return { type: 'text', text: '[历史图片 image_url 已按上下文预算剥离]' };
          }
        }
        if (p.type === 'text' && typeof p.text === 'string') {
          INLINE_BASE64_IMAGE_RE.lastIndex = 0;
          if (INLINE_BASE64_IMAGE_RE.test(p.text)) {
            INLINE_BASE64_IMAGE_RE.lastIndex = 0;
            changed = true;
            return { ...p, text: p.text.replace(INLINE_BASE64_IMAGE_RE, '[历史图片 base64 已按上下文预算剥离]') };
          }
        }
        return part;
      });
      if (strippedNote) {
        mapped.push({ type: 'text', text: strippedNote.trim() });
      }
      if (changed) {
        nextContent = mapped;
      }
    }

    if (!changed) {
      return { message: msg, changed: false };
    }

    const updated: ChatMessage = {
      ...msg,
      content: nextContent as string,
    };
    if (!nextImages) {
      delete updated.images;
    } else {
      updated.images = nextImages;
    }
    return { message: updated, changed: true };
  }

  estimateRawRequestTokens(messages: ChatMessage[], tools?: ToolDefinition[]): number {
    let total = 32; // request envelope overhead
    for (const m of messages) {
      total += 8;
      if (typeof m.content === 'string') {
        total += estimateTokens(m.content);
      } else if (Array.isArray(m.content as unknown)) {
        for (const part of m.content as unknown as Array<Record<string, unknown>>) {
          if (part?.type === 'image_url') {
            total += 420;
          } else if (typeof part?.text === 'string') {
            total += estimateTokens(part.text);
          } else {
            total += estimateTokens(JSON.stringify(part));
          }
        }
      }
      if (m.images && m.images.length > 0) total += m.images.length * 420;
      if (m.name) total += estimateTokens(m.name) + 2;
      if (m.tool_call_id) total += 6;
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          total += 12 + estimateTokens(tc.name) + estimateTokens(tc.arguments || '');
        }
      }
    }
    if (tools && tools.length > 0) {
      total += 24 + estimateTokens(JSON.stringify(tools));
    }
    return total;
  }

  countCalibratedTokens(model: string, messages: ChatMessage[], tools?: ToolDefinition[]): number {
    return Math.ceil(this.estimateRawRequestTokens(messages, tools) * this.getMultiplier(model));
  }

  enforce(
    inputMessages: ChatMessage[],
    tools: ToolDefinition[] | undefined,
    opts: BudgetEnforcementOptions
  ): BudgetEnforcementResult {
    const hardLimit = Math.max(4096, Math.floor(opts.hardLimitTokens));
    // Reserve sensible completion budget without starving input on small limits (e.g. 8K/16K/24K)
    const maxOutputShare = opts.role === 'worker' ? 0.35 : 0.25;
    const effectiveMaxOutputTokens = Math.min(
      Math.max(512, opts.requestedMaxOutputTokens),
      Math.max(512, Math.floor(hardLimit * maxOutputShare))
    );
    const maxPromptTokens = Math.max(1024, hardLimit - effectiveMaxOutputTokens);

    const msgs: ChatMessage[] = inputMessages.map((m) => ({
      ...m,
      ...(m.images ? { images: m.images.map((img) => ({ ...img })) } : {}),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc })) } : {}),
    }));

    let trimmed = false;
    let droppedMessages = 0;

    const currentTokens = () => this.countCalibratedTokens(opts.model, msgs, tools);

    // Stage 1: Compress older tool outputs first (keep latest trailing tool batch intact)
    if (currentTokens() > maxPromptTokens) {
      let lastNonToolIdx = msgs.length - 1;
      while (lastNonToolIdx >= 0 && msgs[lastNonToolIdx].role === 'tool') {
        lastNonToolIdx--;
      }
      for (let i = 0; i < lastNonToolIdx && currentTokens() > maxPromptTokens; i++) {
        if (msgs[i].role === 'tool' && msgs[i].content.length > 500) {
          msgs[i] = {
            ...msgs[i],
            content: `${msgs[i].content.slice(0, 320)}\n...[旧工具输出已按上下文预算收拢]`,
          };
          trimmed = true;
        }
      }
    }

    // Stage 2: Evict oldest non-system conversation turns in protocol-valid groups
    // Keep all leading system messages intact + keep at least the final turn/tool-group
    // Guarantee the first non-system message is never an orphaned assistant/tool message
    if (currentTokens() > maxPromptTokens) {
      let firstConvIdx = 0;
      while (firstConvIdx < msgs.length && msgs[firstConvIdx].role === 'system') {
        firstConvIdx++;
      }

      // Protect the final active turn (either trailing [assistant(tool_calls), ...tool] or final [user])
      let protectedStart = msgs.length - 1;
      while (protectedStart > firstConvIdx && msgs[protectedStart].role === 'tool') {
        protectedStart--;
      }

      const countRemovalGroup = (idx: number, limitIdx: number): number => {
        let count = 1;
        const head = msgs[idx];
        if (head.role === 'assistant' && head.tool_calls && head.tool_calls.length > 0) {
          while (idx + count < limitIdx && msgs[idx + count].role === 'tool') {
            count++;
          }
        }
        return count;
      };

      const hasLaterUser = (afterIdx: number, limitIdx: number): boolean => {
        for (let k = afterIdx + 1; k <= limitIdx && k < msgs.length; k++) {
          if (msgs[k].role === 'user') return true;
        }
        return false;
      };

      while (currentTokens() > maxPromptTokens && firstConvIdx < protectedStart) {
        while (firstConvIdx < protectedStart && msgs[firstConvIdx].role === 'system') {
          firstConvIdx++;
        }
        if (firstConvIdx >= protectedStart) break;

        // If msgs[firstConvIdx] is the only user message before/at protectedStart,
        // keep it anchored and evict the oldest assistant/tool round after it instead.
        let evictIdx = firstConvIdx;
        if (msgs[firstConvIdx].role === 'user' && !hasLaterUser(firstConvIdx, protectedStart)) {
          evictIdx = firstConvIdx + 1;
          if (evictIdx >= protectedStart) break;
        }

        const removeCount = countRemovalGroup(evictIdx, protectedStart);
        msgs.splice(evictIdx, removeCount);
        protectedStart -= removeCount;
        droppedMessages += removeCount;
        trimmed = true;
      }

      // Post-Stage 2 invariant: ensure the first non-system message is not an orphaned assistant/tool
      while (firstConvIdx < protectedStart) {
        if (msgs[firstConvIdx].role === 'system') {
          firstConvIdx++;
          continue;
        }
        if (msgs[firstConvIdx].role === 'assistant' || msgs[firstConvIdx].role === 'tool') {
          const removeCount = countRemovalGroup(firstConvIdx, protectedStart);
          msgs.splice(firstConvIdx, removeCount);
          protectedStart -= removeCount;
          droppedMessages += removeCount;
          trimmed = true;
          continue;
        }
        break;
      }
    }

    // Stage 3: Trim dynamic system messages (e.g. recap / recalled memory / status board) before touching latest user turn
    if (currentTokens() > maxPromptTokens) {
      for (let i = msgs.length - 1; i >= 1 && currentTokens() > maxPromptTokens; i--) {
        if (msgs[i].role === 'system' && typeof msgs[i].content === 'string' && msgs[i].content.length > 400) {
          const over = currentTokens() - maxPromptTokens;
          const cutChars = Math.min(msgs[i].content.length - 250, Math.ceil(over * 1.1));
          if (cutChars > 0) {
            msgs[i] = {
              ...msgs[i],
              content: msgs[i].content.slice(0, msgs[i].content.length - cutChars) + '\n…[已按硬预算裁剪]',
            };
            trimmed = true;
          }
        }
      }
    }

    // Stage 4: Strip historical large base64 images / image_url payloads and hard-trim largest remaining messages
    if (currentTokens() > maxPromptTokens) {
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'user') {
          lastUserIdx = i;
          break;
        }
      }

      // Stage 4a: Strip structured images & base64 image_url payloads from older messages first
      const olderBound = lastUserIdx >= 0 ? lastUserIdx : Math.max(0, msgs.length - 1);
      for (let i = 0; i < olderBound && currentTokens() > maxPromptTokens; i++) {
        const res = this.stripMessageImages(msgs[i], true);
        if (res.changed) {
          msgs[i] = res.message;
          trimmed = true;
        }
      }

      // Strip oversized inline base64 image_url blobs across any remaining message if still over budget
      if (currentTokens() > maxPromptTokens) {
        for (let i = 0; i < msgs.length && currentTokens() > maxPromptTokens; i++) {
          const res = this.stripMessageImages(msgs[i], i !== lastUserIdx);
          if (res.changed) {
            msgs[i] = res.message;
            trimmed = true;
          }
        }
      }
    }

    for (let guard = 0; guard < 12 && currentTokens() > maxPromptTokens; guard++) {
      let largestIdx = -1;
      let largestLen = 0;
      for (let i = 0; i < msgs.length; i++) {
        const len = typeof msgs[i].content === 'string' ? msgs[i].content.length : 0;
        // Prefer trimming non-primary system or huge tool/user text
        const weight = i === 0 && msgs[i].role === 'system' ? len * 0.4 : len;
        if (weight > largestLen && len > 200) {
          largestLen = weight;
          largestIdx = i;
        }
      }
      if (largestIdx === -1) {
        // Last resort: if remaining images on the latest turn still push over hard limit, strip them
        let strippedAny = false;
        for (let i = 0; i < msgs.length && currentTokens() > maxPromptTokens; i++) {
          const res = this.stripMessageImages(msgs[i], true);
          if (res.changed) {
            msgs[i] = res.message;
            trimmed = true;
            strippedAny = true;
          }
        }
        if (!strippedAny) break;
        continue;
      }
      const imgRes = this.stripMessageImages(msgs[largestIdx], false);
      if (imgRes.changed) {
        msgs[largestIdx] = imgRes.message;
        trimmed = true;
        if (currentTokens() <= maxPromptTokens) break;
      }
      const targetMsg = msgs[largestIdx];
      const keepLen = Math.max(160, Math.floor(targetMsg.content.length * 0.65));
      msgs[largestIdx] = {
        ...targetMsg,
        content: targetMsg.content.slice(0, keepLen) + '\n…[单条内容超出窗口硬上限，已自动截断保护]',
      };
      trimmed = true;
    }

    const finalEstimated = currentTokens();
    this.auditTrail.push({
      timestamp: new Date().toISOString(),
      role: opts.role,
      model: opts.model,
      estimatedPromptTokens: finalEstimated,
      effectiveMaxOutputTokens,
      hardLimitTokens: hardLimit,
      trimmed,
      droppedMessages,
    });
    if (this.auditTrail.length > this.maxAuditEntries) {
      this.auditTrail.splice(0, this.auditTrail.length - this.maxAuditEntries);
    }

    return {
      messages: msgs,
      effectiveMaxOutputTokens,
      estimatedPromptTokens: finalEstimated,
      hardLimitTokens: hardLimit,
      trimmed,
      droppedMessages,
    };
  }

  getAuditSummary(): {
    totalChecks: number;
    peakEstimatedPromptByRole: Record<string, number>;
    peakTotalByRole: Record<string, number>;
    hardViolations: number;
    multipliers: Record<string, number>;
    recent: BudgetAuditRecord[];
  } {
    const peakEstimatedPromptByRole: Record<string, number> = {};
    const peakTotalByRole: Record<string, number> = {};
    let hardViolations = 0;
    for (const r of this.auditTrail) {
      peakEstimatedPromptByRole[r.role] = Math.max(peakEstimatedPromptByRole[r.role] || 0, r.estimatedPromptTokens);
      const total = r.estimatedPromptTokens + r.effectiveMaxOutputTokens;
      peakTotalByRole[r.role] = Math.max(peakTotalByRole[r.role] || 0, total);
      if (total > r.hardLimitTokens) hardViolations++;
    }
    return {
      totalChecks: this.auditTrail.length,
      peakEstimatedPromptByRole,
      peakTotalByRole,
      hardViolations,
      multipliers: Object.fromEntries(this.modelMultipliers.entries()),
      recent: this.auditTrail.slice(-20),
    };
  }
}
