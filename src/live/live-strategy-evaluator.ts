/**
 * 实盘策略评估器：把已收盘 K 线分发给葛氏 / MACD+KDJ / OU 均值回归，
 * 统一输出 StrategyEvaluation。只评估不下单；下单/止损决策在 LiveTrader。
 * 口径：只吃已收盘 K 线（收盘触发），与回测逐根评估一致。
 *
 * 卡尔曼信号平滑（数学模型预处理层，与策略类型解耦）：
 * - 数学模型不绑定某个策略：平滑是信号输入的预处理，葛氏/MACD+KDJ/OU
 *   任意类型都可启用，开关粒度为策略实例级（StrategyInstance.kalmanSmoothing），
 *   由调用方按当前运行实例下发到本评估器（setKalmanSmoothing）。
 * - 开启时该策略吃的是卡尔曼平滑后的信号 K 线序列（OHLC 等比缩放，
 *   保留形态与成交量）；只平滑信号输入，不改策略规则、不改成交价、
 *   不改止损价（执行层仍用真实价格）。默认关，关时吃原始 K 线，
 *   与未引入平滑前逐位一致。
 * - 每个策略类型一份独立滤波状态与平滑序列缓存，互不污染；
 *   开关切换必须重置该策略状态并由调用方重放历史，避免同一引擎
 *   增量状态混入平滑/未平滑两种输入。
 */
import { createStrategyConfig, type StrategyConfig } from "../config/strategy.config.js";
import type { Candle, StrategySignal as DataStrategySignal } from "../data/types.js";
import { StrategyEngine, type StrategyEvaluation } from "../strategies/strategy.js";
import { evaluateMacdKdj, shouldBuy as shouldBuyMacdKdj, shouldSell as shouldSellMacdKdj } from "../strategies/macd-kdj/macd-kdj-rules.js";
import { createMacdKdjConfig, defaultMacdKdjConfig, type MacdKdjStrategyConfig } from "../strategies/macd-kdj/macd-kdj-config.js";
import type { MacdKdjSnapshot } from "../strategies/macd-kdj/macd-kdj-types.js";
import { OuMeanReversion, defaultOuConfig, type OuMeanReversionConfig, type OuSnapshot } from "../math-models/ou-mean-reversion.js";
import { KalmanTrendFilter } from "../math-models/kalman-filter.js";
import type { StrategyType } from "../strategies/strategy-instance.js";
import { EmaFractalRules, type EmaFractalSnapshot } from "../strategies/ema-fractal/ema-fractal-rules.js";

/** 单个策略类型的卡尔曼预处理状态：开关 + 独立滤波器 + 平滑序列缓存。 */
interface KalmanPreprocessState {
  enabled: boolean;
  filter: KalmanTrendFilter;
  /** 已平滑的信号 K 线（升序，与喂入的已收盘 K 线一一对应）。 */
  smoothed: Candle[];
}

/** 三策略收盘评估器，持有葛氏引擎增量状态、MACD/KDJ 与 OU 最近快照。 */
export class LiveStrategyEvaluator {
  private strategy: StrategyEngine;
  /** 最近一次 MACD/KDJ 快照，供 ATR 止损口径读取。 */
  public latestMacdKdj: MacdKdjSnapshot | null = null;
  /** 最近一次 OU 快照，供日志/页面展示 z 与半衰期判定。 */
  public latestOu: OuSnapshot | null = null;
  /** 最近一次 EMA+分型快照（含多空入场信号），供日志/页面/AI 读取。 */
  public latestEmaFractal: EmaFractalSnapshot | null = null;
  /**
   * 各策略类型的卡尔曼预处理状态（策略无关、按类型隔离）：
   * 同一时刻每个类型至多一个实例在运行，实例级开关下发到对应类型即可。
   */
  private readonly kalman: Record<StrategyType, KalmanPreprocessState> = {
    "gushi-ma": { enabled: false, filter: new KalmanTrendFilter(), smoothed: [] },
    "macd-kdj-momentum": { enabled: false, filter: new KalmanTrendFilter(), smoothed: [] },
    "ou-mean-reversion": { enabled: false, filter: new KalmanTrendFilter(), smoothed: [] },
    "ema-fractal": { enabled: false, filter: new KalmanTrendFilter(), smoothed: [] },
  };

