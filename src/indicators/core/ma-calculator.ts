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


/** 简单移动平均线计算器 */
export class MACalculator extends BaseIndicatorCalculator {
  readonly name = "MA";
  readonly type: IndicatorType = "ma";
  readonly category: IndicatorCategory = "trend";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 20,
      min: 2,
      max: 500,
      step: 1,
      description: "移动平均周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const period = Math.floor(params.period ?? 20);
    const result: (IndicatorValue | null)[] = [];

    if (period <= 0 || closes.length < period) {
      return closes.map(() => null);
    }

    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i] ?? 0;

      if (i + 1 < period) {
        result.push(null);
        continue;
      }

      if (i >= period) {
        sum -= closes[i - period] ?? 0;
      }

      result.push(this.validValue(sum / period));
    }

    return result;
  }
}
