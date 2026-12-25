/**
 * RSI、MACD、布林带等动量指标计算器
 */

import { BaseIndicatorCalculator } from "./indicator-base.js";
import { EMACalculator } from "./ema-calculator.js";
import type {
  IndicatorInput,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/** MACD 指标计算器 */
export class MACDCalculator extends BaseIndicatorCalculator {
  readonly name = "MACD";
  readonly type: IndicatorType = "macd";
  readonly category: IndicatorCategory = "momentum";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "fastPeriod",
      type: "number",
      default: 12,
      min: 2,
      max: 100,
      step: 1,
      description: "快线周期",
    },
    {
      name: "slowPeriod",
      type: "number",
      default: 26,
      min: 2,
      max: 200,
      step: 1,
      description: "慢线周期",
    },
    {
      name: "signalPeriod",
      type: "number",
      default: 9,
      min: 2,
      max: 100,
      step: 1,
      description: "信号线周期",
    },
  ];

  private readonly emaCalculator = new EMACalculator();

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const fastPeriod = Math.floor(params.fastPeriod ?? 12);
    const slowPeriod = Math.floor(params.slowPeriod ?? 26);
    const signalPeriod = Math.floor(params.signalPeriod ?? 9);

    // 计算快线和慢线 EMA
    const fastEMA = this.emaCalculator.calculate(input, { period: fastPeriod });
    const slowEMA = this.emaCalculator.calculate(input, { period: slowPeriod });

    // 计算 MACD 线 (DIF)
    const macdLine: (IndicatorValue | null)[] = [];
    for (let i = 0; i < (input.closes?.length ?? 0); i++) {
      const fast = fastEMA.values[i];
      const slow = slowEMA.values[i];
      if (!fast || !slow) {
        macdLine.push(null);
      } else {
        macdLine.push(this.validValue(fast.main - slow.main));
      }
    }

    // 计算信号线 (DEA)：只对有效 DIF 段做 EMA，预热期不填 0 拉偏。
    const firstValid = macdLine.findIndex((v) => v !== null);
    const dea: (number | null)[] = macdLine.map(() => null);
    if (firstValid >= 0 && macdLine.length - firstValid >= signalPeriod) {
      const multiplier = 2 / (signalPeriod + 1);
      let sum = 0;
      for (let i = firstValid; i < firstValid + signalPeriod; i++) sum += macdLine[i]?.main ?? 0;
      let ema = sum / signalPeriod;
      dea[firstValid + signalPeriod - 1] = ema;
      for (let i = firstValid + signalPeriod; i < macdLine.length; i++) {
        ema = ((macdLine[i]?.main ?? 0) - ema) * multiplier + ema;
        dea[i] = ema;
      }
    }

    const result: (IndicatorValue | null)[] = [];
    for (let i = 0; i < macdLine.length; i++) {
      const macd = macdLine[i];
      const signal = dea[i];
      if (!macd || signal === null || signal === undefined) {
        result.push(null);
      } else {
        result.push({
          main: macd.main,           // DIF
          signal,                    // DEA
          histogram: macd.main - signal,
        });
      }
    }

    return result;
  }
}
