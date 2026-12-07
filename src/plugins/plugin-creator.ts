import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import type { LocalPluginInfo, ToolDefinition } from '../types.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    creator: PluginCreatorService;
  }
}

export interface PluginCreatorConfig {
  dataDir: string;
}

export interface DynamicPluginTool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: Context) => Promise<string> | string;
}

export interface LocalPluginModule {
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  tools?: DynamicPluginTool[];
  apply?: (ctx: Context) => void;
}

interface MountedPlugin {
  info: LocalPluginInfo;
  fork: { dispose: () => void };
}

interface RegisteredDynamicTool {
  pluginId: string;
  pluginName: string;
  fullName: string;
  rawName: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: Context) => Promise<string> | string;
}

interface PluginStateFile {
  disabledIds: string[];
}

function sanitizeId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

/**
 * DSH-inspired Cordis Hot-Plug Plugin Manager + Lightweight Creator Mode.
 * - Mounts local ES module plugins from `<dataDir>/plugins/*.mjs` into isolated Cordis child fibers.
 * - Disabling, hot-reloading, or uninstalling calls `fork.dispose()`, reversibly tearing down all
 *   `ctx.effect()` timers, event listeners, and dynamic tools with zero residue.
 * - Creator Mode enables the assistant to author new `SKILL.md` skills and hot-plug `.mjs` tools
 *   directly from natural conversation.
 */
export class PluginCreatorService extends Service {
  static inject = ['llm', 'mcpSkills', 'sentinel'];

  private pluginsDir: string;
  private skillsDir: string;
  private stateFile: string;
  private disabledIds = new Set<string>();
  private mounted = new Map<string, MountedPlugin>();
  private metaCache = new Map<string, LocalPluginInfo>();
  private dynamicTools = new Map<string, RegisteredDynamicTool>();
  private listeners = new Set<(plugins: LocalPluginInfo[]) => void>();

  constructor(ctx: Context, public pluginConfig: PluginCreatorConfig) {
    super(ctx, 'creator');
    this.pluginsDir = path.join(pluginConfig.dataDir, 'plugins');
    this.skillsDir = path.join(pluginConfig.dataDir, 'skills');
    this.stateFile = path.join(pluginConfig.dataDir, 'plugins-state.json');
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    fs.mkdirSync(this.skillsDir, { recursive: true });
    this.loadState();

    ctx.effect(() => () => {
      this.unloadAll();
    });
  }

