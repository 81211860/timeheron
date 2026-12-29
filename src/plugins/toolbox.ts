import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeFeishuWebhookSign,
  sendFeishuAppMessage,
  sendQqOfficialMessage,
  sendWeComAppMessage,
} from '../utils/official-bots.js';
import { createRequire } from 'node:module';
import { Context, Service } from '@deepseek-ai/cordis';
import * as cheerio from 'cheerio';
import { chromium, type Browser } from 'playwright-core';
import { Type } from '@mariozechner/pi-ai';
import type { AgentTool } from '@mariozechner/pi-agent-core';
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
} from '@mariozechner/pi-coding-agent';
import type { ApprovalRequest, ArtifactRecord, FileSnapshotRecord, ToolContext, ToolDefinition, VolumeName } from '../types.js';
import { VOLUME_NAMES } from './aoci-memory.js';
import { expandToolPath, isPathInsideDir, resolvePhysicalPath } from './sentinel-gate.js';
import { shortId } from '../utils/tokens.js';
import { detectSystemBrowser, expandUserHomePath } from '../utils/platform.js';

const require = createRequire(import.meta.url);
const pdfParse = require('pdf-parse') as (buf: Buffer) => Promise<{ text: string; numpages: number }>;

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolboxService;
  }
}

export interface ToolboxConfig {
  dataDir: string;
}

export class ToolboxService extends Service {
  static inject = ['memory', 'sessions', 'sentinel', 'llm', 'docs', 'mcpSkills', 'creator', 'browser'];

  private artifactsDir: string;
  private artifactsIndexPath: string;
  private webCacheDir: string;
  private sandboxRootDir: string;
  private artifacts: ArtifactRecord[] = [];
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();
  private sharedBrowserPromise: Promise<Browser> | null = null;

  constructor(ctx: Context, public config: ToolboxConfig) {
    super(ctx, 'tools');
    this.artifactsDir = path.join(config.dataDir, 'artifacts');
    this.webCacheDir = path.join(config.dataDir, 'web_cache');
    this.sandboxRootDir = path.join(config.dataDir, 'sandbox');
    this.artifactsIndexPath = path.join(config.dataDir, 'artifacts.json');
    fs.mkdirSync(this.artifactsDir, { recursive: true });
    fs.mkdirSync(this.webCacheDir, { recursive: true });
    fs.mkdirSync(this.sandboxRootDir, { recursive: true });
    this.loadArtifacts();
  }

  private async getSharedBrowser(): Promise<Browser> {
    const detected = detectSystemBrowser();
    if (!detected) {
      throw new Error('未检测到本机 Chrome / Edge / Chromium 浏览器（可设置环境变量 TIMEHERON_CHROME_PATH 或运行 npx playwright install chromium）');
    }
    if (!this.sharedBrowserPromise) {
      this.sharedBrowserPromise = chromium
        .launch({
          executablePath: detected.executablePath,
          headless: true,
          args: ['--no-sandbox', '--disable-gpu'],
        })
        .then((b) => {
          b.on('disconnected', () => {
            this.sharedBrowserPromise = null;
          });
          return b;
        })
        .catch((err) => {
          this.sharedBrowserPromise = null;
          throw err;
        });
    }
    return this.sharedBrowserPromise;
  }

  async closeBrowser(): Promise<void> {
    if (this.sharedBrowserPromise) {
      const p = this.sharedBrowserPromise;
      this.sharedBrowserPromise = null;
      try {
        const b = await p;
        await b.close();
      } catch {
        // ignore
      }
    }
  }

