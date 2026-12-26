/**
 * AI 审核类型：决策模式、审核输入/结果与交易结果复盘结构。供 LangChainAdvisor、LiveTrader 与持久化共用；AI 只审核不下单。
 */
import type { Candle, Position } from "../data/types.js";
import type { StrategyEvaluation } from "../strategies/strategy.js";

export type AiDecisionMode = "advisory" | "veto";
export type AiRecommendation = "BUY" | "SELL" | "HOLD";
export type AiRuleStatus = "PASS" | "FAIL" | "UNCERTAIN";

export interface AiValidation {
  generatedAt: number;
  recommendation: AiRecommendation;
  confidence: number;
  ruleStatus: AiRuleStatus;
  summary: string;
  evidence: string[];
  risks: string[];
  invalidation: string;
  /** AI 对手动下单意图的仓位建议；策略审核不提供时为空。 */
  positionSizingApproved: boolean;
  recommendedMargin?: number;
  recommendedContracts?: number;
  recommendedLeverage?: number;
  allowEntry: boolean;
  source: "langchain" | "error";
  model: string;
}

export interface AiTradeIntent {
  side: "BUY" | "SELL";
  leverage: number;
  marginAmount: number;
  availableBalance: number;
  latestPrice: number;
  notionalValue: number;
  contracts?: number;
}

export interface AiTradeOutcomeReview {
  reviewedAt: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  summary: string;
  whatWorked: string[];
  whatFailed: string[];
  lessons: string[];
  nextChecks: string[];
  confidence: number;
  source: "langchain" | "error";
}

/** AI 数学分析结果：只分析建议不下单，结构化五段 + 置信度。 */
export interface AiMathAnalysis {
  generatedAt: number;
  /** 触发方式：手动一键 / 定时自动（开关默认关）。 */
  trigger: "manual" | "scheduled";
  symbol: string;
  interval: string;
  /** 一句话结论。 */
  summary: string;
  /** 当前状态：引用模型读数说明波动/趋势/均值回归位置。 */
  currentState: string;
  /** 风险：VaR/CVaR/EVT/回撤与开关状态下的真实风险暴露。 */
  risk: string;
  /** 仓位建议：结合 GARCH 缩放/Kelly 上限/VaR 限额，只建议不下单。 */
  positionAdvice: string;
  /** 信号一致性：策略信号与卡尔曼/OU/趋势是否互相印证或矛盾。 */
  signalConsistency: string;
  /** 注意事项：无数据项、开关未开、样本不足等。 */
  cautions: string[];
  confidence: number;
  source: "langchain" | "error";
  model: string;
}

export interface AiReviewInput {
  symbol: string;
  platform: string;
  mode: string;
  candle: Candle;
  recentCandles: Candle[];
  evaluation: StrategyEvaluation;
  position: Position | null;
  tradeIntent?: AiTradeIntent;
  /** 数学模型实时上下文（AiMathContextBuilder 组装）：只作风险/仓位一致性审核，不创造信号。 */
  mathContext?: unknown;
  recentOrders?: Array<{
    exchangeOrderId: string;
    side: "BUY" | "SELL";
    quantity: number;
    price: number;
    reason: string;
    timestamp: number;
  }>;
}
