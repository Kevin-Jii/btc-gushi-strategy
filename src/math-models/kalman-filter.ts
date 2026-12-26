/**
 * 卡尔曼信号平滑（数学模型预处理层）：可选的趋势估计平滑，默认关闭。
 *
 * 定位与红线：
 * - 数学模型不绑定某个策略：本滤波器是信号输入的预处理，葛氏/MACD+KDJ/OU
 *   任意策略都可启用，开关为策略实例级（StrategyInstance.kalmanSmoothing），
 *   由评估器按策略类型隔离状态统一接入。
 * - 只平滑信号输入，不改策略规则、不改成交价：
 *   执行/回测成交仍用真实开盘价，止损仍用真实高低价。
 * - 关闭时与现状逐位一致；开启前先用历史回测对比（假突破/收益/回撤），
 *   不达线保持关闭，方案 docs/数学方法融入方案.md 第 5.3 节。
 *
 * 模型：对数价的局部线性趋势（level + slope 双状态）：
 *   level_t = level_{t−1} + slope_{t−1} + w_level
 *   slope_t = slope_{t−1} + w_slope
 *   ln P_t  = level_t + v
 * 噪声比事前定版（观测噪声方差归一为 1）：level 过程噪声 1e-3、
 * slope 过程噪声 1e-5。噪声大时自动少信新数据（少假突破），
 * 趋势明确时 slope 状态快速跟随（比均线滞后小）。
 * 只用已收盘 K 线递推，无未来数据；切换开关时调用方必须重置并
 * 重放历史，避免同一引擎状态混入平滑/未平滑两种输入。
 */
import type { Candle } from "../data/types.js";

/** 卡尔曼滤波参数（噪声方差，观测噪声归一为 1 的相对口径）。 */
export interface KalmanConfig {
  /** level 状态过程噪声方差：越大越贴新价、越小越平滑。 */
  levelNoise: number;
  /** slope 状态过程噪声方差：越大趋势转向跟得越快。 */
  slopeNoise: number;
  /** 观测噪声方差：越大越不信单根收盘价。 */
  observationNoise: number;
}

/** 默认噪声参数：事前定版，未按 ETH 数据调参（防过拟合，DSR 守门）。 */
export const defaultKalmanConfig: KalmanConfig = {
  levelNoise: 1e-3,
  slopeNoise: 1e-5,
  observationNoise: 1,
};

/**
 * 局部线性趋势卡尔曼滤波器：逐根喂收盘价，输出平滑后的趋势价。
 * 有状态递推（level/slope/协方差），reset 后从下一根重新初始化。
 */
export class KalmanTrendFilter {
  private level: number | null = null;
  private slope = 0;
  /** 最近一次平滑趋势价；未喂数据为 null（数据模型 tab 展示用，只读）。 */
  private lastFilteredClose: number | null = null;
  /** 状态协方差矩阵 [[p00,p01],[p10,p11]]，初始大值表示先验很不确定。 */
  private covariance: [[number, number], [number, number]] = [[1, 0], [0, 1]];

  public constructor(private readonly config: KalmanConfig = defaultKalmanConfig) {}

  /** 重置状态：切换标的/周期/开关时调用，下一根收盘价重新初始化 level。 */
  public reset(): void {
    this.level = null;
    this.slope = 0;
    this.lastFilteredClose = null;
    this.covariance = [[1, 0], [0, 1]];
  }

  /**
   * 喂一根已收盘价，返回平滑趋势价（exp(level)）。
   * 第一根直接以收盘价初始化（无平滑），之后逐根预测+更新。
   */
  public update(close: number): number {
    if (!(close > 0) || !Number.isFinite(close)) return close;
    const observed = Math.log(close);
    if (this.level === null) {
      this.level = observed;
      this.slope = 0;
      this.lastFilteredClose = close;
      return close;
    }
    // 预测步：level 按上一根 slope 外推，协方差加过程噪声。
    const predictedLevel = this.level + this.slope;
    const [[p00, p01], [p10, p11]] = this.covariance;
    const predicted: [[number, number], [number, number]] = [
      [p00 + p01 + p10 + p11 + this.config.levelNoise, p01 + p11],
      [p10 + p11, p11 + this.config.slopeNoise],
    ];
    // 更新步：卡尔曼增益按预测不确定度 vs 观测噪声分配信任。
    const innovation = observed - predictedLevel;
    const innovationVariance = predicted[0][0] + this.config.observationNoise;
    const gainLevel = predicted[0][0] / innovationVariance;
    const gainSlope = predicted[1][0] / innovationVariance;
    this.level = predictedLevel + gainLevel * innovation;
    this.slope = this.slope + gainSlope * innovation;
    this.covariance = [
      [(1 - gainLevel) * predicted[0][0], (1 - gainLevel) * predicted[0][1]],
      [predicted[1][0] - gainSlope * predicted[0][0], predicted[1][1] - gainSlope * predicted[0][1]],
    ];
    this.lastFilteredClose = Math.exp(this.level);
    return this.lastFilteredClose;
  }

  /** 最近一次平滑趋势价（展示只读）；未喂数据为 null。 */
  public get filteredClose(): number | null { return this.lastFilteredClose; }

  /** 趋势斜率（对数价/根）：正=上行趋势，负=下行；展示只读，不参与信号判定。 */
  public get trendSlopePerBar(): number { return this.slope; }

  /**
   * 把一根真实 K 线转成信号输入 K 线：OHLC 按平滑价/真实收盘价等比缩放，
   * 保留 K 线形态与成交量；只供策略评估，绝不能拿去成交或算止损。
   */
  public smoothCandle(candle: Candle): Candle {
    const smoothedClose = this.update(candle.close);
    if (!(candle.close > 0) || !Number.isFinite(smoothedClose)) return candle;
    const ratio = smoothedClose / candle.close;
    return {
      ...candle,
      open: candle.open * ratio,
      high: candle.high * ratio,
      low: candle.low * ratio,
      close: smoothedClose,
    };
  }
}
