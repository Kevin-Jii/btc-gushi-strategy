/**
 * 多窗口坩埚适应度：长/中/短窗口加权评估，防单窗口过拟合。
 *
 * 口径（评估报告第一阶段定版，基准由 Ghost DCA 改为买入持有）：
 * - 数据按时间切分：最近 20% 留作样本外（OOS），绝不参与适应度，
 *   只在进化结束后对挑战者与基线各复核一次并展示；
 * - 训练段内三窗口：长=全训练段、中=后 50%、短=后 25%，权重 0.5/0.3/0.2；
 * - 每窗口得分 = 对数 Alpha − 1.5×超额回撤 + 10×Calmar（钳制 [-2,3]）：
 *   原始 Alpha 在长窗口会被买入持有数倍涨幅淹没（评估报告亦建议
 *   Calmar 混合而非纯 Alpha），对数口径跨窗口可比，展示仍给原始 Alpha；
 * - fatal 硬否决：任一窗口最大回撤达到阈值（默认 60%）直接判死，
 *   适应度大幅负分，绝不靠收益抵消；
 * - 级联短路：短窗口先评，fatal 立即退出跳过中/长窗口省算力；
 * - 信号与回测同函数：直接复用 HistoryBacktestEngine 轻量模式，
 *   只用已收盘 K 线、下一根开盘成交，无未来数据，不另写规则。
 */
import { HistoryBacktestEngine } from "../backtest/history-backtest.js";
import type { Candle } from "../data/types.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import type { CrucibleFitness, CrucibleWindowResult } from "./evolution-types.js";

/** 窗口切分结果：训练段三窗口 + 样本外段（均按时间升序）。 */
export interface CrucibleWindows {
  short: Candle[];
  medium: Candle[];
  long: Candle[];
  oos: Candle[];
}

export class CrucibleFitnessEvaluator {
  /** 窗口权重：长窗口最能代表跨周期稳健性，权重最高。 */
  private static readonly WEIGHTS = { long: 0.5, medium: 0.3, short: 0.2 } as const;
  /** 超额回撤惩罚系数（评估报告口径 1.5）。 */
  private static readonly DRAWDOWN_PENALTY = 1.5;
  /** fatal 适应度基数：保证任何 fatal 个体都排在非 fatal 之后。 */
  private static readonly FATAL_FITNESS = -1000;

  public constructor(
    private readonly candles: Candle[],
    private readonly interval: string,
    private readonly fatalDrawdownPct = 60,
  ) {}

  /**
   * 切分窗口：样本外留最近 20%（至少 130 根保证指标预热，
   * 数据不足时样本外为空并在结果里明示）；训练段至少 260 根。
   */
  public splitWindows(): CrucibleWindows {
    const total = this.candles.length;
    const oosCount = Math.floor(total * 0.2);
    const trainCount = total - oosCount;
    if (trainCount < 260) {
      throw new Error(`进化数据只有 ${total} 根 K 线，训练段不足 260 根，无法做多窗口坩埚评估，请拉更长历史或换更小周期`);
    }
    const train = this.candles.slice(0, trainCount);
    const oos = oosCount >= 130 ? this.candles.slice(trainCount) : [];
    return {
      long: train,
      medium: train.slice(Math.floor(trainCount * 0.5)),
      short: train.slice(Math.floor(trainCount * 0.75)),
      oos,
    };
  }

  /** 买入持有基准：首根开盘买入、末根收盘估值，收益与最大回撤（收盘口径）。 */
  public static buyAndHold(candles: Candle[]): { returnPct: number; maxDrawdownPct: number } {
    const first = candles[0];
    const last = candles[candles.length - 1];
    if (!first || !last || first.open <= 0) return { returnPct: 0, maxDrawdownPct: 0 };
    let peak = first.close;
    let maxDrawdownPct = 0;
    for (const candle of candles) {
      if (candle.close > peak) peak = candle.close;
      const drawdown = peak > 0 ? ((peak - candle.close) / peak) * 100 : 0;
      if (drawdown > maxDrawdownPct) maxDrawdownPct = drawdown;
    }
    return { returnPct: (last.close / first.open - 1) * 100, maxDrawdownPct };
  }

