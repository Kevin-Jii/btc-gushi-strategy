/**
 * 持久化类型：订单、AI 审核、监控快照与绩效的存储结构及仓储接口。供 PostgresRepository 实现、仪表盘消费。
 */
import type { AiReviewInput, AiTradeOutcomeReview, AiValidation } from "../ai/ai-types.js";

export interface PersistedOrder {
  exchangeOrderId: string;
  strategyId: string;
  strategyName: string;
  strategyVersion: string;
  platform: string;
  mode: string;
  symbol: string;
  interval: string;
  side: "BUY" | "SELL";
  /** 仓位方向（开多/平多=long，开空/平空=short）；旧订单缺失，reason 亦编码方向。 */
  positionSide?: "long" | "short";
  quantity: number;
  price: number;
  reason: string;
  executedAt: number;
  entryOrderId?: string;
  realizedProfit?: number;
  realizedProfitPercent?: number;
}

export interface PersistedAiReview {
  strategyId: string;
  strategyName: string;
  strategyVersion: string;
  interval: string;
  input: AiReviewInput;
  result: AiValidation;
}

export interface StrategyMonitorSnapshot {
  strategyId: string;
  symbol: string;
  interval: string;
  timestamp: number;
  equity: number;
  unrealizedProfit: number;
  positionQuantity: number;
  entryPrice: number;
  markPrice: number;
  terminationCondition: string;
  signal: string;
}

export interface StrategyPerformance {
  strategyId: string;
  realizedProfit: number;
  realizedProfitPercent: number;
  completedTrades: number;
}

export interface PersistedTradeOutcomeReview {
  id: number;
  strategyId: string;
  symbol: string;
  interval: string;
  entryOrderId: string;
  exitOrderId: string;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  realizedProfit: number;
  realizedProfitPercent: number;
  review: AiTradeOutcomeReview;
}

export interface PersistedAiReviewRecord extends PersistedAiReview {
  id: number;
  platform: string;
  mode: string;
  symbol: string;
  generatedAt: number;
}

export interface OrderQuery {
  limit?: number;
  strategyId?: string;
  symbol?: string;
  side?: "BUY" | "SELL";
}

/** AI 历史类型：审核/聊天提问/数学分析/交易复盘，统一进历史抽屉。 */
export type AiHistoryKind = "review" | "chat" | "math" | "outcome";

/** AI 历史一条记录：提问/上下文摘要 + AI 返回全文（payload）+ 结论徽标字段。 */
export interface AiHistoryRecord {
  id: string;
  kind: AiHistoryKind;
  createdAt: number;
  symbol: string;
  interval: string;
  title: string;
  /** 用户提问或触发上下文摘要（聊天为原问题，审核/分析为触发说明）。 */
  prompt: string;
  summary: string;
  conclusion: string;
  confidence: number | null;
  model: string;
  /** AI 返回全文结构（审核结论/聊天回答/五段分析/复盘），展开时原样展示。 */
  payload: unknown;
}

/** AI 历史列表查询：分页 + 可选类型过滤。 */
export interface AiHistoryQuery { limit?: number; offset?: number; kind?: AiHistoryKind; }

export interface AiReviewQuery {
  limit?: number;
  strategyId?: string;
  symbol?: string;
}

export interface TradingPersistence {
  initialize(): Promise<void>;
  saveOrder(order: PersistedOrder): Promise<void>;
  saveAiReview(review: PersistedAiReview): Promise<void>;
  saveMonitorSnapshot(snapshot: StrategyMonitorSnapshot): Promise<void>;
  saveTradeOutcomeReview(review: PersistedTradeOutcomeReview): Promise<void>;
  loadTradeOutcomeReviews(limit?: number, strategyId?: string): Promise<PersistedTradeOutcomeReview[]>;
  loadRecentOrders(limit?: number): Promise<PersistedOrder[]>;
  loadOrders(query?: OrderQuery): Promise<PersistedOrder[]>;
  loadAiReviews(query?: AiReviewQuery): Promise<PersistedAiReviewRecord[]>;
  loadStrategyPerformance(strategyId?: string): Promise<StrategyPerformance[]>;
  close(): Promise<void>;
}
