/**
 * EMA20/50/100 + Williams Fractals（威廉分型）策略规则（用户定版，默认 5 分钟）。
 *
 * 指标口径：
 * - EMA20=短期趋势，EMA50=中期支撑/压力，EMA100=长期趋势；EMA 以前 N 根
 *   收盘 SMA 播种后逐根递推（与前端 IndicatorService.ema 同口径），
 *   数据不足 100 根不评估（EMA100 未预热，绝不用未预热值下单）。
 * - Williams Fractals 严格 5 根形态：上分型中心根 high 严格高于左右各 2 根
 *   high，下分型中心根 low 严格低于左右各 2 根 low。分型要等右侧 2 根
 *   全部收盘才确认（中心下标 i 在评估到 i+2 根时才可用），防未来数据。
 *
 * 入场口径（两种候选选定一种，文档明示）：选「突破最近上分型」，
 * 不用「下分型后突破」这类含糊口径。
 * - 做多：①EMA20>EMA50>EMA100 完美多头排列（缠绕/交叉一律不下单）；
 *   ②当前已收盘价向上穿越最近已确认上分型的 high（上一根收盘 ≤ 分型高、
 *   本根收盘 > 分型高），分型确认根之后才可能触发；
 *   ③价格在 EMA100 下方不入场（收盘 < EMA100 直接否决，即使排列完美）。
 * - 做空（反之）：EMA20<EMA50<EMA100、收盘向下穿越最近已确认下分型 low、
 *   价格站上 EMA100 不入场。做空已接全链路（净仓模式 sell 开空、buy+
 *   reduceOnly 平空），但实例方向默认只做多，改双向/只做空且启用才下空单。
 * - 出场：固定止盈 +15% / 止损 −10%（盈亏比 1.5），参数锁定不可改，
 *   由实盘 evaluatePositionRisk 与回测盘中检查真实接入；同一根 K 线同时
 *   触及止盈止损时按保守口径先止损（OHLC 不知先后，不假设先盈后亏）。
 */
import type { Candle } from "../../data/types.js";

/** 固定止盈比例（锁定）：入场价 ×1.15 平多。 */
export const EMA_FRACTAL_TAKE_PROFIT_PCT = 0.15;
/** 固定止损比例（锁定）：入场价 ×0.90 平多。 */
export const EMA_FRACTAL_STOP_LOSS_PCT = 0.10;

/** 一个已确认分型：中心根下标/时间与分型极值价。 */
export interface WilliamsFractal {
  /** 中心根在输入序列中的下标；确认根为 index+2。 */
  index: number;
  timestamp: number;
  /** 上分型取中心 high，下分型取中心 low。 */
  price: number;
}

/** 单根收盘评估快照：排列、分型与多空信号，供实盘/回测/AI/页面共用。 */
export interface EmaFractalSnapshot {
  ema20: number;
  ema50: number;
  ema100: number;
  /** 完美多头 / 完美空头 / 缠绕（其余一切排列）。 */
  alignment: "long" | "short" | "tangled";
  latestUpFractal: WilliamsFractal | null;
  latestDownFractal: WilliamsFractal | null;
  /** 做多入场信号（引擎可执行）。 */
  longEntry: boolean;
  /** 做空入场信号（实例方向允许做空时真正下单）。 */
  shortSignal: boolean;
  /** 中文判定说明，进信号明细/日志/AI 上下文。 */
  reason: string;
}

/** EMA 规则评估器：纯函数无状态，实盘与回测喂同一已收盘序列得同一结论。 */
export class EmaFractalRules {
  /** EMA 序列：SMA 播种，未预热处为 null（与前端图表 EMA 同口径）。 */
  public static emaSeries(values: number[], period: number): Array<number | null> {
    const result: Array<number | null> = new Array(values.length).fill(null);
    if (values.length < period) return result;
    const k = 2 / (period + 1);
    let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    result[period - 1] = prev;
    for (let i = period; i < values.length; i += 1) {
      prev = values[i]! * k + prev * (1 - k);
      result[i] = prev;
    }
    return result;
  }

  /**
   * 找出截至最后一根已确认的全部上/下分型。
   * 中心根 i 需左右各 2 根，i 最大到 length-3：右侧未收盘的分型不算，
   * 这是防未来数据的关键——图上画出的分型在当时未必已确认。
   */
  public static fractals(candles: Candle[]): { up: WilliamsFractal[]; down: WilliamsFractal[] } {
    const up: WilliamsFractal[] = [];
    const down: WilliamsFractal[] = [];
    for (let i = 2; i + 2 < candles.length; i += 1) {
      const c = candles[i]!;
      const l1 = candles[i - 1]!; const l2 = candles[i - 2]!;
      const r1 = candles[i + 1]!; const r2 = candles[i + 2]!;
      if (c.high > l1.high && c.high > l2.high && c.high > r1.high && c.high > r2.high) {
        up.push({ index: i, timestamp: c.timestamp, price: c.high });
      }
      if (c.low < l1.low && c.low < l2.low && c.low < r1.low && c.low < r2.low) {
        down.push({ index: i, timestamp: c.timestamp, price: c.low });
      }
    }
    return { up, down };
  }

