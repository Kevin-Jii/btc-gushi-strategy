/**
 * OKX 配置：只跑实盘（模拟盘已取消），交易对与杠杆等环境装配。
 * 主要 class：OkxConfigFactory。实盘必须显式确认变量，防止误启动真实资金交易。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import { ChartInterval } from "./interval.js";

/** OKX 运行环境固定为实盘；保留字面量类型供状态回传与订单落库标识。 */
export type OkxMode = "live";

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
 * OKX 配置工厂：从环境变量装配实盘配置并做必填校验；必须显式确认变量，防止误启动。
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
  // 模拟盘已取消：OKX_MODE 不再需要；若仍设为 demo 等非 live 值，明确报错而不是静默切环境。
  const legacyMode = env.OKX_MODE?.trim().toLowerCase();
  if (legacyMode && legacyMode !== "live") {
    throw new Error("模拟盘已取消，本项目只跑实盘：请删除 .env 中的 OKX_MODE，填实盘 API Key，并设置 OKX_LIVE_CONFIRM=I_UNDERSTAND_LIVE_TRADING");
  }
  // 安全确认保留：没有这一行不启动，避免误用真实资金。
  if (env.OKX_LIVE_CONFIRM !== "I_UNDERSTAND_LIVE_TRADING") {
    throw new Error("只跑实盘且未确认：请在 .env 中加一行 OKX_LIVE_CONFIRM=I_UNDERSTAND_LIVE_TRADING（确认使用真实资金）后再启动");
  }
  const mode: OkxMode = "live";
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
