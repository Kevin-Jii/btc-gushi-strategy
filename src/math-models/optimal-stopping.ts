/**
 * 最优停止可选出场（数学远期批）：开关默认关，只在回测里对比，不进实盘。
 *
 * 思想（Snell 包络的简化版）：持有 = 继续暴露在漂移 μ 与波动 σ 下，
 * 立即出场 = 锁定当前浮盈。每个收盘比较「继续持有的期望增量」与
 * 「等待的期权价值」：当浮盈已越过由波动决定的止盈边界、且近期漂移
 * 不足以补偿继续持有的波动风险时，停止（出场）优于继续等待。
 * 参数事前定版、未按 ETH 数据调参；漂移/波动只用当前根之前的收盘价估计，
 * 无未来数据。硬止损/移动止损仍由执行层优先处理，本模型只提前止盈离场，
 * 绝不延迟止损、绝不反手。
 */
import { Stats } from "./stats.js";

/** 最优停止参数（回测弹窗开关控制 enabled，默认关）。 */
export interface OptimalStoppingConfig {
  /** 开关：默认 false，关时回测结果与加本功能前完全一致。 */
  enabled: boolean;
  /** 漂移/波动估计回看根数。 */
  lookbackBars: number;
  /** 继续持有评估期限（根）：期望增量按此期限折算。 */
  horizonBars: number;
  /** 最少持有根数：刚入场不触发，避免噪声出场。 */
  minHoldingBars: number;
  /** 止盈边界系数：边界 = 系数 × σ × √期限（对数收益口径）。 */
  boundarySigmaMultiple: number;
}

/** 默认参数：默认关；期限 20 根、回看 60 根、边界 1.5σ√H。 */
export const defaultOptimalStoppingConfig: OptimalStoppingConfig = {
  enabled: false,
  lookbackBars: 60,
  horizonBars: 20,
  minHoldingBars: 3,
  boundarySigmaMultiple: 1.5,
};

/** 一次最优停止评估：是否出场 + 判定依据（写进回测信号原因）。 */
export interface OptimalStoppingSnapshot {
  shouldExit: boolean;
  /** 当前浮盈（%，价格口径未扣费）。 */
  unrealizedPct: number;
  /** 止盈边界（%）：浮盈越过它才进入停止候选。 */
  boundaryPct: number;
  /** 继续持有期限内的期望增量（%，漂移折算）。 */
  continuationPct: number;
  /** 近期每根漂移（对数收益均值）。 */
  driftPerBar: number;
  /** 近期每根波动（对数收益标准差）。 */
  volPerBar: number;
  reason: string;
}

/**
 * 最优停止评估器：纯函数式静态入口，无状态；
 * 输入只含当前根及之前的收盘价，回测逐根调用口径一致。
 */
export class OptimalStoppingExit {
  /**
   * 评估当前持仓是否应按最优停止提前出场。
   * @param closes 截至当前根的收盘价（升序，含当前根）。
   * @param entryPrice 入场价；@param holdingBars 已持有根数。
   */
  public static evaluate(
    closes: number[],
    entryPrice: number,
    holdingBars: number,
    config: OptimalStoppingConfig = defaultOptimalStoppingConfig,
  ): OptimalStoppingSnapshot | null {
    const current = closes.at(-1) ?? 0;
    if (!(current > 0) || !(entryPrice > 0)) return null;
    const window = closes.slice(-(config.lookbackBars + 1));
    const returns = Stats.logReturns(window);
    if (returns.length < 20) return null;
    // 漂移看最近 20 根（动量是否衰竭是近端问题），波动看全窗口更稳。
    const drift = Stats.mean(returns.slice(-20));
    const vol = Stats.stdev(returns);
    if (!(vol > 0)) return null;
    const unrealizedLog = Math.log(current / entryPrice);
    const horizon = Math.max(1, config.horizonBars);
    // 止盈边界随波动放大：高波动行情给趋势更多空间，低波动更早锁定。
    const boundaryLog = Math.max(0.03, config.boundarySigmaMultiple * vol * Math.sqrt(horizon));
    // 继续持有期望增量：漂移收益扣风险罚项（½σ²H 的对数口径近似）。
    const continuationLog = drift * horizon - 0.5 * vol * vol * horizon;
    // 等待期权价值尺度：σ√H；漂移补偿不足其 1/4 时等待不划算。
    const optionScale = vol * Math.sqrt(horizon);
    const beyondBoundary = unrealizedLog >= boundaryLog;
    const driftWeak = continuationLog < 0.25 * optionScale;
    // 动量衰竭出场：已有浮盈且近期漂移转负，不等回吐到移动止损。
    const momentumExhausted = unrealizedLog > 0.02 && drift < 0;
    const shouldExit = config.enabled
      && holdingBars >= config.minHoldingBars
      && ((beyondBoundary && driftWeak) || momentumExhausted);
    const reason = shouldExit
      ? (momentumExhausted && !beyondBoundary
        ? `最优停止出场：浮盈 ${(Math.exp(unrealizedLog) - 1) * 100 >= 0 ? "+" : ""}${((Math.exp(unrealizedLog) - 1) * 100).toFixed(1)}% 且近期漂移转负（${(drift * 100).toFixed(3)}%/根），继续持有期望增量 ${(Math.exp(continuationLog) - 1) * 100 >= 0 ? "+" : ""}${((Math.exp(continuationLog) - 1) * 100).toFixed(1)}%，锁定离场`
        : `最优停止出场：浮盈 +${((Math.exp(unrealizedLog) - 1) * 100).toFixed(1)}% 越过止盈边界 +${((Math.exp(boundaryLog) - 1) * 100).toFixed(1)}%（1.5σ√H），继续持有期望增量不足以补偿波动，锁定离场`)
      : `最优停止未触发：浮盈 ${((Math.exp(unrealizedLog) - 1) * 100).toFixed(1)}%，边界 +${((Math.exp(boundaryLog) - 1) * 100).toFixed(1)}%，继续持有期望增量 ${((Math.exp(continuationLog) - 1) * 100).toFixed(1)}%`;
    return {
      shouldExit,
      unrealizedPct: (Math.exp(unrealizedLog) - 1) * 100,
      boundaryPct: (Math.exp(boundaryLog) - 1) * 100,
      continuationPct: (Math.exp(continuationLog) - 1) * 100,
      driftPerBar: drift,
      volPerBar: vol,
      reason,
    };
  }
}
