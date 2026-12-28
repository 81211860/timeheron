import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { bootMuseKernel } from '../src/kernel.js';
import { isRealLoopbackRemote, startTimeHeronServer } from '../src/server.js';
import { isPathInsideDir } from '../src/plugins/sentinel-gate.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

async function createSampleDocx(filePath: string, textLines: string[]): Promise<void> {
  const zip = new JSZip();
  const paragraphs = textLines
    .map((line) => `<w:p><w:r><w:t>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`)
    .join('');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paragraphs}</w:body>
</w:document>`
  );
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  fs.writeFileSync(filePath, buf);
}

async function createSampleXlsx(filePath: string): Promise<void> {
  const zip = new JSZip();
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Q1Budget" sheetId="1" r:id="rId1"/></sheets>
</workbook>`
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`
  );
  zip.file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">
  <si><t>Department</t></si>
  <si><t>BudgetUSD</t></si>
  <si><t>TimeHeronLab</t></si>
</sst>`
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>42800</v></c>
    </row>
  </sheetData>
</worksheet>`
  );
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  fs.writeFileSync(filePath, buf);
}

test('P0-1: spoofed Host cannot bypass PIN, CORS rejects third-party origins, /api/remote management routes require PIN, TG/OneBot webhooks fail closed', async () => {
  // Unit check: non-loopback remote socket with spoofed Host: localhost MUST be rejected
  assert.equal(
    isRealLoopbackRemote({
      headers: { host: 'localhost:3800' },
      socket: { remoteAddress: '203.0.113.42' } as any,
    }),
    false
  );
  assert.equal(
    isRealLoopbackRemote({
      headers: { host: '127.0.0.1:3800', 'x-forwarded-for': '203.0.113.42' },
      socket: { remoteAddress: '127.0.0.1' } as any,
    }),
    false
  );
  assert.equal(
    isRealLoopbackRemote({
      headers: { host: '127.0.0.1:3800' },
      socket: { remoteAddress: '127.0.0.1' } as any,
    }),
    true
  );

  const tmp = makeTempDir('timeheron-v2-p01-');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    // Configure PIN + enable TG & QQ OneBot webhooks (with empty accessToken to test fail-closed)
    const cfgGet = await fetch(`${srv.url}/api/config`).then((r) => r.json());
    const cfg = cfgGet.config;
    await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remote: {
          ...cfg.remote,
          enabled: true,
          webAccessPin: '952700',
          telegram: { ...cfg.remote.telegram, enabled: true, transport: 'webhook' },
          qq: { ...cfg.remote.qq, enabled: true, mode: 'onebot', accessToken: '', onebotAccessToken: '' },
        },
      }),
    });

    // 1. Proxied remote request spoofing Host: localhost cannot bypass PIN
    const spoofConfig = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/config',
      headers: { Host: 'localhost', 'X-Forwarded-For': '198.51.100.7' },
    });
    assert.equal(spoofConfig.status, 401);

    // 2. Management endpoints under /api/remote/* are PIN-protected
    const bridgesUnauth = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/remote/bridges/status',
      headers: { Host: 'localhost', 'X-Forwarded-For': '198.51.100.7' },
    });
    assert.equal(bridgesUnauth.status, 401);

    const testPushUnauth = await rawHttpRequest({
      port: srv.port,
      method: 'POST',
      path: '/api/remote/test-push',
      headers: {
        Host: 'localhost',
        'X-Forwarded-For': '198.51.100.7',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel: 'all', text: 'pwn' }),
    });
    assert.equal(testPushUnauth.status, 401);

    // With valid PIN header, remote bridges status succeeds
    const bridgesAuth = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/remote/bridges/status',
      headers: {
        Host: 'localhost',
        'X-Forwarded-For': '198.51.100.7',
        'X-TimeHeron-Pin': '952700',
      },
    });
    assert.equal(bridgesAuth.status, 200);

    // 3. CORS rejects untrusted third-party Origin
    const evilCors = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/health',
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilCors.status, 403);
    assert.equal(evilCors.headers['access-control-allow-origin'], undefined);

    const localCors = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/health',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(localCors.status, 200);
    assert.equal(localCors.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');

    // 4. Telegram webhook without secret token returns 401 (no null short-circuit)
    const tgUnauth = await rawHttpRequest({
      port: srv.port,
      method: 'POST',
      path: '/api/remote/telegram/webhook',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { chat: { id: 123 }, text: 'hi' } }),
    });
    assert.equal(tgUnauth.status, 401);

    // 5. QQ OneBot webhook without accessToken AND without inboundToken returns 401
    const qqUnauth = await rawHttpRequest({
      port: srv.port,
      method: 'POST',
      path: '/api/remote/qq/webhook',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_type: 'message', user_id: '10001', raw_message: 'hi' }),
    });
    assert.equal(qqUnauth.status, 401);

    // 6. Malformed Cookie % encoding does not cause 500 (P2-19)
    const badCookie = await rawHttpRequest({
      port: srv.port,
      method: 'GET',
      path: '/api/auth/status',
      headers: { Cookie: 'th_pin=%E0%A4%A; broken=%ZZ' },
    });
    assert.equal(badCookie.status, 200);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2: Sentinel blocks ~/.zshrc, @/etc/passwd, and bash comments smuggling sandboxDir', async () => {
  const tmp = makeTempDir('timeheron-v2-p02-');
  const kernel = await bootMuseKernel(tmp);
  const sandboxDir = path.join(tmp, 'sandbox_task');
  fs.mkdirSync(sandboxDir, { recursive: true });
  try {
    assert.equal(isPathInsideDir(sandboxDir, '~/.zshrc'), false);
    assert.equal(isPathInsideDir(sandboxDir, '@/etc/passwd'), false);
    assert.equal(isPathInsideDir(sandboxDir, 'inside/report.md'), true);

    assert.notEqual(kernel.ctx.sentinel.getTier('write', { path: '~/.zshrc' }, sandboxDir), 'green');
    assert.notEqual(kernel.ctx.sentinel.getTier('edit', { path: '@/etc/passwd' }, sandboxDir), 'green');
    assert.equal(
      kernel.ctx.sentinel.getTier('bash', { command: `rm ~/secret.txt # ${sandboxDir}` }, sandboxDir),
      'red'
    );
    assert.notEqual(
      kernel.ctx.sentinel.getTier('bash', { command: `cp ${sandboxDir}/a ~/.ssh/authorized_keys` }, sandboxDir),
      'green'
    );
  } finally {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-5: short API key (<=10 chars) is masked as **** but never overwritten when updating other provider fields', async () => {
  const tmp = makeTempDir('timeheron-v2-p05-');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    const initial = await fetch(`${srv.url}/api/config`).then((r) => r.json());
    const providersWithShortKey = initial.config.providers.map((p: any, i: number) =>
      i === 0 ? { ...p, enabled: true, apiKey: 'sk-12345' } : p
    );
    const saved1 = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providers: providersWithShortKey }),
    }).then((r) => r.json());

    // Sanitized response masks short key as ****
    assert.equal(saved1.config.providers[0].apiKey, '****');

    // Now simulate user editing models while frontend sends back sanitized "****"
    const updatedProviders = saved1.config.providers.map((p: any, i: number) =>
      i === 0 ? { ...p, models: [...p.models, 'custom-short-key-model'] } : p
    );
    await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providers: updatedProviders }),
    });

    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    assert.equal(onDisk.providers[0].apiKey, 'sk-12345');
    assert.ok(onDisk.providers[0].models.includes('custom-short-key-model'));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-6: graceful server shutdown with an active open SSE connection completes in < 2 seconds', async () => {
  const tmp = makeTempDir('timeheron-v2-p06-');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  let sseReq: http.ClientRequest | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      sseReq = http.get(`${srv.url}/api/events`, (res) => {
        res.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('event: ready')) {
            resolve();
          }
        });
      });
      sseReq.on('error', () => {
        // Expected socket close during shutdown
      });
      setTimeout(() => reject(new Error('Timed out waiting for SSE ready event')), 3000);
    });

    const t0 = Date.now();
    await srv.stop();
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2000, `Expected shutdown < 2000ms, got ${elapsedMs}ms`);
  } finally {
    try {
      sseReq?.destroy();
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-2: Local MCP Server (POST /mcp) enforces loopback + Bearer token, exposes 5 tools and runs memory_search', async () => {
  const tmp = makeTempDir('timeheron-v2-feat2-');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    const cfg0 = await fetch(`${srv.url}/api/mcp-server/config`).then((r) => r.json());
    assert.equal(cfg0.ok, true);
    assert.ok(typeof cfg0.token === 'string' && cfg0.token.startsWith('th_mcp_'));

    // Enable local MCP server
    await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpServer: { enabled: true, token: cfg0.token } }),
    });

    // Missing Bearer token -> 401
    const unauth = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);

    // Proxied non-loopback request -> 403
    const nonLoopback = await rawHttpRequest({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg0.token}`,
        'X-Forwarded-For': '203.0.113.5',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(nonLoopback.status, 403);

    // Valid loopback + Bearer token: initialize + tools/list + tools/call memory_search
    const listResp = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg0.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(listResp.status, 200);
    const listJson = (await listResp.json()) as any;
    const toolNames = (listJson.result?.tools || []).map((t: any) => t.name).sort();
    assert.deepEqual(toolNames, [
      'doc_search_linked',
      'memory_read_volume',
      'memory_search',
      'memory_upsert',
      'notify_phone',
    ]);

    const callResp = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg0.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'preferences' } },
      }),
    });
    assert.equal(callResp.status, 200);
    const callJson = (await callResp.json()) as any;
    assert.ok(Array.isArray(callJson.result?.content));
    assert.equal(callJson.result?.isError, undefined);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-4: pure-JS jszip document parser extracts real text from .docx and .xlsx files', async () => {
  const tmp = makeTempDir('timeheron-v2-feat4-');
  const kernel = await bootMuseKernel(tmp);
  try {
    const docxPath = path.join(tmp, 'brief.docx');
    const xlsxPath = path.join(tmp, 'budget.xlsx');
    await createSampleDocx(docxPath, [
      'TimeHeron Quarterly Report',
      'Core milestone: Zero-native Office parsing works cleanly.',
    ]);
    await createSampleXlsx(xlsxPath);

    const docxInfo = await kernel.ctx.docs.inspectDocument(docxPath);
    assert.ok(docxInfo.totalChars > 40);
    const docxSearch = await kernel.ctx.docs.searchLinked(docxPath, 'Zero-native Office');
    assert.match(docxSearch.markdown, /Zero-native Office/);

    const xlsxInfo = await kernel.ctx.docs.inspectDocument(xlsxPath);
    assert.ok(xlsxInfo.totalChars > 20);
    const xlsxSearch = await kernel.ctx.docs.searchLinked(xlsxPath, 'TimeHeronLab');
    assert.match(xlsxSearch.markdown, /42800/);
  } finally {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-6: folder watcher 0-Token hash baseline + change detection and /api/recipes returns 6 recipes', async () => {
  const tmp = makeTempDir('timeheron-v2-feat6-');
  const watchDir = path.join(tmp, 'inbox');
  fs.mkdirSync(watchDir, { recursive: true });
  fs.writeFileSync(path.join(watchDir, 'invoice-01.md'), 'Amount: 100', 'utf8');

  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    const recResp = await fetch(`${srv.url}/api/recipes`).then((r) => r.json());
    assert.equal(recResp.ok, true);
    assert.equal(recResp.recipes.length, 6);

    const created = await fetch(`${srv.url}/api/watchers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Inbox Watcher',
        kind: 'folder',
        target: watchDir,
        pattern: '*.md',
        intervalMinutes: 60,
        prompt: 'Summarize new invoice',
        enabled: false,
        pushRemote: false,
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    const ruleId = created.rule.id;

    // First run initializes 0-Token baseline
    const run1 = await fetch(`${srv.url}/api/watchers/${ruleId}/run`, { method: 'POST' }).then((r) => r.json());
    assert.equal(run1.ok, true);
    assert.equal(run1.result.baselineInitialized, true);
    assert.equal(run1.result.changed, false);

    // Second run with no changes -> 0-Token skip
    const run2 = await fetch(`${srv.url}/api/watchers/${ruleId}/run`, { method: 'POST' }).then((r) => r.json());
    assert.equal(run2.ok, true);
    assert.equal(run2.result.changed, false);

    // Modify watched folder and test change detection via kernel dryRun (avoids external LLM call)
    fs.writeFileSync(path.join(watchDir, 'invoice-02.md'), 'Amount: 250', 'utf8');
    await srv.stop();

    const k2 = await bootMuseKernel(tmp);
    try {
      const check3 = await k2.ctx.watchers.runRuleNow(ruleId, { dryRun: true });
      assert.equal(check3.ok, true);
      assert.equal(check3.changed, true);
      assert.match(check3.diffSummary || '', /invoice-02\.md/);
    } finally {
      await k2.stop();
    }
  } finally {
    try {
      await srv.stop();
    } catch {
      // already stopped
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-7: pre-write file snapshot + Unified Diff preview + task-level rollback restores original file', async () => {
  const tmp = makeTempDir('timeheron-v2-feat7-');
  const targetFile = path.join(tmp, 'user-note.md');
  const originalContent = 'Line 1\nOriginal secret line\nLine 3\n';
  const modifiedContent = 'Line 1\nModified agent line\nLine 3\n';
  fs.writeFileSync(targetFile, originalContent, 'utf8');

  // Create snapshot via kernel, then verify HTTP endpoints for listing & rollback
  const k = await bootMuseKernel(tmp);
  const taskId = 'task_rollback_e2e';
  const snapRes = k.ctx.sentinel.snapshotFileBeforeChange({
    taskId,
    targetPath: targetFile,
    action: 'write',
    newContent: modifiedContent,
  });
  assert.match(snapRes.diffPreview || '', /-\s*Original secret line/);
  assert.match(snapRes.diffPreview || '', /\+\s*Modified agent line/);
  fs.writeFileSync(targetFile, modifiedContent, 'utf8');
  await k.stop();

  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    const listResp = await fetch(`${srv.url}/api/tasks/${taskId}/snapshots`).then((r) => r.json());
    assert.equal(listResp.ok, true);
    assert.equal(listResp.snapshots.length, 1);

    const rbResp = await fetch(`${srv.url}/api/tasks/${taskId}/rollback`, { method: 'POST' }).then((r) => r.json());
    assert.equal(rbResp.ok, true);
    assert.equal(rbResp.restored, 1);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalContent);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UX-1 / UX-3 / P2-20: multi-session CRUD, memory fact edit & delete, and invalid Cron rejected with 400', async () => {
  const tmp = makeTempDir('timeheron-v2-ux-');
  // Seed one memory fact via kernel
  const k = await bootMuseKernel(tmp);
  k.ctx.memory.upsertMemoryFact({
    volume: 'preferences',
    subject: '咖啡偏好',
    scope: 'morning',
    factText: '早上喜欢喝美式不加糖',
    refCoord: 'boss#t1',
  });
  await k.stop();

  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    // 1. UX-1: Multi-session CRUD + Markdown export
    const createdSess = await fetch(`${srv.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '周报讨论' }),
    }).then((r) => r.json());
    assert.equal(createdSess.ok, true);
    const sid = createdSess.session.id;

    const listSess = await fetch(`${srv.url}/api/sessions`).then((r) => r.json());
    assert.ok(listSess.sessions.some((s: any) => s.id === sid && s.title === '周报讨论'));

    const renameResp = await fetch(`${srv.url}/api/sessions/${sid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Q1 周报定稿' }),
    }).then((r) => r.json());
    assert.equal(renameResp.ok, true);

    const exportMd = await fetch(`${srv.url}/api/chat/export?sessionId=${encodeURIComponent(sid)}`).then((r) => r.text());
    assert.match(exportMd, /Q1 周报定稿/);

    const delResp = await fetch(`${srv.url}/api/sessions/${sid}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delResp.ok, true);

    // 2. UX-3: Structured memory facts list, edit, delete & export
    const factsRes = await fetch(`${srv.url}/api/memory/facts?volume=preferences&q=${encodeURIComponent('咖啡')}`).then((r) =>
      r.json()
    );
    assert.equal(factsRes.ok, true);
    assert.equal(factsRes.facts.length, 1);
    const factId = factsRes.facts[0].id;

    const patchFact = await fetch(`${srv.url}/api/memory/facts/${factId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fact: '早上改喝燕麦拿铁少冰' }),
    }).then((r) => r.json());
    assert.equal(patchFact.ok, true);
    assert.equal(patchFact.fact.fact, '早上改喝燕麦拿铁少冰');

    const delFact = await fetch(`${srv.url}/api/memory/facts/${factId}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delFact.ok, true);

    const factsAfter = await fetch(`${srv.url}/api/memory/facts?volume=preferences`).then((r) => r.json());
    assert.equal(factsAfter.facts.length, 0);

    const memExport = await fetch(`${srv.url}/api/memory/export`).then((r) => r.json());
    assert.ok(memExport.exportedAt && memExport.volumes);

    // 3. P2-20: Invalid 5-field Cron rejected with HTTP 400 on POST and PATCH
    const badCronPost = await fetch(`${srv.url}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Bad Cron',
        kind: 'cron',
        cron: '60 25 * * *',
        action: 'reminder',
        prompt: 'never',
      }),
    });
    assert.equal(badCronPost.status, 400);

    const goodCronPost = await fetch(`${srv.url}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Morning Briefing',
        kind: 'cron',
        cron: '30 8 * * 1-5',
        action: 'reminder',
        prompt: 'good morning',
      }),
    });
    assert.equal(goodCronPost.status, 200);
    const goodJob = (await goodCronPost.json()) as any;
    const jobId = goodJob.job.id;

    const badCronPatch = await fetch(`${srv.url}/api/schedules/${jobId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 9 31 2 *' }),
    });
    assert.equal(badCronPatch.status, 400);

    const goodCronPatch = await fetch(`${srv.url}/api/schedules/${jobId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Updated Briefing', cron: '0 9 * * 1-5' }),
    });
    assert.equal(goodCronPatch.status, 200);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
