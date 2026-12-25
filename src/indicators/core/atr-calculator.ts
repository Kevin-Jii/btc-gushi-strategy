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


/** ATR 平均真实波幅计算器 */
export class ATRCalculator extends BaseIndicatorCalculator {
  readonly name = "ATR";
  readonly type: IndicatorType = "atr";
  readonly category: IndicatorCategory = "volatility";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 14,
      min: 2,
      max: 100,
      step: 1,
      description: "ATR 周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const highs = input.highs ?? [];
    const lows = input.lows ?? [];
    const period = Math.floor(params.period ?? 14);
    const result: (IndicatorValue | null)[] = [];

    if (period <= 0 || closes.length < period + 1) {
      return closes.map(() => null);
    }

    // 计算 True Range
    const trs: number[] = [];
    for (let i = 0; i < closes.length; i++) {
      if (i === 0) {
        trs.push((highs[i] ?? 0) - (lows[i] ?? 0));
      } else {
        const hl = (highs[i] ?? 0) - (lows[i] ?? 0);
        const hc = Math.abs((highs[i] ?? 0) - (closes[i - 1] ?? 0));
        const lc = Math.abs((lows[i] ?? 0) - (closes[i - 1] ?? 0));
        trs.push(Math.max(hl, hc, lc));
      }
    }

    // Wilder ATR：首个值对齐索引 period-1（前 period 个 TR 均值），输出长度与输入一致。
    for (let i = 0; i < period - 1; i++) {
      result.push(null);
    }
    let sum = 0;
    for (let i = 0; i < period; i++) {
      sum += trs[i] ?? 0;
    }
    let atr = sum / period;
    result.push(this.validValue(atr));
    for (let i = period; i < trs.length; i++) {
      atr = (atr * (period - 1) + (trs[i] ?? 0)) / period;
      result.push(this.validValue(atr));
    }
    return result;
  }
}
