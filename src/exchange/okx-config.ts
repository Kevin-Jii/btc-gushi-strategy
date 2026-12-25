/**
 * OKX 配置：demo/live 模式、交易对与杠杆等环境装配。
 *  * 主要 class：OkxConfigFactory。live 必须显式确认变量，防止误上实盘。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import { ChartInterval } from "./interval.js";

/** OKX 的运行环境；demo 使用 OKX 模拟盘，live 使用真实现货账户。 */
export type OkxMode = "demo" | "live";

export interface OkxConfig {
  mode: OkxMode;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  instId: string;
  interval: string;
  bar: string;
  quoteAsset: string;
  positionFraction: number;
  strategy: StrategyConfig;
  instrumentType: "SWAP" | "SPOT";
}

/**
 * OKX 配置工厂：从环境变量装配 demo/live 配置并做必填校验；live 必须显式确认变量，防止误上实盘。
 */
export class OkxConfigFactory {
private static required(name: string, value: string | undefined): string {
  if (!value || value.trim() === "") throw new Error(`${name} is required`);
  return value.trim();
}

private static numberEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a finite number`);
  return parsed;
}

/** 从环境变量读取 OKX 配置；真实盘需要精确确认字符串。 */
public static createOkxConfig(
  env: NodeJS.ProcessEnv = process.env,
  strategy: StrategyConfig,
): OkxConfig {
  const mode = (env.OKX_MODE ?? "demo").toLowerCase();
  if (mode !== "demo" && mode !== "live") throw new Error("OKX_MODE must be demo or live");
  if (mode === "live" && env.OKX_LIVE_CONFIRM !== "I_UNDERSTAND_LIVE_TRADING") {
    throw new Error("OKX live trading requires OKX_LIVE_CONFIRM=I_UNDERSTAND_LIVE_TRADING");
  }
  const positionFraction = OkxConfigFactory.numberEnv("OKX_POSITION_FRACTION", env.OKX_POSITION_FRACTION, strategy.targetPercent);
  if (positionFraction <= 0 || positionFraction > 1) throw new Error("OKX_POSITION_FRACTION must be in the range (0, 1]");
  const instrumentType = (env.OKX_INSTRUMENT_TYPE ?? "SWAP").trim().toUpperCase();
  if (instrumentType !== "SWAP" && instrumentType !== "SPOT") throw new Error("OKX_INSTRUMENT_TYPE must be SWAP or SPOT");
  const instId = (env.OKX_INST_ID ?? (instrumentType === "SWAP" ? "BTC-USDT-SWAP" : "BTC-USDT")).trim().toUpperCase();
  // 周期走统一白名单校验（含 1m）；非法值启动时就明确报错，不等订阅时崩。
  const interval = ChartInterval.normalize(env.OKX_INTERVAL ?? "1d");
  return {
    mode,
    apiKey: OkxConfigFactory.required("OKX_API_KEY", env.OKX_API_KEY),
    apiSecret: OkxConfigFactory.required("OKX_API_SECRET", env.OKX_API_SECRET),
    passphrase: OkxConfigFactory.required("OKX_API_PASSPHRASE", env.OKX_API_PASSPHRASE),
    instId,
    interval,
    bar: (env.OKX_BAR ?? OkxConfigFactory.intervalToBar(interval)).trim(),
    quoteAsset: (env.OKX_QUOTE_ASSET ?? instId.split("-")[1] ?? "USDT").trim().toUpperCase(),
    positionFraction,
    strategy,
    instrumentType,
  };
}

private static intervalToBar(interval: string): string {
  // 统一走 ChartInterval；旧实现 toLowerCase 会把 1M（月）误判成 1m（分钟）。
  return ChartInterval.toBar(interval);
}
}

export const createOkxConfig = OkxConfigFactory.createOkxConfig;
