/**
 * MACD/KDJ 策略模块导出入口。
 */
export { MacdKdjStrategy } from "./macd-kdj-strategy.js";
export { createMacdKdjConfig, defaultMacdKdjConfig } from "./macd-kdj-config.js";
export type { MacdKdjStrategyConfig } from "./macd-kdj-config.js";
export { evaluateMacdKdj, shouldBuy, shouldSell } from "./macd-kdj-rules.js";
export type { MacdKdjSnapshot } from "./macd-kdj-types.js";
