/**
 * 葛氏策略引擎：回测与实盘共用的主评估路径。
 *  * 主要 class：StrategyEngine（静态逐根评估 + 实例增量评估）。入场口径：趋势过滤+量能确认+G1-G4。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import { defaultStrategyConfig } from "../config/strategy.config.js";
import { calculateIndicators } from "../data/market-data.js";
import { calculateBias } from "../indicators/moving-average.js";
import type { Candle, IndicatorData, StrategySignal } from "../data/types.js";
import {
  checkG1,
  checkG2,
  checkG3,
  checkG4,
  checkG5,
  checkG6,
  checkG7,
  checkG8,
  type GushiContext,
} from "./gushi.js";

export interface StrategyEvaluation {
  context: GushiContext;
  signal: StrategySignal;
  trendFilter: boolean;
  entrySignal: boolean;
}

/**
 * 葛氏策略引擎：回测与实盘共用的主评估路径。
 * 静态方法做逐根 K 线纯评估（上下文构建、信号生成、趋势过滤、量能确认）；
 * 实例方法维护增量 K 线序列供实盘收盘触发调用。入场口径：趋势过滤+量能确认+G1-G4。
 */
export class StrategyEngine {
private readonly candles: Candle[] = [];
  /** 与 candles 一一对应的指标序列，process 增量追加，不再每根全量重算。 */
  private indicators: IndicatorData[] = [];
  /**
   * 三条均线的滚动和状态（fast/mid/slow）：与 calculateMA 内部 rollingSum
   * 走完全相同的加减顺序，所以增量算出的 MA 与全量重算逐位一致，
   * 不存在截断窗口带来的浮点漂移。
   */
  private maRollingSums: [number, number, number] = [0, 0, 0];
  /**
   * 上次增量计算所用的指标相关配置快照。配置被外部改动（周期/量能/极值
   * 参数变化）时滚动和状态失效，必须全量重算并重建状态；规则阈值类
   * 参数不影响指标，不在此列，评估时直接读最新值与原版一致。
   */
  private indicatorConfigSnapshot: Pick<
    StrategyConfig,
    "fastMA" | "midMA" | "slowMA" | "volumeMA" | "volumeMultiplier" | "supportLookback" | "breakoutLookback"
  > | null = null;

  public constructor(private readonly config: StrategyConfig = defaultStrategyConfig) {}

  public evaluate(
    candles: Candle[],
    indicators: IndicatorData[],
    index: number,
  ): StrategyEvaluation | null {
    return StrategyEngine.evaluateStrategyAtIndex(candles, indicators, index, this.config);
  }

  /**
   * 追加一根 K 线并评估，方便接入实时行情。
   * 指标增量计算：只算新一根的指标（均线用滚动和状态、量能/极值只看
   * 此前 lookback 根），复杂度从每根 O(全部历史) 降到 O(lookback)。
   * 所有浮点运算与全量 calculateIndicators 同顺序同公式，结果逐位一致，
   * 信号语义零变化；首次调用或指标配置被改动时走全量重算重建状态。
   */
  public process(candle: Candle): StrategyEvaluation | null {
    this.candles.push(candle);
    const index = this.candles.length - 1;
    // indicators 长度与 index 对不齐（上次全量重算抛错等）也走全量恢复，
    // 绝不增量错位。
    if (this.indicatorConfigSnapshot === null || !this.indicatorConfigUnchanged() || this.indicators.length !== index) {
      // 全量路径：与原版完全相同；成功后重建滚动和状态供后续增量使用。
      // 配置非法（如均线周期非正整数）时 calculateIndicators 抛错，
      // 快照不更新，配置修正后下一次仍走全量，与原版恢复行为一致。
      this.indicators = calculateIndicators(this.candles, this.config);
      this.rebuildMaRollingSums();
      this.indicatorConfigSnapshot = this.snapshotIndicatorConfig();
    } else {
      this.indicators.push(this.calculateNextIndicator(candle, index));
    }
    return StrategyEngine.evaluateStrategyAtIndex(this.candles, this.indicators, index, this.config);
  }

  /** 指标相关配置是否与快照一致（决定增量状态是否还有效）。 */
  private indicatorConfigUnchanged(): boolean {
    const snapshot = this.indicatorConfigSnapshot!;
    const config = this.config;
    return (
      snapshot.fastMA === config.fastMA &&
      snapshot.midMA === config.midMA &&
      snapshot.slowMA === config.slowMA &&
      snapshot.volumeMA === config.volumeMA &&
      snapshot.volumeMultiplier === config.volumeMultiplier &&
      snapshot.supportLookback === config.supportLookback &&
      snapshot.breakoutLookback === config.breakoutLookback
    );
  }

  private snapshotIndicatorConfig(): NonNullable<StrategyEngine["indicatorConfigSnapshot"]> {
    const { fastMA, midMA, slowMA, volumeMA, volumeMultiplier, supportLookback, breakoutLookback } = this.config;
    return { fastMA, midMA, slowMA, volumeMA, volumeMultiplier, supportLookback, breakoutLookback };
  }

