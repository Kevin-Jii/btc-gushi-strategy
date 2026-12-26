/**
 * MACD/KDJ 动量策略插件：实现统一 Strategy 接口，供注册中心与信号聚合使用。
 *  * 主要 class：MacdKdjStrategy；规则细节见 MacdKdjRules。
 */
import { BaseStrategy, createHoldSignal } from "../core/strategy.interface.js";
import type { StrategyContext, StrategyMetadata, StrategySignal } from "../core/strategy-types.js";
import { createMacdKdjConfig, defaultMacdKdjConfig, type MacdKdjStrategyConfig } from "./macd-kdj-config.js";
import { evaluateMacdKdj, shouldBuy, shouldSell } from "./macd-kdj-rules.js";

const metadata: StrategyMetadata = { id: "macd-kdj-momentum", name: "MACD + KDJ 动量策略", version: "1.0.0", description: "MACD 判断方向，KDJ 寻找回调结束点，成交量确认入场，适用于 BTC 5m 超短线。", category: "momentum", market: "futures", supportedTimeframes: ["5m", "15m"], requiredIndicators: ["EMA20", "MACD(12,26,9)", "KDJ(9,3,3)", "VolumeMA20", "ATR14"] };

export class MacdKdjStrategy extends BaseStrategy {
  private readonly config: MacdKdjStrategyConfig;
  public constructor(overrides: Partial<MacdKdjStrategyConfig> = {}) { super(); this.config = createMacdKdjConfig(overrides); }
  public getMetadata(): StrategyMetadata { return metadata; }
  public evaluate(context: StrategyContext): StrategySignal {
    // history 已包含当前 K 线（且已截断到 index），不能再拼接 current，否则当前 K 线被算两次。
    // 评估只读 OHLCV，不必把全部历史 K 线逐根拷贝一遍；history 已截断到
    // index 时直接用原数组，更长时只切引用不拷贝对象。信号结果不变。
    const history = context.candles.history;
    const candles = (history.length === context.candles.index + 1 ? history : history.slice(0, context.candles.index + 1)) as typeof history & Array<{ isClosed?: boolean }>;
    const snapshot = evaluateMacdKdj(candles, this.config);
    if (!snapshot) return createHoldSignal(metadata.id, "指标预热不足，需要 MACD/KDJ/ATR 历史数据");
    if (shouldBuy(snapshot, this.config)) return { signalId: `${metadata.id}-${context.candles.current.timestamp}`, strategyId: metadata.id, strategyVersion: metadata.version, timestamp: context.candles.current.timestamp, action: "BUY", strength: Math.min(snapshot.score / 10, 1), reason: `MACD 动能增强 + KDJ 回调金叉 + EMA20 + 成交量确认（${snapshot.score}/10）`, rule: "MACD_KDJ_BUY", barIndex: context.candles.index, price: context.candles.current.close, metadata: { snapshot } };
    if (shouldSell(snapshot)) return { signalId: `${metadata.id}-${context.candles.current.timestamp}`, strategyId: metadata.id, strategyVersion: metadata.version, timestamp: context.candles.current.timestamp, action: "SELL", strength: 0.8, reason: "MACD 动能衰竭并跌破 EMA20 环境", rule: "MACD_MOMENTUM_EXIT", barIndex: context.candles.index, price: context.candles.current.close, metadata: { snapshot } };
    return createHoldSignal(metadata.id, `等待 MACD/KDJ 共振（当前评分 ${snapshot.score}/10）`);
  }
  public getConfig(): MacdKdjStrategyConfig { return { ...this.config }; }
}
