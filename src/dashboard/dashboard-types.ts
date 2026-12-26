/**
 * 仪表盘状态类型：策略摘要、订单、活动与整体状态快照结构。供 DashboardRuntime 组装、前端消费。
 */
import type { AccountBalance, ExchangePosition, SpotInstrument } from "../exchange/trading-types.js";
import type { Candle, Position } from "../data/types.js";
import type { LiveTraderAction } from "../live/live-trader.js";
import type { AiDecisionMode, AiTradeOutcomeReview, AiValidation } from "../ai/ai-types.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import type { GlobalTradingSettings } from "../control/global-trading-settings.js";

export type { StrategyInstance } from "../strategies/strategy-instance.js";
export type { GlobalTradingSettings, StrategyDirectionMode } from "../control/global-trading-settings.js";

/**
 * 策略实例的页面视图：配置 + 运行状态 + 当前信号 + 近期绩效。
 * running 只在实例已启用且标的+周期与当前图表一致时为 true；
 * 绩效按策略类型汇总（订单按类型归因），新实例与同类型共享同一绩效口径。
 */
export interface StrategyInstanceView extends StrategyInstance {
  running: boolean;
  /** 未运行原因（未启用/标的周期不一致），运行中为 null，页面直接展示不猜。 */
  notRunningReason: string | null;
  buySignal: string | null;
  sellSignal: string | null;
  profit: number;
  profitPercent: number;
  orderCount: number;
}

export interface StrategyDashboardSummary {
  id: string;
  name: string;
  version: string;
  category: string;
  status: "running" | "paused" | "stopped" | "unavailable";
  profit: number;
  profitPercent: number;
  orderCount: number;
  buySignal: string | null;
  sellSignal: string | null;
  executionSupported: boolean;
}

export interface StrategyExecution {
  strategyId: string;
  strategyName: string;
  symbol: string;
  interval: string;
  status: "running" | "paused" | "stopped" | "unavailable";
  executionSupported: boolean;
  startedAt: number | null;
  lastSignal: string | null;
  position: Position | null;
  realizedProfit: number;
  unrealizedProfit: number;
  completedTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  lastActionAt: number | null;
}

export interface DashboardOrder {
  id: number;
  exchangeOrderId: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  reason: string;
  timestamp: number;
  realizedProfit?: number;
  realizedProfitPercent?: number;
}

export interface DashboardActivity {
  id: number;
  at: number;
  type: "order" | "balance" | "system" | "ai";
  title: string;
  detail: string;
  side?: "BUY" | "SELL";
}

