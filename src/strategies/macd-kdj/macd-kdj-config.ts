/**
 * MACD/KDJ 策略配置与默认值。
 *  * 主要 class：MacdKdjConfigFactory（创建+校验）、
 * MacdKdjConfigValidator（参数层校验）。
 */
import { StrategyConfigValidator } from "../../config/strategy.config.js";
import type { StrategyConfigContext } from "../core/strategy-types.js";

export interface MacdKdjStrategyConfig extends StrategyConfigContext {
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  kdjPeriod: number;
  /** KDJ 平滑分母（B 档 6 已接线）：默认 3 即 KDJ(9,3,3)；1 表示不平滑（K=RSV）。 */
  kdjSmooth: number;
  emaPeriod: number;
  volumePeriod: number;
  volumeMultiplier: number;
  atrPeriod: number;
  /**
   * ATR 固定止损倍数（入场价 - 倍数×ATR）。规则层不读，执行层
   * LiveTrader.evaluatePositionRisk 读 defaultMacdKdjConfig 的此值
   * 做 MACD-KDJ 持仓止损——是生效配置不是死配置（B 档 6 核实后保留，
   * 删掉会把 1.5 变成执行层魔法数）。注意执行层读的是默认值对象，
   * 改这里的默认即改实盘止损距离。
   */
  atrStopMultiplier: number;
  /** ATR 移动止损倍数（峰值价 - 倍数×ATR，激活后生效），同上由执行层读取。 */
  atrTrailingMultiplier: number;
  kdjOversold: number;
  jOversold: number;
  /**
   * 入场是否要求 DIF>0（默认 true，与原四重硬条件一致）。ETH 三周期回测
   * 显示 DIF>0 与 KDJ 超卖金叉互相矛盾、是零交易主因之一，但单独去掉
   * 只多出 0~3 笔，不达改默认的线；做成实例可调供回测研究，默认不变。
   */
  requireDifPositive: boolean;
  /**
   * 入场是否要求 KDJ 超卖（默认 true，与原四重硬条件一致）。去掉后 ETH
   * 1d/4h 交易与收益大增但 1h 收益转负、回撤 -62%，三周期不一致，
   * 不达改默认的线；做成实例可调供回测研究，默认不变。
   */
  requireKdjOversold: boolean;
}

export const defaultMacdKdjConfig: MacdKdjStrategyConfig = {
  fastMA: 20, midMA: 60, slowMA: 120, volumeMA: 20,
  stopLossPct: 0.08, trailingStopPct: 0.08, trailingActivationProfit: 0.015,
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjPeriod: 9, kdjSmooth: 3,
  emaPeriod: 20, volumePeriod: 20, volumeMultiplier: 1.2, atrPeriod: 14,
  atrStopMultiplier: 1.5, atrTrailingMultiplier: 1.8, kdjOversold: 35, jOversold: 20,
  // 放宽开关默认全开（=原硬条件）：ETH 回测无变体三周期达线，不改默认。
  requireDifPositive: true, requireKdjOversold: true,
};

/**
 * MACD/KDJ 参数层校验（B 档 8）：基础参数走共用校验，本策略独有
 * 的周期必须为正整数且 macdFast < macdSlow，倍数必须为正，
 * 超卖阈值不得为负。volumePeriod=0 这类取值以前会算出
 * NaN 均量后静默不出信号，现在创建/评估时明确抛错。
 * kdjSmooth 已接线到 KDJ 平滑、atr 倍数由执行层止损读取
 * （B 档 6），三项都是生效配置，校验照常拦截非法取值。
 */
export class MacdKdjConfigValidator {
  public static validate(config: MacdKdjStrategyConfig): void {
    StrategyConfigValidator.validateBaseConfig(config);
    StrategyConfigValidator.assertPositiveInteger("macdFast", config.macdFast);
    StrategyConfigValidator.assertPositiveInteger("macdSlow", config.macdSlow);
    if (!(config.macdFast < config.macdSlow)) {
      throw new Error(
        `策略配置非法：MACD 周期必须满足 macdFast < macdSlow，` +
          `当前 macdFast=${config.macdFast}、macdSlow=${config.macdSlow}`,
      );
    }
    StrategyConfigValidator.assertPositiveInteger("macdSignal", config.macdSignal);
    StrategyConfigValidator.assertPositiveInteger("kdjPeriod", config.kdjPeriod);
    StrategyConfigValidator.assertPositiveInteger("kdjSmooth", config.kdjSmooth);
    StrategyConfigValidator.assertPositiveInteger("emaPeriod", config.emaPeriod);
    StrategyConfigValidator.assertPositiveInteger("volumePeriod", config.volumePeriod);
    StrategyConfigValidator.assertPositiveFinite("volumeMultiplier", config.volumeMultiplier);
    StrategyConfigValidator.assertPositiveInteger("atrPeriod", config.atrPeriod);
    StrategyConfigValidator.assertPositiveFinite("atrStopMultiplier", config.atrStopMultiplier);
    StrategyConfigValidator.assertPositiveFinite(
      "atrTrailingMultiplier",
      config.atrTrailingMultiplier,
    );
    StrategyConfigValidator.assertNonNegativeFinite("kdjOversold", config.kdjOversold);
    StrategyConfigValidator.assertNonNegativeFinite("jOversold", config.jOversold);
    if (typeof config.requireDifPositive !== "boolean" || typeof config.requireKdjOversold !== "boolean") {
      throw new Error("策略配置非法：requireDifPositive/requireKdjOversold 必须是开关值");
    }
    }
}

/**
 * MACD/KDJ 策略配置工厂：策略参数的默认值与覆盖入口；
 * 非法参数在此明确抛错。
 */
export class MacdKdjConfigFactory {
public static createMacdKdjConfig(overrides: Partial<MacdKdjStrategyConfig> = {}): MacdKdjStrategyConfig {
  const config = { ...defaultMacdKdjConfig, ...overrides };
  MacdKdjConfigValidator.validate(config);
  return config;
}
}

export const createMacdKdjConfig = MacdKdjConfigFactory.createMacdKdjConfig;
