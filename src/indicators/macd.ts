/**
 * MACD/EMA 指标计算，预热与种子口径与策略评估保持一致。
 *  * 主要 class：MacdIndicator。
 */
export interface MacdPoint {
  dif: number;
  dea: number;
  histogram: number;
}

/**
 * MACD/EMA 指标：趋势动能判断；EMA 种子与预热口径与策略回测保持一致。
 */
export class MacdIndicator {
private static ema(values: number[], period: number): number[] {
  if (!values.length) return [];
  const alpha = 2 / (period + 1);
  const result: number[] = [values[0]!];
  for (let index = 1; index < values.length; index += 1) {
    result.push(values[index]! * alpha + result[index - 1]! * (1 - alpha));
  }
  return result;
}

/** MACD(12,26,9) 序列；只使用当前及之前的收盘价，避免未来数据。 */
public static calculateMacd(closes: number[], fast = 12, slow = 26, signal = 9): Array<MacdPoint | null> {
  if (closes.length < slow) return closes.map(() => null);
  const fastEma = MacdIndicator.ema(closes, fast);
  const slowEma = MacdIndicator.ema(closes, slow);
  const dif = closes.map((_, index) => fastEma[index]! - slowEma[index]!);
  const dea = MacdIndicator.ema(dif, signal);
  return closes.map((_, index) => index < slow - 1 ? null : { dif: dif[index]!, dea: dea[index]!, histogram: dif[index]! - dea[index]! });
}

public static calculateEma(values: number[], period: number): Array<number | null> {
  if (values.length < period) return values.map(() => null);
  const series = MacdIndicator.ema(values, period);
  return series.map((value, index) => index < period - 1 ? null : value);
}
}

export const calculateMacd = MacdIndicator.calculateMacd;
export const calculateEma = MacdIndicator.calculateEma;
