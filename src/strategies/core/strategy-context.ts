/**
 * 策略上下文构建器
 * 从原始数据构建标准化的策略上下文
 */

import type { Candle, IndicatorData } from "../../data/types.js";
import {
  StrategyConfigValidator,
  type StrategyConfig,
} from "../../config/strategy.config.js";
import { calculatePreviousVolumeMA } from "../../indicators/volume.js";
import type {
  StrategyContext,
  CandleContext,
  CandleData,
  IndicatorContext,
  IndicatorValues,
  PositionContext,
  MarketContext,
  StrategyConfigContext,
} from "./strategy-types.js";
import type { IndicatorResult } from "../../indicators/core/indicator-types.js";

/**
 * 策略上下文构建器选项
 */
export interface ContextBuilderOptions {
  symbol: string;
  timeframe: string;
  market?: "spot" | "futures";
}

/**
 * 策略上下文构建器
 * 将原始 K 线、指标、持仓数据转换为标准化的 StrategyContext
 */
export class StrategyContextBuilder {
  private readonly symbol: string;
  private readonly timeframe: string;
  private readonly market: "spot" | "futures";

  constructor(options: ContextBuilderOptions) {
    this.symbol = options.symbol;
    this.timeframe = options.timeframe;
    this.market = options.market ?? "spot";
  }

  /**
   * 构建策略上下文
   * @param candles K 线数据
   * @param indicators 指标数据
   * @param index 当前评估的 K 线索引
   * @param position 当前持仓
   * @param config 策略配置
   */
  build(
    candles: Candle[],
    indicators: IndicatorData[],
    index: number,
    position: { side: "long"; entryPrice: number; quantity: number; entryTimestamp: number; entryBarIndex: number; peakPrice: number } | null,
    config: StrategyConfig,
  ): StrategyContext | null {
    if (index < 0 || index >= candles.length || index >= indicators.length) {
      return null;
    }

    const currentCandle = candles[index];
    if (!currentCandle) return null;
    const candleContext = this.buildCandleContext(candles, index);
    const indicatorContext = this.buildIndicatorContext(indicators, index);
    const positionContext = this.buildPositionContext(position);
    const configContext = this.buildConfigContext(config);

    const marketContext = this.buildMarketContext(currentCandle);

    return {
      candles: candleContext,
      indicators: indicatorContext,
      position: positionContext,
      market: marketContext,
      config: configContext,
    };
  }

  /**
   * 使用新的指标引擎构建策略上下文
   * @param candles K 线数据
   * @param indicatorResults 指标计算结果 (Map)
   * @param index 当前评估的 K 线索引
   * @param position 当前持仓
   * @param config 策略配置
   */
  buildWithEngine(
    candles: Candle[],
    indicatorResults: Map<string, IndicatorResult>,
    index: number,
    position: PositionContext["current"],
    config: StrategyConfig,
  ): StrategyContext | null {
    // 量能确认要读 config.volumeMA/volumeMultiplier，先校验配置：
    // 非法取值明确抛错，与主路径 calculateIndicators 同口径，
    // 不再静默算出恒 false 的量能确认（B 档 9）。
    StrategyConfigValidator.validateStrategyConfig(config);
    if (index < 0 || index >= candles.length) {
      return null;
    }

    const currentCandle = candles[index];
    if (!currentCandle) return null;
    const candleContext = this.buildCandleContext(candles, index);
    const indicatorContext = this.buildIndicatorContextFromEngine(indicatorResults, index, candles, config);
    const positionContext = this.buildPositionContext(position);
    const configContext = this.buildConfigContext(config);

    const marketContext = this.buildMarketContext(currentCandle);

    return {
      candles: candleContext,
      indicators: indicatorContext,
      position: positionContext,
      market: marketContext,
      config: configContext,
    };
  }

  /**
   * 构建 K 线上下文
   */
  private buildCandleContext(candles: Candle[], index: number): CandleContext {
    // 只暴露截至当前 K 线的数据，框架层面杜绝未来函数。
    // 预分配数组逐根填充，不再 slice+map 两次遍历；字段与截断口径不变。
    const history: CandleData[] = new Array(index + 1);
    for (let i = 0; i <= index; i += 1) {
      const c = candles[i]!;
      history[i] = {
        timestamp: c.timestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      };
    }

    return {
      current: history[index]!,
      history,
      index,
      timeframe: this.timeframe,
    };
  }

  /**
   * 构建指标上下文
   */
  private buildIndicatorContext(indicators: IndicatorData[], index: number): IndicatorContext {
    const history: IndicatorValues[] = new Array(index + 1);
    for (let i = 0; i <= index; i += 1) {
      const ind = indicators[i]!;
      history[i] = {
        ma20: ind.ma20,
        ma60: ind.ma60,
        ma120: ind.ma120,
        volumeMa20: ind.volumeMa20,
        support: ind.support,
        resistance: ind.resistance,
        bias60: ind.bias60,
        volumeConfirm: ind.volumeConfirm,
      };
    }

    return {
      current: history[index]!,
      history,
    };
  }

