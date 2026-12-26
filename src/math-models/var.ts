/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { Stats } from "./stats.js";
import type { VarEstimate } from "./types.js";

export class HistoricalVar {
  /** 置信水平固定 99%（方案口径）；样本 <50 根返回 null（不拦截）。 */
  public static estimate(closes: number[], lookbackBars: number): VarEstimate | null {
    const window = closes.slice(-Math.max(lookbackBars, 2));
    const returns = Stats.logReturns(window);
    if (returns.length < 50) return null;
    // 损失序列（正数=亏）：VaR 取 99% 分位，CVaR 取超过 VaR 的尾部均值。
    const losses = returns.map((r) => -r);
    const varRate = Stats.quantile(losses, 0.99);
    const tail = losses.filter((loss) => loss >= varRate);
    const cvarRate = tail.length > 0 ? Stats.mean(tail) : varRate;
    return {
      samples: returns.length,
      var99Pct: Math.max(0, varRate) * 100,
      cvar99Pct: Math.max(0, cvarRate) * 100,
    };
  }
}
