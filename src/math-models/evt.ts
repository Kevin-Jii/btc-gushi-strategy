/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { Stats } from "./stats.js";
import type { EvtEstimate } from "./types.js";

/**
 * 极值理论 EVT（数学方法第二批）：广义帕累托分布拟合损失尾部。
 * 定位：VaR 历史模拟法的补充展示——历史分位看不见样本外极端行情，
 * EVT 用超阈值样本外推 99.9% 尾部量级，用于压力参考与保证金安全垫校准。
 * 只展示、绝不拦截下单（尾部样本少、估计方差大，不作精确承诺）。
 * 拟合：损失超过 95% 分位阈值的超出量做概率加权矩（PWM）估计 ξ/β，
 * ξ 钳制在 [-0.5, 0.9] 防小样本爆出离谱外推。
 */
export class EvtTailRisk {
  /** 估计尾部风险；收益样本 <100 或超阈值样本 <10 返回 null（不展示假数字）。 */
  public static estimate(closes: number[], lookbackBars = 1000): EvtEstimate | null {
    const window = closes.slice(-Math.max(lookbackBars, 2));
    const returns = Stats.logReturns(window);
    if (returns.length < 100) return null;
    const losses = returns.map((r) => -r).sort((a, b) => a - b);
    const threshold = Stats.quantile(losses, 0.95);
    const excesses = losses.filter((loss) => loss > threshold).map((loss) => loss - threshold);
    if (excesses.length < 10 || !(threshold > 0)) return null;
    // PWM 估计：b0=超出量均值，b1=按序加权均值（升序权重 (n-i)/(n-1)）。
    const n = excesses.length;
    const b0 = Stats.mean(excesses);
    let b1 = 0;
    for (let index = 0; index < n; index += 1) {
      b1 += ((excesses[index] ?? 0) * (n - 1 - index)) / (n - 1);
    }
    b1 /= n;
    const denominator = b0 - 2 * b1;
    if (!(denominator > 0) || !(b0 > 0)) return null;
    const shapeXi = Math.max(-0.5, Math.min(0.9, 2 - b0 / denominator));
    const beta = Math.max(1e-9, (2 * b0 * b1) / denominator);
    const exceedanceRate = n / losses.length;
    // GPD 分位：VaR_p = u + β/ξ·[((1-p)/ζ)^(-ξ) − 1]，ξ→0 时退化为指数尾。
    const varAt = (p: number): number => {
      const ratio = (1 - p) / exceedanceRate;
      if (Math.abs(shapeXi) < 1e-6) return threshold - beta * Math.log(ratio);
      return threshold + (beta / shapeXi) * (ratio ** -shapeXi - 1);
    };
    const var99 = varAt(0.99);
    const var999 = varAt(0.999);
    // GPD 期望短缺：ES_p = (VaR_p + β − ξ·u) / (1 − ξ)，ξ<1 才有限。
    const cvar999 = (var999 + beta - shapeXi * threshold) / (1 - shapeXi);
    return {
      samples: returns.length,
      exceedances: n,
      thresholdPct: threshold * 100,
      shapeXi,
      var99Pct: Math.max(0, var99) * 100,
      var999Pct: Math.max(0, var999) * 100,
      cvar999Pct: Math.max(0, cvar999) * 100,
      maxObservedLossPct: Math.max(0, losses.at(-1) ?? 0) * 100,
    };
  }
}

/**
 * 开仓定仓：实例仓位依次经 GARCH 缩放、Kelly 上限、VaR 预检。
 * 实盘与回测共用：实盘传当前 K 线收盘价与策略历史成交收益，
 * 回测传信号根为止的收盘价与回测内已完成交易收益（滚动，防未来数据）。
 */
