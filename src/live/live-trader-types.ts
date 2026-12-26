/**
 * 实盘交易类型：动作记录、状态快照与 LiveTrader 构造选项。
 * 供 LiveTrader、DashboardRuntime 与 AI 审核共用，避免循环依赖。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import type { Candle, Position } from "../data/types.js";
import type { StrategyEvaluation } from "../strategies/strategy.js";
import type { AiReviewInput, AiValidation } from "../ai/ai-types.js";
import type { LangChainAdvisor } from "../ai/langchain-advisor.js";

/** 策略标识：葛氏 / MACD+KDJ / OU 均值回归。 */
export type LiveStrategyId = "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal";

export interface LiveTraderAction {
  strategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal";
  exchangeOrderId: string;
  side: "BUY" | "SELL";
  /** 仓位方向：开多/平多=long，开空/平空=short（订单方向 side 与仓位方向分开记）。 */
  positionSide?: "long" | "short";
  quantity: number;
  price: number;
  reason: string;
  timestamp: number;
  entryOrderId?: string;
  realizedProfit?: number;
  realizedProfitPercent?: number;
}

export interface LiveTraderStatus {
  position: Position | null;
  latestCandle: Candle | null;
  latestEvaluation: StrategyEvaluation | null;
  candleCount: number;
  lastAction: LiveTraderAction | null;
  lastCandleTimestamp: number;
  marketConnected: boolean;
  userDataConnected: boolean;
  recentCandles: Candle[];
  aiValidation: AiValidation | null;
  aiHistory: AiValidation[];
  enabledStrategyIds: Array<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal">;
  positionStrategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal" | null;
  strategyEvaluations: Partial<Record<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", StrategyEvaluation>>;
}

export interface LiveTraderOptions {
  config: StrategyConfig;
  symbol: string;
  quoteAsset: string;
  positionFraction: number;
  /** 可选的 LangChain 审核器；未配置时不影响确定性策略。 */
  aiAdvisor?: LangChainAdvisor;
  platform?: string;
  mode?: string;
  adoptExistingPosition?: boolean;
  /** 自动合约交易使用的杠杆，默认 3 倍。 */
  autoLeverage?: number;
  onUpdate?: (status: LiveTraderStatus) => void | Promise<void>;
  onOrder?: (action: LiveTraderAction) => void | Promise<void>;
  getRecentOrders?: () => AiReviewInput["recentOrders"];
  onAiReview?: (input: AiReviewInput, result: AiValidation) => void | Promise<void>;
  /** 当日盈亏（已实现+未实现，USDT）：每日最大亏损停机守卫用，由仪表盘按订单与持仓计算。 */
  getDailyPnlUsdt?: () => number;
  /** 设置开关拦截下单时回调：仪表盘据此写活动日志，前端可见不静默。 */
  onTradeBlocked?: (detail: string) => void;
  /** 数学风控降仓/样本不足提示回调：仪表盘写活动日志（不拦截下单）。 */
  onRiskNotice?: (detail: string) => void;
  /**
   * 某策略已平仓交易保证金收益率（升序，净盈亏/保证金）：Kelly 上限样本。
   * 由仪表盘按历史订单计算；未提供时 Kelly 样本为 0（不约束并明示）。
   */
  getStrategyTradeReturns?: (strategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal") => number[];
  /** AI 审核用数学模型上下文（仪表盘组装，只读）；未提供时审核按无数学数据处理。 */
  getAiMathContext?: () => unknown;
}

