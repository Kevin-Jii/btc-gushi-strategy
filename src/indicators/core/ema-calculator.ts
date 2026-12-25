/**
 * 移动平均线指标计算器
 */

import { BaseIndicatorCalculator } from "./indicator-base.js";
import type {
  IndicatorInput,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/** 指数移动平均线计算器 */
export class EMACalculator extends BaseIndicatorCalculator {
  readonly name = "EMA";
  readonly type: IndicatorType = "ema";
  readonly category: IndicatorCategory = "trend";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 12,
      min: 2,
      max: 500,
      step: 1,
      description: "EMA 周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const period = Math.floor(params.period ?? 12);
    const result: (IndicatorValue | null)[] = [];

    if (period <= 0 || closes.length < period) {
      return closes.map(() => null);
    }

    const multiplier = 2 / (period + 1);
    let sum = 0;

    // 初始化：使用前 period 个值的 SMA
    for (let i = 0; i < period; i++) {
      sum += closes[i] ?? 0;
      result.push(null);
    }

    let ema = sum / period;
    result[period - 1] = this.validValue(ema);

    // 计算剩余的 EMA
    for (let i = period; i < closes.length; i++) {
      ema = ((closes[i] ?? 0) - ema) * multiplier + ema;
      result.push(this.validValue(ema));
    }

    return result;
  }
}
