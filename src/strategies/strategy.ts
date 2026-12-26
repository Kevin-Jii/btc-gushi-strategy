/**
 * 葛氏策略引擎：回测与实盘共用的主评估路径。
 *  * 主要 class：StrategyEngine（静态逐根评估 + 实例增量评估）。入场口径：趋势过滤+量能确认+G1-G4。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import {
  StrategyConfigValidator,
  defaultStrategyConfig,
} from "../config/strategy.config.js";
import { calculateIndicators } from "../data/market-data.js";
import { calculateBias } from "../indicators/moving-average.js";
import type { Candle, IndicatorData, StrategySignal } from "../data/types.js";
import { GushiContextBuilder, GushiRules, type GushiContext } from "./gushi.js";
import { createLogger, type Logger } from "../utils/logger.js";

/**
 * 历史窗口长度告警间隔（B 档 2）：选「不截断 + 监控」而非截断。
 * 截断会改变均线滚动和的浮点累积起点，MA 出现约 1e-12 量级漂移，
 * 理论上可能翻转极端临界比较，为省内存冒信号漂移风险不划算；
 * 不截断时每根 K 线+指标约数百字节，5000 根也只是 MB 量级，
 * 1h 周期要连续跑约 208 天才到首个阈值，切换标的/周期或重启
 * 即清零。长度每跨过一个间隔打一条 warn（不逐根刷屏），
 * 长时间运行异常增长时日志里能看见。
 */
export const STRATEGY_HISTORY_WARN_EVERY = 5000;

export interface StrategyEvaluation {
  context: GushiContext;
  signal: StrategySignal;
  trendFilter: boolean;
  entrySignal: boolean;
}

/**
 * 葛氏策略引擎：回测与实盘共用的主评估路径。
 * 静态方法做逐根 K 线纯评估（上下文构建、信号生成、趋势过滤、量能确认）；
 * 实例方法维护增量 K 线序列供实盘收盘触发调用。入场口径：趋势过滤+量能确认+G1-G4。
 */
export class StrategyEngine {
private readonly candles: Candle[] = [];
  /** 与 candles 一一对应的指标序列，process 增量追加，不再每根全量重算。 */
  private indicators: IndicatorData[] = [];
  /**
   * 三条均线的滚动和状态（fast/mid/slow）：与 calculateMA 内部 rollingSum
   * 走完全相同的加减顺序，所以增量算出的 MA 与全量重算逐位一致，
   * 不存在截断窗口带来的浮点漂移。
   */
  private maRollingSums: [number, number, number] = [0, 0, 0];
  /**
   * 上次增量计算所用的指标相关配置快照。配置被外部改动（周期/量能/极值
   * 参数变化）时滚动和状态失效，必须全量重算并重建状态；规则阈值类
   * 参数不影响指标，不在此列，评估时直接读最新值与原版一致。
   */
  private indicatorConfigSnapshot: Pick<
    StrategyConfig,
    "fastMA" | "midMA" | "slowMA" | "volumeMA" | "volumeMultiplier" | "supportLookback" | "breakoutLookback"
  > | null = null;
  /** 下一次历史长度告警的阈值，跨过后推进一个间隔，保证不刷屏。 */
  private nextHistoryWarnLength = STRATEGY_HISTORY_WARN_EVERY;

  public constructor(
    private readonly config: StrategyConfig = defaultStrategyConfig,
    private readonly logger: Logger = createLogger("strategy-engine"),
  ) {
    // 参数层校验：周期顺序错/负阈值等在构造时明确抛错，不带病运行。
    StrategyConfigValidator.validateStrategyConfig(this.config);
  }

  /** 当前保留的历史 K 线根数（不截断，监控/排查内存增长用）。 */
  public get historyLength(): number {
    return this.candles.length;
  }

  public evaluate(
    candles: Candle[],
    indicators: IndicatorData[],
    index: number,
  ): StrategyEvaluation | null {
    return StrategyEngine.evaluateStrategyAtIndex(candles, indicators, index, this.config);
  }

