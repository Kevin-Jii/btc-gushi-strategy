/**
 * MACD+KDJ 动量规则：方向、回调时点、EMA 与量能四重确认及评分。
 *  * 主要 class：MacdKdjRules。只基于已收盘 K 线。
 */
import { calculateAtrLast } from "../../indicators/atr.js";
import { calculateEmaLast, calculateMacdLastTwo } from "../../indicators/macd.js";
import { calculateKdjLastTwo } from "../../indicators/kdj.js";
import type { Candle } from "../../data/types.js";
import { MacdKdjConfigValidator, type MacdKdjStrategyConfig } from "./macd-kdj-config.js";
import type { MacdKdjSnapshot } from "./macd-kdj-types.js";

/**
 * MACD+KDJ 动量规则：MACD 定方向、KDJ 找回调结束、EMA20 与量能确认；快照只基于已收盘K线。
 */
export class MacdKdjRules {
public static evaluateMacdKdj(candles: Candle[], config: MacdKdjStrategyConfig): MacdKdjSnapshot | null {
  // 参数层校验：volumePeriod=0 等非法取值明确抛错，不静默算出 NaN。
  MacdKdjConfigValidator.validate(config);
  const index = candles.length - 1;
  if (index < Math.max(config.macdSlow + config.macdSignal, config.kdjPeriod, config.emaPeriod, config.volumePeriod, config.atrPeriod)) return null;
  // 快照只需要最后两根指标值：走尾部递推版，不再为全部历史 K 线建
  // MACD/KDJ/EMA/ATR 四条全长数组；种子与运算顺序不变，结果逐位一致。
  const closes = candles.map((candle) => candle.close);
  const [previousMacd, currentMacd] = calculateMacdLastTwo(closes, config.macdFast, config.macdSlow, config.macdSignal);
  // kdjSmooth 已接线（B 档 6）：默认 3 与原写死平滑逐位一致，
  // 改配置才改变 K/D 平滑程度，不再是填了不生效的假参数。
  const [previousKdj, currentKdj] = calculateKdjLastTwo(candles, config.kdjPeriod, config.kdjSmooth);
  const ema20 = calculateEmaLast(closes, config.emaPeriod);
  const atrValue = calculateAtrLast(candles, config.atrPeriod);
  if (!currentMacd || !previousMacd || !currentKdj || !previousKdj || ema20 == null || atrValue == null) return null;
  const currentCandle = candles[index]!;
  // 前 volumePeriod 根均量顺序累加（与原 slice+reduce 加法顺序一致），不拷贝数组；
  // 非法周期回退原表达式，保持边界语义不变。
  let averageVolume: number;
  if (Number.isInteger(config.volumePeriod) && config.volumePeriod >= 1) {
    let volumeSum = 0;
    for (let i = index - config.volumePeriod; i < index; i += 1) volumeSum += candles[i]!.volume;
    averageVolume = volumeSum / config.volumePeriod;
  } else {
    averageVolume = candles.slice(index - config.volumePeriod, index).reduce((sum, candle) => sum + candle.volume, 0) / config.volumePeriod;
  }
  const volumeConfirmed = currentCandle.volume > averageVolume * config.volumeMultiplier;
  // 放宽开关（实例可调、默认全开=原硬条件）：requireDifPositive 关=不要求 DIF>0，
  // requireKdjOversold 关=KDJ 只看金叉不看超卖。ETH 回测无变体三周期达线，默认不变。
  const macdTrend = currentMacd.dif > currentMacd.dea && (!config.requireDifPositive || currentMacd.dif > 0) && currentMacd.histogram > previousMacd.histogram;
  const kdjTiming = (!config.requireKdjOversold || currentKdj.j < config.jOversold || currentKdj.k < config.kdjOversold) && previousKdj.k <= previousKdj.d && currentKdj.k > currentKdj.d;
  const emaTrend = currentCandle.close > ema20;
  const score = (currentMacd.dif > currentMacd.dea ? 1 : 0) + (currentMacd.dif > 0 ? 1 : 0) + (currentMacd.histogram > previousMacd.histogram ? 1 : 0) + (currentKdj.k > currentKdj.d ? 1 : 0) + (currentKdj.j < config.jOversold ? 1 : 0) + (currentKdj.k < config.kdjOversold ? 1 : 0) + (emaTrend ? 2 : 0) + (volumeConfirmed ? 2 : 0);
  return { ema20, macd: currentMacd, previousMacd, kdj: currentKdj, previousKdj, volumeAverage: averageVolume, volumeConfirmed, atr: atrValue, score, hardConditions: { macdTrend, emaTrend, kdjTiming, volume: volumeConfirmed } };
}

/**
 * 入场 = 四重硬条件全过，明说不设评分阈值（B 档 5）：硬条件全过时
 * 评分必然 ≥9（MACD 三项 3 分 + KDJ 金叉与超卖至少 2 分 + EMA 2 分
 * + 量能 2 分），旧 scoreThreshold=3 永不构成约束、只会误导调参，
 * 已连同配置项删除。score 保留作展示与信号强度，不参与入场判断。
 * 评分制（score≥7/8 替代硬条件）回测见优化清单：合成行情上交易量
 * 从 0 暴增到数百笔，属换策略而非修阈值，未采用。
 */
public static shouldBuy(snapshot: MacdKdjSnapshot, config: MacdKdjStrategyConfig): boolean { MacdKdjConfigValidator.validate(config); return snapshot.hardConditions.macdTrend && snapshot.hardConditions.emaTrend && snapshot.hardConditions.kdjTiming && snapshot.hardConditions.volume; }
/**
 * 出场 = MACD 死叉且柱收缩，明说不含 EMA 条件（B 档 5）：旧条件
 * ema20 > 0 对正价格恒真、从未起过过滤作用，已删除；信号文案同步
 * 改为「MACD 死叉且柱收缩」，不再声称跌破 EMA20。是否有持仓由
 * 调用方判断，本函数只看动能衰竭。
 */
public static shouldSell(snapshot: MacdKdjSnapshot): boolean { return snapshot.macd.dif < snapshot.macd.dea && snapshot.macd.histogram < snapshot.previousMacd.histogram; }
}

export const evaluateMacdKdj = MacdKdjRules.evaluateMacdKdj;
export const shouldBuy = MacdKdjRules.shouldBuy;
export const shouldSell = MacdKdjRules.shouldSell;
