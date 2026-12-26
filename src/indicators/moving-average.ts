/**
 * 均线与乖离率指标：葛氏八法则的 MA20/60/120 与 BIAS60 基础计算。
 */
export class MovingAverageIndicator {
public static calculateMA(values: number[], period: number): number[] {
  if (!Number.isInteger(period) || period <= 0) {
    throw new Error("MA period must be a positive integer");
  }

  const result: number[] = [];
  let rollingSum = 0;

  for (let i = 0; i < values.length; i++) {
    rollingSum += values[i] ?? 0;

    if (i + 1 < period) {
      result.push(NaN);
      continue;
    }

    if (i >= period) {
      rollingSum -= values[i - period] ?? 0;
    }

    result.push(rollingSum / period);
  }

  return result;
}

/**
 * 返回价格相对于移动平均线的百分比距离。
 * B 档 7：MA≤0 或 NaN（预热/坏数据）时返回 NaN，不再用 0 掩盖——
 * 0 会被 G4/G5 误读为「不超卖/不超涨」且能通过上下文有限性检查；
 * NaN 会被 GushiContextBuilder 的有限性检查整根拦下。正常正价格
 * 数据 MA 恒为正，信号零变化。
 */
public static calculateBias(price: number, ma: number): number {
  return ma > 0 ? price / ma - 1 : NaN;
}
}

export const calculateMA = MovingAverageIndicator.calculateMA;
export const calculateBias = MovingAverageIndicator.calculateBias;