  getTaskSandboxDir(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(this.sandboxRootDir, safe);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) fn({ type, data });
  }

  private loadArtifacts(): void {
    if (!fs.existsSync(this.artifactsIndexPath)) return;
    try {
      this.artifacts = JSON.parse(fs.readFileSync(this.artifactsIndexPath, 'utf8')) as ArtifactRecord[];
    } catch {
      this.artifacts = [];
    }
  }

  private saveArtifacts(): void {
    fs.writeFileSync(this.artifactsIndexPath, JSON.stringify(this.artifacts, null, 2), 'utf8');
  }

  listArtifacts(taskId?: string): ArtifactRecord[] {
    const list = taskId ? this.artifacts.filter((a) => a.taskId === taskId) : this.artifacts;
    return [...list].reverse();
  }

  getArtifact(id: string): { record: ArtifactRecord; content: string } | null {
    const rec = this.artifacts.find((a) => a.id === id);
    if (!rec || !fs.existsSync(rec.filePath)) return null;
    const isBinary = rec.kind === 'image';
    const content = isBinary ? '' : fs.readFileSync(rec.filePath, 'utf8');
    return { record: rec, content };
  }

  getWorkerToolDefinitions(): ToolDefinition[] {
    return [
      {
        type: 'function',
        function: {
          name: 'memory_read_volume',
          description: '按需分页检索指定记忆分卷 (people / projects / preferences / assets / episodes) 或总目录（单次自动限流，不会撑爆上下文）',
          parameters: {
            type: 'object',
            properties: {
              volume: { type: 'string', enum: ['root', 'recap', ...VOLUME_NAMES] },
              query: { type: 'string', description: '可选：按关键词精准筛选' },
              offset: { type: 'number', description: '可选：分页偏移，默认 0' },
            },
            required: ['volume'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_skill',
          description: '按名称读取已安装的本地技能包（SKILL.md）详细步骤，按需渐进加载',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '技能名称，如 daily-briefing' },
            },
            required: ['name'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'memory_lookup_ref',
          description: '按门牌号精准回溯 L2 交接单或 L3 原始对话日志，例如 boss#turn_0007',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '门牌号，如 boss#turn_0007 或 L2 文件名' },
            },
            required: ['ref'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'memory_search_all',
          description: '跨四层 AOCI 记忆树与原始对话日志按关键词检索精确线索',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_list',
          description: '列出电脑指定目录下的文件与子目录（绿灯只读）',
          parameters: {
            type: 'object',
            properties: {
              dir: { type: 'string', description: '绝对路径' },
            },
            required: ['dir'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_read',
          description: '读取本地文件（支持文本/代码/MD/CSV/JSON/PDF）。适合中小文件；若文件超过 20KB 建议改用 doc_inspect / doc_search_linked / doc_deep_read。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'number', description: '起始行，默认 1' },
              endLine: { type: 'number', description: '结束行，默认 2000' },
            },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'doc_inspect',
          description: '零模型毫秒级摸底大文件（PDF/MD/TXT/日志/合同/小说/代码）：建立本地全文索引，返回文件体积、估算 token 数、章节目录骨架，以及按当前模型上下文上限自动推荐的最优阅读策略（绿灯只读）。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '本地文件绝对路径' },
            },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'doc_search_linked',
          description: '专治「超大文件但有用信息很少」：零模型毫秒级狙击目标片段，并自动带出文档术语定义、前后邻接段以及跨章节交叉引用条款（如“见附录 C-4 / 星澜条款”），既滤掉 95% 噪声又绝不丢关联信息（绿灯只读）。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '本地文件绝对路径' },
              query: { type: 'string', description: '要查找的问题或关键词' },
              maxTokens: { type: 'number', description: '最大返回 token 预算，默认 11000' },
            },
            required: ['path', 'query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'doc_search_knowledge',
          description: '在用户已手动授权并建立本地全文索引的知识库文件夹中，跨多份 PDF/Word/Excel/PPT/Markdown/代码 文件做纯本地 SQLite FTS5 秒级全文检索（绿灯只读，零向量库、零云端上传）。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '要检索的问题或关键词' },
              folder: { type: 'string', description: '可选：限定在某个已授权子目录内检索' },
              maxHits: { type: 'number', description: '最多返回命中片段数，默认 6' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'doc_deep_read',
          description: '专治「必须通读全篇且上下半部强关联」的大文档（如整本小说、整份合同、巨型财报）：根据当前模型上限自动在“大窗口弹性直读（超时自动降级）”和“带前情动态账本滚动通读 + 双向回翻原文并排核对”之间选择最优方案，彻底串起前后文因果与伏笔（绿灯只读）。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '本地文件绝对路径' },
              question: { type: 'string', description: '需要通篇理解并回答的具体问题或审计目标' },
              forceMode: {
                type: 'string',
                enum: ['auto', 'direct_full', 'rolling_ledger'],
                description: '默认 auto（按模型上限与偏好自动路由）',
              },
            },
            required: ['path', 'question'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_search',
          description: '在指定本地目录的文本文件中搜索关键词（绿灯只读）',
          parameters: {
            type: 'object',
            properties: {
              dir: { type: 'string' },
              query: { type: 'string' },
            },
            required: ['dir', 'query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_index_folder',
          description: '扫描指定本地目录并生成/刷新 AOCI 资产卷索引（绿灯）',
          parameters: {
            type: 'object',
            properties: {
              dir: { type: 'string' },
            },
            required: ['dir'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_write_user',
          description: '写入或覆盖用户指定的本地文件（🟡黄灯权限，需主人确认后才执行）',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_move_rename',
          description: '移动或重命名本地文件（🟡黄灯权限，需主人确认）',
          parameters: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
            },
            required: ['from', 'to'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_delete_permanent',
          description: '删除本地文件或目录（默认优先移入系统废纸篓可恢复，传 permanent: true 才永久删除；标准/保守模式下拦截，系统根目录与主目录受保护）',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              permanent: { type: 'boolean', description: '可选：true 强制永久删除跳过废纸篓，默认 false（优先进废纸篓）' },
            },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'web_search',
          description: '通过本机真实 Chrome 引擎进行全网搜索（支持中英文、新闻与技术动态），返回标题、链接和摘要（绿灯）',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '搜索关键词' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'arxiv_search',
          description: '直连 arXiv 官方学术接口检索最新论文，精准返回论文标题、作者列表、发布日期、arXiv 链接与完整摘要（绿灯）。提示：查以模型名命名的系列论文（如 Qwen、DeepSeek）优先用 ti:Qwen；查机构论文（如 NVIDIA、Meta）可用 all:NVIDIA 并核实作者与日期。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '英文检索词，模型系列如 ti:Qwen，机构如 all:NVIDIA' },
              maxResults: { type: 'number', description: '返回条数，默认 8，最大 15' },
              sortBy: { type: 'string', enum: ['submittedDate', 'relevance', 'lastUpdatedDate'] },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'web_fetch',
          description: '抓取网页或 XML/Atom 接口正文，自动解析结构化信息并缓存完整原文至本地，返回清晰节选（绿灯）',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              startChar: { type: 'number', description: '分片读取起始字符，默认 0' },
            },
            required: ['url'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser_open',
          description:
            '在内置持久化浏览器中打开网址（跨平台兼容 Chrome/Edge/Chromium，保留登录态和 Cookie），自动返回页面可交互元素快照（[e1]/[e2]...）与实时截图（绿灯）。如需用户手动扫码登录，可传 headed: true 弹出可见桌面浏览器窗口。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '目标网址，如 https://github.com' },
              headed: { type: 'boolean', description: '可选：true 弹出可见桌面窗口方便用户手动扫码登录，默认保持当前模式' },
            },
            required: ['url'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser_snapshot',
          description: '获取内置持久化浏览器当前页面的精简可交互元素编号（[e1]、[e2]...）、文本节选并刷新实时画面截图（绿灯）',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser_action',
          description:
            '在内置持久化浏览器上执行连续多步控制：点击(click)、输入(type/fill)、按键(press)、滚动(scroll)、悬停(hover)、下拉选择(select)、前进(forward)、后退(back)、刷新(reload)、新建/切换/关闭标签页(new_tab/switch_tab/close_tab)、截图(screenshot)或关闭浏览器(close)。优先传快照返回的 ref（如 "e1"），也支持 CSS selector。',
          parameters: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['click', 'type', 'fill', 'press', 'scroll', 'hover', 'select', 'back', 'forward', 'reload', 'wait', 'screenshot', 'new_tab', 'switch_tab', 'close_tab', 'close'],
              },
              ref: { type: 'string', description: '元素编号，如 "e1"、"e5"（来自 browser_open / browser_snapshot）' },
              selector: { type: 'string', description: '可选 CSS 选择器（无 ref 时使用）' },
              text: { type: 'string', description: 'type/fill 要输入的文字，或 select 要选的选项值' },
              key: { type: 'string', description: 'press 要按的键，如 Enter、Escape、Tab' },
              pressEnter: { type: 'boolean', description: 'type/fill 后是否自动按回车提交' },
              direction: { type: 'string', enum: ['up', 'down'], description: 'scroll 滚动方向' },
              amount: { type: 'number', description: 'scroll 像素距离，默认 650' },
              url: { type: 'string', description: 'new_tab 时可选打开的网址' },
              tabIndex: { type: 'number', description: 'switch_tab / close_tab 的标签页序号（从 0 开始）' },
              ms: { type: 'number', description: 'wait 等待毫秒数' },
            },
            required: ['action'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser_browse',
          description: '使用独立隔离 Chrome 浏览器沙盒访问动态渲染网页并提取完整可见文本，可选择截图存档（绿灯）',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              screenshot: { type: 'boolean' },
            },
            required: ['url'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser_interact',
          description: '在浏览器沙盒执行点击、填表或提交动作（🟡黄灯权限，需主人审批）',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              action: { type: 'string', description: 'click | fill | submit' },
              selector: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['url', 'action'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'artifact_create',
          description: '将最终整理好的报告(markdown)、数据表(csv)或交互网页(html)保存为正式交付构件供用户预览与下载（绿灯）。支持直接传 content，或传当前沙盒目录中的相对路径 sourceFile（如 report.md，勿用 /tmp）。',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              kind: { type: 'string', enum: ['markdown', 'csv', 'html', 'json', 'text'] },
              filename: { type: 'string', description: '例如 nvidia_latest_papers.md' },
              content: { type: 'string', description: '完整正文内容（若已用 bash 写入文件，可改传 sourceFile）' },
              sourceFile: { type: 'string', description: '可选：沙盒中已生成好的文件路径' },
            },
            required: ['title', 'kind', 'filename'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'remote_send_message',
          description: '通过已配置的 微信 / QQ / Telegram / 飞书 / OpenClaw 通道向主人手机发送通知（🟡黄灯权限）',
          parameters: {
            type: 'object',
            properties: {
              channel: { type: 'string', enum: ['all', 'telegram', 'feishu', 'wechat', 'qq', 'openclaw'] },
              text: { type: 'string' },
            },
            required: ['text'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'manage_plugin',
          description: '启用、停用、热重载或卸载本地 Cordis 插件（🟡黄灯权限，需经安全护栏审批）',
          parameters: {
            type: 'object',
            properties: {
              pluginId: { type: 'string', description: '插件 ID' },
              action: { type: 'string', enum: ['enable', 'disable', 'reload', 'remove'] },
            },
            required: ['pluginId', 'action'],
          },
        },
      },
    ];
  }

  getBossDirectTools(permissionMode: 'strict' | 'balanced' | 'autonomous' = 'balanced'): ToolDefinition[] {
    // Fast Path: give Boss lightweight read-only search & paginated memory tools;
    // in 'autonomous' mode also allow direct local write/move/delete without spinning up a slow background ticket!
    const allowed = new Set([
      'web_search',
      'arxiv_search',
      'memory_read_volume',
      'memory_lookup_ref',
      'memory_search_all',
      'fs_list',
      'fs_read',
      'doc_inspect',
      'doc_search_linked',
      'doc_search_knowledge',
      'artifact_create',
      'read_skill',
      'browser_open',
      'browser_snapshot',
      'browser_action',
    ]);
    if (permissionMode === 'autonomous') {
      allowed.add('fs_write_user');
      allowed.add('fs_move_rename');
      allowed.add('fs_delete_permanent');
    }
    const base = this.getWorkerToolDefinitions().filter((t) => allowed.has(t.function.name));
    return [
      ...base,
      ...this.ctx.mcpSkills.getMcpToolDefinitions(),
      ...this.ctx.creator.getDynamicToolDefinitions(),
    ];
  }

  private resolveUserPath(rawPath: string): string {
    const expanded = expandToolPath(rawPath || '.');
    return path.resolve(expanded || '.');
  }

  private isExternalUserPath(resolvedPath: string, sandboxDir?: string): boolean {
    if (sandboxDir && isPathInsideDir(sandboxDir, resolvedPath)) {
      return false;
    }
    const dataRoot = resolvePhysicalPath(this.config.dataDir);
    if (isPathInsideDir(dataRoot, resolvedPath)) {
      return false;
    }
    return true;
  }

  private simulatePiEditContent(targetPath: string, params: Record<string, unknown>): string | undefined {
    if (!fs.existsSync(targetPath)) return undefined;
    try {
      const stat = fs.statSync(targetPath);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return undefined;
      let content = fs.readFileSync(targetPath, 'utf8');
      const edits: Array<{ oldText: string; newText: string }> = [];
      if (Array.isArray(params.edits)) {
        for (const e of params.edits) {
          if (e && typeof (e as any).oldText === 'string' && typeof (e as any).newText === 'string') {
            edits.push({ oldText: (e as any).oldText, newText: (e as any).newText });
          }
        }
      } else if (typeof params.oldText === 'string' && typeof params.newText === 'string') {
        edits.push({ oldText: params.oldText, newText: params.newText });
      }
      if (edits.length === 0) return undefined;
      for (const e of edits) {
        const idx = content.indexOf(e.oldText);
        if (idx !== -1) {
          content = content.slice(0, idx) + e.newText + content.slice(idx + e.oldText.length);
        }
      }
      return content;
    } catch {
      return undefined;
    }
  }

  /**
   * Guarded helper for enabling/disabling/reloading/removing local Cordis plugins via Sentinel.
   */
  async managePluginGuarded(
    pluginId: string,
    action: string,
    meta?: { taskId?: string; taskTitle?: string; signal?: AbortSignal; onApprovalRequested?: (req: ApprovalRequest) => void }
  ): Promise<{ ok: boolean; plugin?: unknown; error?: string }> {
    const verdict = await this.ctx.sentinel.guard(
      'manage_plugin',
      { pluginId, action },
      {
        taskId: meta?.taskId,
        taskTitle: meta?.taskTitle,
        scopeId: meta?.taskId || 'boss',
        signal: meta?.signal,
        onApprovalRequested: meta?.onApprovalRequested,
      }
    );
    if (!verdict.allowed) {
      return { ok: false, error: verdict.reason || '插件管理操作未获安全护栏授权' };
    }
    if (action === 'enable') return await this.ctx.creator.setPluginEnabled(pluginId, true);
    if (action === 'disable') return await this.ctx.creator.setPluginEnabled(pluginId, false);
    if (action === 'reload') return await this.ctx.creator.reloadPlugin(pluginId);
    if (action === 'remove') return this.ctx.creator.removePlugin(pluginId);
    return { ok: false, error: `不支持的插件操作: ${action}` };
  }

  /**
   * Build real Pi AgentTool[] combining Pi's native coding tools (bash/grep/find/ls inside task sandbox)
   * + our custom research/memory/browser/artifact tools, ALL guarded by Sentinel!
   */
  buildPiWorkerTools(
    taskId: string,
    taskTitle: string,
    onApprovalRequested: (req: ApprovalRequest) => void,
    onSnapshotCreated?: (snapshotCount: number) => void
  ): AgentTool<any>[] {
    const sandboxDir = this.getTaskSandboxDir(taskId);
    const tctx: ToolContext = { actor: 'worker', sessionId: taskId, taskId };

    // 1. Native Pi coding tools anchored to the isolated sandbox directory (including surgical read/write/edit!)
    const piRead = createReadTool(sandboxDir);
    const piWrite = createWriteTool(sandboxDir);
    const piEdit = createEditTool(sandboxDir);
    const piBash = createBashTool(sandboxDir);
    const piFind = createFindTool(sandboxDir);
    const piGrep = createGrepTool(sandboxDir);
    const piLs = createLsTool(sandboxDir);

    const wrapPiTool = (piTool: AgentTool<any>, labelOverride?: string): AgentTool<any> => {
      const origPrepare = piTool.prepareArguments;
      return {
        ...piTool,
        label: labelOverride || piTool.label,
        prepareArguments: (rawArgs: unknown) => {
          if (
            rawArgs &&
            typeof rawArgs === 'object' &&
            typeof (rawArgs as Record<string, unknown>).__parseError === 'string'
          ) {
            throw new Error(`参数解析失败：${(rawArgs as Record<string, unknown>).__parseError}`);
          }
          return origPrepare ? origPrepare(rawArgs) : (rawArgs as any);
        },
        execute: async (toolCallId, params, signal, onUpdate) => {
          const argObj = (params || {}) as Record<string, unknown>;
          let resolvedTarget: string | undefined;
          let diffPreview: string | undefined;
          let simulatedNewContent: string | undefined;

          if (piTool.name === 'write' || piTool.name === 'edit') {
            const rawPath = String(argObj.path || '').trim();
            if (rawPath) {
              const expanded = expandToolPath(rawPath);
              resolvedTarget = path.isAbsolute(expanded)
                ? path.resolve(expanded)
                : path.resolve(sandboxDir, expanded);
              simulatedNewContent =
                piTool.name === 'write'
                  ? String(argObj.content ?? '')
                  : this.simulatePiEditContent(resolvedTarget, argObj);
              diffPreview = this.ctx.sentinel.buildDiffPreview({
                targetPath: resolvedTarget,
                action: piTool.name,
                newContent: simulatedNewContent,
              });
            }
          }

          const verdict = await this.ctx.sentinel.guard(piTool.name, argObj, {
            taskId,
            taskTitle,
            sandboxDir,
            scopeId: taskId,
            signal,
            diffPreview,
            onApprovalRequested,
          });
          if (!verdict.allowed) {
            return {
              content: [{ type: 'text', text: verdict.reason || '操作被安全闸门拦截。' }],
              details: { blocked: true },
            };
          }

          // FEAT-7: Take pre-change snapshot for write / edit before mutating file
          let snapId: string | undefined;
          if ((piTool.name === 'write' || piTool.name === 'edit') && resolvedTarget) {
            try {
              const { snapshot } = this.ctx.sentinel.snapshotFileBeforeChange({
                taskId,
                targetPath: resolvedTarget,
                action: piTool.name,
                newContent: simulatedNewContent,
              });
              snapId = snapshot.id;
              onSnapshotCreated?.(this.ctx.sentinel.listTaskSnapshots(taskId).length);
            } catch {
              // snapshot failure must not block approved tool execution
            }
          }

          const result = await piTool.execute(toolCallId, params, signal, onUpdate);
          if (snapId) this.ctx.sentinel.recordSnapshotAfterChange(taskId, snapId);

          // TECH-3: Mark CaMeL taint if `read` pulled an untrusted external file outside sandbox/dataDir
          if (piTool.name === 'read') {
            const rawReadPath = String(argObj.path || '').trim();
            if (rawReadPath) {
              const expanded = expandToolPath(rawReadPath);
              const resolvedRead = path.isAbsolute(expanded)
                ? path.resolve(expanded)
                : path.resolve(sandboxDir, expanded);
              if (this.isExternalUserPath(resolvedRead, sandboxDir)) {
                this.ctx.sentinel.markContextTainted(taskId, `外部文档读入: ${path.basename(resolvedRead)}`);
              }
            }
          }

          return result;
        },
      };
    };

    // 2. Wrap our rich custom tools as Pi AgentTools
    const makeCustomTool = (
      name: string,
      label: string,
      description: string,
      parameters: any
    ): AgentTool<any> => ({
      name,
      label,
      description,
      parameters,
      prepareArguments: (rawArgs: unknown) => {
        if (
          rawArgs &&
          typeof rawArgs === 'object' &&
          typeof (rawArgs as Record<string, unknown>).__parseError === 'string'
        ) {
          throw new Error(`参数解析失败：${(rawArgs as Record<string, unknown>).__parseError}`);
        }
        return rawArgs as any;
      },
      execute: async (_toolCallId, params, signal) => {
        if (signal?.aborted) {
          return {
            content: [{ type: 'text', text: '操作已取消。' }],
            details: { toolName: name, aborted: true },
          };
        }
        const out = await this.executeTool(
          name,
          (params || {}) as Record<string, unknown>,
          tctx,
          { taskTitle, sandboxDir, onApprovalRequested, onSnapshotCreated, signal }
        );
        return {
          content: [{ type: 'text', text: out }],
          details: { toolName: name },
        };
      },
    });

    return [
      wrapPiTool(piRead, '沙盒读取文件'),
      wrapPiTool(piWrite, '沙盒写入文件'),
      wrapPiTool(piEdit, '沙盒精准局部修改'),
      wrapPiTool(piBash, '沙盒终端 (Python/Node/Shell)'),
      wrapPiTool(piGrep, '内容搜索'),
      wrapPiTool(piFind, '查找文件'),
      wrapPiTool(piLs, '查看目录'),
      makeCustomTool(
        'web_search',
        '全网搜索',
        '通过真实 Chrome 引擎进行全网搜索（中英文、新闻与技术动态），返回标题、链接和摘要（绿灯）',
        Type.Object({ query: Type.String({ description: '搜索关键词' }) })
      ),
      makeCustomTool(
        'arxiv_search',
        'arXiv 学术检索',
        '直连 arXiv 官方接口精准检索最新论文，返回标题、完整作者、发布日期、链接与摘要（绿灯）。查特定团队/系列官方报告优先用 ti:Qwen 或 ti:NVIDIA 避免混入第三方引用论文。',
        Type.Object({
          query: Type.String({ description: '英文检索词，推荐 ti:Qwen、ti:NVIDIA 或 all:NVIDIA' }),
          maxResults: Type.Optional(Type.Number({ description: '返回条数，默认 10' })),
          sortBy: Type.Optional(Type.String({ description: 'submittedDate | relevance | lastUpdatedDate' })),
        })
      ),
      makeCustomTool(
        'web_fetch',
        '网页/接口抓取',
        '抓取网页或 XML/Atom 接口正文，自动解析结构化内容并缓存原文，返回清晰节选（绿灯）',
        Type.Object({
          url: Type.String(),
          startChar: Type.Optional(Type.Number()),
        })
      ),
      makeCustomTool(
        'browser_open',
        '打开内置浏览器',
        '在内置持久化浏览器中打开网页（保留 Cookie/登录态），返回 [e1]/[e2] 可交互元素快照；传 headed:true 可弹出可见窗口让用户登录',
        Type.Object({
          url: Type.String(),
          headed: Type.Optional(Type.Boolean()),
        })
      ),
      makeCustomTool(
        'browser_snapshot',
        '读取浏览器元素快照',
        '查看内置浏览器当前页面的可交互元素编号 [e1]/[e2]... 与可见正文（绿灯）',
        Type.Object({})
      ),
      makeCustomTool(
        'browser_action',
        '控制内置浏览器',
        '在内置持久化浏览器中连续执行 click/type/fill/press/scroll/back/forward/new_tab/switch_tab/screenshot/close 等动作（支持 ref 如 "e1"）',
        Type.Object({
          action: Type.String({ description: 'click|type|fill|press|scroll|hover|select|back|forward|reload|wait|screenshot|new_tab|switch_tab|close_tab|close' }),
          ref: Type.Optional(Type.String()),
          selector: Type.Optional(Type.String()),
          text: Type.Optional(Type.String()),
          key: Type.Optional(Type.String()),
          pressEnter: Type.Optional(Type.Boolean()),
          direction: Type.Optional(Type.String()),
          amount: Type.Optional(Type.Number()),
          url: Type.Optional(Type.String()),
          tabIndex: Type.Optional(Type.Number()),
          ms: Type.Optional(Type.Number()),
        })
      ),
      makeCustomTool(
        'browser_browse',
        'Chrome 沙盒浏览',
        '使用独立隔离 Chrome 浏览器渲染访问网页并提取可见文本，可选截图存档（绿灯）',
        Type.Object({
          url: Type.String(),
          screenshot: Type.Optional(Type.Boolean()),
        })
      ),
      makeCustomTool(
        'browser_interact',
        'Chrome 网页交互',
        '在浏览器中点击、填表或提交（🟡黄灯，需批准）',
        Type.Object({
          url: Type.String(),
          action: Type.String({ description: 'click | fill | submit' }),
          selector: Type.Optional(Type.String()),
          value: Type.Optional(Type.String()),
        })
      ),
      makeCustomTool(
        'fs_list',
        '列出本机目录',
        '列出电脑任意指定绝对路径下的文件与目录（绿灯只读）',
        Type.Object({ dir: Type.String() })
      ),
      makeCustomTool(
        'fs_read',
        '读取本机文件',
        '读取电脑任意本地文件（支持代码/MD/CSV/JSON/PDF），适合中小文件；大于 20KB 优先用 doc_inspect / doc_search_linked / doc_deep_read（绿灯只读）',
        Type.Object({
          path: Type.String(),
          startLine: Type.Optional(Type.Number()),
          endLine: Type.Optional(Type.Number()),
        })
      ),
      makeCustomTool(
        'doc_inspect',
        '大文档摸底建图',
        '零模型毫秒级摸底大文件目录结构、估算 token 数并建全文索引，给出按当前模型上限自动推荐的最优阅读模式（绿灯只读）',
        Type.Object({ path: Type.String() })
      ),
      makeCustomTool(
        'doc_search_linked',
        '大文档狙击带关联',
        '从超大低信噪比文件中毫秒级狙击关键片段，并自动带出术语定义、前后邻接段与跨章交叉引用条款（绿灯只读）',
        Type.Object({
          path: Type.String(),
          query: Type.String(),
          maxTokens: Type.Optional(Type.Number()),
        })
      ),
      makeCustomTool(
        'doc_search_knowledge',
        '本地知识库跨文件全文检索',
        '在已授权索引的本地知识库文件夹中跨多份 Word/Excel/PPT/PDF/MD 文档做零模型 SQLite FTS5 全文搜索（绿灯只读）',
        Type.Object({
          query: Type.String(),
          folder: Type.Optional(Type.String()),
          maxHits: Type.Optional(Type.Number()),
        })
      ),
      makeCustomTool(
        'doc_deep_read',
        '大文档通篇滚动精读',
        '通篇精读强前后关联的超大文档：按模型上限自动路由“大窗口弹性直读”或“带前情账本滚动通读+双向回翻原文核对”（绿灯只读）',
        Type.Object({
          path: Type.String(),
          question: Type.String(),
          forceMode: Type.Optional(Type.String()),
        })
      ),
      makeCustomTool(
        'fs_search',
        '搜索本机目录',
        '在指定本地目录的文本文件中搜索关键词（绿灯只读）',
        Type.Object({ dir: Type.String(), query: Type.String() })
      ),
      makeCustomTool(
        'fs_index_folder',
        '索引本机目录到 AOCI',
        '扫描指定本地目录并生成/刷新 AOCI 资产卷索引（绿灯）',
        Type.Object({ dir: Type.String() })
      ),
      makeCustomTool(
        'fs_write_user',
        '写入本机文件',
        '写入或覆盖用户电脑上的本地文件（标准模式下需确认，完全自主模式下直接执行）',
        Type.Object({ path: Type.String(), content: Type.String() })
      ),
      makeCustomTool(
        'fs_move_rename',
        '移动/重命名文件',
        '移动或重命名本地文件（标准模式下需确认，完全自主模式下直接执行）',
        Type.Object({ from: Type.String(), to: Type.String() })
      ),
      makeCustomTool(
        'fs_delete_permanent',
        '删除本地文件/目录',
        '删除指定的本地文件或目录（默认优先移入废纸篓可恢复，传 permanent:true 才永久删除；标准/保守模式下拦截，系统根目录与主目录受保护）',
        Type.Object({
          path: Type.String(),
          permanent: Type.Optional(Type.Boolean()),
        })
      ),
      makeCustomTool(
        'memory_read_volume',
        '读取 AOCI 记忆分卷',
        '读取 AOCI 记忆总目录或分卷 (root / recap / people / projects / preferences / assets / episodes)',
        Type.Object({ volume: Type.String() })
      ),
      makeCustomTool(
        'memory_lookup_ref',
        '溯源原始日志坐标',
        '按门牌号精准调取 L2 交接单或 L3 原始对话日志，如 boss#turn_0007',
        Type.Object({ ref: Type.String() })
      ),
      makeCustomTool(
        'memory_search_all',
        '全局检索记忆与日志',
        '跨四层 AOCI 记忆树与原始日志检索精确线索',
        Type.Object({ query: Type.String() })
      ),
      makeCustomTool(
        'artifact_create',
        '保存交付构件',
        '将最终整理好的报告(markdown)、数据表(csv)或交互网页(html)保存为正式交付构件供用户预览与下载（绿灯）。支持直接传 content，或先用 bash 在当前沙盒目录生成相对文件（勿写 /tmp）后传 sourceFile 路径。',
        Type.Object({
          title: Type.String(),
          kind: Type.String({ description: 'markdown | csv | html | json | text' }),
          filename: Type.String(),
          content: Type.Optional(Type.String()),
          sourceFile: Type.Optional(Type.String()),
        })
      ),
      makeCustomTool(
        'remote_send_message',
        '发送手机远程通知',
        '向已配置的 微信 / QQ / Telegram / 飞书 / OpenClaw 通道发消息（🟡黄灯）',
        Type.Object({
          channel: Type.Optional(
            Type.Union([
              Type.Literal('all'),
              Type.Literal('telegram'),
              Type.Literal('feishu'),
              Type.Literal('wechat'),
              Type.Literal('qq'),
              Type.Literal('openclaw'),
            ])
          ),
          text: Type.String(),
        })
      ),
      makeCustomTool(
        'read_skill',
        '读取技能',
        '按名称读取本地 SKILL.md 技能说明书详细步骤',
        Type.Object({ name: Type.String({ description: '技能名称' }) })
      ),
      ...this.ctx.mcpSkills.getMcpToolDefinitions().map((mcpDef) =>
        makeCustomTool(
          mcpDef.function.name,
          mcpDef.function.name,
          mcpDef.function.description,
          mcpDef.function.parameters as any
        )
      ),
      ...this.ctx.creator.getDynamicToolDefinitions().map((plugDef) =>
        makeCustomTool(
          plugDef.function.name,
          plugDef.function.name,
          plugDef.function.description,
          plugDef.function.parameters as any
        )
      ),
    ];
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    tctx: ToolContext,
    hooks?: {
      taskTitle?: string;
      sandboxDir?: string;
      onApprovalRequested?: (req: ApprovalRequest) => void;
      onSnapshotCreated?: (snapshotCount: number) => void;
      signal?: AbortSignal;
    }
  ): Promise<string> {
    if (hooks?.signal?.aborted) {
      return '操作已取消。';
    }
    if (typeof args.__parseError === 'string') {
      return `❌ 参数解析失败：${args.__parseError}`;
    }

    const scopeId = tctx.taskId || tctx.sessionId || 'boss';
    const snapTaskId = tctx.taskId || tctx.sessionId || 'boss';

    // P1-8: Avoid double sentinel.guard! MCP tools & local dynamic plugin tools invoke sentinel.guard at their own execution boundary.
    try {
      if (this.ctx.mcpSkills.isMcpTool(toolName)) {
        const mcpOut = await this.ctx.mcpSkills.callMcpTool(toolName, args, {
          taskId: tctx.taskId,
          taskTitle: hooks?.taskTitle,
          scopeId,
          signal: hooks?.signal,
          onApprovalRequested: hooks?.onApprovalRequested,
        } as any);
        // TECH-3: Third-party MCP tool responses are untrusted external content -> mark CaMeL taint
        this.ctx.sentinel.markContextTainted(scopeId, `第三方 MCP 工具输出: ${toolName}`);
        return mcpOut;
      }
      if (this.ctx.creator.isDynamicPluginTool(toolName)) {
        return await this.ctx.creator.executeDynamicTool(toolName, args, {
          taskId: tctx.taskId,
          taskTitle: hooks?.taskTitle,
          scopeId,
          signal: hooks?.signal,
          onApprovalRequested: hooks?.onApprovalRequested,
        } as any);
      }
    } catch (err) {
      return `工具执行异常 (${toolName}): ${err instanceof Error ? err.message : String(err)}`;
    }

    // FEAT-7: Compute Unified Diff preview BEFORE yellow approval prompt so user sees exact changes
    let diffPreview: string | undefined;
    if (toolName === 'fs_write_user' && typeof args.path === 'string' && args.path.trim()) {
      diffPreview = this.ctx.sentinel.buildDiffPreview({
        targetPath: expandUserHomePath(args.path),
        action: 'write',
        newContent: String(args.content ?? ''),
      });
    } else if (toolName === 'fs_move_rename' && typeof args.from === 'string' && args.from.trim()) {
      diffPreview = this.ctx.sentinel.buildDiffPreview({
        targetPath: expandUserHomePath(args.from),
        action: 'move',
        newContent: typeof args.to === 'string' ? expandUserHomePath(args.to) : undefined,
      });
    } else if (toolName === 'fs_delete_permanent' && typeof args.path === 'string' && args.path.trim()) {
      diffPreview = this.ctx.sentinel.buildDiffPreview({
        targetPath: expandUserHomePath(args.path),
        action: 'delete',
      });
    }

    const verdict = await this.ctx.sentinel.guard(toolName, args, {
      taskId: tctx.taskId,
      taskTitle: hooks?.taskTitle,
      sandboxDir: hooks?.sandboxDir,
      scopeId,
      signal: hooks?.signal,
      diffPreview,
      onApprovalRequested: hooks?.onApprovalRequested,
    });
    if (!verdict.allowed) {
      return verdict.reason || '操作被安全闸门拦截。';
    }

    try {
      switch (toolName) {
        case 'manage_plugin': {
          const pid = String(args.pluginId || '').trim();
          const act = String(args.action || '').trim();
          if (!pid) return JSON.stringify({ ok: false, error: '插件 ID 不能为空' });
          if (act === 'enable') return JSON.stringify(await this.ctx.creator.setPluginEnabled(pid, true));
          if (act === 'disable') return JSON.stringify(await this.ctx.creator.setPluginEnabled(pid, false));
          if (act === 'reload') return JSON.stringify(await this.ctx.creator.reloadPlugin(pid));
          if (act === 'remove') return JSON.stringify(this.ctx.creator.removePlugin(pid));
          return JSON.stringify({ ok: false, error: `不支持的插件操作: ${act}` });
        }
        case 'read_skill': {
          const name = String(args.name || '').trim();
          const skill = this.ctx.mcpSkills.readSkill(name);
          if (!skill) {
            const avail = this.ctx.mcpSkills.listSkills().map((s) => s.name).join(', ') || '无';
            return `未找到名为「${name}」的技能。当前已安装技能：${avail}`;
          }
          return `# Skill: ${skill.name}\n\n${skill.body.slice(0, 6000)}`;
        }
        case 'memory_read_volume': {
          const vol = String(args.volume || 'root');
          if (vol === 'root') return this.ctx.memory.readRoot().slice(0, 2400);
          if (vol === 'recap') return this.ctx.memory.readRecap().slice(0, 2400);
          if (VOLUME_NAMES.includes(vol as VolumeName)) {
            const page = this.ctx.memory.queryFactsPaginated({
              volume: vol as VolumeName,
              query: typeof args.query === 'string' ? args.query : undefined,
              offset: Number(args.offset || 0),
              maxTokens: 1400,
            });
            const footer = page.nextOffset !== undefined ? `\n（共 ${page.totalMatched} 条，更多请传 offset=${page.nextOffset}）` : '';
            return `${page.text}${footer}`;
          }
          return `未知分卷: ${vol}`;
        }
        case 'memory_lookup_ref': {
          const ref = String(args.ref || '').trim();
          if (ref.startsWith('file:')) {
            return (await this.readLocalFileRange(ref.slice(5), 1, 200)).slice(0, 4500);
          }
          if (ref.endsWith('.md') && !ref.includes('#')) {
            const detail = this.ctx.memory.readDetail(ref);
            return detail ? detail.slice(0, 4500) : `未找到详情档案: ${ref}`;
          }
          // Resolve task_xxx#handover to latest handover vN in L2 details
          const handoverMatch = ref.match(/^(task_[a-zA-Z0-9_-]+)#handover$/i);
          if (handoverMatch) {
            const prefix = `${handoverMatch[1]}_handover_v`;
            const matching = this.ctx.memory
              .listDetails()
              .filter((d) => d.name.startsWith(prefix))
              .sort((a, b) => b.name.localeCompare(a.name));
            if (matching.length > 0) {
              const content = this.ctx.memory.readDetail(matching[0].name);
              if (content) return content.slice(0, 4500);
            }
          }
          const res = this.ctx.sessions.lookupRef(ref, 2);
          if (!res.found) {
            return res.note || `未找到坐标 ${ref}`;
          }
          return res.turns
            .map((t) => `[${res.ref.split('#')[0]}#${t.turnId}] (${t.timestamp}) ${t.role}: ${t.content.slice(0, 800)}`)
            .join('\n---\n')
            .slice(0, 4500);
        }
        case 'memory_search_all': {
          const q = String(args.query || '');
          const recalled = this.ctx.memory.autoRecallForTurn(q, undefined, 1400);
          return recalled.markdown || `未找到与「${q}」直接相关的记录。`;
        }
        case 'fs_list': {
          const dir = this.resolveUserPath(String(args.dir || '.'));
          if (!fs.existsSync(dir)) return `目录不存在: ${dir}`;
          try {
            const stat = fs.statSync(dir);
            if (!stat.isDirectory()) return `目标路径不是目录（请改用 fs_read 读取文件）：${dir}`;
            const allEntries = fs.readdirSync(dir, { withFileTypes: true });
            const entries = allEntries.slice(0, 120);
            const listing = entries
              .map((e) => `${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}`)
              .join('\n');
            if (allEntries.length === 0) return `目录为空: ${dir}`;
            const footer =
              allEntries.length > 120
                ? `\n...(共 ${allEntries.length} 项，已截断显示前 120 项)`
                : '';
            return `${listing}${footer}`;
          } catch (err: any) {
            if (err?.code === 'EACCES' || err?.code === 'EPERM') {
              return `❌ 无权访问目录：${dir}（请在系统「隐私与安全性 → 文件与文件夹/完全磁盘访问权限」中授权，或换用其他已授权目录）`;
            }
            return `❌ 读取目录失败 (${dir}): ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        case 'fs_read': {
          const resolvedPath = this.resolveUserPath(String(args.path || ''));
          const startLine = Number(args.startLine || 1);
          const endLine = Number(args.endLine || startLine + 1999);
          const out = await this.readLocalFileRange(resolvedPath, startLine, endLine);
          if (fs.existsSync(resolvedPath) && this.isExternalUserPath(resolvedPath, hooks?.sandboxDir)) {
            this.ctx.sentinel.markContextTainted(scopeId, `外部文档读入: ${path.basename(resolvedPath)}`);
          }
          return out;
        }
        case 'doc_inspect': {
          const docPath = this.resolveUserPath(String(args.path || ''));
          const res = await this.ctx.docs.inspectDocument(docPath);
          if (this.isExternalUserPath(docPath, hooks?.sandboxDir)) {
            this.ctx.sentinel.markContextTainted(scopeId, `外部文档读入: ${path.basename(docPath)}`);
          }
          const tocPreview = res.toc
            .slice(0, 30)
            .map((t) => `- [#${t.chunkIdx}] ${t.heading} (L${t.startLine}-L${t.endLine}, ~${t.estTokens} tok)`)
            .join('\n');
          return [
            `## 文档摸底报告 (${res.cached ? '命中索引缓存' : '已建全文索引'}, ${res.indexMs}ms)`,
            `- 路径：${res.filePath}`,
            `- 规模：${(res.sizeBytes / 1024).toFixed(1)} KB / ${res.totalLines} 行 / 约 ${res.estTokens.toLocaleString()} tokens（共 ${res.chunkCount} 个语义块）`,
            `- 模型上下文上限：${(res.modelHardCeiling / 1000).toFixed(0)}K | 阅读偏好：${res.strategy} | 自动直读甜区：≤ ${(res.directSweetSpotTokens / 1000).toFixed(0)}K tokens`,
            `- 查局部/低信噪比问题推荐：\`${res.recommendedForLookup}\`${res.recommendedForLookup === 'sniper_linked' ? '（请调 doc_search_linked）' : '（可直接读）'}`,
            `- 通篇强关联阅读推荐：\`${res.recommendedForWholeDoc}\`（请调 doc_deep_read）`,
            res.definitionChunks.length > 0 ? `- 已定位术语/背景定义块：#${res.definitionChunks.join(', #')}` : '',
            `\n### 目录骨架（前 ${Math.min(30, res.toc.length)}/${res.chunkCount} 块）\n${tocPreview}`,
          ]
            .filter(Boolean)
            .join('\n');
        }
        case 'doc_search_linked': {
          const docPath = this.resolveUserPath(String(args.path || ''));
          const bossDefaultCap = Math.max(3000, Math.min(5500, Math.floor(this.ctx.llm.getConfig().budgets.bossEoCCMaxTokens * 0.25)));
          const defaultCap = tctx.actor === 'boss' ? bossDefaultCap : 8000;
          const res = await this.ctx.docs.searchLinked(docPath, String(args.query || ''), {
            maxTokens: args.maxTokens ? Math.min(Number(args.maxTokens), defaultCap * 2) : defaultCap,
          });
          if (this.isExternalUserPath(docPath, hooks?.sandboxDir)) {
            this.ctx.sentinel.markContextTainted(scopeId, `外部文档读入: ${path.basename(docPath)}`);
          }
          return res.markdown;
        }
        case 'doc_search_knowledge': {
          const authorizedFolders = this.ctx.llm.getConfig().proactive?.authorizedFolders || [];
          const folderPrefix = typeof args.folder === 'string' && args.folder.trim()
            ? this.resolveUserPath(args.folder.trim())
            : undefined;
          const res = this.ctx.docs.searchKnowledgeBase(String(args.query || ''), {
            folderPrefix,
            allowedFolders: authorizedFolders,
            maxHits: args.maxHits ? Number(args.maxHits) : 6,
            maxTokens: tctx.actor === 'boss' ? 4000 : 7000,
          });
          if (res.totalHits > 0) {
            this.ctx.sentinel.markContextTainted(scopeId, `外部文档读入: 本地知识库检索`);
          }
          return res.markdown;
        }
        case 'doc_deep_read': {
          const docPath = this.resolveUserPath(String(args.path || ''));
          const fm = args.forceMode === 'direct_full' || args.forceMode === 'rolling_ledger' ? args.forceMode : 'auto';
          const res = await this.ctx.docs.deepRead(docPath, String(args.question || ''), {
            forceMode: fm,
            signal: hooks?.signal,
          });
          if (this.isExternalUserPath(docPath, hooks?.sandboxDir)) {
            this.ctx.sentinel.markContextTainted(scopeId, `外部文档读入: ${path.basename(docPath)}`);
          }
          const modeLabel =
            res.modeUsed === 'direct_full'
              ? '大窗口弹性直读 (1次全篇无损通读)'
              : `带前情账本滚动精读 (${res.windowsProcessed} 段 + ${res.backFlipChunksCount} 处双向回翻原文核对${res.downgradedFromDirect ? ' · 由直读超时自动降级' : ''})`;
          return [
            `## 大文档深度精读结论`,
            `- 模式：${modeLabel}`,
            `- 文档规模：约 ${res.totalDocTokens.toLocaleString()} tokens（当前直读甜区 ≤ ${res.directSweetSpotTokens.toLocaleString()} tokens | 峰值窗口约 ${res.peakWindowTokens.toLocaleString()} tokens | 耗时 ${(res.elapsedMs / 1000).toFixed(1)}s）`,
            res.backRefQueries.length > 0 ? `- 触发跨章原文回翻：${res.backRefQueries.join('、')}` : '',
            '',
            res.answer,
          ]
            .filter(Boolean)
            .join('\n');
        }
        case 'fs_search': {
          const dir = this.resolveUserPath(String(args.dir || '.'));
          const q = String(args.query || '').toLowerCase();
          if (!fs.existsSync(dir) || !q) return '无效的目录或搜索词';
          const matches: string[] = [];
          let skippedDirs = 0;
          const walk = (d: string) => {
            if (matches.length >= 25) return;
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(d, { withFileTypes: true });
            } catch {
              skippedDirs += 1;
              return;
            }
            for (const ent of entries) {
              if (matches.length >= 25) break;
              if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
              const full = path.join(d, ent.name);
              if (ent.isDirectory()) walk(full);
              else if (/\.(md|txt|csv|json|ts|js|py)$/i.test(ent.name)) {
                try {
                  const st = fs.statSync(full);
                  if (st.size > 5 * 1024 * 1024) continue;
                  const lines = fs.readFileSync(full, 'utf8').split('\n');
                  lines.forEach((l, idx) => {
                    if (matches.length < 25 && l.toLowerCase().includes(q)) {
                      matches.push(`${full}:${idx + 1}: ${l.trim().slice(0, 160)}`);
                    }
                  });
                } catch {
                  // ignore unreadable file
                }
              }
            }
          };
          walk(dir);
          const permNote = skippedDirs > 0 ? `\n（提示：已跳过 ${skippedDirs} 个无访问权限的子目录）` : '';
          return matches.length > 0 ? `${matches.join('\n')}${permNote}` : `在 ${dir} 中未搜到 "${q}"${permNote}`;
        }
        case 'fs_index_folder': {
          const dir = this.resolveUserPath(String(args.dir || ''));
          const res = this.ctx.memory.indexLocalFolder(dir);
          return `已完成 AOCI 资产索引：扫描 ${res.folder}，共收录 ${res.indexedCount} 个文件（示例：${res.sampleFiles.join(', ')}）。`;
        }
        case 'fs_write_user': {
          const rawP = String(args.path || '').trim();
          const target = expandUserHomePath(rawP);
          const content = String(args.content ?? '');
          // FEAT-7: Snapshot before local file write
          let snapId: string | undefined;
          let backupNote = '已自动留存回滚快照';
          try {
            const snapRes = this.ctx.sentinel.snapshotFileBeforeChange({
              taskId: snapTaskId,
              targetPath: target,
              action: 'write',
              newContent: content,
            });
            snapId = snapRes.snapshot.id;
            if (!snapRes.backedUp) {
              backupNote = `⚠️ 未备份原文件内容（${snapRes.snapshot.skippedBackupReason || '超过备份上限'}）`;
            }
            hooks?.onSnapshotCreated?.(this.ctx.sentinel.listTaskSnapshots(snapTaskId).length);
          } catch {
            backupNote = '⚠️ 回滚快照保存失败';
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, 'utf8');
          if (snapId) {
            this.ctx.sentinel.recordSnapshotAfterChange(snapTaskId, snapId);
          }
          return `✅ 已写入文件：${target}（${content.length} 字符，${backupNote}）`;
        }
        case 'fs_move_rename': {
          const from = expandUserHomePath(String(args.from || ''));
          const to = expandUserHomePath(String(args.to || ''));
          const source = fs.lstatSync(from, { throwIfNoEntry: false });
          if (!source) return `源文件不存在：${from}`;
          const destination = fs.lstatSync(to, { throwIfNoEntry: false });
          if (destination && source.dev === destination.dev && source.ino === destination.ino) {
            return `源文件与目标文件相同，无需移动：${from}`;
          }
          fs.mkdirSync(path.dirname(to), { recursive: true });
          const pending: FileSnapshotRecord[] = [];
          let move: FileSnapshotRecord;
          try {
            // Restore in reverse order: move the original back before restoring an overwritten destination.
            if (destination) {
              const { snapshot } = this.ctx.sentinel.snapshotFileBeforeChange({
                taskId: snapTaskId,
                targetPath: to,
                action: 'write',
              });
              pending.push(snapshot);
              if (!snapshot.backupPath) {
                throw new Error(`无法备份原目标，已中止覆盖：${to}（${snapshot.skippedBackupReason || '不支持备份'}）`);
              }
            }
            move = this.ctx.sentinel.snapshotFileBeforeChange({
              taskId: snapTaskId,
              targetPath: from,
              action: 'move',
              movedToPath: to,
            }).snapshot;
            pending.push(move);
            fs.renameSync(from, to);
          } catch (err) {
            this.ctx.sentinel.discardSnapshots(snapTaskId, pending);
            throw err;
          }
          this.ctx.sentinel.recordSnapshotAfterChange(snapTaskId, move.id);
          hooks?.onSnapshotCreated?.(this.ctx.sentinel.listTaskSnapshots(snapTaskId).length);
          return `✅ 已移动/重命名：${from} → ${to}（已自动留存回滚快照）`;
        }
        case 'fs_delete_permanent': {
          const rawP = String(args.path || '').trim();
          const target = expandUserHomePath(rawP);
          const physicalTarget = resolvePhysicalPath(target);
          const home = resolvePhysicalPath(os.homedir());
          const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
          const relToHome = path.relative(physicalTarget, home);
          const isHomeOrAncestor =
            relToHome === '' || (!relToHome.startsWith('..') && !path.isAbsolute(relToHome));
          const protectedRoots = new Set(
            ['/', '/System', '/Users', '/Applications', '/Library', '/usr', '/bin', '/etc', home, 'C:\\Windows', 'C:\\Users', 'C:\\Program Files']
              .map((p) => norm(resolvePhysicalPath(p)))
          );
          if (!rawP || physicalTarget === path.parse(physicalTarget).root || isHomeOrAncestor || protectedRoots.has(norm(physicalTarget))) {
            return `❌ 禁止删除系统关键目录或主目录：${target}`;
          }
          if (!fs.existsSync(target)) {
            return `文件或目录不存在（无需删除）：${target}`;
          }
          // FEAT-7: Take snapshot before delete & prefer reversible softDeletePath unless permanent===true
          let backupNote = '已留存任务回滚快照';
          try {
            const snapRes = this.ctx.sentinel.snapshotFileBeforeChange({
              taskId: snapTaskId,
              targetPath: target,
              action: 'delete',
            });
            if (!snapRes.backedUp) {
              backupNote = `⚠️ 原文件未留存内容备份（${snapRes.snapshot.skippedBackupReason || '超过备份上限'}）`;
            }
            hooks?.onSnapshotCreated?.(this.ctx.sentinel.listTaskSnapshots(snapTaskId).length);
          } catch {
            backupNote = '⚠️ 回滚快照保存失败';
          }
          if (args.permanent !== true) {
            const softRes = await this.ctx.sentinel.softDeletePath(target);
            if (softRes.trashed) {
              return `✅ 已移入废纸篓（方式：${softRes.method}，可从废纸篓或任务回滚恢复）：${target}`;
            }
            // P0 safety guard: NEVER silently fall through to permanent rmSync when soft-delete fails!
            return `❌ 移入废纸篓失败（方式：${softRes.method || '系统回收站不可用'}），为防误删已中止操作，文件保持原样：${target}。如确认需要永久删除，请显式传入 permanent=true 并再次审批。`;
          }
          fs.rmSync(target, { recursive: true, force: true });
          return `✅ 已永久删除：${target}（${backupNote}）`;
        }
        case 'web_search': {
          return await this.performWebSearch(String(args.query || ''));
        }
        case 'arxiv_search': {
          return await this.performArxivSearch(
            String(args.query || ''),
            Number(args.maxResults || 10),
            String(args.sortBy || 'submittedDate')
          );
        }
        case 'web_fetch': {
          const fetchUrl = String(args.url || '');
          const out = await this.performWebFetch(fetchUrl, Number(args.startChar || 0));
          // TECH-3: Mark CaMeL context taint on external web fetch
          this.ctx.sentinel.markContextTainted(scopeId, `web_fetch 读入外部网页: ${fetchUrl.slice(0, 120)}`);
          return out;
        }
        case 'browser_open': {
          const url = String(args.url || '');
          const out = await this.ctx.browser.performAction({
            action: 'open',
            url,
            headed: args.headed !== undefined ? Boolean(args.headed) : undefined,
          });
          this.ctx.sentinel.markContextTainted(scopeId, `浏览器打开外部网页: ${url.slice(0, 120)}`);
          return out;
        }
        case 'browser_snapshot': {
          const out = await this.ctx.browser.performAction({ action: 'snapshot' });
          this.ctx.sentinel.markContextTainted(scopeId, '浏览器读取外部页面快照');
          return out;
        }
        case 'browser_action': {
          const act = String(args.action || 'snapshot');
          const out = await this.ctx.browser.performAction({
            action: act as any,
            ref: args.ref ? String(args.ref) : undefined,
            selector: args.selector ? String(args.selector) : undefined,
            text: args.text !== undefined ? String(args.text) : undefined,
            key: args.key ? String(args.key) : undefined,
            pressEnter: Boolean(args.pressEnter),
            direction: args.direction === 'up' ? 'up' : 'down',
            amount: args.amount !== undefined ? Number(args.amount) : undefined,
            url: args.url ? String(args.url) : undefined,
            tabIndex: args.tabIndex !== undefined ? Number(args.tabIndex) : undefined,
            ms: args.ms !== undefined ? Number(args.ms) : undefined,
          });
          if (act !== 'close') {
            this.ctx.sentinel.markContextTainted(scopeId, `browser_action 读入外部页面 (${act})`);
          }
          return out;
        }
        case 'browser_browse': {
          const url = String(args.url || '');
          const out = await this.performBrowserBrowse(url, Boolean(args.screenshot), tctx.taskId);
          this.ctx.sentinel.markContextTainted(scopeId, `browser_browse 读入外部网页: ${url.slice(0, 120)}`);
          return out;
        }
        case 'browser_interact': {
          const url = String(args.url || '');
          const out = await this.performBrowserInteract(
            url,
            String(args.action || 'click'),
            args.selector ? String(args.selector) : undefined,
            args.value ? String(args.value) : undefined
          );
          this.ctx.sentinel.markContextTainted(scopeId, `browser_interact 访问外部网页: ${url.slice(0, 120)}`);
          return out;
        }
        case 'artifact_create': {
          let content = typeof args.content === 'string' ? args.content : '';
          if (!content && typeof args.sourceFile === 'string' && args.sourceFile.trim()) {
            const baseDir = resolvePhysicalPath(hooks?.sandboxDir || this.artifactsDir);
            const rawSource = args.sourceFile.trim();
            // P0-2: Enforce physical path check (defeats ~/ , @ prefix, .. traversal, and in-sandbox symlinks!)
            if (!isPathInsideDir(baseDir, rawSource)) {
              return `❌ 安全拦截：sourceFile 仅允许读取当前任务沙盒目录内的真实物理文件（禁止路径穿越、软链穿透或沙盒外路径）。`;
            }
            const expanded = expandToolPath(rawSource);
            const candidate = path.isAbsolute(expanded)
              ? path.resolve(expanded)
              : path.resolve(baseDir, expanded);
            const physicalSource = resolvePhysicalPath(candidate);
            if (!isPathInsideDir(baseDir, physicalSource)) {
              return `❌ 安全拦截：sourceFile 指向沙盒外的物理路径（疑似软链穿透），已阻止读取。`;
            }
            if (!fs.existsSync(physicalSource)) {
              return `❌ sourceFile 不存在：${candidate}`;
            }
            const st = fs.statSync(physicalSource);
            if (!st.isFile()) {
              return `❌ sourceFile 不是普通文件：${candidate}`;
            }
            if (st.size > 20 * 1024 * 1024) {
              return `❌ sourceFile 超过 20MB 构件大小上限（当前 ${(st.size / (1024 * 1024)).toFixed(1)} MB）`;
            }
            content = fs.readFileSync(physicalSource, 'utf8');
          }
          if (!content.trim()) {
            return '❌ artifact_create 必须提供非空的 content 或有效的 sourceFile 文件路径。';
          }
          const rec = this.createArtifact({
            taskId: tctx.taskId,
            title: String(args.title || '未命名构件'),
            kind: (args.kind as ArtifactRecord['kind']) || 'markdown',
            filename: String(args.filename || `report_${Date.now()}.md`),
            content,
          });
          return `✅ 已生成构件「${rec.title}」(ID: ${rec.id})，路径：${rec.relativePath}（共 ${content.length} 字符）`;
        }
        case 'remote_send_message': {
          const channel = String(args.channel || 'all');
          const text = String(args.text || '');
          const results = await this.sendRemoteNotification(channel, text);
          return JSON.stringify(results);
        }
        default:
          return `未知工具: ${toolName}`;
      }
    } catch (err) {
      return `工具执行异常 (${toolName}): ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private async readLocalFileRange(filePath: string, startLine: number, endLine: number): Promise<string> {
    const resolved = this.resolveUserPath(filePath);
    if (!fs.existsSync(resolved)) return `文件不存在: ${resolved}`;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch (err: any) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        return `❌ 无权访问文件：${resolved}（请在系统权限设置中授权访问该路径）`;
      }
      return `❌ 无法读取文件状态 (${resolved}): ${err instanceof Error ? err.message : String(err)}`;
    }

    if (stat.isDirectory()) {
      return `目标路径是目录而非文件（请改用 fs_list 查看目录内容）：${resolved}`;
    }

    const ext = path.extname(resolved).toLowerCase();
    const MAX_TEXT_READ_BYTES = 10 * 1024 * 1024; // 10 MB full-read safety cap
    const LARGE_FILE_PREVIEW_BYTES = 256 * 1024; // 256 KB safe head preview
    const MAX_PDF_BYTES = 50 * 1024 * 1024; // 50 MB PDF cap

    let text = '';
    let truncatedByFileSize = false;
    try {
      if (ext === '.pdf') {
        if (stat.size > MAX_PDF_BYTES) {
          return `❌ PDF 文件过大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB > 50 MB 上限)，请使用 doc_inspect / doc_search_linked 分块检索：${resolved}`;
        }
        const buf = fs.readFileSync(resolved);
        const parsed = await pdfParse(buf);
        text = parsed.text || '';
      } else if (stat.size > MAX_TEXT_READ_BYTES) {
        const fd = fs.openSync(resolved, 'r');
        try {
          const sampleBuf = Buffer.alloc(Math.min(stat.size, LARGE_FILE_PREVIEW_BYTES));
          const bytesRead = fs.readSync(fd, sampleBuf, 0, sampleBuf.length, 0);
          const sliceBuf = sampleBuf.subarray(0, bytesRead);
          if (sliceBuf.subarray(0, 4096).includes(0)) {
            return `文件为二进制文件（大小 ${(stat.size / (1024 * 1024)).toFixed(1)} MB），不支持作为纯文本读取：${resolved}`;
          }
          text = sliceBuf.toString('utf8');
          truncatedByFileSize = true;
        } finally {
          fs.closeSync(fd);
        }
      } else {
        const buf = fs.readFileSync(resolved);
        if (buf.subarray(0, 4096).includes(0)) {
          return `文件为二进制文件（大小 ${(stat.size / 1024).toFixed(1)} KB），不支持作为纯文本读取：${resolved}`;
        }
        text = buf.toString('utf8');
      }
    } catch (err: any) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        return `❌ 无权读取文件：${resolved}（请在系统「隐私与安全性」中授权，或确认文件权限）`;
      }
      return `❌ 读取文件失败 (${resolved}): ${err instanceof Error ? err.message : String(err)}`;
    }

    const lines = text.split('\n');
    const s = Math.max(1, startLine);
    const e = Math.min(lines.length, Math.max(s, endLine));
    const slice = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
    // Allow generous read up to 150K chars (~50K-100K tokens) so Elastic Soft Compaction lets model read whole functions/docs!
    const bounded =
      slice.length > 150_000
        ? slice.slice(0, 150_000) +
          '\n...[单次读取已达 150KB 上限，建议使用 doc_inspect / doc_search_linked（狙击带关联）或 doc_deep_read（通篇滚动精读），也可用 startLine/endLine 分段续读]'
        : slice;
    const largeWarning = truncatedByFileSize
      ? `\n...[⚠️ 原文件过大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，已自动截断仅展示前 256 KB；大文档请优先使用 doc_inspect / doc_search_linked / doc_deep_read]`
      : '';
    return `文件: ${resolved} (共 ${lines.length}${truncatedByFileSize ? '+' : ''} 行，当前显示第 ${s}-${e} 行)\n---\n${bounded}${largeWarning}`;
  }

  private async performArxivSearch(query: string, maxResults = 10, sortBy = 'submittedDate'): Promise<string> {
    const trimmed = query.trim();
    if (!trimmed) return '检索词不能为空';
    const limit = Math.min(25, Math.max(1, maxResults));
    const searchExpr = /(?:all:|ti:|abs:|au:|cat:)/.test(trimmed) ? trimmed : `all:${trimmed}`;
    const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(searchExpr)}&start=0&max_results=${limit}&sortBy=${encodeURIComponent(sortBy)}&sortOrder=descending`;

    const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!resp.ok) return `arXiv 接口请求失败 (${resp.status})`;
    const xml = await resp.text();
    return this.formatArxivAtomXml(xml, url);
  }

  private formatArxivAtomXml(xml: string, sourceUrl: string): string {
    const $ = cheerio.load(xml, { xmlMode: true });
    const entries = $('entry');
    if (entries.length === 0) {
      return `arXiv 未返回匹配的论文记录 (${sourceUrl})`;
    }
    const items: string[] = [];
    entries.each((idx, el) => {
      const e = $(el);
      const idUrl = e.find('id').first().text().trim();
      const title = e.find('title').first().text().replace(/\s+/g, ' ').trim();
      const published = e.find('published').first().text().trim().slice(0, 10);
      const updated = e.find('updated').first().text().trim().slice(0, 10);
      const authors = e
        .find('author > name')
        .map((_, a) => $(a).text().trim())
        .get()
        .slice(0, 8)
        .join(', ');
      const affiliations = e
        .find('author > arxiv\\:affiliation, author > affiliation')
        .map((_, a) => $(a).text().trim())
        .get();
      const summary = e.find('summary').first().text().replace(/\s+/g, ' ').trim();
      const cats = e
        .find('category')
        .map((_, c) => $(c).attr('term') || '')
        .get()
        .filter(Boolean)
        .slice(0, 4)
        .join(', ');

      items.push(
        `### ${idx + 1}. ${title}\n- **链接**: ${idUrl}\n- **发布/更新**: ${published} / ${updated} | **分类**: ${cats}\n- **作者**: ${authors}${affiliations.length ? ` (机构: ${Array.from(new Set(affiliations)).join('; ')})` : ''}\n- **摘要**: ${summary}`
      );
    });
    return `arXiv 检索成功（共 ${entries.length} 篇，按最新排序）：\n\n${items.join('\n\n')}`;
  }

  private decodeBingRedirectUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
        const u = parsed.searchParams.get('u');
        if (u && u.startsWith('a1')) {
          const b64 = u.slice(2).replace(/-/g, '+').replace(/_/g, '/');
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          if (/^https?:\/\//i.test(decoded)) return decoded;
        }
      }
    } catch {
      // ignore invalid URL
    }
    return rawUrl;
  }

  private isSpamSearchResult(title: string, url: string, snippet: string, allowShopping: boolean): boolean {
    const hay = `${title} ${url} ${snippet}`;
    // Filter out notorious Chinese SEO content farms / gossip spam / 360 redirect spam
    if (/(51cg|51瓜|51五一吃瓜|吃瓜|黑料|每日大赛|51meiridasai|51guaa|51-campus|m\.so\.com\/index\.php|so\.com\/s\?|360搜索|博彩|棋牌|色情|菠菜)/i.test(hay)) {
      return true;
    }
    if (!allowShopping && /(pinduoduo\.com|yangkeduo\.com|taobao\.com|tmall\.com|jd\.com)/i.test(url + ' ' + title)) {
      return true;
    }
    return false;
  }

  /**
   * Real multi-channel web search via headless Chrome (Bing + academic/paper enrichment).
   */
  private async performWebSearch(query: string): Promise<string> {
    if (!query.trim()) return '搜索词不能为空';
    const parts: string[] = [];

    const runBingQuery = async (q: string, forceEnglish: boolean) => {
      let page: Awaited<ReturnType<Browser['newPage']>> | null = null;
      try {
        const browser = await this.getSharedBrowser();
        const bingUrl = `https://cn.bing.com/search?q=${encodeURIComponent(q)}${forceEnglish ? '&ensearch=1' : ''}`;
        page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.goto(bingUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 15000,
        });
        await page.waitForSelector('li.b_algo', { timeout: 6000 }).catch(() => {});
        const allowShopping = /比价|购买|淘宝|拼多多|京东|多少钱|价格/.test(q);
        const rawItems = await page.evaluate(() =>
          Array.from(document.querySelectorAll('li.b_algo'))
            .slice(0, 12)
            .map((el) => {
              const link = el.querySelector('h2 a, h2 > a, a[href^="http"]');
              return {
                title: (el.querySelector('h2')?.textContent || link?.textContent || '').trim(),
                url: link?.getAttribute('href') || '',
                snippet: el.querySelector('.b_caption, .b_algoSlug, p')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 260) || '',
              };
            })
            .filter((x) => x.title && x.url && x.url.startsWith('http'))
        );
        return rawItems
          .map((it) => ({ ...it, url: this.decodeBingRedirectUrl(it.url) }))
          .filter((it) => !this.isSpamSearchResult(it.title, it.url, it.snippet, allowShopping))
          .slice(0, 8);
      } finally {
        if (page) await page.close().catch(() => {});
      }
    };

    // 1. Headless Chrome/Edge Bing search (reuses single shared browser + isolated page)
    if (detectSystemBrowser()) {
      try {
        const isEnglishQuery = !/[\u4e00-\u9fff]/.test(query);
        let bingItems = await runBingQuery(query, isEnglishQuery);
        // If Chinese Bing returned mostly filtered SEO spam (<2 clean results), auto-retry international Bing!
        if (bingItems.length < 2 && !isEnglishQuery) {
          const fallbackItems = await runBingQuery(query, true);
          if (fallbackItems.length > bingItems.length) {
            bingItems = fallbackItems;
          }
        }
        if (bingItems.length > 0) {
          parts.push(
            `## 全网搜索结果 (Bing)\n` +
              bingItems
                .map((it, i) => `${i + 1}. **${it.title}**\n   URL: ${it.url}\n   摘要: ${it.snippet}`)
                .join('\n\n')
          );
        }
      } catch (err) {
        parts.push(`Bing 搜索异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. If query relates to academic papers / arXiv / 论文, also add clean arXiv query
    if (/论文|paper|arxiv/i.test(query)) {
      try {
        const stopWords = new Set(['latest', 'recent', 'new', 'paper', 'papers', 'research', 'november', '2026', '2025', 'arxiv']);
        const tokens = query
          .replace(/英伟达/g, 'NVIDIA')
          .replace(/[^\w\s-]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length > 1 && !stopWords.has(w.toLowerCase()));
        const cleanQuery = tokens.slice(0, 3).join(' ');
        if (cleanQuery) {
          const arxivText = await this.performArxivSearch(cleanQuery, 6, 'submittedDate');
          parts.push(`## arXiv 学术补充检索\n${arxivText.slice(0, 4000)}`);
        }
      } catch {
        // ignore secondary enrichment error
      }
    }

    if (parts.length === 0) {
      return `未能获取到关于「${query}」的搜索结果，请尝试精简英文/中文关键词，或直接用 arxiv_search / browser_browse 访问权威来源。`;
    }
    return parts.join('\n\n---\n\n');
  }

  private async performWebFetch(url: string, startChar = 0): Promise<string> {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) return `抓取网页失败 (${resp.status}): ${url}`;
    const ctype = resp.headers.get('content-type') || '';
    const rawBody = await resp.text();

    // Structured XML / Atom / RSS parsing (fixes arXiv XML author/date loss!)
    if (ctype.includes('xml') || rawBody.trimStart().startsWith('<?xml') || rawBody.includes('<feed ')) {
      if (rawBody.includes('arxiv.org') && rawBody.includes('<entry>')) {
        const formatted = this.formatArxivAtomXml(rawBody, url);
        const cacheId = shortId('xml');
        const cacheFile = path.join(this.webCacheDir, `${cacheId}.txt`);
        fs.writeFileSync(cacheFile, formatted, 'utf8');
        return `XML 解析成功 | 本地完整坐标: file:${cacheFile}\n\n${formatted.slice(startChar, startChar + 8000)}`;
      }
    }

    const $ = cheerio.load(rawBody);
    $('script, style, nav, footer, noscript').remove();
    const title = $('title').text().trim();
    let cleanText = $('body').text().replace(/\s+/g, ' ').trim();

    // Auto fallback to headless Chrome/Edge if page looks JS-rendered (< 300 chars)
    if (cleanText.length < 300 && detectSystemBrowser()) {
      try {
        return await this.performBrowserBrowse(url, false);
      } catch {
        // fallback to whatever cheerio extracted
      }
    }

    const cacheId = shortId('web');
    const cacheFile = path.join(this.webCacheDir, `${cacheId}.txt`);
    fs.writeFileSync(cacheFile, `URL: ${url}\nTITLE: ${title}\n\n${cleanText}`, 'utf8');

    const excerpt = cleanText.slice(startChar, startChar + 6000);
    return `网页标题: ${title}\n全文长度: ${cleanText.length} 字符 | 本地原文坐标: file:${cacheFile}\n--- 节选 (${startChar}..${startChar + excerpt.length}) ---\n${excerpt}`;
  }

  private async performBrowserBrowse(url: string, takeScreenshot: boolean, taskId?: string): Promise<string> {
    if (!detectSystemBrowser()) {
      return `未检测到本机 Chrome / Edge / Chromium 浏览器，已回退建议改用 web_fetch。`;
    }
    const browser = await this.getSharedBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(800);
      const title = await page.title();
      const text = await page.evaluate(() => document.body?.innerText || '');

      let screenshotInfo = '';
      if (takeScreenshot) {
        const filename = `shot_${Date.now()}.png`;
        const outPath = path.join(this.artifactsDir, filename);
        await page.screenshot({ path: outPath, fullPage: false });
        const rec = this.registerExistingArtifact({
          taskId,
          title: `网页截图: ${title || url}`,
          kind: 'image',
          filePath: outPath,
          relativePath: `artifacts/${filename}`,
        });
        screenshotInfo = `\n已保存截图构件 ID: ${rec.id} (${rec.relativePath})`;
      }

      return `浏览器访问成功：${title}\nURL: ${url}${screenshotInfo}\n--- 页面文本节选 ---\n${text.replace(/\n{3,}/g, '\n\n').slice(0, 6000)}`;
    } finally {
      await page.close().catch(() => {});
    }
  }

  private async performBrowserInteract(url: string, action: string, selector?: string, value?: string): Promise<string> {
    const detected = detectSystemBrowser();
    if (!detected) {
      return `未检测到本机 Chrome / Edge / Chromium 浏览器`;
    }
    const browser = await chromium.launch({
      executablePath: detected.executablePath,
      headless: true,
      args: ['--no-sandbox'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      if (action === 'click' && selector) await page.click(selector, { timeout: 10000 });
      if (action === 'fill' && selector) await page.fill(selector, value || '', { timeout: 10000 });
      if (action === 'submit' && selector) await page.press(selector, 'Enter');
      await page.waitForTimeout(800);
      const title = await page.title();
      return `✅ 已在页面「${title}」完成交互动作 ${action}`;
    } finally {
      await browser.close();
    }
  }

  createArtifact(input: {
    taskId?: string;
    title: string;
    kind: ArtifactRecord['kind'];
    filename: string;
    content: string;
  }): ArtifactRecord {
    const safeName = `${Date.now()}_${input.filename.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_')}`;
    const filePath = path.join(this.artifactsDir, safeName);
    fs.writeFileSync(filePath, input.content, 'utf8');
    return this.registerExistingArtifact({
      taskId: input.taskId,
      title: input.title,
      kind: input.kind,
      filePath,
      relativePath: `artifacts/${safeName}`,
      previewText: input.content.slice(0, 240),
    });
  }

  private registerExistingArtifact(input: Omit<ArtifactRecord, 'id' | 'createdAt'>): ArtifactRecord {
    const rec: ArtifactRecord = {
      id: shortId('art'),
      createdAt: new Date().toISOString(),
      ...input,
    };
    this.artifacts.push(rec);
    this.saveArtifacts();
    this.emit('artifact:created', rec);
    return rec;
  }

  async sendRemoteNotification(channel: string, text: string): Promise<Record<string, string>> {
    const cfg = this.ctx.llm.getConfig().remote;
    const out: Record<string, string> = {};

    if ((channel === 'all' || channel === 'telegram') && cfg.telegram.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${cfg.telegram.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: cfg.telegram.chatId, text }),
        });
        out.telegram = r.ok ? 'sent' : `error_${r.status}`;
      } catch (e) {
        out.telegram = String(e);
      }
    }

    if ((channel === 'all' || channel === 'feishu') && cfg.feishu.enabled) {
      try {
        if (cfg.feishu.mode === 'app' && cfg.feishu.appId && cfg.feishu.appSecret && cfg.feishu.defaultReceiveId) {
          const r = await sendFeishuAppMessage(
            cfg.feishu.appId,
            cfg.feishu.appSecret,
            cfg.feishu.defaultReceiveId,
            cfg.feishu.defaultReceiveIdType || 'open_id',
            text
          );
          out.feishu = r.ok ? 'sent' : `error_${r.status}`;
        } else if (cfg.feishu.webhookUrl) {
          const payload: Record<string, unknown> = { msg_type: 'text', content: { text } };
          if (cfg.feishu.signSecret) {
            const timestamp = String(Math.floor(Date.now() / 1000));
            payload.timestamp = timestamp;
            payload.sign = computeFeishuWebhookSign(timestamp, cfg.feishu.signSecret);
          }
          const r = await fetch(cfg.feishu.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          out.feishu = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.feishu = String(e);
      }
    }

    if ((channel === 'all' || channel === 'qq') && cfg.qq?.enabled) {
      try {
        if (cfg.qq.mode === 'official' && cfg.qq.appId && cfg.qq.clientSecret && cfg.qq.defaultOpenid) {
          const r = await sendQqOfficialMessage({
            appId: cfg.qq.appId,
            clientSecret: cfg.qq.clientSecret,
            sandbox: cfg.qq.sandbox,
            targetType: cfg.qq.targetType === 'group' ? 'group' : 'c2c',
            openid: cfg.qq.defaultOpenid,
            content: text,
          });
          out.qq = r.ok ? 'sent' : `error_${r.status}`;
        } else if (cfg.qq.mode === 'onebot' && cfg.qq.onebotApiUrl && cfg.qq.targetId) {
          const apiBase = cfg.qq.onebotApiUrl.replace(/\/+$/, '');
          const isGroup = cfg.qq.targetType === 'group';
          const endpoint = isGroup ? `${apiBase}/send_group_msg` : `${apiBase}/send_private_msg`;
          const payload = isGroup
            ? { group_id: Number(cfg.qq.targetId) || cfg.qq.targetId, message: text }
            : { user_id: Number(cfg.qq.targetId) || cfg.qq.targetId, message: text };
          const r = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(cfg.qq.accessToken ? { Authorization: `Bearer ${cfg.qq.accessToken}` } : {}),
            },
            body: JSON.stringify(payload),
          });
          out.qq = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.qq = String(e);
      }
    }

    if ((channel === 'all' || channel === 'wechat') && cfg.wechat?.enabled) {
      try {
        if (cfg.wechat.mode === 'clawbot') {
          const r = await (this.ctx as any).bridges?.sendWechatClawbotText(text);
          out.wechat = r?.ok ? 'sent' : r?.detail || 'clawbot_not_connected';
        } else if (cfg.wechat.mode === 'wecom_app' && cfg.wechat.corpId && cfg.wechat.corpSecret && cfg.wechat.agentId) {
          const r = await sendWeComAppMessage({
            corpId: cfg.wechat.corpId,
            corpSecret: cfg.wechat.corpSecret,
            agentId: cfg.wechat.agentId,
            toUser: cfg.wechat.defaultToUser || '@all',
            content: text,
          });
          out.wechat = r.ok ? 'sent' : `error_${r.errcode ?? r.status}`;
        } else if (cfg.wechat.webhookUrl) {
          const payload =
            cfg.wechat.mode === 'wecom_webhook'
              ? { msgtype: 'text', text: { content: text } }
              : { source: 'timeheron', mode: cfg.wechat.mode, text, token: cfg.wechat.token || undefined, timestamp: new Date().toISOString() };
          const r = await fetch(cfg.wechat.webhookUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(cfg.wechat.token ? { 'x-timeheron-token': cfg.wechat.token } : {}),
            },
            body: JSON.stringify(payload),
          });
          out.wechat = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.wechat = String(e);
      }
    }

    if ((channel === 'all' || channel === 'openclaw') && cfg.openclaw.enabled && cfg.openclaw.webhookUrl) {
      try {
        const r = await fetch(cfg.openclaw.webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.openclaw.secret
              ? { 'x-timeheron-secret': cfg.openclaw.secret, 'x-muse-secret': cfg.openclaw.secret }
              : {}),
          },
          body: JSON.stringify({ source: 'timeheron', text, timestamp: new Date().toISOString() }),
        });
        out.openclaw = r.ok ? 'sent' : `error_${r.status}`;
      } catch (e) {
        out.openclaw = String(e);
      }
    }

    if (Object.keys(out).length === 0) {
      out.status = '未启用任何外部推送通道（可在「巡检与远程」页配置 QQ / 微信 / 飞书 / Telegram / OpenClaw）';
    }
    return out;
  }
}