  /** 葛氏实例级均线/阈值覆盖（进化晋升实例）；null=用全局默认配置，存量行为不变。 */
  private gushiOverrides: Partial<StrategyConfig> | null = null;

  public constructor(private config: StrategyConfig) {
    this.strategy = new StrategyEngine(config);
  }

  /** 当前生效的葛氏配置：全局配置叠加实例覆盖。 */
  private effectiveConfig(): StrategyConfig {
    return this.gushiOverrides ? createStrategyConfig({ ...this.config, ...this.gushiOverrides }) : this.config;
  }

  /**
   * 下发葛氏实例的均线/阈值（快/中/慢线、量能倍数、G4/G5 乖离）；
   * 传 null 清除覆盖回退全局默认。参数变化时重建葛氏增量引擎，
   * 调用方随后必须重放历史 K 线重建状态（LiveTrader 已处理）。
   * @returns 是否发生了变化（true 时调用方需要重放）。
   */
  public setGushiOverrides(overrides: Partial<StrategyConfig> | null): boolean {
    const next = overrides ? { ...overrides } : null;
    if (JSON.stringify(next) === JSON.stringify(this.gushiOverrides)) return false;
    this.gushiOverrides = next;
    this.strategy = new StrategyEngine(this.effectiveConfig());
    return true;
  }

  /** 切换交易对/周期时重置增量状态与全部平滑缓存，避免旧行情污染新评估；葛氏实例覆盖保留。 */
  public reset(config: StrategyConfig): void {
    this.config = config;
    this.strategy = new StrategyEngine(this.effectiveConfig());
    this.latestMacdKdj = null;
    this.latestOu = null;
    this.latestEmaFractal = null;
    for (const state of Object.values(this.kalman)) {
      state.filter.reset();
      state.smoothed = [];
    }
  }

  /**
   * 设置某策略类型的卡尔曼信号平滑开关（实例级开关下发口）；
   * 状态变化时重置该类型的平滑缓存（葛氏另重置增量引擎），
   * 调用方随后必须重放历史 K 线重建状态（LiveTrader 已处理）。
   * @returns 是否发生了切换（true 时调用方需要重放）。
   */
  public setKalmanSmoothing(strategyId: StrategyType, enabled: boolean): boolean {
    const state = this.kalman[strategyId];
    if (enabled === state.enabled) return false;
    state.enabled = enabled;
    state.filter.reset();
    state.smoothed = [];
    if (strategyId === "gushi-ma") this.strategy = new StrategyEngine(this.effectiveConfig());
    return true;
  }

  /** 某策略类型当前是否启用卡尔曼信号平滑（展示/日志用）。 */
  public isKalmanSmoothingEnabled(strategyId: StrategyType): boolean {
    return this.kalman[strategyId].enabled;
  }

