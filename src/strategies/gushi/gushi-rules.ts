/**
 * 葛氏八法则规则实现
 */

import type { GushiContext } from "./gushi-context.js";
import type { GushiStrategyConfig } from "./gushi-config.js";

/** G1：当前价格重新站上趋平或上行的 MA60。 */
/**
 * 葛氏八法则规则（插件版）：与主路径同口径，供 GushiStrategy 插件评估使用。
 */
export class GushiPluginRules {
public static checkG1(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  const maFlattening =
    ctx.ma60_5 > ctx.ma60_3 &&
    ctx.ma60_3 > ctx.prevMA60 &&
    ctx.ma60 >= ctx.prevMA60;
  const priceCross = ctx.prevClose <= ctx.prevMA60 && ctx.currentPrice > ctx.ma60;
  return maFlattening && priceCross;
}

/** G2：既有趋势回踩 MA60 后恢复上行。 */
public static checkG2(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return (
    ctx.prev2Close > ctx.ma60_3 &&
    ctx.prevLow <= ctx.prevMA60 * (1 + config.pullbackTolerance) &&
    ctx.prevClose >= ctx.prevMA60 &&
    ctx.currentPrice > ctx.prevClose &&
    ctx.ma60 >= ctx.prevMA60
  );
}

/** G3：价格以可配置的缓冲幅度重新站上 MA60。 */
public static checkG3(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return (
    ctx.prevClose < ctx.prevMA60 &&
    ctx.currentPrice > ctx.ma60 * (1 + config.reclaimBuffer) &&
    ctx.ma60 > ctx.prevMA60
  );
}

/** G4：市场深度超卖后反弹，同时长期趋势仍然有效。 */
public static checkG4(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  const oversold = ctx.bias60 <= -config.g4BiasThreshold;
  const rebound = ctx.currentPrice > ctx.prevClose && ctx.currentPrice > ctx.prevOpen;
  const longTrendOk = ctx.ma120 >= ctx.ma60_6;
  return oversold && rebound && longTrendOk;
}

/** G5：过度上涨的行情开始回撤。 */
public static checkG5(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  const overextended = ctx.bias60 >= config.g5BiasThreshold;
  const pullback = ctx.currentPrice < ctx.prevClose && ctx.bias60 < ctx.prevBias60;
  return overextended && pullback && ctx.ma60 > ctx.prevMA60;
}

/** G6：MA60 经历上行、近似走平后开始向下。 */
public static checkG6(ctx: GushiContext, config: GushiStrategyConfig): boolean {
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
public static checkG7(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return (
    ctx.prevClose < ctx.prevMA60 &&
    ctx.prevHigh <= ctx.prevMA60 * (1 + config.reclaimBuffer) &&
    ctx.currentPrice < ctx.prevClose &&
    ctx.currentPrice < ctx.ma60
  );
}

/** G8：价格跌破此前重新站上、但现在正在下降的 MA60。 */
public static checkG8(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return (
    ctx.prevClose > ctx.prevMA60 * (1 + config.reclaimBuffer) &&
    ctx.currentPrice < ctx.ma60 &&
    ctx.ma60 < ctx.prevMA60
  );
}
}

export const checkG1 = GushiPluginRules.checkG1;
export const checkG2 = GushiPluginRules.checkG2;
export const checkG3 = GushiPluginRules.checkG3;
export const checkG4 = GushiPluginRules.checkG4;
export const checkG5 = GushiPluginRules.checkG5;
export const checkG6 = GushiPluginRules.checkG6;
export const checkG7 = GushiPluginRules.checkG7;
export const checkG8 = GushiPluginRules.checkG8;
