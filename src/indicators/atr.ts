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
}

export const calculateAtr = AtrIndicator.calculateAtr;
