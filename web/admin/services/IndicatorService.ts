/**
 * IndicatorService —— 图表技术指标纯计算服务。
 * 职责：基于现有 K 线在前端计算 MA / EMA / MACD / KDJ / RSI，
 * 只做数学计算、不请求接口、不持有状态；不足周期处返回 null（图上留空不画假线）。
 * 协作：被 components/MarketChart 调用，结果喂给 lightweight-charts 各 series。
 */
export interface IndicatorCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MacdResult {
  dif: Array<number | null>;
  dea: Array<number | null>;
  hist: Array<number | null>;
}

export interface KdjResult {
  k: Array<number | null>;
  d: Array<number | null>;
  j: Array<number | null>;
}

export class IndicatorService {
  /** 简单移动平均 SMA：窗口未满返回 null。 */
  public static sma(values: number[], period: number): Array<number | null> {
    const result: Array<number | null> = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
      sum += values[i]!;
      if (i >= period) sum -= values[i - period]!;
      if (i >= period - 1) result[i] = sum / period;
    }
    return result;
  }

  /** 指数移动平均 EMA：首值以 SMA 播种，避免早期数值被首根价格绑架。 */
  public static ema(values: number[], period: number): Array<number | null> {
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
   * Williams Fractals（威廉分型，左右各 2 根严格极值）：只返回已确认分型
   * （中心根右侧 2 根已存在），与后端 ema-fractal-rules 同口径防未来数据。
   */
  public static fractals(candles: IndicatorCandle[]): { up: number[]; down: number[] } {
    const up: number[] = []; const down: number[] = [];
    for (let i = 2; i + 2 < candles.length; i += 1) {
      const c = candles[i]!;
      if (c.high > candles[i-1]!.high && c.high > candles[i-2]!.high && c.high > candles[i+1]!.high && c.high > candles[i+2]!.high) up.push(i);
      if (c.low < candles[i-1]!.low && c.low < candles[i-2]!.low && c.low < candles[i+1]!.low && c.low < candles[i+2]!.low) down.push(i);
    }
    return { up, down };
  }

  /** MACD(12,26,9)：DIF=EMA12-EMA26，DEA=DIF 的 EMA9，柱=2*(DIF-DEA)（国内终端口径）。 */
  public static macd(closes: number[], fast = 12, slow = 26, signal = 9): MacdResult {
    const emaFast = IndicatorService.emaRaw(closes, fast);
    const emaSlow = IndicatorService.emaRaw(closes, slow);
    const difRaw = closes.map((_, i) => emaFast[i]! - emaSlow[i]!);
    const deaRaw = IndicatorService.emaRaw(difRaw, signal);
    const validFrom = slow - 1;
    const mask = (arr: number[]): Array<number | null> =>
      arr.map((v, i) => (i < validFrom ? null : v));
    return {
      dif: mask(difRaw),
      dea: mask(deaRaw),
      hist: mask(difRaw.map((v, i) => 2 * (v - deaRaw[i]!))),
    };
  }

  /** KDJ(9,3,3)：RSV 按 9 日高低区间，K/D 以 1/3 平滑，J=3K-2D；区间为零时 RSV 取 50 防除零。 */
  public static kdj(candles: IndicatorCandle[], period = 9): KdjResult {
    const k: Array<number | null> = new Array(candles.length).fill(null);
    const d: Array<number | null> = new Array(candles.length).fill(null);
    const j: Array<number | null> = new Array(candles.length).fill(null);
    let prevK = 50;
    let prevD = 50;
    for (let i = 0; i < candles.length; i += 1) {
      if (i < period - 1) continue;
      let hh = -Infinity;
      let ll = Infinity;
      for (let n = i - period + 1; n <= i; n += 1) {
        hh = Math.max(hh, candles[n]!.high);
        ll = Math.min(ll, candles[n]!.low);
      }
      const rsv = hh === ll ? 50 : ((candles[i]!.close - ll) / (hh - ll)) * 100;
      prevK = (2 / 3) * prevK + (1 / 3) * rsv;
      prevD = (2 / 3) * prevD + (1 / 3) * prevK;
      k[i] = prevK;
      d[i] = prevD;
      j[i] = 3 * prevK - 2 * prevD;
    }
    return { k, d, j };
  }

  /** RSI(14)：Wilder 平滑；全涨无跌时为 100、全跌无涨为 0、横盘为 50。 */
  public static rsi(closes: number[], period = 14): Array<number | null> {
    const result: Array<number | null> = new Array(closes.length).fill(null);
    if (closes.length <= period) return result;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i += 1) {
      const diff = closes[i]! - closes[i - 1]!;
      if (diff > 0) gain += diff; else loss -= diff;
    }
    gain /= period;
    loss /= period;
    result[period] = IndicatorService.rsiValue(gain, loss);
    for (let i = period + 1; i < closes.length; i += 1) {
      const diff = closes[i]! - closes[i - 1]!;
      gain = (gain * (period - 1) + Math.max(diff, 0)) / period;
      loss = (loss * (period - 1) + Math.max(-diff, 0)) / period;
      result[i] = IndicatorService.rsiValue(gain, loss);
    }
    return result;
  }

  private static rsiValue(gain: number, loss: number): number {
    if (loss === 0) return gain === 0 ? 50 : 100;
    return 100 - 100 / (1 + gain / loss);
  }

  /** 无 null 的 EMA（MACD 内部用）：首值取第一根，逐根递推。 */
  private static emaRaw(values: number[], period: number): number[] {
    const k = 2 / (period + 1);
    const result: number[] = new Array(values.length).fill(0);
    let prev = values[0] ?? 0;
    for (let i = 0; i < values.length; i += 1) {
      prev = i === 0 ? values[0]! : values[i]! * k + prev * (1 - k);
      result[i] = prev;
    }
    return result;
  }
}
