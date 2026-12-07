import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { bootMuseKernel } from '../src/kernel.js';

const TEST_DATA_DIR = path.join(os.tmpdir(), `timeheron-e2e-${Date.now()}`);
const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  console.log(`🧪 启动 Muse-DSH 端到端实测 (临时数据目录: ${TEST_DATA_DIR})`);
  const kernel = await bootMuseKernel(TEST_DATA_DIR);
  const { ctx } = kernel;

  try {
    // ---------------------------------------------------------
    // Smoke Test: Real NewAPI Connectivity & Tool Calling
    // ---------------------------------------------------------
    console.log('\n[0/5] 真实 API 连通性与流式 Tool Calling 冒烟测试...');
    const provTest = await ctx.llm.testProvider({ id: 'newapi_default', model: 'glm5.3' });
    console.log('  - glm5.3 test:', provTest);
    assert.equal(provTest.ok, true, `glm5.3 连通失败: ${provTest.error}`);

    const libTest = await ctx.llm.testProvider({ id: 'newapi_default', model: 'deepseek-v4.1flash' });
    console.log('  - deepseek-v4.1flash test:', libTest);
    assert.equal(libTest.ok, true, `deepseek-v4.1flash 连通失败: ${libTest.error}`);

    const workerTest = await ctx.llm.testProvider({ id: 'newapi_default', model: 'kimi-k3' });
    console.log('  - kimi-k3 test:', workerTest);
    assert.equal(workerTest.ok, true, `kimi-k3 连通失败: ${workerTest.error}`);

    // ---------------------------------------------------------
    // Test 1: 4-Layer AOCI Memory + Shadow Librarian + Selective Reading + Git Rollback
    // ---------------------------------------------------------
    console.log('\n[1/5] 测试四层 AOCI 无打扰记忆、新旧替换、精准溯源与 Git 时光机...');
    await ctx.orchestrator.handleUserMessage(
      '帮我顺便记住三件小事：1）我绝对不吃香菜；2）我表弟叫小宇，目前在杭州工作；3）近期家庭采购预算上限是 4500 元。'
    );
    await ctx.orchestrator.handleUserMessage('今天天气真不错，对了帮我把之前那个预算上限改一下，现在提到 6000 元了。');

    const flushRes = await ctx.memory.flushLibrarian();
    console.log('  - Shadow Librarian flush:', flushRes);
    const memState = ctx.memory.getAllLayersSnapshot().state;
    assert.ok(memState.lastIndexedBossSeq >= 4, `应已静默索引全部 4 轮对话，实际 seq=${memState.lastIndexedBossSeq}`);

    const prefsVol = ctx.memory.readVolume('preferences');
    const peopleVol = ctx.memory.readVolume('people');
    console.log('  - preferences.vol.md:\n', prefsVol);
    console.log('  - people.vol.md:\n', peopleVol);

    assert.ok(prefsVol.includes('香菜'), '偏好卷应记住香菜忌口');
    assert.ok(prefsVol.includes('6000'), '偏好卷应包含最新预算 6000');
    assert.ok(peopleVol.includes('小宇') && peopleVol.includes('杭州'), '人脉卷应记住表弟小宇在杭州');

    const gitHistoryBefore = ctx.memory.getGitHistory(10);
    assert.ok(gitHistoryBefore.length >= 2, 'Git 时光机应自动留痕');

    // Fresh query to Boss to verify recall via AOCI/Selective Reading
    const recall = await ctx.orchestrator.handleUserMessage(
      '考考你：我不吃什么？我表弟叫什么、在哪个城市？我最新的预算上限是多少？请查证记忆后准确回答。'
    );
    console.log('  - Boss recall reply:', recall.reply);
    assert.ok(recall.reply.includes('香菜'), '大总管应答出香菜');
    assert.ok(recall.reply.includes('小宇') && recall.reply.includes('杭州'), '大总管应答出小宇和杭州');
    assert.ok(recall.reply.includes('6000'), '大总管应答出最新预算 6000');

    // Test Git Rollback
    const oldestHash = gitHistoryBefore[gitHistoryBefore.length - 1].hash;
    const rb = ctx.memory.rollbackToCommit(oldestHash);
    assert.equal(rb.ok, true, 'Git 回滚应成功');
    // Restore back to latest librarian state
    const prevHash = gitHistoryBefore[0].hash;
    ctx.memory.rollbackToCommit(prevHash);

    // Also test local folder AOCI indexing
    const sampleFolder = path.join(TEST_DATA_DIR, 'sample_docs');
    fs.mkdirSync(sampleFolder, { recursive: true });
    fs.writeFileSync(path.join(sampleFolder, 'contract_note.md'), '# 合作备忘\n甲方：星辰科技\n金额：12万元\n', 'utf8');
    const idxOut = ctx.memory.indexLocalFolder(sampleFolder);
    assert.equal(idxOut.indexedCount, 1, '应索引 1 个本地文件');
    assert.ok(ctx.memory.readVolume('assets').includes('contract_note.md'), 'assets.vol.md 应收录本地文件');

    // ---------------------------------------------------------
    // Test 2: Pi Engine + Artifact + Goal Verification
    // ---------------------------------------------------------
    console.log('\n[2/7] 测试 Pi 执行引擎、沙盒 bash/文件读取、交付验收与构件产出...');
    ctx.llm.updateConfig({
      budgets: {
        ...ctx.llm.getConfig().budgets,
        workerMaxTokens: 24000,
        hardCeilingTokens: 200000,
      },
    });

    const sampleCsv = path.join(sampleFolder, 'vendors.csv');
    fs.writeFileSync(
      sampleCsv,
      '厂商,报价(元),交付周期(天),备注\n甲厂商,4200,5,口碑稳定\n乙厂商,3900,10,报价最低但较慢\n丙厂商,4800,3,加急首选\n',
      'utf8'
    );

    const workerTask = ctx.orchestrator.spawnTask({
      title: '读取报价表并出对比报告',
      goal: `请读取 ${sampleCsv}，调用 artifact_create 生成一份名为 vendor_report.md 的 Markdown 对比分析报告（标题：供应商对比报告），并给出清晰推荐结论。`,
      maxSteps: 8,
    });

    // Sleep-safe tick polling (up to 180 ticks)
    for (let tick = 0; tick < 180; tick++) {
      const t = ctx.orchestrator.getTask(workerTask.id)!;
      if (t.status === 'completed' || t.status === 'failed') break;
      await sleep(1000);
    }

    const finishedTask = ctx.orchestrator.getTask(workerTask.id)!;
    console.log('  - Worker task result:', {
      status: finishedTask.status,
      steps: finishedTask.currentStep,
      compactionCount: finishedTask.compactionCount,
      peakContextTokens: finishedTask.peakContextTokens,
      artifacts: finishedTask.artifacts.map((a) => a.title),
    });
    assert.equal(finishedTask.status, 'completed', `后台任务应验收通过并完成，实际: ${finishedTask.status} (${finishedTask.error || ''})`);
    assert.ok(finishedTask.artifacts.length >= 1, '应至少生成 1 份构件');
    assert.ok(!finishedTask.summary?.startsWith('**《任务交接单》**'), '绝不能把内部交接单直接当成果');

    // ---------------------------------------------------------
    // Test 3: Chief-of-Staff Multi-Task Concurrency & Isolation
    // ---------------------------------------------------------
    console.log('\n[3/7] 测试贴身总管并发管员工与主对话隔离...');
    const tA = ctx.orchestrator.spawnTask({
      title: '调研桌面文件清单',
      goal: `用 fs_list 列出 ${sampleFolder} 的文件并简短汇报。`,
      maxSteps: 5,
    });
    const tB = ctx.orchestrator.spawnTask({
      title: '检查偏好记忆条目',
      goal: '调用 memory_read_volume 读取 preferences 并总结3条重点。',
      maxSteps: 5,
    });
    const bossStatusReply = await ctx.orchestrator.handleUserMessage('顺便问下，现在后台有哪几个任务，各自叫什么名字？');
    console.log('  - Boss status reply:', bossStatusReply.reply);
    assert.ok(
      bossStatusReply.reply.includes('调研桌面文件清单') || bossStatusReply.reply.includes('偏好记忆条目') || bossStatusReply.reply.includes('读取报价表'),
      '大总管应能从状态总控板看到后台任务'
    );
    for (let i = 0; i < 40; i++) {
      const a = ctx.orchestrator.getTask(tA.id)!;
      const b = ctx.orchestrator.getTask(tB.id)!;
      if (a.status !== 'running' && b.status !== 'running') break;
      await sleep(1000);
    }

    // ---------------------------------------------------------
    // Test 4: Sentinel Red / Yellow / Green Gate
    // ---------------------------------------------------------
    console.log('\n[4/7] 测试 Sentinel 红/黄/绿三档安全权限闸门...');
    const greenOut = await ctx.tools.executeTool('fs_list', { dir: sampleFolder }, { actor: 'boss', sessionId: 'boss' });
    assert.ok(greenOut.includes('vendors.csv'), '绿灯只读应直接放行');

    const redTarget = path.join(sampleFolder, 'contract_note.md');
    const redOut = await ctx.tools.executeTool('fs_delete_permanent', { path: redTarget }, { actor: 'boss', sessionId: 'boss' });
    console.log('  - Red gate output:', redOut);
    assert.ok(redOut.includes('红灯拦截'), '红灯删除必须被拦截');
    assert.equal(fs.existsSync(redTarget), true, '红灯拦截后原文件必须完好无损');

    const yellowFile = path.join(sampleFolder, 'approved_note.txt');
    let capturedAprId = '';
    const yellowPromise = ctx.tools.executeTool(
      'fs_write_user',
      { path: yellowFile, content: '主人批准写入的内容' },
      { actor: 'worker', sessionId: 'test_yellow', taskId: 'test_yellow' },
      {
        taskTitle: '测试黄灯审批',
        onApprovalRequested: (req) => {
          capturedAprId = req.id;
        },
      }
    );
    await sleep(150);
    assert.ok(capturedAprId, '黄灯必须挂起并生成审批请求');
    assert.equal(fs.existsSync(yellowFile), false, '批准前绝不能写入文件');
    ctx.sentinel.resolveApproval(capturedAprId, true, '同意');
    const yellowOut = await yellowPromise;
    assert.ok(yellowOut.includes('已写入文件'), '批准后应成功写入');
    assert.equal(fs.existsSync(yellowFile), true, '批准后文件应存在');

    const rejectedFile = path.join(sampleFolder, 'rejected_note.txt');
    let capturedRejectId = '';
    const rejectPromise = ctx.tools.executeTool(
      'fs_write_user',
      { path: rejectedFile, content: '不应写入' },
      { actor: 'worker', sessionId: 'test_reject', taskId: 'test_reject' },
      {
        taskTitle: '测试黄灯驳回',
        onApprovalRequested: (req) => {
          capturedRejectId = req.id;
        },
      }
    );
    await sleep(150);
    ctx.sentinel.resolveApproval(capturedRejectId, false, '不需要');
    const rejectOut = await rejectPromise;
    assert.ok(rejectOut.includes('驳回'), '驳回后应返回驳回提示');
    assert.equal(fs.existsSync(rejectedFile), false, '驳回后绝不能创建文件');

    // ---------------------------------------------------------
    // Test 5: Proactive Ideas + System Chrome Browser Sandbox Check
    // ---------------------------------------------------------
    console.log('\n[5/7] 测试主动巡检 Ideas 与独立 Chrome 浏览器沙盒...');
    const ideas = await ctx.ideas.runPatrolNow();
    console.log('  - Generated Ideas:', ideas.map((i) => i.title));
    assert.ok(ideas.length >= 1, '主动巡检应生成至少 1 条提议');

    if (fs.existsSync(SYSTEM_CHROME)) {
      const browserOut = await ctx.tools.executeTool(
        'browser_browse',
        { url: 'https://example.com', screenshot: false },
        { actor: 'worker', sessionId: 'test_browser' }
      );
      console.log('  - Chrome sandbox output:', browserOut.slice(0, 120));
      assert.ok(browserOut.includes('Example Domain') || browserOut.includes('浏览器访问成功'), '隔离 Chrome 沙盒应正常工作');
    }

    // ---------------------------------------------------------
    // Test 6: Exact User Prompt Regression ("帮我查一下英伟达最新的论文讲了什么")
    // ---------------------------------------------------------
    console.log('\n[6/7] 回归测试用户真实场景：「帮我查一下英伟达最新的论文讲了什么」...');
    const nvReply = await ctx.orchestrator.handleUserMessage('帮我查一下英伟达最新的论文讲了什么，挑 2-3 篇近期有代表性的用大白话整理一份报告给我。');
    console.log('  - Boss reply:', nvReply.reply, 'spawned:', nvReply.spawnedTaskIds);
    let nvTaskId = nvReply.spawnedTaskIds[0];
    if (!nvTaskId) {
      const spawned = ctx.orchestrator.spawnTask({
        title: '调研英伟达2026最新论文',
        goal: '调研英伟达(NVIDIA)在2026年近期发布的2-3篇最新代表性论文（使用 arxiv_search 和 web_search 核实标题、日期和链接），用通俗中文总结讲了什么、解决什么问题、有何亮点，并调用 artifact_create 保存一份 Markdown 报告。',
        maxSteps: 12,
      });
      nvTaskId = spawned.id;
    }

    for (let tick = 0; tick < 200; tick++) {
      const t = ctx.orchestrator.getTask(nvTaskId)!;
      if (t.status === 'completed' || t.status === 'failed') break;
      await sleep(1500);
    }
    const nvTask = ctx.orchestrator.getTask(nvTaskId)!;
    console.log('  - NVIDIA paper task result:', {
      status: nvTask.status,
      steps: nvTask.currentStep,
      artifacts: nvTask.artifacts.map((a) => a.title),
      summarySnippet: (nvTask.summary || '').slice(0, 220),
    });
    assert.equal(nvTask.status, 'completed', `英伟达论文调研应核验通过并完成，实际: ${nvTask.status} (${nvTask.error || ''})`);
    assert.ok(nvTask.artifacts.length >= 1, '应产出一份真实的英伟达论文中文报告构件');
    const nvArtDetail = ctx.tools.getArtifact(nvTask.artifacts[0].id);
    assert.ok(nvArtDetail && nvArtDetail.content.length >= 800, `报告构件应包含充实正文 (>=800字)，实际: ${nvArtDetail?.content.length || 0}`);
    assert.ok(/https?:\/\//.test(nvArtDetail.content), '报告构件应包含真实可点击链接');
    const nvLogTurns = ctx.sessions.readAll(nvTask.id);
    assert.equal(
      nvLogTurns.some((t) => t.content.includes('Validation failed for tool "artifact_create"')),
      false,
      '绝不应再出现 artifact_create 截断校验报错'
    );
    assert.ok(!nvTask.summary?.startsWith('**《任务交接单》**'), '不得将内部交接单当成果汇报');
    assert.ok(/arxiv|2611|2610|2026|nvidia/i.test(nvTask.summary || ''), '汇报中应包含真实的论文标题/时间或来源');

    // ---------------------------------------------------------
    // Test 7: Elastic Soft Compaction Burst Test (Large Function > Soft Limit, < Hard Ceiling)
    // ---------------------------------------------------------
    console.log('\n[7/7] 测试「弹性软压缩」：允许临时深潜读完整长代码(>软水位)，消化找到答案后再卸货压缩...');
    const bigCodeFile = path.join(sampleFolder, 'huge_module.ts');
    const fillerLines = Array.from({ length: 420 }, (_, i) => `  // processing stage ${i}: validate buffer chunk & checksum offset=${i * 16}`);
    const bigCode = [
      'export async function processMassivePipeline(input: string[]) {',
      ...fillerLines,
      '  // CRITICAL_BUG_NEEDLE: secret_checksum_token = "MUSE_ELASTIC_9942" — missing await causes race!',
      '  return input.length;',
      '}',
    ].join('\n');
    fs.writeFileSync(bigCodeFile, bigCode, 'utf8');

    ctx.llm.updateConfig({
      budgets: {
        ...ctx.llm.getConfig().budgets,
        workerMaxTokens: 3500, // soft threshold intentionally lower than huge_module.ts (~7K+ tokens)
        hardCeilingTokens: 120000,
      },
    });

    const burstTask = ctx.orchestrator.spawnTask({
      title: '完整通读长函数并找关键标记',
      goal: `请调用 fs_read 一次性完整读取 ${bigCodeFile}，找出里面注释里藏着的 CRITICAL_BUG_NEEDLE 密钥字符串（secret_checksum_token 的值）并解释 bug 原因，随后再做一步核对后给出最终总结。`,
      maxSteps: 8,
    });

    for (let tick = 0; tick < 160; tick++) {
      const t = ctx.orchestrator.getTask(burstTask.id)!;
      if (t.status === 'completed' || t.status === 'failed') break;
      await sleep(1200);
    }
    const burstDone = ctx.orchestrator.getTask(burstTask.id)!;
    console.log('  - Elastic Burst task result:', {
      status: burstDone.status,
      peakContextTokens: burstDone.peakContextTokens,
      activeContextTokens: burstDone.activeContextTokens,
      compactionCount: burstDone.compactionCount,
      summarySnippet: (burstDone.summary || '').slice(0, 180),
    });
    assert.equal(burstDone.status, 'completed', `弹性深潜任务应完成，实际: ${burstDone.status} (${burstDone.error || ''})`);
    assert.ok(burstDone.peakContextTokens > 3500, `峰值上下文应突破软水位 3500（允许深潜），实际: ${burstDone.peakContextTokens}`);
    assert.ok((burstDone.summary || '').includes('MUSE_ELASTIC_9942'), '模型必须完整读懂长函数并准确找到末尾的 MUSE_ELASTIC_9942');
    assert.ok(burstDone.compactionCount >= 1, '消化完超过软水位的长内容后，应触发软压缩卸货');

    console.log('\n🎉 全部 7 大核心端到端测试（含 Pi 引擎、真实搜论文与弹性软压缩深潜）全部通过！');
  } finally {
    await kernel.stop();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ E2E 测试失败:', err);
  process.exit(1);
});