  /**
   * 按 calculateMA 的加减顺序重放全部收盘价，重建三条滚动和状态。
   * 只在首次/配置变更时跑一次，之后每根增量推进。
   */
  private rebuildMaRollingSums(): void {
    const periods: [number, number, number] = [this.config.fastMA, this.config.midMA, this.config.slowMA];
    const sums: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < this.candles.length; i += 1) {
      for (let slot = 0; slot < 3; slot += 1) {
        sums[slot] = sums[slot]! + (this.candles[i]!.close ?? 0);
        if (i >= periods[slot]!) sums[slot] = sums[slot]! - (this.candles[i - periods[slot]!]!.close ?? 0);
      }
    }
    this.maRollingSums = sums;
  }

  /**
   * 增量推进一根均线：公式与 calculateMA 对该下标的计算逐字对应——
   * 先加当前收盘，预热期返回 NaN，满周期后减去窗口外那根再除以周期。
   */
  private advanceMa(slot: 0 | 1 | 2, period: number, candle: Candle, index: number): number {
    this.maRollingSums[slot] += candle.close ?? 0;
    if (index + 1 < period) return NaN;
    if (index >= period) {
      this.maRollingSums[slot] -= this.candles[index - period]!.close ?? 0;
    }
    return this.maRollingSums[slot] / period;
  }

  /**
   * 只算新一根 K 线的指标：量能均值与支撑/阻力只回看此前 lookback 根
   * （不含当前根，与全量版口径一致），求和/极值顺序不变，结果逐位一致。
   */
  private calculateNextIndicator(candle: Candle, index: number): IndicatorData {
    const config = this.config;
    const ma20 = this.advanceMa(0, config.fastMA, candle, index);
    const ma60 = this.advanceMa(1, config.midMA, candle, index);
    const ma120 = this.advanceMa(2, config.slowMA, candle, index);

    // 此前 volumeMA 根均量：不足整窗为 NaN，与 calculatePreviousVolumeMA 一致。
    let volumeAverage = NaN;
    if (Number.isInteger(config.volumeMA) && config.volumeMA >= 1 && index >= config.volumeMA) {
      let volumeSum = 0;
      for (let i = index - config.volumeMA; i < index; i += 1) volumeSum += this.candles[i]!.volume;
      volumeAverage = volumeSum / config.volumeMA;
    } else if (!Number.isInteger(config.volumeMA) || config.volumeMA < 1) {
      // 非法周期回退全量口径的边界结果，不在优化里改语义。
      const previous = this.candles.slice(Math.max(0, index - config.volumeMA), index);
      volumeAverage = previous.length === config.volumeMA
        ? previous.reduce((sum, item) => sum + item.volume, 0) / config.volumeMA
        : NaN;
      if (config.volumeMA === 0) volumeAverage = 0;
    }

    return {
      ma20,
      ma60,
      ma120,
      volumeMa20: volumeAverage,
      support: this.previousExtreme(index, config.supportLookback, "min"),
      resistance: this.previousExtreme(index, config.breakoutLookback, "max"),
      bias60: calculateBias(candle.close, ma60),
      volumeConfirm: Number.isFinite(volumeAverage) && candle.volume > volumeAverage * config.volumeMultiplier,
    };
  }

  /** 此前 lookback 根（不含当前）的极值，与 calculatePreviousExtreme 同口径。 */
  private previousExtreme(index: number, lookback: number, mode: "min" | "max"): number {
    if (!Number.isInteger(lookback)) {
      const previous = this.candles.slice(Math.max(0, index - lookback), index);
      if (previous.length === 0) return NaN;
      const values = previous.map((item) => (mode === "min" ? item.low : item.high));
      return mode === "min" ? Math.min(...values) : Math.max(...values);
    }
    const start = Math.max(0, index - lookback);
    if (start >= index) return NaN;
    let result = mode === "min" ? this.candles[start]!.low : this.candles[start]!.high;
    for (let i = start + 1; i < index; i += 1) {
      const value = mode === "min" ? this.candles[i]!.low : this.candles[i]!.high;
      result = mode === "min" ? Math.min(result, value) : Math.max(result, value);
    }
    return result;
  }

/**
 * 创建一根 K 线的规则快照。至少需要六根历史 K 线，
 * 因为 G1/G6/G4 会检查更早的 MA60/MA120 值。
 */
