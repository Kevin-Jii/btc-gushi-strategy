/**
 * 协整配对回测（数学远期批）：双标的价差研究回测，只模拟绝不下真单。
 *
 * 口径：
 * - 逐根滚动估计协整（窗口只含当前根及之前，无未来数据），信号收盘确认、
 *   下一根起按两腿对数收益加权计盈亏（权重开仓时锁定，持仓中不调仓）；
 * - 配对名义价值 = 权益 × positionFraction（默认 50%），两腿权重归一
 *   |wA|+|wB|=1；开/平仓各按两腿名义价值收单边手续费+滑点；
 * - 不计资金费率与借券成本（永续双腿实际有资金费率，研究口径明示）；
 * - 策略默认停用、未接实盘（见 strategies/cointegration/），本引擎仅供
 *   ETH/BTC 等双标的研究对比，数据不足时用合成协整序列验证机制。
 */
import {
  CointegrationPairStrategy,
  defaultCointegrationPairConfig,
  type CointegrationPairConfig,
  type PairPositionSide,
} from "../strategies/cointegration/cointegration-pair-strategy.js";

/** 配对回测参数：资金与成本；策略参数取协整配置。 */
export interface CointegrationPairBacktestOptions {
  initialCapital?: number;
  /** 配对名义价值占权益比例，默认 0.5。 */
  positionFraction?: number;
  /** 单边手续费率（按每腿名义价值），默认 0.05%。 */
  feeRate?: number;
  /** 单边滑点率，默认 0.05%。 */
  slippageRate?: number;
  config?: CointegrationPairConfig;
}

/** 一笔已平仓配对交易。 */
export interface CointegrationPairTrade {
  side: PairPositionSide;
  entryIndex: number;
  exitIndex: number;
  entryZ: number;
  exitZ: number;
  beta: number;
  netPnl: number;
  returnPct: number;
  exitReason: string;
}

/** 配对回测结果：汇总 + 交易明细 + 权益曲线。 */
export interface CointegrationPairBacktestResult {
  bars: number;
  initialCapital: number;
  finalEquity: number;
  returnPct: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winningTrades: number;
  winRatePct: number;
  trades: CointegrationPairTrade[];
  equity: number[];
  methodology: string[];
}

/** 协整配对回测引擎：纯计算静态入口。 */
export class CointegrationPairBacktest {
  /**
   * 运行配对回测。closesA/closesB 为等长已收盘价（升序）；
   * 长度不足窗口+10 根直接抛中文错误。
   */
  public static run(
    closesA: number[],
    closesB: number[],
    options: CointegrationPairBacktestOptions = {},
  ): CointegrationPairBacktestResult {
    const config = options.config ?? defaultCointegrationPairConfig;
    const initialCapital = options.initialCapital ?? 10_000;
    const positionFraction = options.positionFraction ?? 0.5;
    const costRate = (options.feeRate ?? 0.0005) + (options.slippageRate ?? 0.0005);
    const n = Math.min(closesA.length, closesB.length);
    if (n < config.lookbackBars + 10) {
      throw new Error(`协整配对回测数据只有 ${n} 根，至少需要 ${config.lookbackBars + 10} 根双标的对齐 K 线`);
    }
    if (!(initialCapital > 0) || !(positionFraction > 0 && positionFraction <= 1)) {
      throw new Error("初始资金必须大于 0，仓位比例必须在 0 到 1 之间");
    }
    let equity = initialCapital;
    let peak = equity;
    let maxDrawdown = 0;
    const equityCurve: number[] = [equity];
    const trades: CointegrationPairTrade[] = [];
    let position: {
      side: PairPositionSide; weightA: number; weightB: number;
      notional: number; entryIndex: number; entryZ: number; beta: number; pnl: number;
    } | null = null;
    let pending: { action: string; weightA: number; weightB: number; z: number; beta: number; reason: string } | null = null;

    for (let index = config.lookbackBars; index < n; index += 1) {
      // 1) 上一根收盘信号在本根生效：开仓扣双腿成本，平仓结算。
      if (pending) {
        if (pending.action === "close" && position) {
          const exitCost = position.notional * costRate;
          // 权益已逐根计入持仓盈亏与入场成本，平仓只再扣出场成本防双计。
          const netPnl = position.pnl - exitCost;
          equity -= exitCost;
          trades.push({
            side: position.side, entryIndex: position.entryIndex, exitIndex: index,
            entryZ: position.entryZ, exitZ: pending.z, beta: position.beta,
            netPnl, returnPct: position.notional > 0 ? (netPnl / position.notional) * 100 : 0,
            exitReason: pending.reason,
          });
          position = null;
        } else if (!position && (pending.action === "open-long-spread" || pending.action === "open-short-spread")) {
          const notional = equity * positionFraction;
          const entryCost = notional * costRate;
          equity -= entryCost;
          position = {
            side: pending.action === "open-long-spread" ? "long-spread" : "short-spread",
            weightA: pending.weightA, weightB: pending.weightB,
            notional, entryIndex: index, entryZ: pending.z, beta: pending.beta, pnl: -entryCost,
          };
        }
        pending = null;
      }
      // 2) 持仓盈亏：本根两腿对数收益按锁定权重加权（近似名义收益）。
      if (position && index > position.entryIndex) {
        const returnA = Math.log((closesA[index] ?? 1) / (closesA[index - 1] ?? 1));
        const returnB = Math.log((closesB[index] ?? 1) / (closesB[index - 1] ?? 1));
        const pnlDelta = position.notional * (position.weightA * returnA + position.weightB * returnB);
        position.pnl += pnlDelta;
        equity += pnlDelta;
      }
      if (equity > peak) peak = equity;
      const drawdown = peak > 0 ? equity / peak - 1 : 0;
      if (drawdown < maxDrawdown) maxDrawdown = drawdown;
      equityCurve.push(equity);
      // 3) 收盘评估信号，排队下一根生效（与单标的回测同口径）。
      const signal = CointegrationPairStrategy.evaluate(
        closesA.slice(0, index + 1), closesB.slice(0, index + 1),
        position?.side ?? null, config,
      );
      if (signal.action === "open-long-spread" || signal.action === "open-short-spread" || signal.action === "close") {
        pending = {
          action: signal.action, weightA: signal.weightA, weightB: signal.weightB,
          z: signal.snapshot?.zScore ?? 0, beta: signal.snapshot?.beta ?? 0, reason: signal.reason,
        };
      }
    }
    const winningTrades = trades.filter((trade) => trade.netPnl > 0).length;
    return {
      bars: n,
      initialCapital,
      finalEquity: equity,
      returnPct: (equity / initialCapital - 1) * 100,
      maxDrawdownPct: maxDrawdown * 100,
      totalTrades: trades.length,
      winningTrades,
      winRatePct: trades.length > 0 ? (winningTrades / trades.length) * 100 : 0,
      trades,
      equity: equityCurve,
      methodology: [
        "协整配对研究回测：滚动窗口估计对冲比与价差 z，信号收盘确认、下一根生效，无未来数据",
        "两腿权重开仓锁定、持仓不调仓；开/平仓按双腿名义价值收手续费+滑点",
        "不计资金费率与借券成本；策略默认停用、未接实盘，只作研究对比",
      ],
    };
  }
}
