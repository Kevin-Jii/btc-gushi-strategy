/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { ChartInterval } from "../exchange/interval.js";
import { GarchVolatility } from "./garch.js";
import { Stats } from "./stats.js";
import type { BacktestRiskMetrics } from "./types.js";

/**
 * 回测评价指标计算：权益曲线按根采样，基准为同期买入持有。
 * 夏普/信息比率按根收益年化（无风险利率 0）；DSR 按 Bailey–López de Prado
 * 公式用尝试次数、偏度、峰度修正，给出「真实夏普 > 0」的可信概率。
 */
export class BacktestMetrics {
  public static calculate(input: {
    initialCapital: number;
    /** 每根收盘权益（与 candles 等长）。 */
    equity: number[];
    /** 每根收盘价（买入持有基准）。 */
    closes: number[];
    interval: string;
    /** 最大回撤（%，负数或 0），与回测汇总同一口径传入。 */
    maxDrawdownPct: number;
    /** 调参尝试次数（≥1）：试得越多 DSR 打折越狠。 */
    trialCount: number;
  }): BacktestRiskMetrics {
    const barsPerYear = GarchVolatility.barsPerYear(input.interval);
    const equityReturns: number[] = [];
    for (let i = 1; i < input.equity.length; i += 1) {
      const prev = input.equity[i - 1] ?? 0;
      const curr = input.equity[i] ?? 0;
      if (prev > 0) equityReturns.push(curr / prev - 1);
    }
    const benchmarkReturns: number[] = [];
    for (let i = 1; i < input.closes.length; i += 1) {
      const prev = input.closes[i - 1] ?? 0;
      const curr = input.closes[i] ?? 0;
      if (prev > 0 && curr > 0) benchmarkReturns.push(curr / prev - 1);
    }
    const activeReturns = equityReturns.map((r, i) => r - (benchmarkReturns[i] ?? 0));

    const sharpePerBar = BacktestMetrics.sharpePerBar(equityReturns);
    const sharpeRatio = sharpePerBar * Math.sqrt(barsPerYear);
    const activeStd = Stats.stdev(activeReturns);
    const informationRatio = activeStd > 0
      ? (Stats.mean(activeReturns) / activeStd) * Math.sqrt(barsPerYear)
      : 0;

    const finalEquity = input.equity.at(-1) ?? input.initialCapital;
    const years = Math.max(input.equity.length, 1) / barsPerYear;
    const annualizedReturnPct = finalEquity > 0 && input.initialCapital > 0
      ? ((finalEquity / input.initialCapital) ** (1 / years) - 1) * 100
      : -100;
    const calmarRatio = input.maxDrawdownPct < 0
      ? (annualizedReturnPct / 100) / (Math.abs(input.maxDrawdownPct) / 100)
      : 0;

    // 最长水下期：权益低于历史峰值的最长连续根数（回撤深且久都是成本）。
    let peak = -Infinity;
    let underwater = 0;
    let maxUnderwaterBars = 0;
    for (const value of input.equity) {
      if (value >= peak) {
        peak = value;
        underwater = 0;
      } else {
        underwater += 1;
        maxUnderwaterBars = Math.max(maxUnderwaterBars, underwater);
      }
    }

    const firstClose = input.closes[0] ?? 0;
    const lastClose = input.closes.at(-1) ?? 0;
    const benchmarkReturnPct = firstClose > 0 ? (lastClose / firstClose - 1) * 100 : 0;

    const trialCount = Math.max(1, Math.floor(input.trialCount) || 1);
    const deflatedSharpePct = BacktestMetrics.deflatedSharpe(equityReturns, sharpePerBar, trialCount) * 100;
    const deflatedSharpeVerdict = deflatedSharpePct > 95 ? "可信" : deflatedSharpePct >= 50 ? "存疑" : "疑似过拟合";

    return {
      sharpeRatio,
      informationRatio,
      calmarRatio,
      annualizedReturnPct,
      maxUnderwaterBars,
      maxUnderwaterDays: (maxUnderwaterBars * ChartInterval.milliseconds(input.interval)) / 86_400_000,
      benchmarkReturnPct,
      trialCount,
      deflatedSharpePct,
      deflatedSharpeVerdict,
    };
  }

  /** 单根夏普（未年化）：DSR 公式用单根口径。 */
  private static sharpePerBar(returns: number[]): number {
    const std = Stats.stdev(returns);
    return std > 0 ? Stats.mean(returns) / std : 0;
  }

  /**
   * Deflated Sharpe Ratio（概率 0~1）：
   * 先算尝试 N 次后「运气最好那次」的期望夏普门槛 SR0，
   * 再用收益偏度/峰度修正夏普估计方差，得到真实夏普超过门槛的概率。
   * N=1 时门槛为 0，退化为普通夏普显著性（Probabilistic Sharpe）。
   */
  private static deflatedSharpe(returns: number[], sharpePerBar: number, trialCount: number): number {
    const t = returns.length;
    if (t < 3) return 0.5;
    const avg = Stats.mean(returns);
    const std = Stats.stdev(returns);
    if (!(std > 0)) return 0.5;
    let m3 = 0;
    let m4 = 0;
    for (const r of returns) {
      const z = (r - avg) / std;
      m3 += z ** 3;
      m4 += z ** 4;
    }
    const skew = m3 / t;
    const kurtosis = m4 / t; // 非超额峰度（正态=3），DSR 公式口径。
    // 夏普估计方差（单根口径），偏度/峰度修正项。
    const varianceTerm = Math.max(1e-12, 1 - skew * sharpePerBar + ((kurtosis - 1) / 4) * sharpePerBar ** 2);
    let threshold = 0;
    if (trialCount > 1) {
      // 多次尝试下最大夏普的期望（Euler–Mascheroni 近似），方差取 1/(T-1) 量级。
      const eulerGamma = 0.5772156649;
      const srStd = Math.sqrt(varianceTerm / (t - 1));
      threshold = srStd * (
        (1 - eulerGamma) * Stats.normalQuantile(1 - 1 / trialCount)
        + eulerGamma * Stats.normalQuantile(1 - 1 / (trialCount * Math.E))
      );
    }
    const z = ((sharpePerBar - threshold) * Math.sqrt(t - 1)) / Math.sqrt(varianceTerm);
    return Stats.normalCdf(z);
  }
}