  /**
   * 追加一根 K 线并评估，方便接入实时行情。
   * 指标增量计算：只算新一根的指标（均线用滚动和状态、量能/极值只看
   * 此前 lookback 根），复杂度从每根 O(全部历史) 降到 O(lookback)。
   * 所有浮点运算与全量 calculateIndicators 同顺序同公式，结果逐位一致，
   * 信号语义零变化；首次调用或指标配置被改动时走全量重算重建状态。
   */
  public process(candle: Candle): StrategyEvaluation | null {
    // 先校验再收 K 线：配置被外部改坏时明确抛错且不消费这根 K 线，
    // 修正配置后重喂同一根即可恢复，增量状态不被坏配置污染。
    StrategyConfigValidator.validateStrategyConfig(this.config);
    this.candles.push(candle);
    const index = this.candles.length - 1;
    // 历史窗口监控（B 档 2）：不截断保浮点逐位一致，只在长度
    // 跨过阈值间隔时告警一条，提醒长时间运行的内存增长。
    if (this.candles.length >= this.nextHistoryWarnLength) {
      this.logger.warn(
        `葛氏引擎历史窗口已达 ${this.candles.length} 根（不截断保信号逐位一致，` +
          `内存随根数缓慢增长；切换标的/周期或重启即清零）`,
      );
      this.nextHistoryWarnLength += STRATEGY_HISTORY_WARN_EVERY;
    }
    // indicators 长度与 index 对不齐（上次全量重算抛错等）也走全量恢复，
    // 绝不增量错位。
    if (this.indicatorConfigSnapshot === null || !this.indicatorConfigUnchanged() || this.indicators.length !== index) {
      // 全量路径：与原版完全相同；成功后重建滚动和状态供后续增量使用。
      // 配置非法（如均线周期非正整数）时 calculateIndicators 抛错，
      // 快照不更新，配置修正后下一次仍走全量，与原版恢复行为一致。
      this.indicators = calculateIndicators(this.candles, this.config);
      this.rebuildMaRollingSums();
      this.indicatorConfigSnapshot = this.snapshotIndicatorConfig();
    } else {
      this.indicators.push(this.calculateNextIndicator(candle, index));
    }
    return StrategyEngine.evaluateStrategyAtIndex(this.candles, this.indicators, index, this.config);
  }

  /** 指标相关配置是否与快照一致（决定增量状态是否还有效）。 */
  private indicatorConfigUnchanged(): boolean {
    const snapshot = this.indicatorConfigSnapshot!;
    const config = this.config;
    return (
      snapshot.fastMA === config.fastMA &&
      snapshot.midMA === config.midMA &&
      snapshot.slowMA === config.slowMA &&
      snapshot.volumeMA === config.volumeMA &&
      snapshot.volumeMultiplier === config.volumeMultiplier &&
      snapshot.supportLookback === config.supportLookback &&
      snapshot.breakoutLookback === config.breakoutLookback
    );
  }

  private snapshotIndicatorConfig(): NonNullable<StrategyEngine["indicatorConfigSnapshot"]> {
    const { fastMA, midMA, slowMA, volumeMA, volumeMultiplier, supportLookback, breakoutLookback } = this.config;
    return { fastMA, midMA, slowMA, volumeMA, volumeMultiplier, supportLookback, breakoutLookback };
  }

  /**
   * 按 calculateMA 的加减顺序重放全部收盘价，重建三条滚动和状态。
   * 只在首次/配置变更时跑一次，之后每根增量推进。
   */
  private rebuildMaRollingSums(): void {
    const periods: [number, number, number] = [this.config.fastMA, this.config.midMA, this.config.slowMA];
    const sums: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < this.candles.length; i += 1) {
      for (let slot = 0; slot < 3; slot += 1) {
        sums[slot] = sums[slot]! + (this.candles[i]!.close ?? 0);
        if (i >= periods[slot]!) sums[slot] = sums[slot]! - (this.candles[i - periods[slot]!]!.close ?? 0);
      }
    }
    this.maRollingSums = sums;
  }

  /**
   * 增量推进一根均线：公式与 calculateMA 对该下标的计算逐字对应——
   * 先加当前收盘，预热期返回 NaN，满周期后减去窗口外那根再除以周期。
   */
  private advanceMa(slot: 0 | 1 | 2, period: number, candle: Candle, index: number): number {
    this.maRollingSums[slot] += candle.close ?? 0;
    if (index + 1 < period) return NaN;
    if (index >= period) {
      this.maRollingSums[slot] -= this.candles[index - period]!.close ?? 0;
    }
    return this.maRollingSums[slot] / period;
  }

  /**
   * 只算新一根 K 线的指标：量能均值与支撑/阻力只回看此前 lookback 根
   * （不含当前根，与全量版口径一致），求和/极值顺序不变，结果逐位一致。
   */
  private calculateNextIndicator(candle: Candle, index: number): IndicatorData {
    const config = this.config;
    const ma20 = this.advanceMa(0, config.fastMA, candle, index);
    const ma60 = this.advanceMa(1, config.midMA, candle, index);
    const ma120 = this.advanceMa(2, config.slowMA, candle, index);

    // 此前 volumeMA 根均量：不足整窗为 NaN，与 calculatePreviousVolumeMA 一致。
    let volumeAverage = NaN;
    if (Number.isInteger(config.volumeMA) && config.volumeMA >= 1 && index >= config.volumeMA) {
      let volumeSum = 0;
      for (let i = index - config.volumeMA; i < index; i += 1) volumeSum += this.candles[i]!.volume;
      volumeAverage = volumeSum / config.volumeMA;
    } else if (!Number.isInteger(config.volumeMA) || config.volumeMA < 1) {
      // 非法周期回退全量口径的边界结果，不在优化里改语义。
      const previous = this.candles.slice(Math.max(0, index - config.volumeMA), index);
      volumeAverage = previous.length === config.volumeMA
        ? previous.reduce((sum, item) => sum + item.volume, 0) / config.volumeMA
        : NaN;
      if (config.volumeMA === 0) volumeAverage = 0;
    }

    return {
      ma20,
      ma60,
      ma120,
      volumeMa20: volumeAverage,
      support: this.previousExtreme(index, config.supportLookback, "min"),
      resistance: this.previousExtreme(index, config.breakoutLookback, "max"),
      bias60: calculateBias(candle.close, ma60),
      volumeConfirm: Number.isFinite(volumeAverage) && candle.volume > volumeAverage * config.volumeMultiplier,
    };
  }

  /** 此前 lookback 根（不含当前）的极值，与 calculatePreviousExtreme 同口径。 */
  private previousExtreme(index: number, lookback: number, mode: "min" | "max"): number {
    if (!Number.isInteger(lookback)) {
      const previous = this.candles.slice(Math.max(0, index - lookback), index);
      if (previous.length === 0) return NaN;
      const values = previous.map((item) => (mode === "min" ? item.low : item.high));
      return mode === "min" ? Math.min(...values) : Math.max(...values);
    }
    const start = Math.max(0, index - lookback);
    if (start >= index) return NaN;
    let result = mode === "min" ? this.candles[start]!.low : this.candles[start]!.high;
    for (let i = start + 1; i < index; i += 1) {
      const value = mode === "min" ? this.candles[i]!.low : this.candles[i]!.high;
      result = mode === "min" ? Math.min(result, value) : Math.max(result, value);
    }
    return result;
  }

