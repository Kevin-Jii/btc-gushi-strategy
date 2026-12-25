/**
 * 策略全局配置：均线周期、仓位比例、止损与规则阈值的唯一来源。
 *  * 主要 class：StrategyConfigFactory；回测、实盘、仪表盘共用同一默认值，改参数只改这里。
 */
export interface StrategyConfig {
  fastMA: number;
  midMA: number;
  slowMA: number;

  volumeMA: number;

  breakoutLookback: number;
  supportLookback: number;

  targetPercent: number;

  stopLossPct: number;

  trailingStopPct: number;

  trailingActivationProfit: number;

  volumeMultiplier: number;

  reclaimBuffer: number;

  pullbackTolerance: number;

  g4BiasThreshold: number;

  g5BiasThreshold: number;

  maFlatTolerance: number;

  cooldownBars: number;
}

export const defaultStrategyConfig: StrategyConfig = {
  fastMA: 20,
  midMA: 60,
  slowMA: 120,

  volumeMA: 20,

  breakoutLookback: 20,
  supportLookback: 20,

  targetPercent: 0.5,

  stopLossPct: 0.08,

  trailingStopPct: 0.08,

  trailingActivationProfit: 0.18,

  volumeMultiplier: 1.1,

  reclaimBuffer: 0.005,

  pullbackTolerance: 0.01,

  g4BiasThreshold: 0.08,

  g5BiasThreshold: 0.12,

  maFlatTolerance: 0.002,

  cooldownBars: 5,
};

/** 创建策略配置，调用方只需要覆盖需要调整的参数。 */
/**
 * 策略配置工厂：集中维护默认参数，调用方只覆盖差异项；回测、实盘、仪表盘共用同一口径。
 */
export class StrategyConfigFactory {
public static createStrategyConfig(
  overrides: Partial<StrategyConfig> = {},
): StrategyConfig {
  return { ...defaultStrategyConfig, ...overrides };
}
}

export const createStrategyConfig = StrategyConfigFactory.createStrategyConfig;
