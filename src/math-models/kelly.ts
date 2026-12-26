/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { Stats } from "./stats.js";
import { KELLY_MAX_SAMPLES, KELLY_MIN_SAMPLES, type KellyEstimate } from "./types.js";

/**
 * Kelly 仓位上限：按已平仓交易的胜率与盈亏分布算最优保证金比例。
 * 广义 Kelly（盈利 w、亏损 l 均为保证金收益率）：f* = p/l - (1-p)/w，
 * 其中 p=胜率、w=平均盈利（保证金收益）、l=平均亏损绝对值。
 * 实盘只用半 Kelly（f* 的一半）作上限，全 Kelly 回撤太深、估计误差太敏感。
 */
export class KellySizer {
  /**
   * @param tradeReturns 已平仓交易净盈亏/保证金（小数，如 0.24 表示赚保证金的 24%），
   * 按时间升序；只取最近 KELLY_MAX_SAMPLES 笔。
   */
  public static estimate(tradeReturns: number[]): KellyEstimate {
    const sample = tradeReturns.slice(-KELLY_MAX_SAMPLES).filter((r) => Number.isFinite(r));
    const samples = sample.length;
    const wins = sample.filter((r) => r > 0);
    const losses = sample.filter((r) => r < 0);
    const winRatePct = samples > 0 ? (wins.length / samples) * 100 : 0;
    if (samples < KELLY_MIN_SAMPLES) {
      return {
        samples, winRatePct, payoffRatio: null, fullKellyFraction: null, halfKellyCapFraction: null,
        note: `Kelly 样本不足（${samples}/${KELLY_MIN_SAMPLES} 笔），不约束仓位`,
      };
    }
    const avgWin = wins.length > 0 ? Stats.mean(wins) : 0;
    const avgLoss = losses.length > 0 ? Math.abs(Stats.mean(losses)) : 0;
    if (avgWin <= 0) {
      return {
        samples, winRatePct, payoffRatio: 0, fullKellyFraction: 0, halfKellyCapFraction: 0,
        note: `Kelly 原始上限为 0：近 ${samples} 笔无盈利交易（胜率 ${winRatePct.toFixed(1)}%），数学上不该下注；定仓层按 5% 下限小仓探仓自愈，样本恢复后自动解除`,
      };
    }
    if (avgLoss <= 0) {
      // 无亏损样本：赔率无穷大，Kelly 不给上限（但样本全胜本身不可持续，明示）。
      return {
        samples, winRatePct, payoffRatio: null, fullKellyFraction: null, halfKellyCapFraction: null,
        note: `Kelly 近 ${samples} 笔无亏损样本，不约束仓位（全胜样本不可持续，谨慎看待）`,
      };
    }
    const p = wins.length / samples;
    const payoffRatio = avgWin / avgLoss;
    const fullKelly = p / avgLoss - (1 - p) / avgWin;
    const halfCap = Math.max(0, fullKelly / 2);
    return {
      samples, winRatePct, payoffRatio, fullKellyFraction: fullKelly, halfKellyCapFraction: halfCap,
      note: fullKelly <= 0
        ? `Kelly 原始上限为 0：胜率 ${winRatePct.toFixed(1)}%、赔率 ${payoffRatio.toFixed(2)}，f*=${(fullKelly * 100).toFixed(1)}% ≤ 0，数学上不该下注；定仓层按 5% 下限小仓探仓自愈，样本恢复后自动解除`
        : `Kelly 半 Kelly 上限 ${(halfCap * 100).toFixed(1)}%（胜率 ${winRatePct.toFixed(1)}%、赔率 ${payoffRatio.toFixed(2)}、样本 ${samples} 笔）`,
    };
  }
}

/** VaR/CVaR 历史模拟法：用真实收益分布的尾部分位，不假设正态。 */
