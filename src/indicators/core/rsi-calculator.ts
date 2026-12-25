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


/** RSI 相对强弱指标计算器 */
export class RSICalculator extends BaseIndicatorCalculator {
  readonly name = "RSI";
  readonly type: IndicatorType = "rsi";
  readonly category: IndicatorCategory = "momentum";

  readonly paramDefinitions: IndicatorParamDefinition[] = [
    {
      name: "period",
      type: "number",
      default: 14,
      min: 2,
      max: 100,
      step: 1,
      description: "RSI 周期",
    },
  ];

  protected computeValues(
    input: IndicatorInput,
    params: Record<string, number>,
  ): (IndicatorValue | null)[] {
    const closes = input.closes ?? [];
    const period = Math.floor(params.period ?? 14);
    const result: (IndicatorValue | null)[] = [];

    if (period <= 1 || closes.length < period + 1) {
      return closes.map(() => null);
    }

    // 计算价格变化
    const changes: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      changes.push((closes[i] ?? 0) - (closes[i - 1] ?? 0));
    }

    // 前 period 个位置为 null，第一个 RSI 对齐到索引 period（用到第 period 根收盘）。
    for (let i = 0; i < period; i++) result.push(null);

    // 计算初始平均值
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 0; i < period; i++) {
      const change = changes[i] ?? 0;
      if (change > 0) avgGain += change;
      else avgLoss -= change;
    }
    avgGain /= period;
    avgLoss /= period;

    // 计算第一个 RSI
    const firstRS = avgLoss === 0 ? 100 : avgGain / avgLoss;
    const firstRSI = 100 - 100 / (1 + firstRS);
    result.push(this.validValue(firstRSI));

    // 平滑 RSI
    for (let i = period; i < changes.length; i++) {
      const change = changes[i] ?? 0;
      const gain = change > 0 ? change : 0;
      const loss = change < 0 ? -change : 0;

      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;

      const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
      const rsi = 100 - 100 / (1 + rs);
      result.push(this.validValue(rsi));
    }

    return result;
  }
}
