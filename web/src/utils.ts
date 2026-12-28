/**
 * Shared frontend utilities: secret masking detection, RFC-4180 CSV parser,
 * and Cron Chinese preview/validation.
 */

export function isMaskedSecretValue(val: string | undefined | null): boolean {
  const s = (val || '').trim();
  if (!s) return false;
  if (s === '****' || /^\*{3,}$/.test(s)) return true;
  if (s.includes('****') || s.includes('...')) return true;
  return false;
}

/**
 * Standard RFC-4180 CSV parser supporting quoted fields, embedded commas,
 * embedded newlines (CRLF/LF), and escaped double-quotes ("").
 */
export function parseCsvRfc4180(raw: string): string[][] {
  const input = raw.replace(/^\uFEFF/, '');
  if (!input.trim()) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing completely empty line caused by final newline
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }

  return rows;
}

const DOW_LABELS: Record<number, string> = {
  0: '周日',
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

const CRON_LIMITS: Array<{ label: string; min: number; max: number; isDow?: boolean }> = [
  { label: '分钟', min: 0, max: 59 },
  { label: '小时', min: 0, max: 23 },
  { label: '日期', min: 1, max: 31 },
  { label: '月份', min: 1, max: 12 },
  { label: '星期', min: 0, max: 7, isDow: true },
];

export function describeCronZh(cron: string): { valid: boolean; text: string } {
  const parts = cron.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    return { valid: false, text: '需为标准 5 位 Cron（分 时 日 月 周）' };
  }

  for (let i = 0; i < 5; i++) {
    const spec = CRON_LIMITS[i];
    const segs = parts[i].split(',');
    for (const seg of segs) {
      if (!seg) return { valid: false, text: `${spec.label}格式无效` };
      const slash = seg.split('/');
      if (slash.length > 2) return { valid: false, text: `${spec.label}步长格式无效` };
      const [rangePart, stepStr] = slash;
      if (stepStr !== undefined) {
        if (!/^\d+$/.test(stepStr) || Number(stepStr) < 1 || Number(stepStr) > spec.max - spec.min + 1) {
          return { valid: false, text: `${spec.label}步长超出范围` };
        }
      }
      if (rangePart === '*') continue;
      if (rangePart.includes('-')) {
        const bounds = rangePart.split('-');
        if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
          return { valid: false, text: `${spec.label}范围无效` };
        }
        const a = Number(bounds[0]);
        const b = Number(bounds[1]);
        if (a < spec.min || a > spec.max || b < spec.min || b > spec.max || (!spec.isDow && a > b)) {
          return { valid: false, text: `${spec.label}超出合法范围 (${spec.min}-${spec.max})` };
        }
        continue;
      }
      if (!/^\d+$/.test(rangePart)) return { valid: false, text: `${spec.label}包含非法字符` };
      const n = Number(rangePart);
      if (n < spec.min || n > spec.max) {
        return { valid: false, text: `${spec.label}超出合法范围 (${spec.min}-${spec.max})` };
      }
    }
  }

  const [min, hour, dom, mon, dow] = parts;
  const pad2 = (s: string) => s.padStart(2, '0');

  if (min.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return { valid: true, text: `每 ${min.slice(2)} 分钟` };
  }
  if (/^\d+$/.test(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return { valid: true, text: min === '0' ? '每小时整点' : `每小时第 ${min} 分` };
  }
  if (/^\d+$/.test(min) && hour.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') {
    return { valid: true, text: `每 ${hour.slice(2)} 小时的第 ${pad2(min)} 分` };
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === '*' && mon === '*') {
    const timeStr = `${pad2(hour)}:${pad2(min)}`;
    if (dow === '*') return { valid: true, text: `每天 ${timeStr}` };
    if (dow === '1-5') return { valid: true, text: `工作日 ${timeStr}` };
    if (dow === '0,6' || dow === '6,0' || dow === '6,7') return { valid: true, text: `周末 ${timeStr}` };
    if (/^\d+$/.test(dow)) return { valid: true, text: `每${DOW_LABELS[Number(dow)] || `周${dow}`} ${timeStr}` };
    const dowNames = dow
      .split(',')
      .map((d) => (/^\d+$/.test(d) ? DOW_LABELS[Number(d)] || d : d))
      .join('、');
    return { valid: true, text: `每${dowNames} ${timeStr}` };
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && mon === '*' && dow === '*') {
    return { valid: true, text: `每月 ${dom} 日 ${pad2(hour)}:${pad2(min)}` };
  }

  return { valid: true, text: `Cron: ${parts.join(' ')}` };
}

export function stripMarkdownForSpeech(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' 代码块 ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