  /**
   * 评估最后一根已收盘 K 线；不足 102 根（EMA100 预热 + 分型确认）返回 null。
   * 突破判定用收盘价穿越（不用盘中 high/low），与收盘触发口径一致。
   */
  public static evaluate(candles: Candle[]): EmaFractalSnapshot | null {
    if (candles.length < 102) return null;
    const closes = candles.map((c) => c.close);
    const ema20 = EmaFractalRules.emaSeries(closes, 20).at(-1);
    const ema50 = EmaFractalRules.emaSeries(closes, 50).at(-1);
    const ema100 = EmaFractalRules.emaSeries(closes, 100).at(-1);
    if (ema20 == null || ema50 == null || ema100 == null) return null;
    const last = candles[candles.length - 1]!;
    const prev = candles[candles.length - 2]!;
    const { up, down } = EmaFractalRules.fractals(candles);
    const latestUpFractal = up.at(-1) ?? null;
    const latestDownFractal = down.at(-1) ?? null;
    const alignment: EmaFractalSnapshot["alignment"] =
      ema20 > ema50 && ema50 > ema100 ? "long"
      : ema20 < ema50 && ema50 < ema100 ? "short" : "tangled";

    // 做多三条件全过才入场；任一不过 reason 写明卡在哪条，不静默。
    const brokeUp = latestUpFractal !== null
      && prev.close <= latestUpFractal.price && last.close > latestUpFractal.price;
    const longEntry = alignment === "long" && brokeUp && last.close >= ema100;
    // 做空镜像：完美空头 + 跌破最近下分型 + 未站上 EMA100。
    const brokeDown = latestDownFractal !== null
      && prev.close >= latestDownFractal.price && last.close < latestDownFractal.price;
    const shortSignal = alignment === "short" && brokeDown && last.close <= ema100;

    const fmt = (v: number) => v.toFixed(2);
    let reason: string;
    if (longEntry) {
      reason = `完美多头 EMA20 ${fmt(ema20)}>EMA50 ${fmt(ema50)}>EMA100 ${fmt(ema100)}，收盘 ${fmt(last.close)} 突破最近上分型 ${fmt(latestUpFractal!.price)}，做多入场（止盈+15%/止损-10%锁定）`;
    } else if (shortSignal) {
      reason = `完美空头 EMA20 ${fmt(ema20)}<EMA50 ${fmt(ema50)}<EMA100 ${fmt(ema100)}，收盘 ${fmt(last.close)} 跌破最近下分型 ${fmt(latestDownFractal!.price)}，做空入场（止盈15%/止损10%锁定，实例方向允许时下单）`;
    } else if (alignment === "tangled") {
      reason = `EMA 缠绕（20=${fmt(ema20)} 50=${fmt(ema50)} 100=${fmt(ema100)}），不下单`;
    } else if (alignment === "long" && last.close < ema100) {
      reason = `多头排列但收盘 ${fmt(last.close)} 在 EMA100 ${fmt(ema100)} 下方，不入场`;
    } else if (alignment === "short" && last.close > ema100) {
      reason = `空头排列但收盘 ${fmt(last.close)} 站上 EMA100 ${fmt(ema100)}，做空不入场`;
    } else if (alignment === "long") {
      reason = latestUpFractal
        ? `完美多头，等待收盘突破最近上分型 ${fmt(latestUpFractal.price)}（现价 ${fmt(last.close)}）`
        : "完美多头，但尚无已确认上分型，等待分型确认";
    } else {
      reason = latestDownFractal
        ? `完美空头，等待收盘跌破最近下分型 ${fmt(latestDownFractal.price)}（现价 ${fmt(last.close)}）`
        : "完美空头，但尚无已确认下分型，等待分型确认";
    }
    return { ema20, ema50, ema100, alignment, latestUpFractal, latestDownFractal, longEntry, shortSignal, reason };
  }

  /**
   * 持仓盘中出场检查（多空镜像，实盘与回测共用）：止损优先于止盈（同根双触
   * 保守先止损）；跳空越过价位按开盘价成交，不假设能以锁定价成交。
   * @returns 出场价与原因，未触发返回 null。
   */
  public static checkExit(candle: Candle, entryPrice: number, side: "long" | "short" = "long"): { price: number; reason: string } | null {
    if (side === "short") {
      // 空头镜像：涨到入场×1.10 止损、跌到入场×0.85 止盈；同根双触先止损；
      // 跳空越过按开盘价（止损取更高、止盈取更低，不假设锁定价成交）。
      const stopPrice = entryPrice * (1 + EMA_FRACTAL_STOP_LOSS_PCT);
      const takePrice = entryPrice * (1 - EMA_FRACTAL_TAKE_PROFIT_PCT);
      if (candle.high >= stopPrice) {
        return { price: Math.max(candle.open, stopPrice), reason: "EMA分型空头固定止损10%（锁定）" };
      }
      if (candle.low <= takePrice) {
        return { price: Math.min(candle.open, takePrice), reason: "EMA分型空头固定止盈15%（锁定）" };
      }
      return null;
    }
    const stopPrice = entryPrice * (1 - EMA_FRACTAL_STOP_LOSS_PCT);
    const takePrice = entryPrice * (1 + EMA_FRACTAL_TAKE_PROFIT_PCT);
    if (candle.low <= stopPrice) {
      return { price: Math.min(candle.open, stopPrice), reason: "EMA分型固定止损-10%（锁定）" };
    }
    if (candle.high >= takePrice) {
      return { price: Math.max(candle.open, takePrice), reason: "EMA分型固定止盈+15%（锁定）" };
    }
    return null;
  }
}
