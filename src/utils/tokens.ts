import crypto from 'node:crypto';

/**
 * CJK-aware lightweight token estimator (~1.3 tokens per CJK char, ~0.35 per ASCII char).
 */
export function estimateTokens(text: string | undefined | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.4 + other / 3.4));
}

export function estimateMessagesTokens(
  messages: Array<{ content?: string; tool_calls?: unknown }>
): number {
  let total = 0;
  for (const m of messages) {
    total += 6 + estimateTokens(m.content || '');
    if (m.tool_calls) {
      total += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

export function stripThinkTags(text: string): { clean: string; thinking: string } {
  const thinkingParts: string[] = [];
  const clean = text
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner) => {
      if (inner && inner.trim()) thinkingParts.push(inner.trim());
      return '';
    })
    .trim();
  return { clean, thinking: thinkingParts.join('\n') };
}

/**
 * Safely parse JSON from LLM output that may include markdown fences or thinking blocks.
 */
export function extractJson<T = unknown>(raw: string): T | null {
  const { clean } = stripThinkTags(raw);
  const candidates: string[] = [];

  const fenceMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  const firstObj = clean.indexOf('{');
  const lastObj = clean.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(clean.slice(firstObj, lastObj + 1));
  }

  const firstArr = clean.indexOf('[');
  const lastArr = clean.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(clean.slice(firstArr, lastArr + 1));
  }

  candidates.push(clean);

  for (const cand of candidates) {
    try {
      return JSON.parse(cand) as T;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function shortId(prefix = ''): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return prefix ? `${prefix}_${rand}` : rand;
}

export function todayDateStr(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 10) return '****';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}
