/**
 * OU 均值回归策略（数学方法第二批）：震荡市打法，与葛氏趋势跟随互补。
 *
 * 模型口径（实盘与回测共用本文件同一评估函数）：
 * - 对最近 lookbackBars 根收盘价取对数，算窗口均值 μ 与标准差 σ，
 *   当前偏离 z = (ln P − μ) / σ；z 大幅为负 = 价格被压到均值下方过远。
 * - 半衰期过滤：窗口内对 ln P 做 AR(1) 回归 x_t = a + b·x_{t−1}，
 *   b∈(0,1) 时半衰期 = −ln2/ln(b)（偏离衰减一半所需根数）。
 *   b 不在 (0,1) 或半衰期超过上限，说明当前更像趋势/随机游走而非
 *   均值回归，不入场——这是防「接飞刀」的第一道闸，硬止损是第二道。
 * - 入场：z 向下穿越 −entryZ（只在穿越根触发，不在深水区反复喊单）；
 * - 离场：z 向上穿越 −exitZ（回归到均值附近），只在穿越根触发。
 * - 只做多（与现有引擎口径一致）；止损走实例固定/移动百分比，
 *   由执行层统一处理，本文件只出信号不下单。
 * 无未来数据：评估只用传入的已收盘 K 线（含当前根），窗口不含未来根。
 */
import type { Candle } from "../data/types.js";

/** OU 策略参数（实例表单可调；默认值事前定版，未按 ETH 数据调参）。 */
export interface OuMeanReversionConfig {
  /** 回望窗口（根）：均值/标准差/AR(1) 都在最近这么多根上估计。 */
  lookbackBars: number;
  /** 入场 z 阈值：z 向下穿越 −entryZ 入场，如 2 表示偏离均值 2σ。 */
  entryZ: number;
  /** 出场 z 阈值：z 向上穿越 −exitZ 离场，如 0 表示回到均值。 */
  exitZ: number;
  /** 半衰期上限（根）：估计半衰期超过它判定非均值回归行情，不入场。 */
  maxHalfLifeBars: number;
}

/** OU 默认参数：窗口 60 根、2σ 入场、回均值离场、半衰期不超过 30 根。 */
export const defaultOuConfig: OuMeanReversionConfig = {
  lookbackBars: 60,
  entryZ: 2,
  exitZ: 0,
  maxHalfLifeBars: 30,
};

/** 一次 OU 评估快照：信号 + 判定依据，日志与回测明细可直接引用。 */
export interface OuSnapshot {
  /** 当前 z 分数（对数价偏离窗口均值的标准差倍数）。 */
  zScore: number;
  /** 上一根 z 分数（穿越判定用）；窗口刚够时与当前相同。 */
  prevZScore: number;
  /** AR(1) 系数 b；不在 (0,1) 时半衰期无意义。 */
  arCoefficient: number;
  /** 估计半衰期（根）；b 不在 (0,1) 时为 null。 */
  halfLifeBars: number | null;
  /** 半衰期过滤是否通过（均值回归行情判定）。 */
  meanReverting: boolean;
  /** 入场信号成立（z 穿越入场阈值且半衰期过滤通过）。 */
  buy: boolean;
  /** 离场信号成立（z 穿越出场阈值）；无持仓时由执行层忽略。 */
  sell: boolean;
  /** 中文判定说明，写进信号原因便于复盘。 */
  reason: string;
}

/**
 * OU 均值回归评估器：纯函数式静态入口，无状态；
 * 同一 K 线序列必得同一结果，实盘逐根与回测逐根口径一致。
 */
export class OuMeanReversion {
  /**
   * 评估截至最后一根已收盘 K 线的 OU 信号；数据不足窗口返回 null。
   * @param candles 已收盘 K 线升序（只用最后 lookbackBars+1 根，含上一根算 prevZ）。
   */
  public static evaluate(candles: Candle[], config: OuMeanReversionConfig = defaultOuConfig): OuSnapshot | null {
    const lookback = Math.floor(config.lookbackBars);
    if (!Number.isFinite(lookback) || lookback < 20) return null;
    if (candles.length < lookback + 1) return null;
    const window = candles.slice(-(lookback + 1));
    const logs = window.map((candle) => Math.log(candle.close));
    if (logs.some((value) => !Number.isFinite(value))) return null;

    // 当前窗口 = 最后 lookback 根；上一根窗口整体前移一根，穿越判定同口径。
    const current = logs.slice(1);
    const previous = logs.slice(0, lookback);
    const zOf = (values: number[]): number => {
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
      const stdev = Math.sqrt(variance);
      if (!(stdev > 0)) return 0;
      return ((values.at(-1) ?? mean) - mean) / stdev;
    };
    const zScore = zOf(current);
    const prevZScore = zOf(previous);

    // AR(1) 回归 x_t = a + b·x_{t−1}（最小二乘），b 决定回归速度。
    const xs = current.slice(0, -1);
    const ys = current.slice(1);
    const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
    const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
    let covariance = 0;
    let varianceX = 0;
    for (let index = 0; index < xs.length; index += 1) {
      covariance += ((xs[index] ?? meanX) - meanX) * ((ys[index] ?? meanY) - meanY);
      varianceX += ((xs[index] ?? meanX) - meanX) ** 2;
    }
    const arCoefficient = varianceX > 0 ? covariance / varianceX : Number.NaN;
    const halfLifeBars = arCoefficient > 0 && arCoefficient < 1
      ? -Math.LN2 / Math.log(arCoefficient)
      : null;
    const meanReverting = halfLifeBars !== null && halfLifeBars <= config.maxHalfLifeBars;

    const crossedEntry = prevZScore > -config.entryZ && zScore <= -config.entryZ;
    const crossedExit = prevZScore < -config.exitZ && zScore >= -config.exitZ;
    const buy = crossedEntry && meanReverting;
    const sell = crossedExit;
    const halfLifeText = halfLifeBars === null ? "无（AR 系数不在 0~1）" : `${halfLifeBars.toFixed(1)} 根`;
    const reason = buy
      ? `OU 入场：z ${prevZScore.toFixed(2)}→${zScore.toFixed(2)} 穿越 −${config.entryZ}σ，半衰期 ${halfLifeText}（上限 ${config.maxHalfLifeBars} 根）`
      : crossedEntry && !meanReverting
        ? `OU 形态未入场：z 穿越 −${config.entryZ}σ 但半衰期 ${halfLifeText} 超过上限 ${config.maxHalfLifeBars} 根，判定非均值回归行情`
        : sell
          ? `OU 离场：z ${prevZScore.toFixed(2)}→${zScore.toFixed(2)} 回归至 −${config.exitZ}σ`
          : `OU 无信号：z=${zScore.toFixed(2)}，半衰期 ${halfLifeText}`;
    return { zScore, prevZScore, arCoefficient, halfLifeBars, meanReverting, buy, sell, reason };
  }
}
