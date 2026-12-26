/**
 * 葛氏八法则策略
 * 实现 Strategy 接口，作为策略插件运行
 */

import { BaseStrategy, createHoldSignal } from "../core/strategy.interface.js";
import type {
  StrategyContext,
  StrategySignal,
  StrategyMetadata,
} from "../core/strategy-types.js";
import type { GushiRuleConfig } from "../../config/strategy.config.js";
import { GushiContextBuilder, GushiRules, type GushiContext } from "../gushi.js";
import type { GushiStrategyConfig } from "./gushi-config.js";
import { GushiConfigAdapter, defaultGushiConfig } from "./gushi-config.js";
import { GUSHI_INTERVALS } from "../strategy-instance.js";

/**
 * 葛氏策略元信息
 */
const GUSHI_METADATA: StrategyMetadata = {
  id: "gushi-ma",
  name: "葛氏八法则 MA 趋势策略",
  version: "1.0.0",
  description: "基于葛氏八法则的均线趋势交易策略，适用于 BTC/USDT 永续（SWAP）等主流加密货币",
  category: "trend",
  // B 档 6：与实例层口径对齐——实盘跑 OKX 永续（SWAP，元信息
  // Market 类型里即 futures），周期只允许实例层 GUSHI_INTERVALS
  // （1h/1d/1w/1M）；直接引用同一常量，元信息不再自写一份漂移。
  // 旧值 spot + 1d/4h/1h 与实际运行口径不符，已纠正。
  market: "futures",
  supportedTimeframes: [...GUSHI_INTERVALS],
  requiredIndicators: ["ma20", "ma60", "ma120", "bias60", "volumeConfirm"],
  parameterDefinitions: [
    {
      name: "reclaimBuffer",
      type: "number",
      default: 0.005,
      min: 0,
      max: 0.02,
      step: 0.001,
      description: "重新站上均线需要的缓冲幅度",
    },
    {
      name: "pullbackTolerance",
      type: "number",
      default: 0.01,
      min: 0,
      max: 0.03,
      step: 0.005,
      description: "回踩均线的容许幅度",
    },
    {
      name: "g4BiasThreshold",
      type: "number",
      default: 0.08,
      min: 0.03,
      max: 0.15,
      step: 0.01,
      description: "G4 超卖 BIAS 阈值",
    },
    {
      name: "g5BiasThreshold",
      type: "number",
      default: 0.12,
      min: 0.05,
      max: 0.25,
      step: 0.01,
      description: "G5 超涨 BIAS 阈值",
    },
    {
      name: "maFlatTolerance",
      type: "number",
      default: 0.002,
      min: 0,
      max: 0.01,
      step: 0.001,
      description: "均线走平判断容差",
    },
  ],
  author: "BTC Gushi Strategy",
  createdAt: Date.now(),
};

/**
 * 葛氏策略
 * 实现葛氏八法则交易逻辑
 */
export class GushiStrategy extends BaseStrategy {
  /** 策略元信息 */
  readonly metadata: StrategyMetadata = GUSHI_METADATA;

  /** 策略配置 */
  private config: GushiStrategyConfig;

  /**
   * 适配后的主路径规则阈值配置（构造/更新配置时刷新）。
   * 规则评估直接委托主路径 GushiRules，不再复制一份插件规则。
   */
  private ruleConfig: GushiRuleConfig;

  constructor(config: Partial<GushiStrategyConfig> = {}) {
    super();
    this.config = { ...defaultGushiConfig, ...config };
    // 参数层校验：周期顺序错/负阈值等在此明确抛错，不带病评估。
    GushiConfigAdapter.validate(this.config);
    this.ruleConfig = GushiConfigAdapter.toRuleConfig(this.config);
  }

  getMetadata(): StrategyMetadata {
    return {
      ...this.metadata,
      updatedAt: Date.now(),
    };
  }

