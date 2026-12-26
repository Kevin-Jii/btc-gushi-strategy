/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { ChartInterval } from "../exchange/interval.js";
import { Stats } from "./stats.js";
import { GARCH_MIN_SCALE } from "./types.js";

/**
 * GARCH(1,1) 波动率预测：σ²ₜ = ω + α·r²ₜ₋₁ + β·σ²ₜ₋₁。
 * 参数用加密市场经验值 α=0.08、β=0.90（方案建议起步值），
 * ω 由样本方差锚定长期方差：ω = (1-α-β)·样本方差，保证预测不漂移。
 * 递推本身即平滑（β=0.90 使预测对单根冲击不敏感），不再额外 EMA。
 */
export class GarchVolatility {
  public static readonly ALPHA = 0.08;
  public static readonly BETA = 0.9;

  /** 每年根数：按周期毫秒数换算（1d=365、4h=2190、1h=8760，与方案一致）。 */
  public static barsPerYear(interval: string): number {
    return (365 * 86_400_000) / ChartInterval.milliseconds(interval);
  }

  /**
   * 预测下一根年化波动率（小数，如 0.8=80%）。
   * closes 只用最近 lookbackBars 根；样本 <30 根返回 null（不约束仓位）。
   */
  public static forecastAnnualizedVol(closes: number[], interval: string, lookbackBars: number): number | null {
    const window = closes.slice(-Math.max(lookbackBars, 2));
    const returns = Stats.logReturns(window);
    if (returns.length < 30) return null;
    const avg = Stats.mean(returns);
    const sampleVariance = returns.reduce((sum, r) => sum + (r - avg) ** 2, 0) / (returns.length - 1);
    if (!(sampleVariance > 0)) return null;
    const omega = (1 - GarchVolatility.ALPHA - GarchVolatility.BETA) * sampleVariance;
    // 初始条件方差取样本方差，逐根递推到最后一根，得到下一根预测。
    let variance = sampleVariance;
    for (const r of returns) {
      variance = omega + GarchVolatility.ALPHA * (r - avg) ** 2 + GarchVolatility.BETA * variance;
    }
    return Math.sqrt(variance * GarchVolatility.barsPerYear(interval));
  }

  /** 波动率缩放因子：只降不升，下限 GARCH_MIN_SCALE。 */
  public static scaleFactor(forecastVol: number, targetVolPct: number): number {
    if (!(forecastVol > 0) || !(targetVolPct > 0)) return 1;
    return Math.min(1, Math.max(GARCH_MIN_SCALE, (targetVolPct / 100) / forecastVol));
  }
}

/**
 * Kelly 仓位上限：按已平仓交易的胜率与盈亏分布算最优保证金比例。
 * 广义 Kelly（盈利 w、亏损 l 均为保证金收益率）：f* = p/l - (1-p)/w，
 * 其中 p=胜率、w=平均盈利（保证金收益）、l=平均亏损绝对值。
 * 实盘只用半 Kelly（f* 的一半）作上限，全 Kelly 回撤太深、估计误差太敏感。
 */
