/**
 * 葛氏八法则规则与评估上下文（唯一实现，主路径与插件链共用）。
 *  * 主要 class：GushiRules（G1-G8 + 买卖规则选择 + 趋势过滤）、
 * GushiContextBuilder（上下文构建）。入场还需趋势过滤+量能确认，
 * 见 StrategyEngine / GushiStrategy。插件版 gushi/ 目录只做配置
 * 适配与信号格式转换，不再复制规则与上下文构建（B 档 1 单源化）。
 */
import type { GushiRuleConfig } from "../config/strategy.config.js";

/**
 * 供量化葛氏八法则使用的指标快照。
 *
 * `_3`、`_6` 等后缀分别表示三根、六根 K 线之前。
 * 让该对象独立于数据源，可以方便地对每条规则进行单元测试。
 * 插件版 gushi/gushi-context.ts 直接重导出本类型，不再另维护一份。
 */
export interface GushiContext {
  currentPrice: number;

  prevClose: number;
  prev2Close: number;

  prevOpen: number;
  prevLow: number;
  prevHigh: number;

  ma20: number;
  ma60: number;
  ma120: number;
  prevMA120: number;
  ma120_6: number;

  prevMA60: number;
  ma60_3: number;
  ma60_4: number;
  ma60_5: number;
  ma60_6: number;

  prevBias60: number;
  bias60: number;

  volumeConfirm: boolean;

  resistance: number;
  support: number;
}

