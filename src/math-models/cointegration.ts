/**
 * 协整配对模型（数学远期批）：Engle-Granger 两步法最小实现，只做回测研究。
 *
 * 第一步：对数价 OLS 回归 lnA = α + β·lnB，β 为对冲比（做多 1 份 A
 * 需做空 β 份 B 才对冲共同趋势）；价差 s = lnA − α − β·lnB。
 * 第二步：对价差做 ADF 式回归 Δs = a + γ·s(t−1) + ε，γ<0 且 t 统计量
 * 足够负说明价差平稳（均值回归），配对才有交易意义；临界值用
 * Engle-Granger 常用近似（5% ≈ −3.34，含常数项、两变量），只作研究判定，
 * 不是严格计量检验（未含滞后增广项与有限样本修正）。
 * 半衰期由价差 AR(1) 系数换算；z 分数 = 当前价差偏离窗口均值的 σ 倍数。
 * 本文件只出统计量不下单；策略信号在 strategies/cointegration/。
 */
import { Stats } from "./stats.js";

/** 协整分析结果：对冲比、价差平稳性与当前偏离。 */
export interface CointegrationSnapshot {
  /** 样本根数（两序列对齐后）。 */
  samples: number;
  /** OLS 截距 α。 */
  alpha: number;
  /** 对冲比 β：lnA 对 lnB 的回归系数。 */
  beta: number;
  /** 当前价差 s = lnA − α − β·lnB。 */
  spread: number;
  /** 价差窗口均值与标准差。 */
  spreadMean: number;
  spreadStdev: number;
  /** 当前 z 分数；上一根 z（穿越判定用）。 */
  zScore: number;
  prevZScore: number;
  /** ADF 回归 γ 与其 t 统计量（越负越平稳）。 */
  adfGamma: number;
  adfTStat: number;
  /** 价差半衰期（根）；非均值回归时为 null。 */
  halfLifeBars: number | null;
  /** 协整判定：ADF t < −3.34（5% 近似临界）视为通过。 */
  cointegrated: boolean;
  reason: string;
}

/** Engle-Granger 5% 近似临界值（两变量含常数项，研究口径）。 */
export const COINTEGRATION_ADF_CRITICAL_5PCT = -3.34;

/** 协整分析器：纯函数式静态入口，输入两标的收盘价（等长升序）。 */
export class CointegrationModel {
  /**
   * 分析两标的协整关系；样本 <60 或价格非法返回 null。
   * 只用传入序列（回测逐根传窗口切片，无未来数据）。
   */
  public static analyze(closesA: number[], closesB: number[]): CointegrationSnapshot | null {
    const n = Math.min(closesA.length, closesB.length);
    if (n < 60) return null;
    const logA: number[] = [];
    const logB: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = closesA[closesA.length - n + i] ?? 0;
      const b = closesB[closesB.length - n + i] ?? 0;
      if (!(a > 0) || !(b > 0)) return null;
      logA.push(Math.log(a));
      logB.push(Math.log(b));
    }
    // 第一步 OLS：lnA = α + β·lnB。
    const meanA = Stats.mean(logA);
    const meanB = Stats.mean(logB);
    let covariance = 0;
    let varianceB = 0;
    for (let i = 0; i < n; i += 1) {
      covariance += ((logB[i] ?? meanB) - meanB) * ((logA[i] ?? meanA) - meanA);
      varianceB += ((logB[i] ?? meanB) - meanB) ** 2;
    }
    if (!(varianceB > 0)) return null;
    const beta = covariance / varianceB;
    const alpha = meanA - beta * meanB;
    const spreadSeries = logA.map((value, i) => value - alpha - beta * (logB[i] ?? 0));
    const spreadMean = Stats.mean(spreadSeries);
    const spreadStdev = Stats.stdev(spreadSeries);
    if (!(spreadStdev > 0)) return null;
    const spread = spreadSeries.at(-1) ?? spreadMean;
    const prevSpread = spreadSeries.at(-2) ?? spread;
    const zScore = (spread - spreadMean) / spreadStdev;
    const prevZScore = (prevSpread - spreadMean) / spreadStdev;

    // 第二步 ADF 式回归：Δs = a + γ·s(t−1) + ε，算 γ 的 t 统计量。
    const xs = spreadSeries.slice(0, -1);
    const ys = spreadSeries.slice(1).map((value, i) => value - (spreadSeries[i] ?? value));
    const meanX = Stats.mean(xs);
    const meanY = Stats.mean(ys);
    let covXY = 0;
    let varX = 0;
    for (let i = 0; i < xs.length; i += 1) {
      covXY += ((xs[i] ?? meanX) - meanX) * ((ys[i] ?? meanY) - meanY);
      varX += ((xs[i] ?? meanX) - meanX) ** 2;
    }
    const gamma = varX > 0 ? covXY / varX : 0;
    const intercept = meanY - gamma * meanX;
    let residualSquares = 0;
    for (let i = 0; i < xs.length; i += 1) {
      const fitted = intercept + gamma * (xs[i] ?? meanX);
      residualSquares += ((ys[i] ?? meanY) - fitted) ** 2;
    }
    const residualVariance = xs.length > 2 ? residualSquares / (xs.length - 2) : 0;
    const gammaStdError = varX > 0 ? Math.sqrt(residualVariance / varX) : 0;
    const adfTStat = gammaStdError > 0 ? gamma / gammaStdError : 0;
    // 半衰期：AR(1) 系数 φ=1+γ，φ∈(0,1) 时半衰期 = −ln2/lnφ。
    const phi = 1 + gamma;
    const halfLifeBars = phi > 0 && phi < 1 ? -Math.LN2 / Math.log(phi) : null;
    const cointegrated = adfTStat < COINTEGRATION_ADF_CRITICAL_5PCT;
    const reason = cointegrated
      ? `协整通过（研究口径）：β=${beta.toFixed(3)}，ADF t=${adfTStat.toFixed(2)} < ${COINTEGRATION_ADF_CRITICAL_5PCT}，半衰期 ${halfLifeBars === null ? "无" : `${halfLifeBars.toFixed(1)} 根`}，当前 z=${zScore.toFixed(2)}`
      : `协整未通过：β=${beta.toFixed(3)}，ADF t=${adfTStat.toFixed(2)} 未低于 ${COINTEGRATION_ADF_CRITICAL_5PCT}，价差平稳性不足，不开配对仓（当前 z=${zScore.toFixed(2)}）`;
    return {
      samples: n, alpha, beta, spread, spreadMean, spreadStdev,
      zScore, prevZScore, adfGamma: gamma, adfTStat, halfLifeBars,
      cointegrated, reason,
    };
  }
}
