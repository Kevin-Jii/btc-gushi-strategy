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

/**
 * VaR 限额按周期分档建议（设置页提示与一键应用共用口径，前端镜像同表）。
 * 依据：ETH 全历史（2017-08~2026-08）滚动 250 根单根 VaR99 分布，
 * 按名义/权益 1.5x（仓位 50%×杠杆 3x）折权益口径——
 * 1h 中位 3.2%/p90 6.0%，4h 中位 6.9%/p90 10.8%，1d 中位 20.1%/p90 25.7%。
 * 建议值取约 p90 量级：常态不误拦、尾部波动放大时才拦截；旧统一默认 10%
 * 在 1d 拦截率约 91%、4h 约 16%、1h 约 2%，长周期基本停摆即源于此。
 * 1m/5m/15m 无 ETH 分钟数据，按 1h 建议值做平方根时间缩放估算并明示；
 * 1w/1M 单根 VaR 远超限额校验上限 50%，给上限值并明示不建议开启。
 * 建议值只是提示：不自动改用户已存限额，VaR 开关默认仍关。
 */
export class VarLimitAdvisor {
  /** 名义/权益 1.5x 基准下各周期建议限额（% 权益）。 */
  private static readonly baseLimitPct: Record<string, number> = {
    "1m": 1, "5m": 2, "15m": 3, "1h": 6, "4h": 12, "1d": 26, "1w": 50, "1M": 50,
  };

  /**
   * 给定周期与名义/权益倍数返回建议限额（% 权益），钳制在后端校验范围
   * 0.5~50 内；未知周期回退旧默认 10。名义倍数偏离 1.5x 时等比缩放：
   * 仓位或杠杆翻倍，同一单根 VaR 折权益也翻倍，限额须同步放大才不误拦。
   */
  public static suggestedLimitPct(interval: string, notionalMultiple = 1.5): number {
    const base = VarLimitAdvisor.baseLimitPct[interval] ?? 10;
    const scaled = notionalMultiple > 0 && Number.isFinite(notionalMultiple)
      ? base * (notionalMultiple / 1.5)
      : base;
    return Math.min(50, Math.max(0.5, Math.round(scaled * 10) / 10));
  }

  /** 设置页提示文案：建议值 + 依据 + 长周期警告，与前端镜像文案保持一致。 */
  public static hint(interval: string, notionalMultiple = 1.5): string {
    const suggested = VarLimitAdvisor.suggestedLimitPct(interval, notionalMultiple);
    const caution = interval === "1w" || interval === "1M"
      ? "该周期单根 VaR 远超限额上限，不建议开启 VaR 预检；"
      : interval === "1d"
        ? "1d 单根 VaR 本就很大，开启前确认能接受尾部拦截；"
        : "";
    return `按周期分档建议：${interval} 限额约 ${suggested}% 权益`
      + `（名义/权益 ${notionalMultiple.toFixed(1)}x 基准，ETH 滚动 VaR p90 量级；`
      + `仓位/杠杆不同按名义倍数等比缩放）。${caution}旧统一默认 10% 在 1d/4h 误拦严重。`;
  }
}
