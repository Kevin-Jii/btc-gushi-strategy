/**
 * ATR 指标（Wilder）：真实波幅平滑均值，供 MACD/KDJ 策略做波动
 * 过滤与实盘 ATR 止损。B 档 7：首值 = 前 period 个 TR 的均值
 * （Wilder 原始口径，与 indicators/core 计算器一致），旧版首值取
 * 第 period 根单个 TR，种子噪声大；之后同为 Wilder 平滑
 * (atr×(period-1)+tr)/period。种子差异按 (1-1/period)^n 衰减，
 * 约 100 根后相对差 <0.2%，只影响预热初期止损距离。
 */
export class AtrIndicator {
public static calculateAtr(candles: Array<{ high: number; low: number; close: number }>, period = 14): Array<number | null> {
  let previousClose: number | null = null; let atr: number | null = null; let trSum = 0;
  return candles.map((candle, index) => {
    const tr = previousClose === null ? candle.high - candle.low : Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
    previousClose = candle.close;
    if (index < period) trSum += tr;
    if (index < period - 1) return null;
    atr = atr === null ? trSum / period : ((atr * (period - 1)) + tr) / period;
    return atr;
  });
}

/**
 * 只算最后一根的 ATR，供策略评估用：递推状态逐根推进（种子与平滑口径
 * 与全量版完全相同，结果逐位一致），但不为每根历史 K 线建数组。
 * 预热不足返回 null。
 */
public static calculateAtrLast(
  candles: Array<{ high: number; low: number; close: number }>,
  period = 14,
): number | null {
  if (!Number.isInteger(period) || period < 1) {
    const all = AtrIndicator.calculateAtr(candles, period);
    return all[all.length - 1] ?? null;
  }
  let previousClose: number | null = null; let atr: number | null = null; let trSum = 0;
  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index]!;
    const tr = previousClose === null ? candle.high - candle.low : Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
    previousClose = candle.close;
    if (index < period) trSum += tr;
    if (index < period - 1) continue;
    atr = atr === null ? trSum / period : ((atr * (period - 1)) + tr) / period;
  }
  return candles.length - 1 < period - 1 ? null : atr;
}
}

export const calculateAtr = AtrIndicator.calculateAtr;
export const calculateAtrLast = AtrIndicator.calculateAtrLast;