export interface DashboardState {
  updatedAt: number;
  mode: "live";
  platform: "okx";
  symbol: string;
  interval: string;
  instruments: SpotInstrument[];
  connection: {
    market: boolean;
    userData: boolean;
    lastAccountUpdate: number;
    error: string | null;
    /** 交易服务启动状态：starting=首次/正在重试初始化，retrying=已失败并等待后台自动重试。 */
    startupStatus: "starting" | "ready" | "retrying" | "stopped";
    /** 已连续失败的初始化次数；成功恢复后清零。 */
    startupAttempt: number;
    /** 下一次后台重试的 Unix 毫秒时间；非等待重试状态为 null。 */
    nextRetryAt: number | null;
    /** 本轮等待时长（毫秒），前端据此展示“多久后再试”。 */
    retryDelayMs: number | null;
  };
  market: {
    latestPrice: number;
    latestCandle: Candle | null;
    recentCandles: Candle[];
    candleCount: number;
    lastCandleTimestamp: number;
  };
  strategy: {
    buy: string | null;
    sell: string | null;
    trendFilter: boolean | null;
    entrySignal: boolean | null;
    support: number | null;
    resistance: number | null;
  };
  account: {
    balances: AccountBalance[];
    quoteAsset: string;
    quoteFree: number;
    quoteLocked: number;
    baseAsset: string;
    baseFree: number;
    baseLocked: number;
    estimatedEquity: number;
  };
  position: Position | null;
  exchangePositions: ExchangePosition[];
  lastAction: LiveTraderAction | null;
  ai: {
    enabled: boolean;
    decisionMode: AiDecisionMode;
    model: string;
    latest: AiValidation | null;
    history: AiValidation[];
    outcomeReviews: Array<{ strategyId: string; symbol: string; realizedProfit: number; realizedProfitPercent: number; review: AiTradeOutcomeReview }>;
  };
  activity: DashboardActivity[];
  strategies: StrategyDashboardSummary[];
  /** 策略页实例列表（新增/编辑/启停的对象），与 strategies 类型摘要并存。 */
  strategyInstances: StrategyInstanceView[];
  orders: DashboardOrder[];
  automation: {
    enabled: boolean;
    strategyIds: string[];
  };
  /** 全局策略控制设置（设置页开关），与执行引擎守卫同一份数据。 */
  settings: GlobalTradingSettings;
  /** 设置相关运行态：当日盈亏与每日亏损停机是否已触发，设置页直接展示。 */
  settingsRuntime: {
    dailyRealizedPnl: number;
    dailyUnrealizedPnl: number;
    dailyPnl: number;
    dailyLossLimitReached: boolean;
    /** 数学风控当前读数（设置页展示）：GARCH 预测波动/缩放、VaR/CVaR、两策略 Kelly。 */
    mathRisk: {
      /** 当前标的周期（GARCH/VaR 的计算粒度）。 */
      interval: string;
      garchForecastVolPct: number | null;
      /** 按当前目标波动算的缩放因子（≤1，只降不升）。 */
      garchScale: number;
      /** 标的单根 99% VaR / CVaR（%），样本不足为 null。 */
      var99Pct: number | null;
      cvar99Pct: number | null;
      /** EVT 尾部风险（只展示不拦截）：GPD 外推 99.9% 量级，样本不足为 null。 */
      evt: {
        samples: number;
        exceedances: number;
        thresholdPct: number;
        shapeXi: number;
        var99Pct: number;
        var999Pct: number;
        cvar999Pct: number;
        maxObservedLossPct: number;
      } | null;
      /** 卡尔曼滤波展示读数：近 300 根已收盘 K 线重放同一滤波器（只展示，不改信号状态）。 */
      kalman: {
        /** 参与重放的已收盘 K 线根数。 */
        bars: number;
        /** 平滑趋势价（exp(level)）；样本不足为 null。 */
        filteredClose: number | null;
        /** 最新已收盘价。 */
        latestClose: number | null;
        /** 现价相对平滑价偏离 %（正=现价在趋势上方）。 */
        deviationPct: number | null;
        /** 趋势斜率（%/根，正=上行）；样本不足为 null。 */
        slopePctPerBar: number | null;
      };
      /** OU 均值回归展示读数：按 OU 实例参数评估当前标的（只展示，不下单）。 */
      ou: {
        /** 评估所用 OU 实例名；无 OU 实例时用默认参数并明示。 */
        instanceName: string;
        lookbackBars: number;
        entryZ: number;
        exitZ: number;
        maxHalfLifeBars: number;
        /** 当前 z / 上一根 z；数据不足窗口为 null。 */
        zScore: number | null;
        prevZScore: number | null;
        /** 估计半衰期（根）；AR 系数不在 (0,1) 或数据不足为 null。 */
        halfLifeBars: number | null;
        meanReverting: boolean | null;
        buy: boolean | null;
        sell: boolean | null;
        reason: string;
      };
      kelly: Array<{
        strategyId: string;
        samples: number;
        winRatePct: number;
        payoffRatio: number | null;
        /** 半 Kelly 上限（保证金比例 %）；样本不足为 null。 */
        halfKellyCapPct: number | null;
        note: string;
      }>;
    };
  };
  executions: StrategyExecution[];
}
