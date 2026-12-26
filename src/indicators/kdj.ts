/**
 * KDJ 指标计算。
 *  * 主要 class：KdjIndicator。
 */
export interface KdjPoint { k: number; d: number; j: number; }
/**
 * RSV + K/D 平滑的 KDJ 序列：period 为 RSV 窗口，smooth 为平滑
 * 分母（K = ((smooth-1)*K + RSV) / smooth，D 同理平滑 K）。
 * 默认 smooth=3 即经典 KDJ(9,3,3)，与原写死 /3 的公式逐字对应、
 * 结果逐位一致；B 档 6 把配置 kdjSmooth 接到这里，改平滑才真正生效。
 */
/**
 * KDJ 指标：随机指标 K/D/J 三线，供动量策略判断回调结束点。
 */
export class KdjIndicator {
public static calculateKdj(candles: Array<{ high: number; low: number; close: number }>, period = 9, smooth = 3): Array<KdjPoint | null> {
  let k = 50; let d = 50;
  return candles.map((candle, index) => {
    if (index < period - 1) return null;
    // 窗口内直接循环取极值，不再 slice+map 拷贝；Math.max/min 逐个调用语义不变。
    let high = candles[index - period + 1]!.high;
    let low = candles[index - period + 1]!.low;
    for (let i = index - period + 2; i <= index; i += 1) {
      high = Math.max(high, candles[i]!.high);
      low = Math.min(low, candles[i]!.low);
    }
    const rsv = high === low ? 50 : ((candle.close - low) / (high - low)) * 100;
    k = ((smooth - 1) * k + rsv) / smooth; d = ((smooth - 1) * d + k) / smooth;
    return { k, d, j: 3 * k - 2 * d };
  });
}

/**
 * 只算最后两根的 KDJ，供策略评估用：K/D 是递推状态，必须从头逐根推进，
 * 但不必为每根历史 K 线都建对象存数组。递推公式与种子（50/50）与全量版
 * 完全相同，结果逐位一致；返回 [上一根, 当前根]，预热不足为 null。
 */
public static calculateKdjLastTwo(
  candles: Array<{ high: number; low: number; close: number }>,
  period = 9,
  smooth = 3,
): [KdjPoint | null, KdjPoint | null] {
  // 非法周期回退全量版，保持原有边界语义，不在优化里顺手改口径。
  if (!Number.isInteger(period) || period < 1) {
    const all = KdjIndicator.calculateKdj(candles, period, smooth);
    return [all[all.length - 2] ?? null, all[all.length - 1] ?? null];
  }
  let k = 50; let d = 50;
  let previous: KdjPoint | null = null;
  let current: KdjPoint | null = null;
  for (let index = 0; index < candles.length; index += 1) {
    previous = current;
    if (index < period - 1) { current = null; continue; }
    let high = candles[index - period + 1]!.high;
    let low = candles[index - period + 1]!.low;
    for (let i = index - period + 2; i <= index; i += 1) {
      high = Math.max(high, candles[i]!.high);
      low = Math.min(low, candles[i]!.low);
    }
    const candle = candles[index]!;
    const rsv = high === low ? 50 : ((candle.close - low) / (high - low)) * 100;
    k = ((smooth - 1) * k + rsv) / smooth; d = ((smooth - 1) * d + k) / smooth;
    current = { k, d, j: 3 * k - 2 * d };
  }
  return [previous, current];
}
}

export const calculateKdj = KdjIndicator.calculateKdj;
export const calculateKdjLastTwo = KdjIndicator.calculateKdjLastTwo;
