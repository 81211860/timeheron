import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { IdeaCard } from '../types.js';
import { extractJson, shortId, todayDateStr } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    ideas: ProactiveIdeasService;
  }
}

export interface ProactivePluginConfig {
  dataDir: string;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export class ProactiveIdeasService extends Service {
  static inject = ['llm', 'memory', 'orchestrator'];

  private ideasPath: string;
  private ideas: IdeaCard[] = [];
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();

  constructor(ctx: Context, public config: ProactivePluginConfig) {
    super(ctx, 'ideas');
    this.ideasPath = path.join(config.dataDir, 'ideas.json');
    this.loadIdeas();

    // P1-18: Manage polling interval cleanly via Cordis ctx.effect so shutdown never leaks timers
    ctx.effect(() => {
      this.disposed = false;
      this.startScheduler();
      return () => {
        this.disposed = true;
        this.stopScheduler();
      };
    });
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) {
      try {
        fn({ type, data });
      } catch {
        // ignore listener errors
      }
    }
    try {
      (this.ctx as any).emit?.(type, data);
    } catch {
      // ignore Cordis event bus errors
    }
  }

  private loadIdeas(): void {
    if (!fs.existsSync(this.ideasPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.ideasPath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.ideas = parsed as IdeaCard[];
      }
    } catch {
      this.ideas = [];
    }
  }

  private saveIdeas(): void {
    try {
      writeJsonAtomic(this.ideasPath, this.ideas);
    } catch {
      // ignore disk errors
    }
  }

  listIdeas(): IdeaCard[] {
    return this.ideas.filter((i) => i.status === 'active').slice(-5).reverse();
  }

  listAllIdeas(): IdeaCard[] {
    return [...this.ideas].reverse();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  startScheduler(): void {
    this.stopScheduler();
    if (this.disposed) return;
    const cfg = this.ctx.llm.getConfig().proactive;
    if (!cfg.enabled) return;
    // P2-20: Align minimum patrol interval to 5 minutes (matching frontend settings)
    const minutes = Math.max(5, Number(cfg.intervalMinutes) || 5);
    const ms = minutes * 60 * 1000;
    this.timer = setInterval(() => {
      if (this.disposed) return;
      // Quiet-when-idle guard: if 3+ unread active ideas are already waiting, don't burn LLM tokens or spam duplicates!
      if (this.listIdeas().length >= 3) return;
      void this.runPatrolNow(false);
    }, ms);
    this.timer.unref?.();
  }

  async runPatrolNow(manual = true): Promise<IdeaCard[]> {
    const activeTitles = new Set(this.listIdeas().map((i) => i.title.trim()));
    if (!manual && activeTitles.size >= 3) {
      return [];
    }
    const cfg = this.ctx.llm.getConfig().proactive;
    const root = this.ctx.memory.readRoot();
    const projects = this.ctx.memory.readVolume('projects');
    const prefs = this.ctx.memory.readVolume('preferences');
    const episodes = this.ctx.memory.readVolume('episodes');

    const prompt = `你是「TimeHeron（时间鹤）私人助理」的克制型早间/定时巡检员。
当前日期：${todayDateStr()}
主人关注主题：${cfg.watchedTopics.join('；') || '日常工作效率与重要待办'}

请根据以下《个人认知地图》，为主人提出 **1 到 2 条** 真正贴心、可立即由后台员工执行的「主动提议（Idea）」。
不要空泛鸡汤，每条必须具体、克制、有可执行的后台任务目标。

## L0 总目录
${root.slice(0, 1500)}

## L1 项目卷
${projects.slice(0, 1500)}

## L1 偏好与经历
${prefs.slice(0, 1000)}
${episodes.slice(0, 1000)}

请仅返回 JSON 数组：
[
  {
    "title": "简短提议标题（不超过16字）",
    "description": "一句话说明为什么现在建议做这件事（温和贴心）",
    "suggestedGoal": "如果主人点击【去办】，后台员工要执行的具体完整任务目标",
    "reason": "触发依据（如：关注主题 / 项目进展）"
  }
]`;

    try {
      const res = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.4,
        maxTokens: 1200,
      });

      const arr = extractJson<Array<{ title: string; description: string; suggestedGoal: string; reason: string }>>(
        res.content
      );

      if (Array.isArray(arr) && arr.length > 0) {
        const created: IdeaCard[] = [];
        for (const item of arr.slice(0, 3)) {
          if (!item.title || !item.suggestedGoal) continue;
          const cleanTitle = item.title.trim();
          if (activeTitles.has(cleanTitle)) continue;
          activeTitles.add(cleanTitle);
          const card: IdeaCard = {
            id: shortId('idea'),
            title: cleanTitle,
            description: item.description || cleanTitle,
            suggestedGoal: item.suggestedGoal,
            reason: item.reason || '主动巡检建议',
            status: 'active',
            createdAt: new Date().toISOString(),
          };
          this.ideas.push(card);
          created.push(card);
        }
        if (created.length > 0) {
          this.saveIdeas();
          this.emit('ideas:updated', this.listIdeas());
        }
        return created;
      }
    } catch (err) {
      console.warn('[ProactiveIdeas] patrol failed:', err instanceof Error ? err.message : err);
    }

    // Fallback deterministic idea only when manual or no identical active fallback exists
    const fallbackTitle = `整理「${cfg.watchedTopics[0] || '近期关注'}」每日简报`;
    if (activeTitles.has(fallbackTitle)) {
      return [];
    }
    const fallback: IdeaCard = {
      id: shortId('idea'),
      title: fallbackTitle,
      description: '我巡检了你的关注列表与近期备忘，可以帮你快速搜集最新动态并写成一页简报。',
      suggestedGoal: `围绕「${cfg.watchedTopics[0] || 'AI Agent 最新进展'}」进行联网调研，整理要点并生成一份简明 Markdown 简报构件。`,
      reason: '定时主动巡检',
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    this.ideas.push(fallback);
    this.saveIdeas();
    this.emit('ideas:updated', this.listIdeas());
    return [fallback];
  }

  acceptIdea(id: string): { idea: IdeaCard; taskId: string } | null {
    const idea = this.ideas.find((i) => i.id === id);
    if (!idea) return null;

    const task = this.ctx.orchestrator.spawnTask({
      title: idea.title,
      goal: idea.suggestedGoal,
      source: 'idea',
    });
    idea.status = 'accepted';
    idea.taskId = task.id;
    this.saveIdeas();
    this.emit('ideas:updated', this.listIdeas());
    return { idea, taskId: task.id };
  }

  dismissIdea(id: string): boolean {
    const idea = this.ideas.find((i) => i.id === id);
    if (!idea) return false;
    idea.status = 'dismissed';
    this.saveIdeas();
    this.emit('ideas:updated', this.listIdeas());
    return true;
  }
}
