/**
 * 全局设置存储：优先 PostgreSQL（app_settings 键值表），
 * 未启用 PostgreSQL 时降级为项目 data/global-settings.json 文件，
 * 与策略实例同一口径，保证设置页改动重启不丢。
 * 本类只负责读写，校验与守卫判定在 GlobalTradingSettingsModel。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { GlobalTradingSettingsModel, type GlobalTradingSettings } from "../control/global-trading-settings.js";
import type { PostgresRepository } from "./postgres-repository.js";

/** app_settings 表里全局设置的行键。 */
export const GLOBAL_SETTINGS_KEY = "global_trading_settings";

export class GlobalSettingsStore {
  /**
   * @param repository PostgreSQL 仓储；为 null 时走 JSON 文件降级。
   * @param filePath 降级文件路径，默认项目 data/global-settings.json。
   */
  public constructor(
    private readonly repository: PostgresRepository | null,
    private readonly filePath: string = path.resolve(process.cwd(), "data/global-settings.json"),
  ) {}

  /** 读取设置；从未保存过返回默认值（全部放行，与加设置页前行为一致）。 */
  public async load(): Promise<GlobalTradingSettings> {
    if (this.repository) {
      const stored = await this.repository.loadAppSetting(GLOBAL_SETTINGS_KEY);
      return GlobalTradingSettingsModel.fromStored(stored);
    }
    try {
      const text = await fs.readFile(this.filePath, "utf8");
      return GlobalTradingSettingsModel.fromStored(JSON.parse(text) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`全局设置文件读取失败，按默认设置处理：${error instanceof Error ? error.message : String(error)}`);
      }
      return GlobalTradingSettingsModel.defaults();
    }
  }

  /** 保存完整设置（整体覆盖，调用方已做合并校验）。 */
  public async save(settings: GlobalTradingSettings): Promise<void> {
    if (this.repository) {
      await this.repository.saveAppSetting(GLOBAL_SETTINGS_KEY, settings);
      return;
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, this.filePath);
  }
}
