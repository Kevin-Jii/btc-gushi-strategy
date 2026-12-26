/**
 * ATR 指标（简单版）：真实波幅均值，供 MACD/KDJ 策略做波动过滤。
 */
export class AtrIndicator {
public static calculateAtr(candles: Array<{ high: number; low: number; close: number }>, period = 14): Array<number | null> {
  let previousClose: number | null = null; let atr: number | null = null;
  return candles.map((candle, index) => {
    const tr = previousClose === null ? candle.high - candle.low : Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
    previousClose = candle.close;
    if (index < period - 1) return null;
    atr = atr === null ? tr : ((atr * (period - 1)) + tr) / period;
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
  let previousClose: number | null = null; let atr: number | null = null;
  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index]!;
    const tr = previousClose === null ? candle.high - candle.low : Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
    previousClose = candle.close;
    if (index < period - 1) continue;
    atr = atr === null ? tr : ((atr * (period - 1)) + tr) / period;
  }
  return candles.length - 1 < period - 1 ? null : atr;
}
}

export const calculateAtr = AtrIndicator.calculateAtr;
export const calculateAtrLast = AtrIndicator.calculateAtrLast;
