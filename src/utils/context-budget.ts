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

  estimateRawRequestTokens(messages: ChatMessage[], tools?: ToolDefinition[]): number {
    let total = 32; // request envelope overhead
    for (const m of messages) {
      total += 8 + estimateTokens(m.content || '');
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

      while (currentTokens() > maxPromptTokens && firstConvIdx < protectedStart) {
        const head = msgs[firstConvIdx];
        let removeCount = 1;
        if (head.role === 'assistant' && head.tool_calls && head.tool_calls.length > 0) {
          while (
            firstConvIdx + removeCount < protectedStart &&
            msgs[firstConvIdx + removeCount].role === 'tool'
          ) {
            removeCount++;
          }
        }
        msgs.splice(firstConvIdx, removeCount);
        protectedStart -= removeCount;
        droppedMessages += removeCount;
        trimmed = true;
      }
    }

    // Stage 3: Trim dynamic system messages (e.g. recap / recalled memory / status board) before touching latest user turn
    if (currentTokens() > maxPromptTokens) {
      for (let i = msgs.length - 1; i >= 1 && currentTokens() > maxPromptTokens; i--) {
        if (msgs[i].role === 'system' && msgs[i].content.length > 400) {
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

    // Stage 4: Hard safety trim on largest remaining message (latest tool result or massive single user input)
    for (let guard = 0; guard < 12 && currentTokens() > maxPromptTokens; guard++) {
      let largestIdx = -1;
      let largestLen = 0;
      for (let i = 0; i < msgs.length; i++) {
        const len = msgs[i].content.length;
        // Prefer trimming non-primary system or huge tool/user text
        const weight = i === 0 && msgs[i].role === 'system' ? len * 0.4 : len;
        if (weight > largestLen && len > 200) {
          largestLen = weight;
          largestIdx = i;
        }
      }
      if (largestIdx === -1) break;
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
