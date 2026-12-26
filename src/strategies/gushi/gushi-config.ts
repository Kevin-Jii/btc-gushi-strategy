/**
 * 葛氏插件策略配置与到主路径规则配置的适配层。
 *  * 主要 class：GushiConfigFactory（创建+校验）、
 * GushiConfigAdapter（逐字段映射到主路径 GushiRuleConfig）。
 */

import {
  StrategyConfigValidator,
  type GushiRuleConfig,
} from "../../config/strategy.config.js";
import type { StrategyConfigContext } from "../core/strategy-types.js";

/**
 * 葛氏策略专用配置
 */
export interface GushiStrategyConfig extends StrategyConfigContext {
  /** 重新站上均线需要的缓冲幅度 */
  reclaimBuffer: number;

  /** 回踩均线的容许幅度 */
  pullbackTolerance: number;

  /** G4 超卖 BIAS 阈值 */
  g4BiasThreshold: number;

  /** G5 超涨 BIAS 阈值 */
  g5BiasThreshold: number;

  /** 均线走平判断容差 */
  maFlatTolerance: number;
}

/**
 * 葛氏策略默认配置。
 * 逐字段与主路径 defaultStrategyConfig 核对一致：fastMA=20、
 * midMA=60、slowMA=120、volumeMA=20、stopLossPct=0.08、
 * trailingStopPct=0.08、trailingActivationProfit=0.18、
 * reclaimBuffer=0.005、pullbackTolerance=0.01、
 * g4BiasThreshold=0.08、g5BiasThreshold=0.12、maFlatTolerance=0.002。
 * 主配置独有的 breakout/supportLookback、targetPercent、
 * volumeMultiplier、cooldownBars 插件不使用，不在此复制。
 */
export const defaultGushiConfig: GushiStrategyConfig = {
  // 基础 MA 参数
  fastMA: 20,
  midMA: 60,
  slowMA: 120,
  volumeMA: 20,

  // 止损参数
  stopLossPct: 0.08,
  trailingStopPct: 0.08,
  trailingActivationProfit: 0.18,

  // 葛氏策略专用参数
  reclaimBuffer: 0.005,
  pullbackTolerance: 0.01,
  g4BiasThreshold: 0.08,
  g5BiasThreshold: 0.12,
  maFlatTolerance: 0.002,
};

/**
 * 插件配置 → 主路径规则配置适配层（B 档 1）。
 * 规则只用五项阈值，这里逐字段显式映射（不做整对象透传），
 * 插件配置将来新增字段也不会悄悄改变规则口径；其余基础参数
 * （均线周期/止损等）规则不读，只在校验时检查合法性。
 */
export class GushiConfigAdapter {
  public static toRuleConfig(config: GushiStrategyConfig): GushiRuleConfig {
    return {
      reclaimBuffer: config.reclaimBuffer,
      pullbackTolerance: config.pullbackTolerance,
      g4BiasThreshold: config.g4BiasThreshold,
      g5BiasThreshold: config.g5BiasThreshold,
      maFlatTolerance: config.maFlatTolerance,
    };
  }

  /** 校验插件配置：基础参数与五项阈值走与主路径相同的校验实现。 */
  public static validate(config: GushiStrategyConfig): void {
    StrategyConfigValidator.validateBaseConfig(config);
    StrategyConfigValidator.validateGushiRuleConfig(GushiConfigAdapter.toRuleConfig(config));
  }
}

/**
 * 创建葛氏策略配置
 */
/**
 * 葛氏插件配置工厂：默认值与主策略配置对齐，调用方只覆盖差异；
 * 非法参数（周期顺序错、负阈值等）在此明确抛错。
 */
export class GushiConfigFactory {
public static createGushiConfig(
  overrides: Partial<GushiStrategyConfig> = {},
): GushiStrategyConfig {
  const config = { ...defaultGushiConfig, ...overrides };
  GushiConfigAdapter.validate(config);
  return config;
}
}

export const createGushiConfig = GushiConfigFactory.createGushiConfig;
