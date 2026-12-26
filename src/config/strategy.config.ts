/**
 * 策略全局配置：均线周期、仓位比例、止损与规则阈值的唯一来源。
 *  * 主要 class：StrategyConfigFactory（创建）、StrategyConfigValidator（校验）；
 * 回测、实盘、仪表盘共用同一默认值，改参数只改这里。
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

/**
 * 葛氏规则真正用到的五个阈值。主路径 StrategyConfig 与插件版
 * GushiStrategyConfig 都包含这五项且同名同义，规则层只依赖这一
 * 窄接口，插件配置经适配层逐字段映射后直接委托主路径规则，
 * 两套口径从此只有一份实现（B 档 1 单源化）。
 */
export interface GushiRuleConfig {
  reclaimBuffer: number;
  pullbackTolerance: number;
  g4BiasThreshold: number;
  g5BiasThreshold: number;
  maFlatTolerance: number;
}

/**
 * 各策略配置共有的基础参数：均线/量能周期与止损比例。
 * 主配置、葛氏插件配置、MACD-KDJ 配置都包含这七项，校验只写一份。
 * 注意与策略实例层（strategy-instance.ts）的分工：实例层校验的是
 * 用户表单的仓位比例/杠杆/止损（另一份对象），这里校验的是策略
 * 算法参数本身，两边不重复、也不互相覆盖。
 */
export interface StrategyBaseConfig {
  fastMA: number;
  midMA: number;
  slowMA: number;
  volumeMA: number;
  stopLossPct: number;
  trailingStopPct: number;
  trailingActivationProfit: number;
}

/**
 * 策略参数层配置校验（B 档 8）：周期/阈值/倍数非法时明确抛错，
 * 不再靠下游指标函数的边界行为（如 volumePeriod=0 算出 NaN 后
 * 静默不出信号）。只拦「数学上无意义」的取值：周期必须为正整数
 * 且快<中<慢、阈值/倍数不得为负或非有限数、比例须落在 (0,1)；
 * 不设业务上限，调参实验的合法取值不受影响。
 * 校验入口：各配置工厂创建时、引擎构造与每根评估前（防运行中
 * 配置对象被外部改坏）、插件 updateConfig 时。
 */
export class StrategyConfigValidator {
  /** 周期类参数：必须为正整数（0/负数/小数/NaN 都无意义）。 */
  public static assertPositiveInteger(name: string, value: number): void {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`策略配置非法：${name} 必须是正整数，当前值 ${value}`);
    }
  }

  /** 倍数/正阈值：必须为有限正数。 */
  public static assertPositiveFinite(name: string, value: number): void {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`策略配置非法：${name} 必须是大于 0 的有限数，当前值 ${value}`);
    }
  }

  /** 缓冲/容差类阈值：允许为 0（表示不加缓冲），但不得为负或非有限数。 */
  public static assertNonNegativeFinite(name: string, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`策略配置非法：${name} 必须是不小于 0 的有限数，当前值 ${value}`);
    }
  }

  /** 比例类参数（止损等）：必须落在 (0, 1) 开区间。 */
  public static assertFraction(name: string, value: number): void {
    if (!Number.isFinite(value) || value <= 0 || value >= 1) {
      throw new Error(`策略配置非法：${name} 必须是 0 到 1 之间（不含两端）的比例，当前值 ${value}`);
    }
  }

  /** 校验三套策略共有的基础参数（均线周期顺序、量能周期、止损比例）。 */
  public static validateBaseConfig(config: StrategyBaseConfig): void {
    StrategyConfigValidator.assertPositiveInteger("fastMA", config.fastMA);
    StrategyConfigValidator.assertPositiveInteger("midMA", config.midMA);
    StrategyConfigValidator.assertPositiveInteger("slowMA", config.slowMA);
    if (!(config.fastMA < config.midMA && config.midMA < config.slowMA)) {
      throw new Error(
        `策略配置非法：均线周期必须满足 fastMA < midMA < slowMA，` +
          `当前 fastMA=${config.fastMA}、midMA=${config.midMA}、slowMA=${config.slowMA}`,
      );
    }
    StrategyConfigValidator.assertPositiveInteger("volumeMA", config.volumeMA);
    StrategyConfigValidator.assertFraction("stopLossPct", config.stopLossPct);
    StrategyConfigValidator.assertFraction("trailingStopPct", config.trailingStopPct);
    // 激活利润可以超过 100%（长线大行情），只要求非负有限。
    StrategyConfigValidator.assertNonNegativeFinite(
      "trailingActivationProfit",
      config.trailingActivationProfit,
    );
  }

  /** 校验葛氏五项规则阈值（主路径与插件共用同一份判断）。 */
  public static validateGushiRuleConfig(config: GushiRuleConfig): void {
    StrategyConfigValidator.assertNonNegativeFinite("reclaimBuffer", config.reclaimBuffer);
    StrategyConfigValidator.assertNonNegativeFinite("pullbackTolerance", config.pullbackTolerance);
    // BIAS 阈值为 0 时 G4/G5 会退化为「只要反弹/回撤就触发」，属无意义取值。
    StrategyConfigValidator.assertPositiveFinite("g4BiasThreshold", config.g4BiasThreshold);
    StrategyConfigValidator.assertPositiveFinite("g5BiasThreshold", config.g5BiasThreshold);
    StrategyConfigValidator.assertNonNegativeFinite("maFlatTolerance", config.maFlatTolerance);
  }

  /** 校验主路径完整配置：基础参数 + 葛氏阈值 + 主路径独有参数。 */
  public static validateStrategyConfig(config: StrategyConfig): void {
    StrategyConfigValidator.validateBaseConfig(config);
    StrategyConfigValidator.validateGushiRuleConfig(config);
    StrategyConfigValidator.assertPositiveInteger("breakoutLookback", config.breakoutLookback);
    StrategyConfigValidator.assertPositiveInteger("supportLookback", config.supportLookback);
    if (!Number.isFinite(config.targetPercent) || config.targetPercent <= 0 || config.targetPercent > 1) {
      throw new Error(
        `策略配置非法：targetPercent 必须是 0 到 1 之间（不含 0）的比例，当前值 ${config.targetPercent}`,
      );
    }
    StrategyConfigValidator.assertPositiveFinite("volumeMultiplier", config.volumeMultiplier);
    if (!Number.isInteger(config.cooldownBars) || config.cooldownBars < 0) {
      throw new Error(`策略配置非法：cooldownBars 必须是不小于 0 的整数，当前值 ${config.cooldownBars}`);
    }
  }
}

/** 校验主路径配置的便捷入口，非法时抛带字段名的中文错误。 */
export const validateStrategyConfig = StrategyConfigValidator.validateStrategyConfig;

/** 创建策略配置，调用方只需要覆盖需要调整的参数；非法参数在此明确抛错。 */
/**
 * 策略配置工厂：集中维护默认参数，调用方只覆盖差异项；回测、实盘、仪表盘共用同一口径。
 */
export class StrategyConfigFactory {
public static createStrategyConfig(
  overrides: Partial<StrategyConfig> = {},
): StrategyConfig {
  const config = { ...defaultStrategyConfig, ...overrides };
  StrategyConfigValidator.validateStrategyConfig(config);
  return config;
}
}

export const createStrategyConfig = StrategyConfigFactory.createStrategyConfig;
