/**
 * 成交量和支撑阻力位指标计算器
 */

import { BaseIndicatorCalculator } from "./indicator-base.js";
import type {
  IndicatorInput,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/** 阻力位计算器 */
export class ResistanceCalculator extends BaseIndicatorCalculator {
  readonly name = "Resistance";
  readonly type: IndicatorType = "support-resistance";
  readonly category: IndicatorCategory = "levels";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "lookback",
      type: "number",
      default: 20,
      min: 3,
      max: 200,
      step: 1,
      description: "回溯周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const highs = input.highs ?? [];
    const lookback = Math.floor(params.lookback ?? 20);
    const result: (IndicatorValue | null)[] = [];

    if (lookback <= 0 || highs.length < lookback) {
      return highs.map(() => null);
    }

    for (let i = 0; i < highs.length; i++) {
      if (i < lookback) {
        result.push(null);
        continue;
      }

      // 获取前 lookback 根 K 线的最高价
      let max = -Infinity;
      for (let j = i - lookback; j < i; j++) {
        const high = highs[j] ?? 0;
        if (high > max) max = high;
      }

      result.push(this.validValue(max));
    }

    return result;
  }
}