  /**
   * 评估策略信号
   */
  evaluate(context: StrategyContext): StrategySignal {
    const gushiContext = this.buildGushiContext(context);
    if (!gushiContext) {
      return createHoldSignal(this.metadata.id, "Insufficient data for Gushi evaluation");
    }

    const trendFilter = this.checkTrendFilter(gushiContext);
    const signal = this.generateSignal(gushiContext, context.position.current !== null);

    // 与回测/实盘统一：入场 = 趋势过滤 + 量能确认 + G1-G4。
    if (signal.action === "BUY" && !trendFilter) {
      return createHoldSignal(this.metadata.id, "Trend filter not passed");
    }
    if (signal.action === "BUY" && !gushiContext.volumeConfirm) {
      return createHoldSignal(this.metadata.id, "Volume not confirmed");
    }

    return {
      signalId: `${this.metadata.id}-${context.candles.current.timestamp}`,
      strategyId: this.metadata.id,
      strategyVersion: this.metadata.version,
      timestamp: context.candles.current.timestamp,
      action: signal.action,
      strength: signal.strength,
      reason: signal.reason,
      rule: signal.rule ?? null,
      barIndex: context.candles.index,
      price: context.candles.current.close,
      metadata: {
        trendFilter,
        volumeConfirm: context.indicators.current.volumeConfirm,
      },
    };
  }

  /**
   * 构建葛氏上下文：委托主路径共用的 GushiContextBuilder，
   * 字段取数与有限性检查（含 prevMA120/ma120_6/resistance/support）
   * 与实盘/回测完全一致；数据不足或含坏数据返回 null。
   */
  private buildGushiContext(context: StrategyContext): GushiContext | null {
    return GushiContextBuilder.build(
      context.candles.history,
      context.indicators.history,
      context.candles.index,
    );
  }

  /**
   * 趋势过滤：MA60 必须高于 MA120，且 MA120 不能处于下降趋势
   */
  private checkTrendFilter(ctx: GushiContext): boolean {
    // 委托主路径同一实现：MA60>MA120 且 MA120 不下降。
    return GushiRules.checkTrendFilter(ctx.ma60, ctx.ma120, ctx.prevMA120, ctx.ma120_6);
  }

  /**
   * 生成交易信号
   */
  private generateSignal(ctx: GushiContext, hasPosition = false): { action: "BUY" | "SELL" | "HOLD"; strength: number; reason: string; rule: string | undefined } {
    // 规则选择委托主路径 GushiRules：优先级与短路口径只有一份；
    // 插件只负责把命中的规则映射为强度与中文文案。
    const buyRule = GushiRules.selectBuyRule(ctx, this.ruleConfig);
    const sellRule = GushiRules.selectSellRule(ctx, this.ruleConfig);
    const buy: [string, number, string] | null =
      buyRule === "G1" ? ["G1", 0.9, "G1: 价格重新站上趋平或上行的 MA60"]
      : buyRule === "G2" ? ["G2", 0.85, "G2: 回踩 MA60 后恢复上行"]
      : buyRule === "G3" ? ["G3", 0.75, "G3: 价格以缓冲幅度重新站上 MA60"]
      : buyRule === "G4" ? ["G4", 0.7, "G4: 超卖反弹且长期趋势有效"]
      : null;
    const sell: [string, number, string] | null =
      sellRule === "G5" ? ["G5", 0.85, "G5: 过度上涨后开始回撤"]
      : sellRule === "G6" ? ["G6", 0.9, "G6: MA60 由升转降"]
      : sellRule === "G7" ? ["G7", 0.75, "G7: 重新站上 MA60 失败后转弱"]
      : sellRule === "G8" ? ["G8", 0.85, "G8: 价格跌破正在下降的 MA60"]
      : null;
    // 买卖同现时与回测一致：有持仓先卖，无持仓才考虑买。
    if (sell && (hasPosition || !buy)) {
      return { action: "SELL", strength: sell[1], reason: sell[2], rule: sell[0] };
    }
    if (buy) {
      return { action: "BUY", strength: buy[1], reason: buy[2], rule: buy[0] };
    }
    return { action: "HOLD", strength: 0, reason: "无葛氏信号", rule: undefined };
  }

  /**
   * 获取当前配置
   */
  getConfig(): GushiStrategyConfig {
    return { ...this.config };
  }

  /**
   * 更新配置
   */
  updateConfig(overrides: Partial<GushiStrategyConfig>): void {
    const next = { ...this.config, ...overrides };
    // 先校验再落配置：非法更新明确抛错且保留旧配置，不带病评估。
    GushiConfigAdapter.validate(next);
    this.config = next;
    this.ruleConfig = GushiConfigAdapter.toRuleConfig(next);
  }
}
