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


/** 成交量移动平均计算器 */
export class VolumeMACalculator extends BaseIndicatorCalculator {
  readonly name = "VolumeMA";
  readonly type: IndicatorType = "volume";
  readonly category: IndicatorCategory = "volume";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 20,
      min: 2,
      max: 200,
      step: 1,
      description: "成交量 MA 周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const volumes = input.volumes ?? [];
    const period = Math.floor(params.period ?? 20);
    const result: (IndicatorValue | null)[] = [];

    if (period <= 0 || volumes.length < period) {
      return volumes.map(() => null);
    }

    for (let i = 0; i < volumes.length; i++) {
      if (i < period) {
        result.push(null);
        continue;
      }

      // 计算前 period 根 K 线的平均成交量（不含当前），首个有效值在索引 period
      let sum = 0;
      for (let j = i - period; j < i; j++) {
        sum += volumes[j] ?? 0;
      }
      result.push(this.validValue(sum / period));
    }

    return result;
  }
}
