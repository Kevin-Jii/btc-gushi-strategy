/**
 * VaR 限额按周期分档建议（前端镜像）：与后端 src/math-models/var.ts 的
 * VarLimitAdvisor 同表同口径，改建议值必须两处同步。
 * 依据：ETH 全历史滚动 250 根单根 VaR99，名义/权益 1.5x（50%×3x）折算，
 * 1h 中位 3.2%/p90 6.0%，4h 中位 6.9%/p90 10.8%，1d 中位 20.1%/p90 25.7%；
 * 建议值取约 p90 量级。1m/5m/15m 按 1h 平方根时间缩放估算；
 * 1w/1M 单根 VaR 远超限额上限 50%，不建议开启。只提示、不自动改已存限额。
 */
export class VarLimitAdvisor {
  /** 名义/权益 1.5x 基准下各周期建议限额（% 权益）。 */
  private static readonly baseLimitPct: Record<string, number> = {
    "1m": 1, "5m": 2, "15m": 3, "1h": 6, "4h": 12, "1d": 26, "1w": 50, "1M": 50,
  };

  /** 建议限额（% 权益），钳制在后端校验范围 0.5~50；未知周期回退旧默认 10。 */
  public static suggestedLimitPct(interval: string, notionalMultiple = 1.5): number {
    const base = VarLimitAdvisor.baseLimitPct[interval] ?? 10;
    const scaled = notionalMultiple > 0 && Number.isFinite(notionalMultiple)
      ? base * (notionalMultiple / 1.5)
      : base;
    return Math.min(50, Math.max(0.5, Math.round(scaled * 10) / 10));
  }

  /** 设置页提示文案：建议值 + 依据 + 长周期警告，与后端镜像文案保持一致。 */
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
