/**
 * 策略实例存储：优先 PostgreSQL（strategy_instances 表），
 * 未启用 PostgreSQL 时降级为项目 data/strategy-instances.json 文件，
 * 保证策略页新增/编辑在两种部署下都能持久化、重启不丢。
 *
 * 本类只负责读写整表列表，不做业务校验（校验在 StrategyInstanceModel），
 * 也不决定谁在运行（运行接线在 DashboardRuntime）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { StrategyInstanceModel, type StrategyInstance } from "../strategies/strategy-instance.js";
import type { PostgresRepository } from "./postgres-repository.js";

export class StrategyInstanceStore {
  /**
   * @param repository PostgreSQL 仓储；为 null 时走 JSON 文件降级。
   * @param filePath 降级文件路径，默认项目 data/strategy-instances.json。
   */
  public constructor(
    private readonly repository: PostgresRepository | null,
    private readonly filePath: string = path.resolve(process.cwd(), "data/strategy-instances.json"),
  ) {}

  /** 读取全部实例；存储为空返回空数组，由上层决定是否种默认实例。坏数据行跳过不崩。 */
  public async loadAll(): Promise<StrategyInstance[]> {
    if (this.repository) return this.repository.loadStrategyInstances();
    try {
      const text = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((row) => StrategyInstanceModel.fromStored(row))
        .filter((item): item is StrategyInstance => item !== null);
    } catch (error) {
      // 文件不存在是首次启动的正常情况；其他错误（如 JSON 损坏）也按空处理并留日志线索，
      // 上层会种默认实例覆盖，避免策略页因一份坏文件整体不可用。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`策略实例文件读取失败，按空列表处理：${error instanceof Error ? error.message : String(error)}`);
      }
      return [];
    }
  }

  /** 保存单个实例（新增或更新同一入口，按 id upsert）。 */
  public async save(instance: StrategyInstance): Promise<void> {
    if (this.repository) {
      await this.repository.saveStrategyInstance(instance);
      return;
    }
    const all = await this.loadAll();
    const index = all.findIndex((item) => item.id === instance.id);
    if (index >= 0) all[index] = instance;
    else all.push(instance);
    await this.writeFile(all);
  }

  /** 删除单个实例；不存在也视为成功，删除操作保持幂等。 */
  public async remove(id: string): Promise<void> {
    if (this.repository) {
      await this.repository.deleteStrategyInstance(id);
      return;
    }
    const all = (await this.loadAll()).filter((item) => item.id !== id);
    await this.writeFile(all);
  }

  /** 降级文件整体重写：先写临时文件再改名，避免写一半进程退出留下半份 JSON。 */
  private async writeFile(all: StrategyInstance[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(all, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, this.filePath);
  }
}
