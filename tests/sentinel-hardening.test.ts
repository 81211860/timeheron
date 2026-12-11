import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import {
  SentinelGateService,
  isPathInsideDir,
  resolvePhysicalPath,
} from '../src/plugins/sentinel-gate.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('isPathInsideDir defeats prefix bypass and symlink escapes (even for non-existent files)', () => {
  const root = makeTempDir('timeheron-sec-');
  const workDir = path.join(root, 'work');
  const evilSibling = path.join(root, 'work-evil');
  const outsideDir = path.join(root, 'outside-secret');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(evilSibling, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Symlink inside workDir pointing to outsideDir
  const symlinkInside = path.join(workDir, 'escape-link');
  fs.symlinkSync(outsideDir, symlinkInside);

  // Genuine nested file (not yet created) -> ALLOWED inside
  assert.equal(isPathInsideDir(workDir, path.join(workDir, 'sub', 'draft.md')), true);
  assert.equal(isPathInsideDir(workDir, 'relative/new-file.ts'), true);

  // Prefix bypass: /.../work-evil/file.txt must NOT match /.../work
  assert.equal(isPathInsideDir(workDir, path.join(evilSibling, 'pwn.txt')), false);

  // Symlink escape for non-existent target behind symlink -> BLOCKED
  assert.equal(isPathInsideDir(workDir, path.join(symlinkInside, 'new-key.pem')), false);
  assert.equal(isPathInsideDir(workDir, 'escape-link/nested/file.txt'), false);

  // resolvePhysicalPath resolves symlink ancestor accurately
  assert.equal(
    resolvePhysicalPath(path.join(symlinkInside, 'future.txt')),
    path.join(fs.realpathSync(outsideDir), 'future.txt')
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test('SentinelGateService blocks symlinked $HOME deletion even in autonomous mode and downgrades symlink writes to yellow', async () => {
  const root = makeTempDir('timeheron-sentinel-');
  const dataDir = path.join(root, 'data');
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const linkToOutside = path.join(workDir, 'out-link');
  fs.symlinkSync(outsideDir, linkToOutside);
  const linkToHome = path.join(workDir, 'home-link');
  fs.symlinkSync(os.homedir(), linkToHome);

  const ctx = new Context();
  // Minimal mock llm service returning autonomous mode
  let permissionMode: 'strict' | 'balanced' | 'autonomous' = 'balanced';
  (ctx as unknown as { llm: { getConfig: () => { permissionMode: typeof permissionMode } } }).llm = {
    getConfig: () => ({ permissionMode }),
  };

  const sentinel = new SentinelGateService(ctx, { dataDir });

  // 1. Inside workDir -> green; prefix sibling or symlink escape -> yellow
  assert.equal(sentinel.getTier('write', { path: 'ok/file.ts' }, workDir), 'green');
  assert.equal(sentinel.getTier('write', { path: path.join(root, 'work-sibling', 'x.ts') }, workDir), 'yellow');
  assert.equal(sentinel.getTier('write', { path: path.join(linkToOutside, 'evil.ts') }, workDir), 'yellow');

  // 2. Autonomous mode still unconditionally blocks deleting a symlink pointing to $HOME!
  permissionMode = 'autonomous';
  const resHomeSymlink = await sentinel.guard('fs_delete_permanent', { path: linkToHome }, { sandboxDir: workDir });
  assert.equal(resHomeSymlink.allowed, false);
  assert.match(resHomeSymlink.reason || '', /灾难级防误毁拦截/);

  // 3. Autonomous mode still blocks deleting a parent directory of $HOME (e.g. /Users on macOS)
  const parentOfHome = path.dirname(os.homedir());
  if (parentOfHome !== os.homedir()) {
    const resHomeParent = await sentinel.guard('fs_delete_permanent', { path: parentOfHome }, { sandboxDir: workDir });
    assert.equal(resHomeParent.allowed, false);
  }

  // 4. Audit log written with 0600 permissions & records blocked_red
  const audits = sentinel.listAudit(10);
  assert.ok(audits.some((a) => a.decision === 'blocked_red'));
  if (process.platform !== 'win32') {
    const mode = fs.statSync(path.join(dataDir, 'sentinel_audit.jsonl')).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // 5. Atomic approvals.json save + restart recovery marks stale pending approvals rejected
  const staleApproval = [
    {
      id: 'apr_stale_1',
      taskId: 'task_1',
      toolName: 'fs_write_user',
      tier: 'yellow',
      actionSummary: '写入外部文件',
      args: { path: '/tmp/foo.txt' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    },
  ];
  fs.writeFileSync(path.join(dataDir, 'approvals.json'), JSON.stringify(staleApproval), 'utf8');
  const ctx2 = new Context();
  const reloaded = new SentinelGateService(ctx2, { dataDir });
  const list = reloaded.listApprovals();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'rejected');
  if (process.platform !== 'win32') {
    const aprMode = fs.statSync(path.join(dataDir, 'approvals.json')).mode & 0o777;
    assert.equal(aprMode, 0o600);
  }

  fs.rmSync(root, { recursive: true, force: true });
});