  /**
   * 取该策略的信号输入序列：关=原始 K 线原样返回；
   * 开=增量维护平滑序列（只对新到的已收盘 K 线推进滤波器，
   * 与逐根 smoothCandle 口径完全一致，不重算历史、无未来数据）。
   * @param candles 截至当前根（含）的已收盘 K 线升序（调用方已截断防未来数据）。
   */
  private signalCandles(strategyId: StrategyType, candles: Candle[]): Candle[] {
    const state = this.kalman[strategyId];
    if (!state.enabled) return candles;
    const cache = state.smoothed;
    // 缓存按完整历史维护，输入可能是滑动窗口（如 OU 回测只传最近 600 根）：
    // 在缓存中定位窗口起点，缺的新根增量平滑后追加，返回与窗口等长的平滑段。
    // 对不上（切换标的/周期、重放起点变化）时整段重建，保证平滑序列
    // 始终是「从第一根逐根递推」的同一口径。
    const firstTs = candles[0]?.timestamp;
    let start = -1;
    if (firstTs !== undefined && cache.length > 0) {
      let lo = 0;
      let hi = cache.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const ts = cache[mid]!.timestamp;
        if (ts === firstTs) { start = mid; break; }
        if (ts < firstTs) lo = mid + 1; else hi = mid - 1;
      }
    }
    if (start < 0) {
      state.filter.reset();
      state.smoothed = candles.map((candle) => state.filter.smoothCandle(candle));
      return state.smoothed;
    }
    // 窗口内已有缓存段逐根核对时间戳，错位说明换了数据序列，整段重建。
    const overlap = Math.min(candles.length, cache.length - start);
    // 只核对重叠段尾部时间戳（起点已由二分定位）：错位说明换了数据序列，整段重建。
    // 不逐根核对，避免长历史回测 O(n²)。
    if (overlap > 0 && cache[start + overlap - 1]!.timestamp !== candles[overlap - 1]!.timestamp) {
      state.filter.reset();
      state.smoothed = candles.map((candle) => state.filter.smoothCandle(candle));
      return state.smoothed;
    }
    for (let index = overlap; index < candles.length; index += 1) {
      cache.push(state.filter.smoothCandle(candles[index]!));
    }
    // 全量窗口直接返回缓存引用，避免长历史逐根拷贝（调用方只读不改）。
    return start === 0 && cache.length === candles.length ? cache : cache.slice(start, start + candles.length);
  }

  /**
   * 对指定策略评估一根已收盘 K 线；数据不足返回 null。
   * @param candles 截至当前根（含）的已收盘 K 线升序，MACD+KDJ/OU 需要历史窗口；
   *   葛氏只用当前根（增量引擎），但平滑开启时需要历史推进滤波器，
   *   调用方应传截至当前根的完整序列（回测/实盘均已如此）。
   * @param ouConfig OU 实例参数；非 OU 类型忽略，未传用默认参数。
   * @param macdKdjConfig MACD+KDJ 实例入场条件覆盖（量能倍数/超卖阈值/放宽开关）；
   * 非该类型忽略，未传用默认硬条件，默认行为不变。
   */
  public process(
    strategyId: StrategyType,
    candle: Candle,
    candles: Candle[],
    ouConfig: OuMeanReversionConfig = defaultOuConfig,
    macdKdjConfig: Partial<MacdKdjStrategyConfig> = {},
  ): StrategyEvaluation | null {
    // 防未来数据：只取到当前根为止（重放历史时调用方可能传了更长的数组）。
    let end = candles.length;
    while (end > 0 && candles[end - 1]!.timestamp > candle.timestamp) end -= 1;
    const upto = end === candles.length ? candles : candles.slice(0, end);
    // 信号输入统一经预处理层：关=原始序列，开=卡尔曼平滑序列，三策略同口径。
    const signal = this.signalCandles(strategyId, upto);
    const signalCandle = signal[signal.length - 1] ?? candle;
    if (strategyId === "gushi-ma") {
      return this.strategy.process(signalCandle);
    }
    if (strategyId === "ema-fractal") {
      // EMA20/50/100+威廉分型：完美多头+突破上分型做多、完美空头+跌破下分型
      // 做空（shortEntry），是否下单由实例方向决定；sell 恒为 null（出场只走
      // 锁定止盈15%/止损10%盘中检查，不靠信号平仓）。
      const snapshot = EmaFractalRules.evaluate(signal);
      this.latestEmaFractal = snapshot;
      if (!snapshot) return null;
      const emaSignal = {
        buy: snapshot.longEntry ? "EMA_FRACTAL_LONG" : null,
        sell: null,
        shortEntry: snapshot.shortSignal ? "EMA_FRACTAL_SHORT" : null,
        ...(snapshot.longEntry ? { buyReason: snapshot.reason } : {}),
        ...(snapshot.shortSignal ? { shortEntryReason: snapshot.reason } : {}),
      } as unknown as DataStrategySignal;
      return {
        context: {
          currentPrice: candle.close, prevClose: candle.close, prev2Close: candle.close,
          prevOpen: candle.open, prevLow: candle.low, prevHigh: candle.high,
          // context 字段复用：ma20/60/120 分别承载 EMA20/50/100（AI/页面读数）。
          ma20: snapshot.ema20, ma60: snapshot.ema50, ma120: snapshot.ema100,
          prevMA120: snapshot.ema100, ma120_6: snapshot.ema100, prevMA60: snapshot.ema50,
          ma60_3: snapshot.ema50, ma60_4: snapshot.ema50, ma60_5: snapshot.ema50, ma60_6: snapshot.ema50,
          prevBias60: 0, bias60: snapshot.ema50 > 0 ? candle.close / snapshot.ema50 - 1 : 0,
          volumeConfirm: snapshot.alignment !== "tangled",
          resistance: snapshot.latestUpFractal?.price ?? candle.high,
          support: snapshot.latestDownFractal?.price ?? candle.low,
        },
        signal: emaSignal,
        // trendFilter=任一方向完美排列且未越过 EMA100（缠绕为 false 不下单）。
        trendFilter: (snapshot.alignment === "long" && candle.close >= snapshot.ema100)
          || (snapshot.alignment === "short" && candle.close <= snapshot.ema100),
        entrySignal: snapshot.longEntry || snapshot.shortSignal,
      };
    }
    if (strategyId === "ou-mean-reversion") {
      const snapshot = OuMeanReversion.evaluate(signal, ouConfig);
      this.latestOu = snapshot;
      if (!snapshot) return null;
      const ouSignal = {
        buy: snapshot.buy ? "OU_BUY" : null,
        sell: snapshot.sell ? "OU_EXIT" : null,
        ...(snapshot.buy ? { buyReason: snapshot.reason } : {}),
        ...(snapshot.sell ? { sellReason: snapshot.reason } : {}),
      } as unknown as DataStrategySignal;
      return {
        context: {
          currentPrice: candle.close, prevClose: candle.close, prev2Close: candle.close,
          prevOpen: candle.open, prevLow: candle.low, prevHigh: candle.high,
          ma20: candle.close, ma60: candle.close, ma120: candle.close,
          prevMA120: candle.close, ma120_6: candle.close, prevMA60: candle.close,
          ma60_3: candle.close, ma60_4: candle.close, ma60_5: candle.close, ma60_6: candle.close,
          prevBias60: snapshot.zScore, bias60: snapshot.zScore,
          volumeConfirm: snapshot.meanReverting, resistance: candle.high, support: candle.low,
        },
        signal: ouSignal,
        // trendFilter 字段复用为「入场过滤是否通过」：OU 即半衰期过滤。
        trendFilter: snapshot.meanReverting,
        entrySignal: snapshot.buy,
      };
    }
    // 实例入场条件覆盖合并到默认配置并校验；无覆盖时与原默认逐位一致。
    const macdConfig = Object.keys(macdKdjConfig).length > 0
      ? createMacdKdjConfig(macdKdjConfig)
      : defaultMacdKdjConfig;
    const snapshot = evaluateMacdKdj([...signal], macdConfig);
    this.latestMacdKdj = snapshot;
    if (!snapshot) return null;
    const buy = shouldBuyMacdKdj(snapshot, macdConfig);
    const sell = shouldSellMacdKdj(snapshot);
    const macdSignal = { buy: buy ? "MACD_KDJ_BUY" : null, sell: sell ? "MACD_KDJ_EXIT" : null, ...(buy ? { buyReason: `MACD/KDJ 共振评分 ${snapshot.score}/10` } : {}), ...(sell ? { sellReason: "MACD 死叉且柱收缩（动能衰竭）" } : {}) } as unknown as DataStrategySignal;
    return { context: { currentPrice: candle.close, prevClose: candle.close, prev2Close: candle.close, prevOpen: candle.open, prevLow: candle.low, prevHigh: candle.high, ma20: snapshot.ema20, ma60: snapshot.ema20, ma120: snapshot.ema20, prevMA120: snapshot.ema20, ma120_6: snapshot.ema20, prevMA60: snapshot.ema20, ma60_3: snapshot.ema20, ma60_4: snapshot.ema20, ma60_5: snapshot.ema20, ma60_6: snapshot.ema20, prevBias60: 0, bias60: 0, volumeConfirm: snapshot.volumeConfirmed, resistance: candle.high, support: candle.low }, signal: macdSignal, trendFilter: snapshot.hardConditions.emaTrend, entrySignal: buy };
  }
}
