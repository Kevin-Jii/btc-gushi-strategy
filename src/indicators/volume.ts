/** 计算算术平均值。 */
/**
 * 成交量与极值指标：量能确认用此前N根均量（不含当前根），支撑/阻力用此前区间极值，避免未来数据。
 */
export class VolumeIndicator {
public static calculateAverage(values: number[]): number {
  if (values.length === 0) return 0;
  // 顺序累加与原 reduce 完全一致（浮点结果逐位相同），只是不建中间数组。
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/**
 * 计算前 `period` 根 K 线的平均成交量。明确排除当前 K 线，
 * 避免当前的大成交量影响自己的确认阈值。
 */
public static calculatePreviousVolumeMA(
  volumes: number[],
  index: number,
  period: number,
): number {
  if (!Number.isInteger(period)) {
    const previous = volumes.slice(Math.max(0, index - period), index);
    return previous.length === period ? VolumeIndicator.calculateAverage(previous) : NaN;
  }
  // period 非正时保持原 slice 口径的边界结果，避免优化顺手改语义。
  if (period === 0) return VolumeIndicator.calculateAverage([]);
  if (period < 0 || index < period) return NaN;
  // 直接顺序累加前 period 根，不再 slice 拷贝；加法顺序不变，结果逐位一致。
  let sum = 0;
  for (let i = index - period; i < index; i += 1) sum += volumes[i]!;
  return sum / period;
}

/** 返回前序 K 线（不含当前 K 线）的最小值或最大值。 */
public static calculatePreviousExtreme(
  values: number[],
  index: number,
  lookback: number,
  mode: "min" | "max",
): number {
  if (!Number.isInteger(lookback)) {
    const previous = values.slice(Math.max(0, index - lookback), index);
    if (previous.length === 0) return NaN;
    return mode === "min" ? Math.min(...previous) : Math.max(...previous);
  }
  const start = Math.max(0, index - lookback);
  if (start >= index) return NaN;
  // 逐个 Math.min/max 与展开调用语义一致（NaN、带符号零都相同），且不拷贝数组、
  // lookback 很大时也不会因展开参数过多爆栈。
  let result = values[start]!;
  for (let i = start + 1; i < index; i += 1) {
    result = mode === "min" ? Math.min(result, values[i]!) : Math.max(result, values[i]!);
  }
  return result;
}
}

export const calculatePreviousVolumeMA = VolumeIndicator.calculatePreviousVolumeMA;
export const calculatePreviousExtreme = VolumeIndicator.calculatePreviousExtreme;
