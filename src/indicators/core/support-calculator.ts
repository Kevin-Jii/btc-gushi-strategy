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


/** 支撑位计算器 */
export class SupportCalculator extends BaseIndicatorCalculator {
  readonly name = "Support";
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
    const lows = input.lows ?? [];
    const lookback = Math.floor(params.lookback ?? 20);
    const result: (IndicatorValue | null)[] = [];

    if (lookback <= 0 || lows.length < lookback) {
      return lows.map(() => null);
    }

    for (let i = 0; i < lows.length; i++) {
      if (i < lookback) {
        result.push(null);
        continue;
      }

      // 获取前 lookback 根 K 线的最低价
      let min = Infinity;
      for (let j = i - lookback; j < i; j++) {
        const low = lows[j] ?? 0;
        if (low < min) min = low;
      }

      result.push(this.validValue(min));
    }

    return result;
  }
}
