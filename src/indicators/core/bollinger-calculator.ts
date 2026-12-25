/**
 * RSI、MACD、布林带等动量指标计算器
 */

import { BaseIndicatorCalculator } from "./indicator-base.js";
import type {
  IndicatorInput,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/** 布林带指标计算器 */
export class BollingerCalculator extends BaseIndicatorCalculator {
  readonly name = "BOLL";
  readonly type: IndicatorType = "bollinger";
  readonly category: IndicatorCategory = "volatility";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 20,
      min: 2,
      max: 100,
      step: 1,
      description: "布林带周期",
    },
    {
      name: "stdDev",
      type: "number",
      default: 2,
      min: 0.5,
      max: 5,
      step: 0.5,
      description: "标准差倍数",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const period = Math.floor(params.period ?? 20);
    const stdDevMultiplier = params.stdDev ?? 2;
    const result: (IndicatorValue | null)[] = [];

    if (period <= 0 || closes.length < period) {
      return closes.map(() => null);
    }

    for (let i = 0; i < closes.length; i++) {
      if (i + 1 < period) {
        result.push(null);
        continue;
      }

      // 计算 SMA
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) {
        sum += closes[j] ?? 0;
      }
      const sma = sum / period;

      // 计算标准差
      let sumSquaredDiff = 0;
      for (let j = i - period + 1; j <= i; j++) {
        const diff = (closes[j] ?? 0) - sma;
        sumSquaredDiff += diff * diff;
      }
      const stdDev = Math.sqrt(sumSquaredDiff / period);

      result.push({
        main: sma,
        upper: sma + stdDevMultiplier * stdDev,
        lower: sma - stdDevMultiplier * stdDev,
      });
    }

    return result;
  }
}
