/**
 * 回测引擎：信号收盘评估、下一根开盘成交（含滑点），与实盘时点一致。
 *  * 主要 class：BacktestEngine；绩效统计见 PerformanceCalculator，止损口径见 RiskExitEvaluator。
 */
import { Decimal } from "decimal.js";
import type { StrategyConfig } from "../config/strategy.config.js";
import { defaultStrategyConfig } from "../config/strategy.config.js";
import { calculateIndicators } from "../data/market-data.js";
import type { Candle, EquityPoint, GushiBuySignal, GushiSellSignal, Position, Trade } from "../data/types.js";
import { evaluateRiskExit, RiskManager } from "../risk/risk-manager.js";
import { evaluateStrategyAtIndex } from "../strategies/strategy.js";
import { calculatePerformance, type PerformanceReport } from "./performance.js";

export interface BacktestOptions {
  config?: StrategyConfig;
  initialCapital?: number;
  feeRate?: number;
  positionFraction?: number;
  /** 单边滑点率，默认 0.05%。 */
  slippageRate?: number;
}

export interface SignalCounts {
  buy: Record<Exclude<GushiBuySignal, null>, number>;
  sell: Record<Exclude<GushiSellSignal, null>, number>;
}

export interface BacktestResult {
  config: StrategyConfig;
  trades: Trade[];
  equity: EquityPoint[];
  signals: SignalCounts;
  performance: PerformanceReport;
}

/**
 * 回测引擎：只做多现货回测。信号在第 i 根收盘评估、第 i+1 根开盘成交（加滑点），
 * 与实盘收盘确认后下单时点一致，避免同根收盘成交的乐观偏差；止损盘中触发、用此前峰值。
 * 与 LiveTrader 共用策略评估与止损口径，保证回测/实盘一致。
 */
export class BacktestEngine {
  /** 构造时固定回测选项，适合需要多次运行同一配置的服务。 */
  public constructor(private readonly options: BacktestOptions = {}) {}

  /** 用构造时选项运行回测；等价于静态 runBacktest(candles, options)。 */
  public run(candles: Candle[]): BacktestResult {
    return BacktestEngine.runBacktest(candles, this.options);
  }

private static emptySignalCounts = (): SignalCounts => ({
  buy: { G1: 0, G2: 0, G3: 0, G4: 0 },
  sell: { G5: 0, G6: 0, G7: 0, G8: 0 },
});

private static isStrategyConfig(value: BacktestOptions | StrategyConfig): value is StrategyConfig {
  return "fastMA" in value && "midMA" in value && "slowMA" in value;
}

private static normalizeOptions(optionsOrConfig: BacktestOptions | StrategyConfig): Required<BacktestOptions> {
  const options = BacktestEngine.isStrategyConfig(optionsOrConfig) ? { config: optionsOrConfig } : optionsOrConfig;
  const config = { ...defaultStrategyConfig, ...(options.config ?? {}) };
  const initialCapital = options.initialCapital ?? 100_000;
  const feeRate = options.feeRate ?? 0.001;
  // targetPercent 是策略默认的资金分配比例；调用方可以覆盖它做实验，
  // 而不必修改策略定义。
  const positionFraction = options.positionFraction ?? config.targetPercent;
  const slippageRate = options.slippageRate ?? 0.0005;
  if (!Number.isFinite(slippageRate) || slippageRate < 0 || slippageRate >= 0.1) throw new Error("slippageRate must be in the range [0, 0.1)");
  if (!Number.isFinite(initialCapital) || initialCapital <= 0) throw new Error("initialCapital must be positive");
  if (!Number.isFinite(feeRate) || feeRate < 0) throw new Error("feeRate must be non-negative");
  if (!Number.isFinite(positionFraction) || positionFraction <= 0 || positionFraction > 1) {
    throw new Error("positionFraction must be in the range (0, 1]");
  }
  return { config, initialCapital, feeRate, positionFraction, slippageRate };
}

/**
 * 运行只做多的现货回测。信号在第 i 根 K 线收盘时评估，下一根开盘价成交（加滑点），
 * 与实盘收盘确认后下单的时点一致；止损为盘中触发单，用此前峰值计算有效止损。
 */
public static runBacktest(
  candles: Candle[],
  optionsOrConfig: BacktestOptions | StrategyConfig = {},
): BacktestResult {
  if (candles.length === 0) throw new Error("At least one candle is required");
  const options = BacktestEngine.normalizeOptions(optionsOrConfig);
  const indicators = calculateIndicators(candles, options.config);
  const trades: Trade[] = [];
  const equity: EquityPoint[] = [];
  const signals = BacktestEngine.emptySignalCounts();
  const riskManager = new RiskManager();
  let cash = Decimal(options.initialCapital);
  let position: Position | null = null;
  let entryFee = Decimal(0);
  let entryReason: GushiBuySignal = null;

  const closePosition = (barIndex: number, exitPrice: number, exitReason: Trade["exitReason"]): void => {
    if (!position) return;
    const safeExitPrice = Math.max(0, exitPrice);
    const exitNotional = Decimal(position.quantity).mul(safeExitPrice);
    const exitFee = exitNotional.mul(options.feeRate);
    cash = cash.add(exitNotional).sub(exitFee);
    const grossPnl = Decimal(safeExitPrice).sub(position.entryPrice).mul(position.quantity);
    const fees = entryFee.add(exitFee);
    const netPnl = grossPnl.sub(fees);
    const cost = Decimal(position.entryPrice).mul(position.quantity).add(entryFee);
    trades.push({
      entryTimestamp: position.entryTimestamp,
      exitTimestamp: candles[barIndex]?.timestamp ?? position.entryTimestamp,
      entryPrice: position.entryPrice,
      exitPrice: safeExitPrice,
      quantity: position.quantity,
      grossPnl: grossPnl.toNumber(),
      fees: fees.toNumber(),
      netPnl: netPnl.toNumber(),
      returnPct: cost.gt(0) ? netPnl.div(cost).toNumber() : 0,
      entryReason,
      exitReason,
    });
    position = null;
    entryFee = Decimal(0);
    entryReason = null;
    riskManager.registerExit(barIndex);
  };

  let pendingEntry: GushiBuySignal = null;
  let pendingExit: GushiSellSignal = null;

  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index];
    if (!candle) continue;

