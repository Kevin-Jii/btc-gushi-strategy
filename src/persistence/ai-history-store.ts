/**
 * AI 历史存储：审核/聊天/数学分析/交易复盘统一落库，历史抽屉分页读取。
 * 优先 PostgreSQL ai_history 表；未启用 PG 时降级 data/ai-history.json 文件
 * （原子写、最多保留 1000 条），与策略实例/全局设置同一口径，重启不丢。
 * 旧内存历史（数学分析最近 10 条）进程重启即失、无从迁移；旧 PG 审核/复盘表
 * 在启动时幂等回填本表（确定性 id，重复执行不重复）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AiHistoryKind, AiHistoryQuery, AiHistoryRecord } from "./persistence-types.js";
import type { PostgresRepository } from "./postgres-repository.js";

/** 新增历史入参：id/时间可缺省由存储生成，回填旧数据时传确定性 id 与原时间。 */
export interface AiHistoryInput {
  id?: string;
  kind: AiHistoryKind;
  createdAt?: number;
  symbol?: string;
  interval?: string;
  title: string;
  prompt?: string;
  summary?: string;
  conclusion?: string;
  confidence?: number | null;
  model?: string;
  payload: unknown;
}

export class AiHistoryStore {
  /**
   * @param repository PostgreSQL 仓储；为 null 时走 JSON 文件降级。
   * @param filePath 降级文件路径，默认项目 data/ai-history.json。
   */
  public constructor(
    private readonly repository: PostgresRepository | null,
    private readonly filePath: string = path.resolve(process.cwd(), "data/ai-history.json"),
  ) {}

  /** 追加一条历史并返回完整记录；保存失败抛错由调用方记日志，不阻断交易主流程。 */
  public async append(input: AiHistoryInput): Promise<AiHistoryRecord> {
    const record: AiHistoryRecord = {
      id: input.id ?? randomUUID(),
      kind: input.kind,
      createdAt: input.createdAt ?? Date.now(),
      symbol: input.symbol ?? "",
      interval: input.interval ?? "",
      title: input.title,
      prompt: input.prompt ?? "",
      summary: input.summary ?? "",
      conclusion: input.conclusion ?? "",
      confidence: typeof input.confidence === "number" && Number.isFinite(input.confidence) ? input.confidence : null,
      model: input.model ?? "",
      payload: input.payload ?? {},
    };
    if (this.repository) {
      await this.repository.saveAiHistory(record);
      return record;
    }
    const items = await this.readFile();
    if (!items.some((item) => item.id === record.id)) {
      items.unshift(record);
      await this.writeFile(items.slice(0, 1000));
    }
    return record;
  }

  /** 分页列表（新到旧）+ 总数；kind 可选过滤。 */
  public async list(query: AiHistoryQuery = {}): Promise<{ items: AiHistoryRecord[]; total: number }> {
    if (this.repository) return this.repository.loadAiHistory(query);
    const limit = Math.max(1, Math.min(Math.floor(query.limit ?? 20), 100));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const all = (await this.readFile()).filter((item) => !query.kind || item.kind === query.kind);
    return { items: all.slice(offset, offset + limit), total: all.length };
  }

  /** 详情：按 id 取一条，不存在返回 null。 */
  public async get(id: string): Promise<AiHistoryRecord | null> {
    if (this.repository) return this.repository.loadAiHistoryById(id);
    return (await this.readFile()).find((item) => item.id === id) ?? null;
  }

  /** 删除单条，返回是否删到。 */
  public async delete(id: string): Promise<boolean> {
    if (this.repository) return this.repository.deleteAiHistory(id);
    const items = await this.readFile();
    const next = items.filter((item) => item.id !== id);
    if (next.length === items.length) return false;
    await this.writeFile(next);
    return true;
  }

  /** 清空全部，返回删除条数（调用方须先二次确认）。 */
  public async clear(): Promise<number> {
    if (this.repository) return this.repository.clearAiHistory();
    const items = await this.readFile();
    await this.writeFile([]);
    return items.length;
  }

  /**
   * 旧 PG 审核/复盘表回填：仅 PG 模式执行，确定性 id + ON CONFLICT 忽略，
   * 每次启动可安全重复；返回尝试回填条数。文件模式无旧表，直接返回 0。
   */
  public async migrateLegacy(): Promise<number> {
    if (!this.repository) return 0;
    let count = 0;
    for (const review of await this.repository.loadAiReviews({ limit: 200 })) {
      await this.append({
        id: `legacy-review-${review.id}`, kind: "review", createdAt: review.generatedAt,
        symbol: review.symbol, interval: review.interval, title: `AI 审核 · ${review.strategyName}`,
        prompt: "策略信号审核（旧记录回填）", summary: review.result.summary,
        conclusion: review.result.recommendation, confidence: review.result.confidence,
        model: review.result.model, payload: review.result,
      });
      count += 1;
    }
    for (const item of await this.repository.loadTradeOutcomeReviews(200)) {
      await this.append({
        id: `legacy-outcome-${item.id}`, kind: "outcome", createdAt: item.review.reviewedAt,
        symbol: item.symbol, interval: item.interval, title: "AI 交易复盘",
        prompt: "平仓后自动复盘（旧记录回填）", summary: item.review.summary,
        conclusion: item.review.outcome, confidence: item.review.confidence,
        payload: item.review,
      });
      count += 1;
    }
    return count;
  }

  /** 读降级文件；不存在/损坏按空历史处理并警告，不让页面打不开。 */
  private async readFile(): Promise<AiHistoryRecord[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as AiHistoryRecord[]).filter((item) => item && typeof item.id === "string") : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`AI 历史文件读取失败，按空历史处理：${error instanceof Error ? error.message : String(error)}`);
      }
      return [];
    }
  }

  /** 原子写降级文件：先写临时文件再改名，防写一半断电损坏。 */
  private async writeFile(items: AiHistoryRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(items, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, this.filePath);
  }
}
