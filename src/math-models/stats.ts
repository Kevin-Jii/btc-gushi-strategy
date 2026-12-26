/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */

export class Stats {
  public static mean(values: number[]): number {
    if (values.length === 0) return 0;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  /** 样本标准差（n-1）；样本 <2 返回 0。 */
  public static stdev(values: number[]): number {
    if (values.length < 2) return 0;
    const avg = Stats.mean(values);
    const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1);
    return Math.sqrt(variance);
  }

  /** 线性插值分位数（q 为 0~1）；输入不要求预排序。 */
  public static quantile(values: number[], q: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const pos = Math.min(Math.max(q, 0), 1) * (sorted.length - 1);
    const lower = Math.floor(pos);
    const upper = Math.ceil(pos);
    const lowValue = sorted[lower] ?? 0;
    const highValue = sorted[upper] ?? lowValue;
    return lowValue + (highValue - lowValue) * (pos - lower);
  }

  /** 标准正态 CDF（erf 近似，精度足够 DSR 判定）。 */
  public static normalCdf(x: number): number {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const density = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
    const upper = density * poly;
    return x >= 0 ? 1 - upper : upper;
  }

  /** 标准正态分位函数（Acklam 近似）；p 须在 (0,1) 内。 */
  public static normalQuantile(p: number): number {
    const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
    const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
    // Horner 求值：系数按高次到低次排列。
    const poly = (coeffs: number[], x: number): number =>
      coeffs.reduce((acc, coeff) => acc * x + coeff, 0);
    const pLow = 0.02425;
    const pHigh = 1 - pLow;
    if (p < pLow) {
      const q = Math.sqrt(-2 * Math.log(p));
      return poly(c, q) / (poly(d, q) * q + 1);
    }
    if (p <= pHigh) {
      const q = p - 0.5;
      const r = q * q;
      return (poly(a, r) * q) / (poly(b, r) * r + 1);
    }
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -poly(c, q) / (poly(d, q) * q + 1);
  }

  /** 收盘价序列转对数收益序列（波动率/VaR 用对数收益，尾部更稳）。 */
  public static logReturns(closes: number[]): number[] {
    const returns: number[] = [];
    for (let i = 1; i < closes.length; i += 1) {
      const prev = closes[i - 1] ?? 0;
      const curr = closes[i] ?? 0;
      if (prev > 0 && curr > 0) returns.push(Math.log(curr / prev));
    }
    return returns;
  }
}

/**
 * GARCH(1,1) 波动率预测：σ²ₜ = ω + α·r²ₜ₋₁ + β·σ²ₜ₋₁。
 * 参数用加密市场经验值 α=0.08、β=0.90（方案建议起步值），
 * ω 由样本方差锚定长期方差：ω = (1-α-β)·样本方差，保证预测不漂移。
 * 递推本身即平滑（β=0.90 使预测对单根冲击不敏感），不再额外 EMA。
 */