  /** 评估单个窗口（复用历史回测引擎轻量模式，信号与实盘同函数）。 */
  public evaluateWindow(
    instance: StrategyInstance,
    name: CrucibleWindowResult["name"],
    candles: Candle[],
    trialCount = 1,
  ): CrucibleWindowResult {
    const result = HistoryBacktestEngine.run(instance, candles, "csv", {
      interval: this.interval,
      lightweight: true,
      trialCount: Math.max(1, Math.min(100_000, Math.floor(trialCount))),
    });
    const benchmark = CrucibleFitnessEvaluator.buyAndHold(candles);
    const returnPct = result.summary.returnPct;
    // 回测 summary 的最大回撤为负数口径（如 -34.2 表示回撤 34.2%），坩埚统一转正数。
    const maxDrawdownPct = Math.abs(result.summary.maxDrawdownPct);
    const alphaPct = returnPct - benchmark.returnPct;
    // 对数 Alpha：收益倍数取对数差，-100% 附近钳制防 log(0)。
    const logAlphaPct = 100 * (
      Math.log(Math.max(0.01, 1 + returnPct / 100)) -
      Math.log(Math.max(0.01, 1 + benchmark.returnPct / 100))
    );
    const calmarRatio = result.summary.metrics.calmarRatio;
    const excessDrawdown = Math.max(0, maxDrawdownPct - benchmark.maxDrawdownPct);
    return {
      name,
      candleCount: candles.length,
      startTime: candles[0]?.timestamp ?? 0,
      endTime: candles[candles.length - 1]?.timestamp ?? 0,
      returnPct,
      buyHoldReturnPct: benchmark.returnPct,
      alphaPct,
      logAlphaPct,
      calmarRatio,
      maxDrawdownPct,
      buyHoldMaxDrawdownPct: benchmark.maxDrawdownPct,
      totalTrades: result.summary.totalTrades,
      winRatePct: result.summary.winRatePct,
      score: logAlphaPct - CrucibleFitnessEvaluator.DRAWDOWN_PENALTY * excessDrawdown
        + 10 * Math.min(3, Math.max(-2, calmarRatio)),
      fatal: maxDrawdownPct >= this.fatalDrawdownPct,
      skipped: false,
    };
  }

  /**
   * DSR 复核：长训练窗口按总尝试次数（种群×代数）重跑一次取
   * Deflated Sharpe。试得越多打折越狠，防把幸运参数当真本事。
   */
  public deflatedSharpe(
    instance: StrategyInstance,
    windows: CrucibleWindows,
    trialCount: number,
  ): { pct: number; verdict: string } {
    const result = HistoryBacktestEngine.run(instance, windows.long, "csv", {
      interval: this.interval,
      lightweight: true,
      trialCount: Math.max(1, Math.min(100_000, Math.floor(trialCount))),
    });
    return {
      pct: result.summary.metrics.deflatedSharpePct,
      verdict: result.summary.metrics.deflatedSharpeVerdict,
    };
  }

  /** 未评估窗口占位（级联短路跳过时展示用，数值无意义）。 */
  private skippedWindow(name: CrucibleWindowResult["name"], candles: Candle[]): CrucibleWindowResult {
    return {
      name, candleCount: candles.length,
      startTime: candles[0]?.timestamp ?? 0, endTime: candles[candles.length - 1]?.timestamp ?? 0,
      returnPct: 0, buyHoldReturnPct: 0, alphaPct: 0, logAlphaPct: 0, calmarRatio: 0, maxDrawdownPct: 0,
      buyHoldMaxDrawdownPct: 0, totalTrades: 0, winRatePct: 0, score: 0,
      fatal: false, skipped: true,
    };
  }

  /**
   * 完整坩埚评估：短窗口先评（级联短路），fatal 立即判死跳过其余窗口；
   * 长窗口交易过少（<3 笔）扣分，防「几乎不交易靠少亏赢 Alpha」的退化解。
   */
  public evaluate(instance: StrategyInstance, windows: CrucibleWindows): CrucibleFitness {
    const short = this.evaluateWindow(instance, "short", windows.short);
    if (short.fatal) {
      return {
        fitness: CrucibleFitnessEvaluator.FATAL_FITNESS - short.maxDrawdownPct,
        fatal: true,
        windows: [short, this.skippedWindow("medium", windows.medium), this.skippedWindow("long", windows.long)],
      };
    }
    const medium = this.evaluateWindow(instance, "medium", windows.medium);
    if (medium.fatal) {
      return {
        fitness: CrucibleFitnessEvaluator.FATAL_FITNESS - medium.maxDrawdownPct,
        fatal: true,
        windows: [short, medium, this.skippedWindow("long", windows.long)],
      };
    }
    const long = this.evaluateWindow(instance, "long", windows.long);
    if (long.fatal) {
      return {
        fitness: CrucibleFitnessEvaluator.FATAL_FITNESS - long.maxDrawdownPct,
        fatal: true,
        windows: [short, medium, long],
      };
    }
    let fitness =
      CrucibleFitnessEvaluator.WEIGHTS.long * long.score +
      CrucibleFitnessEvaluator.WEIGHTS.medium * medium.score +
      CrucibleFitnessEvaluator.WEIGHTS.short * short.score;
    // 交易过少惩罚：长窗口少于 3 笔说明参数几乎不入场，Alpha 不可信。
    if (long.totalTrades < 3) fitness -= (3 - long.totalTrades) * 5;
    return { fitness, fatal: false, windows: [short, medium, long] };
  }
}