public static buildGushiContext(
  candles: Candle[],
  indicators: IndicatorData[],
  index: number,
): GushiContext | null {
  if (index < 6 || index >= candles.length || index >= indicators.length) return null;

  const current = candles[index];
  const previous = candles[index - 1];
  const twoBarsAgo = candles[index - 2];
  const currentIndicators = indicators[index];
  const previousIndicators = indicators[index - 1];
  const threeBarsAgoIndicators = indicators[index - 3];
  const fourBarsAgoIndicators = indicators[index - 4];
  const fiveBarsAgoIndicators = indicators[index - 5];
  const sixBarsAgoIndicators = indicators[index - 6];
  if (
    !current ||
    !previous ||
    !twoBarsAgo ||
    !currentIndicators ||
    !previousIndicators ||
    !threeBarsAgoIndicators ||
    !fourBarsAgoIndicators ||
    !fiveBarsAgoIndicators ||
    !sixBarsAgoIndicators
  ) {
    return null;
  }

  // MA 在预热阶段可能是 NaN；返回 null 可以阻止不完整的信号。
  // 逐项有限性检查（顺序与原数组版一致），不建临时数组。
  if (
    !Number.isFinite(current.close) ||
    !Number.isFinite(previous.close) ||
    !Number.isFinite(twoBarsAgo.close) ||
    !Number.isFinite(previous.open) ||
    !Number.isFinite(previous.low) ||
    !Number.isFinite(previous.high) ||
    !Number.isFinite(currentIndicators.ma20) ||
    !Number.isFinite(currentIndicators.ma60) ||
    !Number.isFinite(currentIndicators.ma120) ||
    !Number.isFinite(previousIndicators.ma60) ||
    !Number.isFinite(threeBarsAgoIndicators.ma60) ||
    !Number.isFinite(fourBarsAgoIndicators.ma60) ||
    !Number.isFinite(fiveBarsAgoIndicators.ma60) ||
    !Number.isFinite(sixBarsAgoIndicators.ma60) ||
    !Number.isFinite(previousIndicators.bias60) ||
    !Number.isFinite(currentIndicators.bias60) ||
    !Number.isFinite(currentIndicators.resistance) ||
    !Number.isFinite(currentIndicators.support)
  ) {
    return null;
  }

  return {
    currentPrice: current.close,
    prevClose: previous.close,
    prev2Close: twoBarsAgo.close,
    prevOpen: previous.open,
    prevLow: previous.low,
    prevHigh: previous.high,
    ma20: currentIndicators.ma20,
    ma60: currentIndicators.ma60,
    ma120: currentIndicators.ma120,
    prevMA120: previousIndicators.ma120,
    ma120_6: sixBarsAgoIndicators.ma120,
    prevMA60: previousIndicators.ma60,
    ma60_3: threeBarsAgoIndicators.ma60,
    ma60_4: fourBarsAgoIndicators.ma60,
    ma60_5: fiveBarsAgoIndicators.ma60,
    ma60_6: sixBarsAgoIndicators.ma60,
    prevBias60: previousIndicators.bias60,
    bias60: currentIndicators.bias60,
    volumeConfirm: currentIndicators.volumeConfirm,
    resistance: currentIndicators.resistance,
    support: currentIndicators.support,
  };
}

/** 将 MA 趋势过滤、成交量过滤与第一条匹配的 G 法则组合起来。 */
public static generateSignal(ctx: GushiContext, config: StrategyConfig): StrategySignal {
  let buy: StrategySignal["buy"] = null;
  let sell: StrategySignal["sell"] = null;

  if (checkG1(ctx, config)) buy = "G1";
  else if (checkG2(ctx, config)) buy = "G2";
  else if (checkG3(ctx, config)) buy = "G3";
  else if (checkG4(ctx, config)) buy = "G4";

  if (checkG5(ctx, config)) sell = "G5";
  else if (checkG6(ctx, config)) sell = "G6";
  else if (checkG7(ctx, config)) sell = "G7";
  else if (checkG8(ctx, config)) sell = "G8";

  return {
    buy,
    sell,
    ...(buy ? { buyReason: `GuShi ${buy} buy rule` } : {}),
    ...(sell ? { sellReason: `GuShi ${sell} sell rule` } : {}),
  };
}

/** MA60 必须高于 MA120，且 MA120 不能处于下降趋势。 */
public static checkTrendFilter(
  ma60: number,
  ma120: number,
  prevMA120: number,
  ma120_6: number,
): boolean {
  return ma60 > ma120 && ma120 >= prevMA120 && ma120 >= ma120_6;
}

/** 使用与回测相同的流程评估一根历史 K 线。 */
public static evaluateStrategyAtIndex(
  candles: Candle[],
  indicators: IndicatorData[],
  index: number,
  config: StrategyConfig,
): StrategyEvaluation | null {
  const context = StrategyEngine.buildGushiContext(candles, indicators, index);
  if (!context) return null;

  const signal = StrategyEngine.generateSignal(context, config);
  // prevMA120/ma120_6 已在上下文里，与再取 indicators[index-1]/[index-6] 同值。
  const trendFilter = StrategyEngine.checkTrendFilter(context.ma60, context.ma120, context.prevMA120, context.ma120_6);
  return {
    context,
    signal,
    trendFilter,
    entrySignal: trendFilter && context.volumeConfirm && signal.buy !== null,
  };
}
}

export const evaluateStrategyAtIndex = StrategyEngine.evaluateStrategyAtIndex;
