/**
 * 行情数据服务：CSV K线加载校验与指标批量计算。
 *  * 主要 class：MarketDataService。指标只用当前及历史数据，杜绝未来函数。
 */
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { StrategyConfigValidator, type StrategyConfig } from "../config/strategy.config.js";
import { calculateBias, calculateMA } from "../indicators/moving-average.js";
import {
  calculatePreviousExtreme,
  calculatePreviousVolumeMA,
} from "../indicators/volume.js";
import type { Candle, IndicatorData } from "./types.js";

/** 读取约定格式的 BTC/USDT CSV，并校验每个数值字段。 */
/**
 * 行情数据服务：CSV K线加载校验与指标批量计算。指标只用当前及历史K线，杜绝未来函数；供回测与策略引擎共用。
 */
export class MarketDataService {
public static loadCandlesFromCsv(filePath: string): Candle[] {
  return MarketDataService.loadCandlesFromCsvContent(fs.readFileSync(filePath, "utf8"));
}

public static loadCandlesFromCsvContent(content: string): Candle[] {
  const rows = parse(content, {
    bom: true,
    columns: true,
    skip_empty_lines: true,
    trim: true,
  }) as Record<string, string>[];
  const candles = rows.map((row, index): Candle => {
    const rawTimestamp = (row.timestamp ?? "").trim();
    const numericTimestamp = Number(rawTimestamp);
    let timestamp = Number.isFinite(numericTimestamp) && rawTimestamp !== ""
      ? numericTimestamp
      : Date.parse(rawTimestamp);
    // 交易所导出数据常用 Unix 秒，而浏览器日期通常使用毫秒。
    if (Number.isFinite(timestamp) && timestamp > 0 && timestamp < 1_000_000_000_000) {
      timestamp *= 1000;
    }
    const candle: Candle = {
      timestamp,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume),
    };
    if (!Number.isFinite(candle.timestamp) || [candle.open, candle.high, candle.low, candle.close, candle.volume].some((value) => !Number.isFinite(value))) {
      throw new Error(`Invalid candle at CSV row ${index + 2}`);
    }
    if (candle.high < candle.low || candle.volume < 0) {
      throw new Error(`Invalid high/low/volume at CSV row ${index + 2}`);
    }
    return candle;
  });
  return candles.sort((a, b) => a.timestamp - b.timestamp);
}

/** 一次性计算全部指标，并保持不使用未来数据的规则。 */
public static calculateIndicators(candles: Candle[], config: StrategyConfig): IndicatorData[] {
  // 参数层校验：回测/全量计算入口同样拦截非法周期与阈值。
  StrategyConfigValidator.validateStrategyConfig(config);
  const closes = candles.map((candle) => candle.close);
  const volumes = candles.map((candle) => candle.volume);
  const lows = candles.map((candle) => candle.low);
  const highs = candles.map((candle) => candle.high);
  const ma20 = calculateMA(closes, config.fastMA);
  const ma60 = calculateMA(closes, config.midMA);
  const ma120 = calculateMA(closes, config.slowMA);

  return candles.map((candle, index) => {
    const volumeAverage = calculatePreviousVolumeMA(volumes, index, config.volumeMA);
    const mid = ma60[index] ?? NaN;
    return {
      ma20: ma20[index] ?? NaN,
      ma60: mid,
      ma120: ma120[index] ?? NaN,
      volumeMa20: volumeAverage,
      support: calculatePreviousExtreme(lows, index, config.supportLookback, "min"),
      resistance: calculatePreviousExtreme(highs, index, config.breakoutLookback, "max"),
      bias60: calculateBias(candle.close, mid),
      volumeConfirm: Number.isFinite(volumeAverage) && candle.volume > volumeAverage * config.volumeMultiplier,
    };
  });
}
}

export const loadCandlesFromCsv = MarketDataService.loadCandlesFromCsv;
export const loadCandlesFromCsvContent = MarketDataService.loadCandlesFromCsvContent;
export const calculateIndicators = MarketDataService.calculateIndicators;
