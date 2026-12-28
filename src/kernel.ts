import path from 'node:path';
import { Context, type Fiber } from '@deepseek-ai/cordis';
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
import { McpServerHostService } from './plugins/mcp-server-host.js';
import { WatchersService } from './plugins/watchers.js';

export interface MuseKernel {
  ctx: Context;
  dataDir: string;
  stop: () => Promise<void>;
}

const FIBER_STATE_FAILED = 3; // Cordis FiberState.FAILED

/**
 * Deterministically wait until all registered Cordis plugin fibers settle
 * and all required services are active on `ctx`, without arbitrary sleeps.
 */
async function waitForServicesReady(
  ctx: Context,
  requiredServices: readonly string[],
  fibers: Fiber[],
  timeoutMs = 10_000
): Promise<void> {
  await Promise.all(fibers.map((f) => f.await()));

  const getMissing = () => requiredServices.filter((svc) => !ctx.get(svc));
  if (getMissing().length === 0) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let disposeServiceListener: (() => boolean) | undefined;
    let disposeStatusListener: (() => boolean) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      disposeServiceListener?.();
      disposeStatusListener?.();
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const check = () => {
      if (settled) return;
      const failedFiber = fibers.find((f) => f.state === FIBER_STATE_FAILED);
      if (failedFiber) {
        failedFiber.await().then(
          () => fail(new Error(`Cordis 插件启动失败: ${failedFiber.name}`)),
          (err) => fail(err)
        );
        return;
      }
      if (getMissing().length === 0) {
        settled = true;
        cleanup();
        resolve();
      }
    };

    disposeServiceListener = ctx.on('internal/service', check);
    disposeStatusListener = ctx.on('internal/status', check);

    timer = setTimeout(() => {
      const missing = getMissing();
      fail(new Error(`Cordis 服务挂载超时: ${missing.map((s) => `ctx.${s}`).join(', ')} 未就绪`));
    }, timeoutMs);
    timer.unref?.();

    queueMicrotask(check);
  });
}

/**
 * Boot the Cordis (DSH) IoC kernel and compose all modular plugins.
 */
export async function bootMuseKernel(dataDir?: string): Promise<MuseKernel> {
  const resolvedDataDir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
  const ctx = new Context();

  const fibers: Fiber[] = [];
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
  const defaultPort =
    Number(process.env.PORT) ||
    Number(process.env.TIMEHERON_PORT) ||
    Number(process.env.MUSE_PORT) ||
    3800;

  fibers.push(await ctx.plugin(BotBridgesService, { dataDir: resolvedDataDir }));
  fibers.push(await ctx.plugin(McpServerHostService, { defaultPort }));
  fibers.push(await ctx.plugin(WatchersService, { dataDir: resolvedDataDir }));

  const requiredServices = [
    'llm',
    'docs',
    'sessions',
    'memory',
    'sentinel',
    'mcpSkills',
    'creator',
    'browser',
    'externalAgents',
    'tools',
    'sssm',
    'orchestrator',
    'scheduler',
    'ideas',
    'bridges',
    'mcpServerHost',
    'watchers',
  ] as const;
  await waitForServicesReady(ctx, requiredServices, fibers);

  for (const svc of requiredServices) {
    if (!(ctx as any)[svc]) {
      throw new Error(`Cordis 服务挂载失败: ctx.${svc} 未就绪`);
    }
  }

  // Hot-load enabled local Cordis plugins from <dataDir>/plugins/*.mjs
  await ctx.creator.syncAllPlugins();

  // Activate incremental watchers for authorized knowledge folders
  try {
    ctx.docs?.syncAuthorizedFolderWatchers?.();
  } catch (err) {
    console.warn('[MuseKernel] 激活托管知识文件夹监听告警:', err instanceof Error ? err.message : err);
  }

  return {
    ctx,
    dataDir: resolvedDataDir,
    stop: async () => {
      ctx.watchers?.stopAll();
      ctx.bridges?.stopAll();
      ctx.sentinel?.cancelAllPending?.('服务关闭');
      ctx.creator?.unloadAll();
      await ctx.browser?.close();
      await ctx.mcpSkills?.disconnectAll();
      ctx.orchestrator?.cancelAllTasks();
      await ctx.memory?.cancelPendingTimers();
      ctx.docs?.close();
      await ctx.tools?.closeBrowser();
      for (const f of [...fibers].reverse()) {
        await f.dispose();
      }
    },
  };
}