/**
 * 创建一根 K 线的规则快照：委托与插件共用的 GushiContextBuilder，
 * 字段取数与有限性检查只有一份（含 B 档 3 补齐的
 * prevMA120/ma120_6/resistance/support，坏数据整根返回 null）。
 */
public static buildGushiContext(
  candles: Candle[],
  indicators: IndicatorData[],
  index: number,
): GushiContext | null {
  return GushiContextBuilder.build(candles, indicators, index);
}

/** 将 MA 趋势过滤、成交量过滤与第一条匹配的 G 法则组合起来。 */
public static generateSignal(ctx: GushiContext, config: StrategyConfig): StrategySignal {
  // 直接调用方也受参数校验保护：负阈值等非法配置明确抛错。
  StrategyConfigValidator.validateStrategyConfig(config);
  // 买卖规则选择与插件共用 GushiRules 的优先级/短路实现。
  const buy = GushiRules.selectBuyRule(ctx, config);
  const sell = GushiRules.selectSellRule(ctx, config);

  return {
    buy,
    sell,
    ...(buy ? { buyReason: `GuShi ${buy} buy rule` } : {}),
    ...(sell ? { sellReason: `GuShi ${sell} sell rule` } : {}),
  };
}

/** MA60 必须高于 MA120，且 MA120 不能处于下降趋势。 */
public static checkTrendFilter(
  ma60: number,
  ma120: number,
  prevMA120: number,
  ma120_6: number,
): boolean {
  // 委托 GushiRules 同一实现，插件与主路径趋势过滤口径一致。
  return GushiRules.checkTrendFilter(ma60, ma120, prevMA120, ma120_6);
}

/** 使用与回测相同的流程评估一根历史 K 线。 */
public static evaluateStrategyAtIndex(
  candles: Candle[],
  indicators: IndicatorData[],
  index: number,
  config: StrategyConfig,
): StrategyEvaluation | null {
  // 回测逐根评估同样先校验配置：非法参数明确抛错，不静默出信号。
  StrategyConfigValidator.validateStrategyConfig(config);
  const context = StrategyEngine.buildGushiContext(candles, indicators, index);
  if (!context) return null;

  const signal = StrategyEngine.generateSignal(context, config);
  // prevMA120/ma120_6 已在上下文里，与再取 indicators[index-1]/[index-6] 同值。
  const trendFilter = StrategyEngine.checkTrendFilter(context.ma60, context.ma120, context.prevMA120, context.ma120_6);
  return {
    context,
    signal,
    trendFilter,
    entrySignal: trendFilter && context.volumeConfirm && signal.buy !== null,
  };
}
}

export const evaluateStrategyAtIndex = StrategyEngine.evaluateStrategyAtIndex;
