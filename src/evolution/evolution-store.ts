/**
 * 挑战者参数包存储：优先 PostgreSQL app_settings 键值表（与全局设置
 * 同一持久化口径），未启用 PG 时降级 data/evolution-challengers.json 文件。
 * 只负责读写列表，不做业务判断（晋升/丢弃在 EvolutionService）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { PostgresRepository } from "../persistence/postgres-repository.js";
import type { EvolutionChallenger } from "./evolution-types.js";

/** app_settings 表里挑战者列表的行键。 */
export const EVOLUTION_CHALLENGERS_KEY = "evolution_challengers";
/** 最多保留的挑战者包数，超出丢弃最旧的已处理（promoted/discarded）记录。 */
const MAX_CHALLENGERS = 20;

export class EvolutionStore {
  public constructor(
    private readonly repository: PostgresRepository | null,
    private readonly filePath: string = path.resolve(process.cwd(), "data/evolution-challengers.json"),
  ) {}

  /** 读取全部挑战者（新到旧）；无记录或坏数据返回空数组，不崩页面。 */
  public async loadAll(): Promise<EvolutionChallenger[]> {
    try {
      const raw = this.repository
        ? await this.repository.loadAppSetting(EVOLUTION_CHALLENGERS_KEY)
        : JSON.parse(await fs.readFile(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter((item): item is EvolutionChallenger =>
        Boolean(item) && typeof (item as EvolutionChallenger).id === "string"
        && typeof (item as EvolutionChallenger).params === "object");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`挑战者参数包读取失败，按空列表处理：${error instanceof Error ? error.message : String(error)}`);
      }
      return [];
    }
  }

  /** 保存完整列表（整体覆盖，调用方已做增删改）；超出上限裁掉最旧已处理记录。 */
  public async saveAll(challengers: EvolutionChallenger[]): Promise<void> {
    let trimmed = challengers;
    if (trimmed.length > MAX_CHALLENGERS) {
      const pending = trimmed.filter((item) => item.status === "pending");
      const processed = trimmed.filter((item) => item.status !== "pending");
      trimmed = [...pending, ...processed.slice(0, Math.max(0, MAX_CHALLENGERS - pending.length))]
        .sort((a, b) => b.createdAt - a.createdAt);
    }
    if (this.repository) {
      await this.repository.saveAppSetting(EVOLUTION_CHALLENGERS_KEY, trimmed);
      return;
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(trimmed, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, this.filePath);
  }
}
