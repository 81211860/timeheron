/**
 * Reproducible Offline Benchmark: 1M+ Character Needle-in-a-Haystack Local Memory Recall
 * Run after `npm run build`: `node benchmarks/haystack-1m.mjs`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteMemoryStore } from '../dist/plugins/memory-store.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeheron-bench-'));
const store = new SqliteMemoryStore(tmpDir);

const NEEDLES = [
  { turn: 181, query: '极光计划 加密端口', fact: '项目「极光计划」的内网加密端口定在 29471，仅周一凌晨开放。' },
  { turn: 721, query: '苏州 表哥 过敏', fact: '表哥在苏州工业园区上班，对芒果和海鲜严重过敏。' },
  { turn: 1541, query: '咖啡豆 烘焙度', fact: '手冲咖啡只喝浅烘耶加雪菲，水温严格控制在 91 摄氏度。' },
  { turn: 2381, query: '备用钥匙 密码箱', fact: '书房最底层铁皮盒里的备用密码是 740928，用来锁旧硬盘。' },
  { turn: 3151, query: '东京 航班 航站楼', fact: '去东京羽田机场的红眼航班在 T3 航站楼 E14 登机口。' },
  { turn: 3891, query: '显卡 驱动 版本', fact: '工作站双卡训练最稳定的 CUDA 驱动版本锁定在 550.90.07。' },
  { turn: 4121, query: '年底 差旅 预算', fact: '今年年底华南区客户拜访的差旅预算硬上限是 8600 元。' },
];

const NOISE_TOPICS = [
  '今天中午讨论了一下常规周报排版格式和会议室预订流程，没有什么需要额外跟进的特殊事项。',
  '顺手整理了日常待办清单，确认下周例会照常在周三下午两点半召开，参会人员不变。',
  '记录一段日常随笔：窗外天气转阴，傍晚去公园慢跑了五公里，配速维持在六分左右感觉挺轻松。',
  '普通文档归档日志：同步了常用模板目录与历史归档编号，检查了磁盘剩余空间一切正常。',
];

async function main() {
  const tBuild = Date.now();
  const totalTurns = 4200;
  let totalChars = 0;

  for (let i = 1; i <= totalTurns; i++) {
    const needle = NEEDLES.find((n) => n.turn === i);
    const content = needle
      ? `顺口记一件重要的事：${needle.fact} 另外日常杂项：${NOISE_TOPICS[i % NOISE_TOPICS.length]}`
      : `第 ${i} 轮日常记录：${NOISE_TOPICS[i % NOISE_TOPICS.length]} ${NOISE_TOPICS[(i + 1) % NOISE_TOPICS.length]} ${NOISE_TOPICS[(i + 2) % NOISE_TOPICS.length]} ${NOISE_TOPICS[(i + 3) % NOISE_TOPICS.length]} ${NOISE_TOPICS[i % NOISE_TOPICS.length]} ${NOISE_TOPICS[(i + 2) % NOISE_TOPICS.length]}`;
    totalChars += content.length;
    store.recordTurn({
      turnId: `bench_t_${i}`,
      seq: i,
      timestamp: new Date(Date.now() - (totalTurns - i) * 60_000).toISOString(),
      sessionId: 'boss',
      role: i % 2 === 0 ? 'assistant' : 'user',
      content,
      tokensEstimate: Math.ceil(content.length * 0.6),
    });
  }

  for (let i = 1; i <= 1200; i++) {
    store.upsertFact({
      volume: 'episodes',
      subject: `历史常规记录 #${i}`,
      scope: `noise_${i}`,
      factText: '仅作为大规模噪声背景测试条目，无关键约束。',
      constraintText: '无需操作',
      refCoord: `turn_bench_${i}`,
    });
  }

  console.log(`Built benchmark DB: ${totalChars.toLocaleString()} chars (${totalTurns} turns + 1,200 facts) in ${Date.now() - tBuild}ms`);

  let hits = 0;
  const latencies = [];
  for (const n of NEEDLES) {
    const t0 = performance.now();
    const res = store.autoRecall(n.query, { maxTokens: 1200 });
    const ms = performance.now() - t0;
    latencies.push(ms);
    const keyToken = n.fact.match(/\d{4,6}|耶加雪菲|芒果|E14/)?.[0] || n.fact.slice(4, 12);
    const hit = res.markdown.includes(keyToken);
    if (hit) hits++;
    console.log(`  [${hit ? 'HIT' : 'MISS'}] "${n.query}" -> ${ms.toFixed(1)}ms`);
  }

  const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  console.log(`\nResult: ${hits}/${NEEDLES.length} needles recalled | avg ${avg.toFixed(1)}ms | max ${Math.max(...latencies).toFixed(1)}ms`);
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (hits !== NEEDLES.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