/** 构建上下文所需的 K 线最小字段（主路径 Candle 与插件 CandleData 都满足）。 */
export interface GushiCandleLike {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** 构建上下文所需的指标最小字段（主路径 IndicatorData 与插件 IndicatorValues 都满足）。 */
export interface GushiIndicatorLike {
  ma20: number;
  ma60: number;
  ma120: number;
  bias60: number;
  resistance: number;
  support: number;
  volumeConfirm: boolean;
}

/**
 * 葛氏上下文构建（唯一实现）：主路径 StrategyEngine.buildGushiContext
 * 与插件 GushiStrategy 都委托这里，字段取数与有限性检查只有一份。
 * 至少需要六根历史 K 线，因为 G1/G6/G4 会检查更早的 MA60/MA120 值。
 */
export class GushiContextBuilder {
  public static build(
    candles: readonly GushiCandleLike[],
    indicators: readonly GushiIndicatorLike[],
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
    // B 档 3 补齐：prevMA120/ma120_6（趋势过滤要用）与
    // resistance/support（插件版原先未查）一并查有限性——坏数据
    // （如 NaN 收盘混入窗口）时整根评估返回 null，不再靠 NaN 比较
    // 自然为假、却仍可能生成卖出信号。逐项检查，不建临时数组。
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
      !Number.isFinite(previousIndicators.ma120) ||
      !Number.isFinite(sixBarsAgoIndicators.ma120) ||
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
}

/** 葛氏买入规则编号（与 data/types 的 GushiBuySignal 去掉 null 后一致）。 */
export type GushiBuyRule = "G1" | "G2" | "G3" | "G4";
/** 葛氏卖出规则编号（与 data/types 的 GushiSellSignal 去掉 null 后一致）。 */
export type GushiSellRule = "G5" | "G6" | "G7" | "G8";

/**
 * 葛氏八法则规则（唯一实现）：G1-G4 买入、G5-G8 卖出。
 * 配置只依赖五项阈值的窄接口 GushiRuleConfig，主配置与插件配置
 * 都能直接/经适配层传入；入场还需趋势过滤+量能确认，见调用方。
 */
export class GushiRules {
/** G1：当前价格重新站上趋平或上行的 MA60。 */
public static checkG1(ctx: GushiContext, _config: GushiRuleConfig): boolean {
  const maFlattening =
    ctx.ma60_5 > ctx.ma60_3 &&
    ctx.ma60_3 > ctx.prevMA60 &&
    ctx.ma60 >= ctx.prevMA60;
  const priceCross = ctx.prevClose <= ctx.prevMA60 && ctx.currentPrice > ctx.ma60;
  return maFlattening && priceCross;
}

/** G2：既有趋势回踩 MA60 后恢复上行。 */
public static checkG2(ctx: GushiContext, config: GushiRuleConfig): boolean {
  return (
    ctx.prev2Close > ctx.ma60_3 &&
    ctx.prevLow <= ctx.prevMA60 * (1 + config.pullbackTolerance) &&
    ctx.prevClose >= ctx.prevMA60 &&
    ctx.currentPrice > ctx.prevClose &&
    ctx.ma60 >= ctx.prevMA60
  );
}

/** G3：价格以可配置的缓冲幅度重新站上 MA60。 */
public static checkG3(ctx: GushiContext, config: GushiRuleConfig): boolean {
  return (
    ctx.prevClose < ctx.prevMA60 &&
    ctx.currentPrice > ctx.ma60 * (1 + config.reclaimBuffer) &&
    ctx.ma60 > ctx.prevMA60
  );
}

/** G4：市场深度超卖后反弹，同时长期趋势仍然有效。 */
public static checkG4(ctx: GushiContext, config: GushiRuleConfig): boolean {
  const oversold = ctx.bias60 <= -config.g4BiasThreshold;
  const rebound = ctx.currentPrice > ctx.prevClose && ctx.currentPrice > ctx.prevOpen;
  // B 档 4：长期趋势看 MA120 自身 6 根前的值（与趋势过滤同口径），
  // 不再拿 MA120 与 6 根前 MA60 跨线比较——旧口径在下跌中 MA60 跌到
  // MA120 下方时反而恒成立，G4 原始命中大量来自下跌段。回测对比
  // 见 docs/策略代码优化清单.md（新口径交易不劣化、入场信号更干净）。
  const longTrendOk = ctx.ma120 >= ctx.ma120_6;
  return oversold && rebound && longTrendOk;
}

/** G5：过度上涨的行情开始回撤。 */
public static checkG5(ctx: GushiContext, config: GushiRuleConfig): boolean {
  const overextended = ctx.bias60 >= config.g5BiasThreshold;
  const pullback = ctx.currentPrice < ctx.prevClose && ctx.bias60 < ctx.prevBias60;
  return overextended && pullback && ctx.ma60 > ctx.prevMA60;
}

/** G6：MA60 经历上行、近似走平后开始向下。 */
public static checkG6(ctx: GushiContext, config: GushiRuleConfig): boolean {
  const maWasRising =
    ctx.ma60_5 < ctx.ma60_4 &&
    ctx.ma60_4 < ctx.ma60_3 &&
    ctx.ma60_3 <= ctx.prevMA60;
  const maWasFlat =
    ctx.ma60_3 !== 0 &&
    Math.abs((ctx.prevMA60 - ctx.ma60_3) / ctx.ma60_3) <= config.maFlatTolerance;
  const maTurnDown = ctx.ma60 < ctx.prevMA60;
  const priceBreakDown = ctx.prevClose >= ctx.prevMA60 && ctx.currentPrice < ctx.ma60;
  return maWasRising && maWasFlat && maTurnDown && priceBreakDown;
}

/** G7：重新站上 MA60 失败后转弱。 */
public static checkG7(ctx: GushiContext, config: GushiRuleConfig): boolean {
  return (
    ctx.prevClose < ctx.prevMA60 &&
    ctx.prevHigh <= ctx.prevMA60 * (1 + config.reclaimBuffer) &&
    ctx.currentPrice < ctx.prevClose &&
    ctx.currentPrice < ctx.ma60
  );
}

/** G8：价格跌破此前重新站上、但现在正在下降的 MA60。 */
public static checkG8(ctx: GushiContext, config: GushiRuleConfig): boolean {
  return (
    ctx.prevClose > ctx.prevMA60 * (1 + config.reclaimBuffer) &&
    ctx.currentPrice < ctx.ma60 &&
    ctx.ma60 < ctx.prevMA60
  );
}

/**
 * 买入侧规则选择：按 G1→G4 优先级短路，命中即停。
 * 主路径 generateSignal 与插件 generateSignal 共用，优先级只有一份。
 */
public static selectBuyRule(ctx: GushiContext, config: GushiRuleConfig): GushiBuyRule | null {
  if (GushiRules.checkG1(ctx, config)) return "G1";
  if (GushiRules.checkG2(ctx, config)) return "G2";
  if (GushiRules.checkG3(ctx, config)) return "G3";
  if (GushiRules.checkG4(ctx, config)) return "G4";
  return null;
}

/** 卖出侧规则选择：按 G5→G8 优先级短路，命中即停。 */
public static selectSellRule(ctx: GushiContext, config: GushiRuleConfig): GushiSellRule | null {
  if (GushiRules.checkG5(ctx, config)) return "G5";
  if (GushiRules.checkG6(ctx, config)) return "G6";
  if (GushiRules.checkG7(ctx, config)) return "G7";
  if (GushiRules.checkG8(ctx, config)) return "G8";
  return null;
}

/** 趋势过滤：MA60 必须高于 MA120，且 MA120 不能处于下降趋势。 */
public static checkTrendFilter(
  ma60: number,
  ma120: number,
  prevMA120: number,
  ma120_6: number,
): boolean {
  return ma60 > ma120 && ma120 >= prevMA120 && ma120 >= ma120_6;
}
}

export const checkG1 = GushiRules.checkG1;
export const checkG2 = GushiRules.checkG2;
export const checkG3 = GushiRules.checkG3;
export const checkG4 = GushiRules.checkG4;
export const checkG5 = GushiRules.checkG5;
export const checkG6 = GushiRules.checkG6;
export const checkG7 = GushiRules.checkG7;
export const checkG8 = GushiRules.checkG8;
