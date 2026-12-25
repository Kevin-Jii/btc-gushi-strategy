/**
 * 实盘策略评估器：把已收盘 K 线分发给葛氏主策略与 MACD/KDJ 动量策略，
 * 统一输出 StrategyEvaluation。只评估不下单；下单/止损决策在 LiveTrader。
 * 口径：只吃已收盘 K 线（收盘触发），与回测逐根评估一致。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import type { Candle, StrategySignal as DataStrategySignal } from "../data/types.js";
import { StrategyEngine, type StrategyEvaluation } from "../strategies/strategy.js";
import { evaluateMacdKdj, shouldBuy as shouldBuyMacdKdj, shouldSell as shouldSellMacdKdj } from "../strategies/macd-kdj/macd-kdj-rules.js";
import { defaultMacdKdjConfig } from "../strategies/macd-kdj/macd-kdj-config.js";
import type { MacdKdjSnapshot } from "../strategies/macd-kdj/macd-kdj-types.js";

/** 双策略收盘评估器，持有葛氏引擎的增量状态与最近 MACD/KDJ 快照。 */
export class LiveStrategyEvaluator {
  private strategy: StrategyEngine;
  /** 最近一次 MACD/KDJ 快照，供 ATR 止损口径读取。 */
  public latestMacdKdj: MacdKdjSnapshot | null = null;

  public constructor(config: StrategyConfig) {
    this.strategy = new StrategyEngine(config);
  }

  /** 切换交易对/周期时重置增量状态，避免旧行情污染新评估。 */
  public reset(config: StrategyConfig): void {
    this.strategy = new StrategyEngine(config);
    this.latestMacdKdj = null;
  }

  /** 对指定策略评估一根已收盘 K 线；数据不足返回 null。 */
  public process(strategyId: "gushi-ma" | "macd-kdj-momentum", candle: Candle, candles: Candle[]): StrategyEvaluation | null {
    if (strategyId === "gushi-ma") return this.strategy.process(candle);
    const snapshot = evaluateMacdKdj([...candles], defaultMacdKdjConfig);
    this.latestMacdKdj = snapshot;
    if (!snapshot) return null;
    const buy = shouldBuyMacdKdj(snapshot, defaultMacdKdjConfig);
    const sell = shouldSellMacdKdj(snapshot);
    const signal = { buy: buy ? "MACD_KDJ_BUY" : null, sell: sell ? "MACD_KDJ_EXIT" : null, ...(buy ? { buyReason: `MACD/KDJ 共振评分 ${snapshot.score}/10` } : {}), ...(sell ? { sellReason: "MACD 动能衰竭并跌破 EMA20" } : {}) } as unknown as DataStrategySignal;
    return { context: { currentPrice: candle.close, prevClose: candle.close, prev2Close: candle.close, prevOpen: candle.open, prevLow: candle.low, prevHigh: candle.high, ma20: snapshot.ema20, ma60: snapshot.ema20, ma120: snapshot.ema20, prevMA120: snapshot.ema20, ma120_6: snapshot.ema20, prevMA60: snapshot.ema20, ma60_3: snapshot.ema20, ma60_4: snapshot.ema20, ma60_5: snapshot.ema20, ma60_6: snapshot.ema20, prevBias60: 0, bias60: 0, volumeConfirm: snapshot.volumeConfirmed, resistance: candle.high, support: candle.low }, signal, trendFilter: snapshot.hardConditions.emaTrend, entrySignal: buy };
  }

}