    // 1) 上一根收盘信号在本根开盘成交。
    if (position && pendingExit) {
      closePosition(index, candle.open * (1 - options.slippageRate), pendingExit);
      pendingExit = null;
    }
    if (!position && pendingEntry && riskManager.canEnter(index, options.config.cooldownBars)) {
      const entryPrice = candle.open * (1 + options.slippageRate);
      const availableCash = cash.mul(options.positionFraction);
      const quantity = availableCash.div(Decimal(entryPrice).mul(1 + options.feeRate));
      const notional = quantity.mul(entryPrice);
      const fee = notional.mul(options.feeRate);
      if (entryPrice > 0 && quantity.gt(0)) {
        cash = cash.sub(notional).sub(fee);
        position = {
          side: "long",
          entryPrice,
          quantity: quantity.toNumber(),
          entryTimestamp: candle.timestamp,
          entryBarIndex: index,
          peakPrice: entryPrice,
        };
        entryFee = fee;
        entryReason = pendingEntry;
      }
    }
    pendingEntry = null;

    // 2) 盘中止损（触发单语义）：用此前峰值算有效止损，跳空按开盘价，再扣滑点。
    if (position) {
      const riskExit = evaluateRiskExit(candle, position, options.config);
      if (riskExit) {
        closePosition(index, riskExit.price * (1 - options.slippageRate), riskExit.reason);
        pendingExit = null;
      } else {
        position.peakPrice = Math.max(position.peakPrice, candle.high);
      }
    }

    // 3) 收盘评估信号，排队到下一根开盘执行；同根不卖后立刻买。
    const evaluation = evaluateStrategyAtIndex(candles, indicators, index, options.config);
    if (evaluation?.signal.buy) signals.buy[evaluation.signal.buy] += 1;
    if (evaluation?.signal.sell) signals.sell[evaluation.signal.sell] += 1;
    if (position && evaluation?.signal.sell) {
      pendingExit = evaluation.signal.sell;
    } else if (!position && evaluation?.entrySignal && evaluation.signal.buy) {
      pendingEntry = evaluation.signal.buy;
    }

    const markedPosition = position ? Decimal(position.quantity).mul(candle.close) : Decimal(0);
    equity.push({ timestamp: candle.timestamp, equity: cash.add(markedPosition).toNumber() });
  }

  // 按最后已知收盘价平掉未结束的仓位，使最终权益等于现金。
  if (position) {
    const lastIndex = candles.length - 1;
    const lastCandle = candles[lastIndex];
    if (lastCandle) {
      closePosition(lastIndex, lastCandle.close, "end-of-data");
      const lastEquity = equity.at(-1);
      if (lastEquity) lastEquity.equity = cash.toNumber();
    }
  }

  return {
    config: options.config,
    trades,
    equity,
    signals,
    performance: calculatePerformance(options.initialCapital, trades, equity),
  };
}
}

export const runBacktest = BacktestEngine.runBacktest;
