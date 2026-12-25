/**
 * 移动平均线指标计算器
 */

import { BaseIndicatorCalculator } from "./indicator-base.js";
import { MACalculator } from "./ma-calculator.js";
import type {
  IndicatorInput,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/** 移动平均线偏差计算器 */
export class BIASCalculator extends BaseIndicatorCalculator {
  readonly name = "BIAS";
  readonly type: IndicatorType = "ma";
  readonly category: IndicatorCategory = "momentum";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 60,
      min: 5,
      max: 500,
      step: 1,
      description: "BIAS 计算周期（应与 MA 周期一致）",
    },
  ];

  private readonly maCalculator = new MACalculator();

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const period = Math.floor(params.period ?? 60);

    const maResult = this.maCalculator.calculate(input, { period });
    const result: (IndicatorValue | null)[] = [];

    for (let i = 0; i < closes.length; i++) {
      const maValue = maResult.values[i];
      if (!maValue || !Number.isFinite(maValue.main) || maValue.main === 0) {
        result.push(null);
        continue;
      }

      const bias = (closes[i] ?? 0) / maValue.main - 1;
      result.push(this.validValue(bias));
    }

    return result;
  }
}