  /**
   * 从指标引擎结果构建指标上下文
   */
  private buildIndicatorContextFromEngine(
    results: Map<string, IndicatorResult>,
    index: number,
    candles: Candle[],
    config: StrategyConfig,
  ): IndicatorContext {
    // 七个指标结果先各取一次引用，循环内直接读值：不再每行建闭包、
    // 反复 Map 查找，也不用展开求最大长度（结果多时展开会爆栈）。
    const ma20Result = results.get("MA_20");
    const ma60Result = results.get("MA_60");
    const ma120Result = results.get("MA_120");
    const bias60Result = results.get("BIAS_60");
    const volumeMa20Result = results.get("VolumeMA_20");
    const supportResult = results.get("Support");
    const resistanceResult = results.get("Resistance");
    let maxLength = 0;
    for (const result of results.values()) {
      if (result.values.length > maxLength) maxLength = result.values.length;
    }
    const length = results.size > 0 ? Math.min(index + 1, maxLength) : 0;

    // 量能确认补真实计算（B 档 9）：与主路径 calculateIndicators
    // 完全同口径——此前 volumeMA 根均量（不含当前根）×
    // volumeMultiplier，当前量严格大于才确认；均量不足整窗为
    // NaN、确认 false。旧版恒 false，经此路径的葛氏插件 BUY
    // 永远被「Volume not confirmed」拦下。逐根顺序求和与主路径
    // 同一函数，结果逐位一致，不用滚动和避免浮点漂移。
    const volumes = candles.map((candle) => candle.volume);
    const volumeConfirmAt = (i: number): boolean => {
      const volumeAverage = calculatePreviousVolumeMA(volumes, i, config.volumeMA);
      return (
        Number.isFinite(volumeAverage) &&
        candles[i]!.volume > volumeAverage * config.volumeMultiplier
      );
    };

    const history: IndicatorValues[] = new Array(length);
    for (let i = 0; i < length; i++) {
      history[i] = {
        ma20: ma20Result?.values[i]?.main ?? NaN,
        ma60: ma60Result?.values[i]?.main ?? NaN,
        ma120: ma120Result?.values[i]?.main ?? NaN,
        volumeMa20: volumeMa20Result?.values[i]?.main ?? NaN,
        support: supportResult?.values[i]?.main ?? NaN,
        resistance: resistanceResult?.values[i]?.main ?? NaN,
        bias60: bias60Result?.values[i]?.main ?? NaN,
        volumeConfirm: volumeConfirmAt(i),
      };
    }

    return {
      current: history[index] ?? {
        ma20: NaN,
        ma60: NaN,
        ma120: NaN,
        volumeMa20: NaN,
        support: NaN,
        resistance: NaN,
        bias60: NaN,
        // 指标结果不足时其余字段 NaN、评估照样 HOLD，但量能确认
        // 本身可算就不写假值。
        volumeConfirm: volumeConfirmAt(index),
      },
      history,
    };
  }

  /**
   * 构建持仓上下文
   */
  private buildPositionContext(position: PositionContext["current"]): PositionContext {
    return {
      current: position
        ? {
            side: position.side,
            entryPrice: position.entryPrice,
            quantity: position.quantity,
            entryTimestamp: position.entryTimestamp,
            entryBarIndex: position.entryBarIndex,
            peakPrice: position.peakPrice,
          }
        : null,
      history: [],
    };
  }

  /**
   * 构建市场上下文
   */
  private buildMarketContext(candle: Candle): MarketContext {
    return {
      symbol: this.symbol,
      market: this.market,
      lastUpdateTime: candle.timestamp,
    };
  }

  /**
   * 构建配置上下文
   */
  private buildConfigContext(config: StrategyConfig): StrategyConfigContext {
    return {
      fastMA: config.fastMA,
      midMA: config.midMA,
      slowMA: config.slowMA,
      volumeMA: config.volumeMA,
      stopLossPct: config.stopLossPct,
      trailingStopPct: config.trailingStopPct,
      trailingActivationProfit: config.trailingActivationProfit,
    };
  }
}

/**
 * 简化上下文工厂：为旧代码/示例快速构造单根 K 线上下文；正式评估请用 StrategyContextBuilder。
 */
export class SimpleContextFactory {
/**
 * 从现有数据快速构建简化上下文（用于兼容旧代码）
 */
public static buildSimpleContext(
  candle: Candle,
  indicators: IndicatorData,
  config: StrategyConfig,
): StrategyContext {
  const builder = new StrategyContextBuilder({
    symbol: "UNKNOWN",
    timeframe: "1d",
  });

  return builder.build([candle], [indicators], 0, null, config)!;
}
}

