import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import JSZip from 'jszip';
import { bootMuseKernel } from '../src/kernel.js';
import { DocEngineService } from '../src/plugins/doc-engine.js';
import { SqliteMemoryStore } from '../src/plugins/memory-store.js';
import type { TaskRecord } from '../src/types.js';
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

async function createSamplePptx(filePath: string, slideTexts: string[]): Promise<void> {
  const zip = new JSZip();
  slideTexts.forEach((txt, idx) => {
    const escaped = txt.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    zip.file(
      `ppt/slides/slide${idx + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${escaped}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`
    );
  });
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

test('FEAT-2: Local MCP Server enforces loopback, Bearer token and doc_search_linked file permissions', async () => {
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

    const searchFile = async (file: string) => {
      const response = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg0.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 4, method: 'tools/call',
          params: { name: 'doc_search_linked', arguments: { path: file, query: 'invoice' } },
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const outside = path.join(tmp, 'private');
    const artifacts = path.join(tmp, 'artifacts');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'invoice.md'), 'invoice private-amount-998');
    fs.writeFileSync(path.join(artifacts, 'invoice.md'), 'invoice public-amount-345');
    fs.symlinkSync(outside, path.join(artifacts, 'alias'), 'junction');
    for (const dir of [outside, path.join(artifacts, 'alias')]) {
      const denied = await searchFile(path.join(dir, 'invoice.md'));
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /不在已授权/);
      assert.doesNotMatch(denied.content[0].text, /private-amount-998/);
    }
    const allowed = await searchFile(path.join(artifacts, 'invoice.md'));
    assert.match(allowed.content[0].text, /public-amount-345/);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-4: pure-JS jszip document parser extracts real text from .docx, .xlsx, and .pptx files', async () => {
  const tmp = makeTempDir('timeheron-v2-feat4-');
  const kernel = await bootMuseKernel(tmp);
  try {
    const docxPath = path.join(tmp, 'brief.docx');
    const xlsxPath = path.join(tmp, 'budget.xlsx');
    const pptxPath = path.join(tmp, 'roadmap.pptx');
    await createSampleDocx(docxPath, [
      'TimeHeron Quarterly Report',
      'Core milestone: Zero-native Office parsing works cleanly.',
    ]);
    await createSampleXlsx(xlsxPath);
    await createSamplePptx(pptxPath, [
      'TimeHeron Q2 Deck: Local Full-Text Knowledge Search',
      'Zero external vector DB required for local FTS5 recall.',
    ]);

    const docxInfo = await kernel.ctx.docs.inspectDocument(docxPath);
    assert.ok(docxInfo.totalChars > 40);
    const docxSearch = await kernel.ctx.docs.searchLinked(docxPath, 'Zero-native Office');
    assert.match(docxSearch.markdown, /Zero-native Office/);

    const xlsxInfo = await kernel.ctx.docs.inspectDocument(xlsxPath);
    assert.ok(xlsxInfo.totalChars > 20);
    const xlsxSearch = await kernel.ctx.docs.searchLinked(xlsxPath, 'TimeHeronLab');
    assert.match(xlsxSearch.markdown, /42800/);

    const pptxInfo = await kernel.ctx.docs.inspectDocument(pptxPath);
    assert.ok(pptxInfo.totalChars > 20);
    const pptxSearch = await kernel.ctx.docs.searchLinked(pptxPath, 'Local Full-Text Knowledge Search');
    assert.match(pptxSearch.markdown, /Local Full-Text Knowledge Search/);
  } finally {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-6: folder watcher initializes 0-Token baseline immediately on creation and detects first change offline', async () => {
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
    // P1: Baseline hash is recorded immediately on creation so first file drop triggers cleanly!
    assert.ok(created.rule.lastHash && created.rule.lastHash.length >= 16);

    // Run with no changes -> 0-Token skip
    const runUnchanged = await fetch(`${srv.url}/api/watchers/${ruleId}/run`, { method: 'POST' }).then((r) => r.json());
    assert.equal(runUnchanged.ok, true);
    assert.equal(runUnchanged.result.changed, false);

    // Very first file drop triggers change detection cleanly (skipDispatch avoids live LLM call)
    fs.writeFileSync(path.join(watchDir, 'invoice-02.md'), 'Amount: 250', 'utf8');
    await srv.stop();

    const k2 = await bootMuseKernel(tmp);
    try {
      const check3 = await k2.ctx.watchers.runRuleNow(ruleId, { skipDispatch: true });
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

test('v1.1.1: manual local folder full-text knowledge search is strictly scoped to authorizedFolders and exposed via doc_search_knowledge', async () => {
  const tmp = makeTempDir('timeheron-v111-kb-');
  const kbDir = path.join(tmp, 'kb_docs');
  const secretDir = path.join(tmp, 'private_unindexed');
  fs.mkdirSync(kbDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(kbDir, 'policy.md'), '# 报销规定\n差旅住宿标准为每晚 680 元，需附电子发票。', 'utf8');
  await createSampleDocx(path.join(kbDir, 'handbook.docx'), ['研发规范：禁止把未测试功能直接合入主分支。']);
  fs.writeFileSync(path.join(secretDir, 'secret.md'), '# 私有文件\n报销口令为 SECRET-9999。', 'utf8');

  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    // Index authorized folder via HTTP endpoint (triggers both memory catalog + DocEngine full-text FTS5)
    const idxResp = await fetch(`${srv.url}/api/memory/index-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: kbDir }),
    }).then((r) => r.json());
    assert.equal(idxResp.fullTextIndexed, 2);

    const summary = await fetch(`${srv.url}/api/docs/indexed`).then((r) => r.json());
    assert.equal(summary.ok, true);
    assert.equal(summary.totalIndexedDocs, 2);
    assert.equal(summary.folders.length, 1);

    // Search via doc_search_knowledge tool hits authorized docx & md, never unauthorized dirs
    await srv.stop();
    const k = await bootMuseKernel(tmp);
    try {
      // Even if a private file was individually inspected into doc_index.db, doc_search_knowledge MUST NOT return it!
      await k.ctx.docs.inspectDocument(path.join(secretDir, 'secret.md'));
      const hitMd = await k.ctx.tools.executeTool(
        'doc_search_knowledge',
        { query: '差旅住宿标准 680' },
        { actor: 'boss', sessionId: 'boss' }
      );
      assert.match(hitMd, /^## 知识库检索结果（命中 1 处）/);
      assert.match(hitMd, /^### 1\. policy\.md · .*\(L\d+-L\d+\)$/m);
      assert.match(hitMd, /电子发票/);
      assert.doesNotMatch(hitMd, /SECRET-9999/);

      const hitDocx = await k.ctx.tools.executeTool(
        'doc_search_knowledge',
        { query: '禁止把未测试功能' },
        { actor: 'boss', sessionId: 'boss' }
      );
      assert.match(hitDocx, /^## 知识库检索结果（命中 1 处）/);
      assert.match(hitDocx, /^### 1\. handbook\.docx · .*\(L\d+-L\d+\)$/m);
      assert.match(hitDocx, /研发规范/);

      const leakAttempt = await k.ctx.tools.executeTool(
        'doc_search_knowledge',
        { query: 'SECRET-9999' },
        { actor: 'boss', sessionId: 'boss' }
      );
      assert.match(leakAttempt, /未在.*知识库索引中命中/);
      assert.doesNotMatch(leakAttempt, /secret\.md|私有文件/);
    } finally {
      await k.stop();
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

test('v1.1.1: revocation during indexing removes both asset previews and late full-text writes', async (t) => {
  const tmp = makeTempDir('timeheron-v111-revoke-');
  const folder = path.join(tmp, 'managed');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'policy.md'), 'private-preview-456');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    const setFolders = (authorizedFolders: string[]) => fetch(`${srv.url}/api/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactive: { authorizedFolders } }),
    });
    const assets = () => fetch(`${srv.url}/api/memory/facts?volume=assets&includeSuperseded=1`).then((r) => r.text());
    const index = DocEngineService.prototype.indexAuthorizedFolder;
    t.mock.method(DocEngineService.prototype, 'indexAuthorizedFolder', async function (this: DocEngineService, dir: string) {
      assert.match(await assets(), /private-preview-456/);
      assert.equal((await setFolders([])).status, 200);
      assert.doesNotMatch(await assets(), /private-preview-456/);
      return index.call(this, dir);
    });
    const result = await fetch(`${srv.url}/api/memory/index-folder`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: folder }),
    });
    assert.equal(result.status, 409);
    assert.doesNotMatch(await result.text(), /policy\.md/);
    assert.equal((await setFolders([folder])).status, 200);
    const summary = await fetch(`${srv.url}/api/docs/indexed`).then((r) => r.json());
    assert.equal(summary.totalIndexedDocs, 0);
    assert.doesNotMatch(await assets(), /private-preview-456/);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: physical folder checks precede the hit limit and exclude redirected documents', async () => {
  const tmp = makeTempDir('timeheron-v111-physical-');
  const k = await bootMuseKernel(tmp);
  try {
    const root = path.join(tmp, 'managed');
    const sub = path.join(root, 'sub');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(sub, { recursive: true });
    const allowed = path.join(root, 'policy.md');
    fs.writeFileSync(allowed, 'travellimit authorized policy with additional detail');
    // More high-ranking unauthorized hits than the old maxHits * 4 prefilter could return.
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sub, `other-${i}.md`), 'travellimit');
    const docs = k.ctx.docs;
    const limited = await docs.indexAuthorizedFolder(root, { maxFiles: 1 });
    assert.match(limited.warnings.join(' '), /上限.*1/);
    await docs.indexAuthorizedFolder(root);
    assert.equal(docs.getKnowledgeBaseSummary([root, sub]).totalIndexedDocs, 6);
    fs.renameSync(sub, outside);
    fs.symlinkSync(outside, sub, 'junction');
    assert.equal(docs.getKnowledgeBaseSummary([root]).totalIndexedDocs, 1);
    const result = docs.searchKnowledgeBase('travellimit', { allowedFolders: [root], maxHits: 1 });
    assert.deepEqual(result.hits.map((hit) => hit.filePath), [allowed]);
    assert.equal(docs.pruneOutsideFolders([root]), 5);
    assert.equal(docs.getKnowledgeBaseSummary([outside]).totalIndexedDocs, 0);
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: memory restore links all valid facts without expiring records and rolls back graph failures', () => {
  const tmp = makeTempDir('timeheron-v111-graph-');
  const store = new SqliteMemoryStore(tmp);
  try {
    const pair = [
      { volume: 'people' as const, subject: 'Alice', factText: 'Runs BlueHarbor', refCoord: 'p1', linkedFactIds: [9876] },
      { volume: 'projects' as const, subject: 'BlueHarbor', factText: 'Led by Alice', refCoord: 'p2' },
    ];
    store.replaceAllActiveFacts([
      ...pair,
      { volume: 'people', subject: 'Former', factText: 'Alice', refCoord: 'old', validTo: '2001-01-01' },
      { volume: 'assets', subject: 'Archive', factText: 'BlueHarbor', refCoord: 'manual' },
      ...Array.from({ length: 350 }, (_, i) => ({
        volume: 'episodes' as const, subject: `note${i}`, scope: `log${i}`, factText: `item${i}`, refCoord: `e${i}`,
      })),
    ], { recapText: 'original' });
    const facts = store.listFacts({ limit: 400 });
    assert.equal(facts.length, 354);
    const alice = facts.find((f) => f.subject === 'Alice')!;
    const project = facts.find((f) => f.subject === 'BlueHarbor')!;
    assert.deepEqual(alice.linkedFactIds, [project.numericId]);
    assert.deepEqual(project.linkedFactIds, [alice.numericId]);

    const db = new DatabaseSync(path.join(tmp, 'muse.db'));
    try {
      db.exec(`CREATE TRIGGER fail_links BEFORE UPDATE OF linked_fact_ids ON facts
               BEGIN SELECT RAISE(ABORT, 'graph failure'); END;`);
    } finally {
      db.close();
    }
    assert.throws(() => store.replaceAllActiveFacts(pair, { recapText: 'changed' }), /graph failure/);
    assert.equal(store.getCheckpoint().recapText, 'original');
    assert.equal(store.listFacts({ limit: 400 }).length, 354);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: sleep consolidation never merges distinct subjects and empty/STT/edge config guards fail safely', async () => {
  const tmp = makeTempDir('timeheron-v111-safety-');
  const k = await bootMuseKernel(tmp);
  try {
    // 1. P0 Memory consolidation: Client A & Client B with identical schedule text must NOT merge!
    k.ctx.memory.upsertMemoryFact({
      volume: 'people',
      subject: '客户A',
      scope: 'shipping',
      factText: '每周四上午十点安排仓库统一发货并同步对账单',
      refCoord: 'boss#t1',
    });
    k.ctx.memory.upsertMemoryFact({
      volume: 'people',
      subject: '客户B',
      scope: 'shipping',
      factText: '每周四上午十点安排仓库统一发货并同步对账单',
      refCoord: 'boss#t2',
    });
    const cons = await k.ctx.memory.runSleepConsolidation();
    assert.equal(cons.deduped, 0);
    const peopleFacts = k.ctx.memory.listFactItems('people', false);
    assert.ok(peopleFacts.some((f) => f.subject === '客户A'));
    assert.ok(peopleFacts.some((f) => f.subject === '客户B'));

    // 2. P0 Empty config: default providers are disabled -> getRoleRouteInfo throws instead of falling back!
    assert.throws(() => k.ctx.llm.getRoleRouteInfo('boss'), /尚未启用可用的模型渠道/);

    // 3. P0 Voice STT explicit opt-in: does NOT silently hijack enabled OpenAI chat provider when sttBaseUrl is empty!
    const cfg = k.ctx.llm.getConfig();
    const firstOpenAI = cfg.providers.find((p) => p.kind === 'openai');
    assert.ok(firstOpenAI);
    k.ctx.llm.updateConfig({
      providers: cfg.providers.map((p) =>
        p.id === firstOpenAI.id ? { ...p, enabled: true, apiKey: 'sk-test-1234567890' } : p
      ),
      voice: { ttsMode: 'edge' as any, sttBaseUrl: '' },
    });
    // Legacy 'edge' ttsMode normalizes cleanly to 'browser'
    assert.equal(k.ctx.llm.getConfig().voice?.ttsMode, 'browser');
    const sttRes = await k.ctx.llm.transcribeAudio(Buffer.from('fake-audio'), 'voice.webm', 'audio/webm');
    assert.equal(sttRes.ok, false);
    assert.match(sttRes.error || '', /尚未配置语音转文字/);
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: soft-delete failure aborts without permanent rm, rename rollback removes new path, and rollback guards manual post-edits', async () => {
  const tmp = makeTempDir('timeheron-v111-rollback-');
  const k = await bootMuseKernel(tmp);
  try {
    // 1. P0 Soft-delete failure must NOT fall through to permanent fs.rmSync
    const keepFile = path.join(tmp, 'precious.txt');
    fs.writeFileSync(keepFile, 'do not permanently delete', 'utf8');
    k.ctx.llm.updateConfig({ permissionMode: 'autonomous' });
    const origSoftDelete = k.ctx.sentinel.softDeletePath.bind(k.ctx.sentinel);
    k.ctx.sentinel.softDeletePath = async () => ({ trashed: false, method: 'trash_unavailable' });
    try {
      const delMsg = await k.ctx.tools.executeTool(
        'fs_delete_permanent',
        { path: keepFile },
        { actor: 'boss', sessionId: 'boss', taskId: 'task_softdel_guard' }
      );
      assert.match(delMsg, /移入废纸篓失败/);
      assert.equal(fs.existsSync(keepFile), true);
      assert.equal(fs.readFileSync(keepFile, 'utf8'), 'do not permanently delete');
    } finally {
      k.ctx.sentinel.softDeletePath = origSoftDelete;
    }

    // 2. P1 Rename rollback deletes the new destination path AND restores the original path
    const srcFile = path.join(tmp, 'old-name.md');
    const dstFile = path.join(tmp, 'new-name.md');
    fs.writeFileSync(srcFile, 'original rename content', 'utf8');
    await k.ctx.tools.executeTool(
      'fs_move_rename',
      { from: srcFile, to: dstFile },
      { actor: 'boss', sessionId: 'boss', taskId: 'task_rename_rb' }
    );
    assert.equal(fs.existsSync(srcFile), false);
    assert.equal(fs.existsSync(dstFile), true);
    const rbRename = k.ctx.sentinel.rollbackTaskSnapshots('task_rename_rb');
    assert.equal(rbRename.ok, true);
    assert.equal(fs.existsSync(srcFile), true);
    assert.equal(fs.existsSync(dstFile), false);
    assert.equal(fs.readFileSync(srcFile, 'utf8'), 'original rename content');

    // 3. P1 Post-edit guard refuses to silently overwrite subsequent manual user edits
    const editedFile = path.join(tmp, 'guarded.md');
    fs.writeFileSync(editedFile, 'v1 before agent', 'utf8');
    await k.ctx.tools.executeTool(
      'fs_write_user',
      { path: editedFile, content: 'v2 written by agent' },
      { actor: 'boss', sessionId: 'boss', taskId: 'task_post_guard' }
    );
    // Simulate user manually editing the file after task completed
    fs.writeFileSync(editedFile, 'v3 edited manually by user', 'utf8');
    const rbGuard = k.ctx.sentinel.rollbackTaskSnapshots('task_post_guard');
    assert.equal(rbGuard.ok, false);
    assert.equal(rbGuard.restored, 0);
    assert.match(rbGuard.errors[0] || '', /已被手动修改/);
    assert.equal(fs.readFileSync(editedFile, 'utf8'), 'v3 edited manually by user');
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: large moves roll back in place and a changed mtime protects both paths', async () => {
  const tmp = makeTempDir('timeheron-move-large-');
  const k = await bootMuseKernel(tmp);
  try {
    k.ctx.llm.updateConfig({ permissionMode: 'autonomous' });
    const { tools, sentinel } = k.ctx;
    const from = path.join(tmp, 'source.bin');
    const to = path.join(tmp, 'destination.bin');
    fs.writeFileSync(from, 'original');
    fs.truncateSync(from, 26 * 1024 * 1024);
    const original = fs.statSync(from);
    const move = (taskId: string) =>
      tools.executeTool('fs_move_rename', { from, to }, { actor: 'boss', sessionId: 'boss', taskId });

    await move('large_move');
    const snaps = sentinel.listTaskSnapshots('large_move');
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].action, 'move');
    assert.equal(snaps[0].targetPath, from);
    assert.equal(snaps[0].movedToPath, to);
    assert.equal(snaps[0].backupPath, undefined);
    assert.equal(snaps[0].afterHash, undefined);
    assert.equal(typeof snaps[0].afterMtimeMs, 'number');
    assert.equal(fs.existsSync(from), false);
    assert.equal(sentinel.rollbackTaskSnapshots('large_move').ok, true);
    assert.equal(fs.existsSync(to), false);
    assert.equal(fs.statSync(from).size, original.size);
    assert.equal(fs.statSync(from).ino, original.ino);

    fs.writeFileSync(to, 'previous destination');
    await move('changed_move');
    const later = new Date(original.mtimeMs + 5000);
    fs.utimesSync(to, later, later);
    const blocked = sentinel.rollbackTaskSnapshots('changed_move');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.restored, 0);
    assert.equal(fs.existsSync(from), false);
    assert.equal(fs.statSync(to).ino, original.ino);
    assert.equal(sentinel.rollbackTaskSnapshots('changed_move', { force: true }).ok, true);
    assert.equal(fs.statSync(from).size, original.size);
    assert.equal(fs.readFileSync(to, 'utf8'), 'previous destination');
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: rollback protects a recreated file and manual edits after Pi write/edit', async () => {
  const tmp = makeTempDir('timeheron-recreated-');
  const k = await bootMuseKernel(tmp);
  try {
    k.ctx.llm.updateConfig({ permissionMode: 'autonomous' });
    const { tools, sentinel } = k.ctx;
    const file = path.join(tmp, 'recreated.txt');
    fs.writeFileSync(file, 'original');
    await tools.executeTool(
      'fs_delete_permanent',
      { path: file, permanent: true },
      { actor: 'boss', sessionId: 'boss', taskId: 'deleted' }
    );
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, 'recreated by user');
    const deleted = sentinel.rollbackTaskSnapshots('deleted');
    assert.equal(deleted.ok, false);
    assert.equal(deleted.restored, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'recreated by user');

    const taskId = 'pi_changes';
    const pi = tools.buildPiWorkerTools(taskId, 'Pi snapshot test', () => {});
    const note = path.join(tools.getTaskSandboxDir(taskId), 'note.txt');
    await pi.find((t) => t.name === 'write')!.execute('w', { path: 'note.txt', content: 'one' });
    await pi.find((t) => t.name === 'edit')!.execute('e', {
      path: 'note.txt', edits: [{ oldText: 'one', newText: 'two' }],
    });
    assert.equal(fs.readFileSync(note, 'utf8'), 'two');
    const snaps = sentinel.listTaskSnapshots(taskId);
    assert.deepEqual(snaps.map((s) => s.action), ['write', 'edit']);
    assert.ok(snaps.every((s) => s.afterHash && typeof s.afterMtimeMs === 'number'));
    fs.writeFileSync(note, 'manual edit');
    const blocked = sentinel.rollbackTaskSnapshots(taskId);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.restored, 0);
    assert.equal(fs.readFileSync(note, 'utf8'), 'manual edit');
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.1: web tasks stay local and failed remote tasks send no artifact data', async (t) => {
  const tmp = makeTempDir('timeheron-v111-push-');
  const k = await bootMuseKernel(tmp);
  try {
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      sent.push(String(init?.body));
      return Response.json({ ok: true });
    });
    const { remote } = k.ctx.llm.getConfig();
    remote.enabled = true;
    remote.telegram = { enabled: true, transport: 'webhook', botToken: 'mock', chatId: '1' };
    remote.wechat = { ...remote.wechat, enabled: true, mode: 'bridge', webhookUrl: 'https://wx.invalid' };
    remote.qq = { ...remote.qq, enabled: true, mode: 'onebot', onebotApiUrl: 'https://qq.invalid', targetId: '1' };
    remote.feishu = { ...remote.feishu, enabled: true, mode: 'webhook', webhookUrl: 'https://fs.invalid' };
    remote.openclaw = { ...remote.openclaw, enabled: true, webhookUrl: 'https://oc.invalid' };
    k.ctx.llm.updateConfig({ remote });

    const now = new Date().toISOString();
    const artifact = {
      createdAt: now, id: 'private-id', title: 'private-title', kind: 'markdown' as const, relativePath: 'private.md',
      get filePath(): string { throw new Error('Unexpected access to private artifact'); },
    };
    const task: TaskRecord = {
      id: 'task_push', title: 'Report', goal: 'Report', summary: 'Status only', artifacts: [artifact],
      source: 'web', status: 'completed', createdAt: now, updatedAt: now, currentStep: 1, maxSteps: 1,
      currentAction: '', activeContextTokens: 0, peakContextTokens: 0, compactionCount: 0,
      tokensSavedEstimate: 0, totalPromptTokens: 0, totalCompletionTokens: 0, handoverHistory: [],
    };
    assert.deepEqual(await k.ctx.bridges.pushTaskCompletion(task), {});
    assert.equal(sent.length, 0);

    await k.ctx.bridges.pushTaskCompletion({ ...task, source: 'remote', status: 'failed' });
    assert.equal(sent.length, 5);
    for (const body of sent) {
      assert.match(body, /Status only/);
      assert.doesNotMatch(body, /private-|private\.md/);
    }
    assert.deepEqual(sent.map((body) => JSON.parse(body)).find((msg) => msg.event === 'task_completed')?.artifacts, []);
  } finally {
    await k.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.2.0: Ollama streamChat explicitly sends options.num_ctx aligned with budgets to prevent silent truncation', async () => {
  const tmp = makeTempDir('timeheron-v120-ollama-');
  const receivedBodies: Array<Record<string, any>> = [];
  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/chat' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        receivedBodies.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: false }) + '\n');
        res.end(JSON.stringify({ done: true, prompt_eval_count: 120, eval_count: 12 }) + '\n');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockOllama.address() as { port: number };
  const k = await bootMuseKernel(tmp);
  try {
    const cfg = k.ctx.llm.getConfig();
    k.ctx.llm.updateConfig({
      providers: cfg.providers.map((p) =>
        p.id === 'ollama_local'
          ? { ...p, enabled: true, baseUrl: `http://127.0.0.1:${addr.port}`, models: ['qwen2.5:14b'] }
          : p
      ),
      roles: {
        ...cfg.roles,
        worker: { ...cfg.roles.worker, providerId: 'ollama_local', model: 'qwen2.5:14b', maxTokens: 16384 },
      },
      budgets: { ...cfg.budgets, workerMaxTokens: 24000, hardCeilingTokens: 64000 },
    });

    const out = await k.ctx.llm.streamChat({
      role: 'worker',
      messages: [{ role: 'user', content: 'ping ollama' }],
    });
    assert.equal(out.content, 'ok');
    assert.equal(receivedBodies.length, 1);
    assert.equal(receivedBodies[0].options?.num_ctx, 32768);

    // Clamp to hardCeilingTokens when configured to 32000
    k.ctx.llm.updateConfig({
      budgets: { ...k.ctx.llm.getConfig().budgets, workerMaxTokens: 28000, hardCeilingTokens: 32000 },
    });
    await k.ctx.llm.streamChat({
      role: 'worker',
      messages: [{ role: 'user', content: 'ping clamped' }],
    });
    assert.equal(receivedBodies[1].options?.num_ctx, 32000);
  } finally {
    await k.stop();
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.2.0: browser kernel catalog, custom path selection, domestic presets & clean file attachment context', async () => {
  const tmp = makeTempDir('timeheron-v120-ux-');
  const srv = await startTimeHeronServer({ host: '127.0.0.1', port: 0, dataDir: tmp });
  try {
    // 1. Fresh config defaults: advancedMode=false & domestic presets upfront
    const cfgRes = await fetch(`${srv.url}/api/config`).then((r) => r.json());
    assert.equal(cfgRes.config.advancedMode, false);
    const ids = (cfgRes.config.providers as Array<{ id: string }>).map((p) => p.id);
    for (const expectedId of ['deepseek_official', 'siliconflow', 'dashscope', 'zhipu', 'moonshot', 'ollama_local', 'lmstudio_local']) {
      assert.ok(ids.includes(expectedId), `missing preset ${expectedId}`);
    }

    // 2. Local runtime auto-probe endpoint
    const localProbe = await fetch(`${srv.url}/api/providers/detect-local`).then((r) => r.json());
    assert.equal(localProbe.ok, true);
    assert.ok(Array.isArray(localProbe.runtimes));
    assert.ok(localProbe.runtimes.some((rt: any) => rt.id === 'ollama'));
    assert.ok(localProbe.runtimes.some((rt: any) => rt.id === 'lmstudio'));

    // 3. Browser kernel catalog & custom executable validation
    const catalog = await fetch(`${srv.url}/api/browser/kernels`).then((r) => r.json());
    assert.equal(catalog.ok, true);
    assert.ok(catalog.recommended.some((r: any) => r.id === 'cloakbrowser'));
    assert.ok(catalog.recommended.some((r: any) => r.id === 'chrome'));

    const badKernel = await fetch(`${srv.url}/api/browser/kernel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'custom', executablePath: path.join(tmp, 'does-not-exist-browser') }),
    });
    assert.equal(badKernel.status, 400);

    const fakeBin = path.join(tmp, 'fake-cloakbrowser');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');
    const okKernel = await fetch(`${srv.url}/api/browser/kernel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'custom', presetId: 'custom', executablePath: fakeBin }),
    }).then((r) => r.json());
    assert.equal(okKernel.ok, true);
    assert.equal(okKernel.config.browser.mode, 'custom');
    assert.equal(okKernel.config.browser.executablePath, path.resolve(fakeBin));

    const autoKernel = await fetch(`${srv.url}/api/browser/kernel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    }).then((r) => r.json());
    assert.equal(autoKernel.ok, true);
    assert.equal(autoKernel.config.browser.mode, 'auto');

    // 4. Chat file attachment path-traversal guard: outside uploadsDir must be stripped -> 400 empty
    const traversalChat = await fetch(`${srv.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '',
        files: [{ name: 'passwd', filePath: '/etc/hosts' }],
      }),
    });
    assert.equal(traversalChat.status, 400);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