  subscribe(fn: (plugins: LocalPluginInfo[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emitUpdate(): void {
    const list = this.listPlugins();
    for (const fn of this.listeners) {
      try {
        fn(list);
      } catch {
        // ignore listener errors
      }
    }
  }

  private loadState(): void {
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as PluginStateFile;
        this.disabledIds = new Set(Array.isArray(parsed.disabledIds) ? parsed.disabledIds : []);
      }
    } catch {
      this.disabledIds = new Set();
    }
  }

  private saveState(): void {
    try {
      const payload: PluginStateFile = { disabledIds: Array.from(this.disabledIds) };
      fs.writeFileSync(this.stateFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  async syncAllPlugins(): Promise<LocalPluginInfo[]> {
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const files = fs
      .readdirSync(this.pluginsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(mjs|js)$/.test(e.name))
      .map((e) => e.name)
      .sort();

    const presentIds = new Set<string>();
    for (const fileName of files) {
      const id = sanitizeId(fileName.replace(/\.(mjs|js)$/, ''));
      if (!id) continue;
      presentIds.add(id);
      const filePath = path.join(this.pluginsDir, fileName);
      const enabled = !this.disabledIds.has(id);
      if (enabled) {
        if (!this.mounted.has(id)) {
          await this.mountPluginFile(id, filePath);
        }
      } else {
        this.unmountPlugin(id);
        this.ensureInactiveMeta(id, filePath, false);
      }
    }

    // Unmount removed files
    for (const id of Array.from(this.mounted.keys())) {
      if (!presentIds.has(id)) {
        this.unmountPlugin(id);
        this.metaCache.delete(id);
      }
    }
    for (const id of Array.from(this.metaCache.keys())) {
      if (!presentIds.has(id)) {
        this.metaCache.delete(id);
      }
    }

    this.emitUpdate();
    return this.listPlugins();
  }

  private ensureInactiveMeta(id: string, filePath: string, enabled: boolean, lastError?: string): void {
    const prev = this.metaCache.get(id);
    const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
    this.metaCache.set(id, {
      id,
      name: prev?.name || id,
      description: prev?.description || '本地 Cordis 插件（未启用）',
      version: prev?.version || '1.0.0',
      filePath,
      enabled,
      loaded: false,
      toolNames: [],
      lastError,
      updatedAt: stat ? stat.mtime.toISOString() : new Date().toISOString(),
    });
  }

  private unmountPlugin(id: string): void {
    const existing = this.mounted.get(id);
    if (existing) {
      try {
        existing.fork.dispose();
      } catch {
        // ignore dispose errors
      }
      this.mounted.delete(id);
    }
    for (const [k, t] of Array.from(this.dynamicTools.entries())) {
      if (t.pluginId === id) {
        this.dynamicTools.delete(k);
      }
    }
  }

  unloadAll(): void {
    for (const id of Array.from(this.mounted.keys())) {
      this.unmountPlugin(id);
    }
  }

  private async mountPluginFile(id: string, filePath: string): Promise<LocalPluginInfo> {
    this.unmountPlugin(id);
    const stat = fs.statSync(filePath);
    try {
      const importUrl = `${pathToFileURL(filePath).href}?v=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const mod = (await import(importUrl)) as { default?: LocalPluginModule } & LocalPluginModule;
      const def: LocalPluginModule = (mod.default && typeof mod.default === 'object' ? mod.default : mod) as LocalPluginModule;

      const pluginName = String(def.name || id).trim();
      const description = String(def.description || '本地自定义 Cordis 插件').trim();
      const version = String(def.version || '1.0.0').trim();
      const declaredTools = Array.isArray(def.tools) ? def.tools : [];
      const registeredNames: string[] = [];

      const fork = await this.ctx.plugin((subCtx: Context) => {
        for (const t of declaredTools) {
          if (!t || typeof t.name !== 'string' || typeof t.execute !== 'function') continue;
          const safeTool = sanitizeId(t.name);
          if (!safeTool) continue;
          const fullName = `plugin__${id}__${safeTool}`;
          registeredNames.push(fullName);
          this.dynamicTools.set(fullName, {
            pluginId: id,
            pluginName,
            fullName,
            rawName: t.name,
            description: String(t.description || `插件 ${pluginName} 工具`).trim(),
            parameters:
              t.parameters && typeof t.parameters === 'object'
                ? t.parameters
                : { type: 'object', properties: {} },
            execute: t.execute,
          });
        }

        subCtx.effect(() => () => {
          for (const fn of registeredNames) {
            this.dynamicTools.delete(fn);
          }
        });

        if (typeof def.apply === 'function') {
          def.apply(subCtx);
        }
      });

      const info: LocalPluginInfo = {
        id,
        name: pluginName,
        description,
        version,
        filePath,
        enabled: true,
        loaded: true,
        toolNames: registeredNames,
        updatedAt: stat.mtime.toISOString(),
      };
      this.mounted.set(id, { info, fork });
      this.metaCache.set(id, info);
      return info;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.ensureInactiveMeta(id, filePath, true, errMsg);
      return this.metaCache.get(id)!;
    }
  }

  listPlugins(): LocalPluginInfo[] {
    return Array.from(this.metaCache.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  getPluginSource(id: string): { ok: boolean; code?: string; filePath?: string; error?: string } {
    const safeId = sanitizeId(id);
    const info = this.metaCache.get(safeId);
    if (!info || !fs.existsSync(info.filePath)) {
      return { ok: false, error: `未找到插件：${id}` };
    }
    return { ok: true, code: fs.readFileSync(info.filePath, 'utf8'), filePath: info.filePath };
  }

  async setPluginEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; plugin?: LocalPluginInfo; error?: string }> {
    const safeId = sanitizeId(id);
    const info = this.metaCache.get(safeId);
    if (!info || !fs.existsSync(info.filePath)) {
      return { ok: false, error: `未找到插件：${id}` };
    }
    if (enabled) {
      this.disabledIds.delete(safeId);
      this.saveState();
      const loaded = await this.mountPluginFile(safeId, info.filePath);
      this.emitUpdate();
      return { ok: loaded.loaded, plugin: loaded, error: loaded.lastError };
    } else {
      this.disabledIds.add(safeId);
      this.saveState();
      this.unmountPlugin(safeId);
      this.ensureInactiveMeta(safeId, info.filePath, false);
      this.emitUpdate();
      return { ok: true, plugin: this.metaCache.get(safeId) };
    }
  }

  async reloadPlugin(id: string): Promise<{ ok: boolean; plugin?: LocalPluginInfo; error?: string }> {
    const safeId = sanitizeId(id);
    const existing = this.metaCache.get(safeId);
    const candidatePath = existing?.filePath || path.join(this.pluginsDir, `${safeId}.mjs`);
    if (!fs.existsSync(candidatePath)) {
      return { ok: false, error: `插件文件不存在：${candidatePath}` };
    }
    this.disabledIds.delete(safeId);
    this.saveState();
    const loaded = await this.mountPluginFile(safeId, candidatePath);
    this.emitUpdate();
    return { ok: loaded.loaded, plugin: loaded, error: loaded.lastError };
  }

  removePlugin(id: string): { ok: boolean; error?: string } {
    const safeId = sanitizeId(id);
    const info = this.metaCache.get(safeId);
    const targetPath = info?.filePath || path.join(this.pluginsDir, `${safeId}.mjs`);
    this.unmountPlugin(safeId);
    this.disabledIds.delete(safeId);
    this.saveState();
    this.metaCache.delete(safeId);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    this.emitUpdate();
    return { ok: true };
  }

  // ============================================================================
  // Creator Mode: Author SKILL.md & Hot-Plug .mjs Plugins from Chat
  // ============================================================================

  createOrUpdateSkill(opts: {
    name: string;
    description: string;
    instructions: string;
  }): { ok: boolean; name?: string; filePath?: string; error?: string } {
    const safeName = sanitizeId(opts.name).replace(/_/g, '-');
    if (!safeName) {
      return { ok: false, error: '技能名称不能为空（请使用英文/数字短横线，如 weekly-review）' };
    }
    const desc = opts.description.trim() || `${safeName} 自定义技能`;
    const body = opts.instructions.trim();
    if (!body) {
      return { ok: false, error: '技能说明正文不能为空' };
    }
    const dir = path.join(this.skillsDir, safeName);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    const content = `---\nname: ${safeName}\ndescription: ${desc.replace(/\r?\n/g, ' ')}\n---\n\n${body}\n`;
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true, name: safeName, filePath };
  }

  async createOrUpdatePlugin(
    opts: {
      id: string;
      code: string;
      enableNow?: boolean;
    },
    meta?: { taskId?: string; taskTitle?: string; skipGuard?: boolean }
  ): Promise<{ ok: boolean; plugin?: LocalPluginInfo; error?: string }> {
    const safeId = sanitizeId(opts.id);
    if (!safeId) {
      return { ok: false, error: '插件 ID 不能为空（请使用英文/数字下划线，如 fx_rate）' };
    }
    const code = opts.code.trim();
    if (!code) {
      return { ok: false, error: '插件代码不能为空' };
    }

    if (!meta?.skipGuard) {
      const gate = await this.ctx.sentinel.guard(
        'create_plugin',
        { id: safeId, codePreview: code.slice(0, 220) },
        meta
      );
      if (!gate.allowed) {
        return { ok: false, error: gate.reason || '用户拒绝安装该动态插件' };
      }
    }

    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const filePath = path.join(this.pluginsDir, `${safeId}.mjs`);
    fs.writeFileSync(filePath, code + '\n', 'utf8');

    if (opts.enableNow === false) {
      this.disabledIds.add(safeId);
      this.saveState();
      this.ensureInactiveMeta(safeId, filePath, false);
      this.emitUpdate();
      return { ok: true, plugin: this.metaCache.get(safeId) };
    }

    return this.reloadPlugin(safeId);
  }

  /**
   * Create a handy starter demo plugin for non-technical users to test Cordis hot-plug in 1 click.
   */
  async createStarterPlugin(): Promise<{ ok: boolean; plugin?: LocalPluginInfo; error?: string }> {
    const code = `export default {
  id: 'quick_calc',
  name: '汇率与复利小算盘（示例插件）',
  description: '演示 Cordis 免重启热插拔插件：提供复利与分期计算工具',
  version: '1.0.0',
  tools: [
    {
      name: 'compound_interest',
      description: '计算复利终值（本金、年化收益率百分比、年数）',
      parameters: {
        type: 'object',
        properties: {
          principal: { type: 'number', description: '初始本金（元）' },
          annualRatePercent: { type: 'number', description: '年化收益率（例如 4.5 代表 4.5%）' },
          years: { type: 'number', description: '投资年数' }
        },
        required: ['principal', 'annualRatePercent', 'years']
      },
      async execute(args) {
        const p = Number(args.principal || 0);
        const r = Number(args.annualRatePercent || 0) / 100;
        const n = Number(args.years || 0);
        const finalVal = p * Math.pow(1 + r, n);
        const gain = finalVal - p;
        return \`本金 \${p.toFixed(2)} 元，年化 \${(r * 100).toFixed(2)}%，持有 \${n} 年 → 终值 \${finalVal.toFixed(2)} 元（累计收益 +\${gain.toFixed(2)} 元）\`;
      }
    }
  ]
};`;
    return this.createOrUpdatePlugin({ id: 'quick_calc', code, enableNow: true }, { skipGuard: true });
  }

  // ============================================================================
  // Dynamic Tool Registry Exposure (for Boss & Worker)
  // ============================================================================

  getDynamicToolDefinitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const t of this.dynamicTools.values()) {
      defs.push({
        type: 'function',
        function: {
          name: t.fullName,
          description: `[本地插件:${t.pluginName}] ${t.description}`,
          parameters: t.parameters,
        },
      });
    }
    return defs;
  }

  isDynamicPluginTool(toolName: string): boolean {
    return toolName.startsWith('plugin__');
  }

  async executeDynamicTool(
    fullName: string,
    args: Record<string, unknown>,
    meta?: { taskId?: string; taskTitle?: string }
  ): Promise<string> {
    const tool = this.dynamicTools.get(fullName);
    if (!tool) {
      return `未找到已启用的本地插件工具：${fullName}`;
    }
    const gate = await this.ctx.sentinel.guard(fullName, args, meta);
    if (!gate.allowed) {
      return gate.reason || `插件工具 ${fullName} 未获授权`;
    }
    try {
      const execPromise = Promise.resolve(tool.execute(args, this.ctx));
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('插件工具执行超时 (30s)')), 30_000)
      );
      const res = await Promise.race([execPromise, timeoutPromise]);
      return typeof res === 'string' ? res : JSON.stringify(res, null, 2);
    } catch (err) {
      return `插件工具 ${tool.rawName} 执行失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
