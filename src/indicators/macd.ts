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

/**
 * 只算最后两根的 MACD，供策略评估用：快/慢 EMA 与 DEA 都是递推状态，
 * 必须从种子逐根推进，但不必建五条全长数组。种子（首值）与运算顺序与
 * 全量版完全相同，结果逐位一致；返回 [上一根, 当前根]，预热不足为 null。
 */
public static calculateMacdLastTwo(
  closes: number[],
  fast = 12,
  slow = 26,
  signal = 9,
): [MacdPoint | null, MacdPoint | null] {
  if (![fast, slow, signal].every((p) => Number.isInteger(p) && p >= 1)) {
    const all = MacdIndicator.calculateMacd(closes, fast, slow, signal);
    return [all[all.length - 2] ?? null, all[all.length - 1] ?? null];
  }
  if (closes.length < slow) return [null, null];
  const alphaFast = 2 / (fast + 1);
  const alphaSlow = 2 / (slow + 1);
  const alphaSignal = 2 / (signal + 1);
  let fastEma = closes[0]!;
  let slowEma = closes[0]!;
  let dif = fastEma - slowEma;
  let dea = dif;
  let previous: MacdPoint | null = null;
  let current: MacdPoint | null = slow - 1 === 0 ? { dif, dea, histogram: dif - dea } : null;
  for (let index = 1; index < closes.length; index += 1) {
    previous = current;
    fastEma = closes[index]! * alphaFast + fastEma * (1 - alphaFast);
    slowEma = closes[index]! * alphaSlow + slowEma * (1 - alphaSlow);
    dif = fastEma - slowEma;
    dea = dif * alphaSignal + dea * (1 - alphaSignal);
    current = index < slow - 1 ? null : { dif, dea, histogram: dif - dea };
  }
  return [previous, current];
}

/**
 * 只算最后一根的 EMA：递推口径与全量版相同（首值种子），不建全长数组。
 * 数据不足一个周期返回 null，与全量版尾部一致。
 */
public static calculateEmaLast(values: number[], period: number): number | null {
  if (!Number.isInteger(period) || period < 1) {
    const all = MacdIndicator.calculateEma(values, period);
    return all[all.length - 1] ?? null;
  }
  if (values.length < period) return null;
  const alpha = 2 / (period + 1);
  let ema = values[0]!;
  for (let index = 1; index < values.length; index += 1) {
    ema = values[index]! * alpha + ema * (1 - alpha);
  }
  return ema;
}
}

export const calculateMacd = MacdIndicator.calculateMacd;
export const calculateEma = MacdIndicator.calculateEma;
export const calculateMacdLastTwo = MacdIndicator.calculateMacdLastTwo;
export const calculateEmaLast = MacdIndicator.calculateEmaLast;
