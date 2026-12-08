import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { ConfigLlmService } from './plugins/config-llm.js';
import { DocEngineService } from './plugins/doc-engine.js';
import { SessionLogService } from './plugins/session-log.js';
import { AociMemoryService } from './plugins/aoci-memory.js';
import { SentinelGateService } from './plugins/sentinel-gate.js';
import { ToolboxService } from './plugins/toolbox.js';
import { SssmLoopService } from './plugins/sssm-loop.js';
import { BossOrchestratorService } from './plugins/boss-orchestrator.js';
import { ProactiveIdeasService } from './plugins/proactive-ideas.js';
import { BotBridgesService } from './plugins/bot-bridges.js';
import { ExternalAgentsService } from './plugins/acp-agents.js';
import { McpSkillsService } from './plugins/mcp-skills.js';
import { PluginCreatorService } from './plugins/plugin-creator.js';
import { SchedulerService } from './plugins/scheduler.js';
import { BrowserControllerService } from './plugins/browser-controller.js';

export interface MuseKernel {
  ctx: Context;
  dataDir: string;
  stop: () => Promise<void>;
}

/**
 * Boot the Cordis (DSH) IoC kernel and compose all 8 modular plugins.
 */
export async function bootMuseKernel(dataDir?: string): Promise<MuseKernel> {
  const resolvedDataDir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
  const ctx = new Context();

  const fibers: Array<{ dispose: () => void }> = [];
  fibers.push(await ctx.plugin(ConfigLlmService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(DocEngineService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(SessionLogService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(AociMemoryService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(SentinelGateService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(McpSkillsService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(PluginCreatorService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(BrowserControllerService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(ExternalAgentsService));
  fibers.push(await ctx.plugin(ToolboxService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(SssmLoopService));
  fibers.push(await ctx.plugin(BossOrchestratorService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(SchedulerService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(ProactiveIdeasService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(BotBridgesService, { dataDir: resolvedDataDir }));

  // Flush microtasks so dependent Cordis services finish mounting
  await new Promise((r) => setTimeout(r, 50));

  const requiredServices = ['llm', 'docs', 'sessions', 'memory', 'sentinel', 'mcpSkills', 'creator', 'browser', 'externalAgents', 'tools', 'sssm', 'orchestrator', 'scheduler', 'ideas', 'bridges'] as const;
  for (const svc of requiredServices) {
    if (!(ctx as any)[svc]) {
      throw new Error(`Cordis 服务挂载失败: ctx.${svc} 未就绪`);
    }
  }

  // Hot-load enabled local Cordis plugins from <dataDir>/plugins/*.mjs
  await ctx.creator.syncAllPlugins();

  return {
    ctx,
    dataDir: resolvedDataDir,
    stop: async () => {
      ctx.bridges?.stopAll();
      ctx.creator?.unloadAll();
      await ctx.browser?.close();
      await ctx.mcpSkills?.disconnectAll();
      ctx.orchestrator?.cancelAllTasks();
      await ctx.memory?.cancelPendingTimers();
      ctx.docs?.close();
      await ctx.tools?.closeBrowser();
      for (const f of fibers.reverse()) {
        f.dispose();
      }
    },
  };
}
