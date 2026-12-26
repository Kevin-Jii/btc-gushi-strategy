/**
 * ChartTradeMarkers —— K 线买卖点标记的纯逻辑服务。
 * 职责：把真实成交订单、当前策略信号、回测交易点统一成图表标记点，
 * 并负责时间对齐与开多/平多/开空/平空文案分类；不画图、不请求网络。
 * 口径：成交点只来自后端真实订单记录；信号点只是形态提示、不等于下单；
 * 回测点来自用户在回测弹窗主动「标记到 K 线图」的模拟交易，三者样式区分。
 */
import type { DashboardOrder, DashboardState } from "../../../src/dashboard/dashboard-types.js";

/** 标记来源：live=真实成交，signal=策略形态信号，backtest=回测模拟交易。 */
export type TradeMarkerSource = "live" | "signal" | "backtest";

export interface TradeMarkerPoint {
  /** 对齐后的 K 线起始时间（毫秒），标记落在这根蜡烛上。 */
  candleTimestamp: number;
  /** 原始事件时间（毫秒），图例/排查用。 */
  timestamp: number;
  side: "BUY" | "SELL";
  /** 开多/平多/开空/平空/信号买/信号卖/回测开多等文案。 */
  label: string;
  price: number;
  source: TradeMarkerSource;
}

/** 回测交易点本地存储键：回测弹窗写入、K 线图读取，刷新后仍在。 */
export const BACKTEST_MARKERS_STORAGE_KEY = "chart-backtest-markers";
/** 回测标记变更事件名：同页写入后通知图表立即重绘，不等下一次推送。 */
export const BACKTEST_MARKERS_EVENT = "btc-backtest-markers-changed";

export interface BacktestMarkerPayload {
  symbol: string;
  interval: string;
  createdAt: number;
  points: Array<{ timestamp: number; side: "BUY" | "SELL"; label: string; price: number }>;
}

type CandleLike = { timestamp: number };

export class ChartTradeMarkers {
  /**
   * 订单文案分类：positionSide 缺失时按 reason 推断（与订单表同口径），
   * realizedProfit 存在视为平仓；reason 明确写开/平时以 reason 为准。
   */
  public static classifyOrder(order: DashboardOrder): { label: string; positionSide: "long" | "short" } {
    const positionSide = order.positionSide
      ?? (/开空|平空|SHORT/i.test(order.reason) ? "short" : "long");
    const closing = /平多|平空|平仓|止损|止盈/.test(order.reason) || order.realizedProfit !== undefined;
    const label = positionSide === "short"
      ? (closing ? "平空" : "开空")
      : (closing ? "平多" : "开多");
    return { label, positionSide };
  }

  /**
   * 事件时间对齐到 K 线：取不晚于事件的那根；事件落在当前未收盘 K 线
   * 区间内（晚于最后一根起始、早于下一根起始）时对齐最后一根——旧逻辑
   * 用 last+1ms 做上限，当前 K 线内成交几乎全被过滤，是看不到买卖点的主因。
   * 早于首根或晚于当前 K 线结束的事件不画（不在当前图表范围内）。
   */
  public static alignToCandle(timestamp: number, candles: CandleLike[]): number | null {
    if (!Number.isFinite(timestamp) || candles.length === 0) return null;
    const first = candles[0]!.timestamp;
    const last = candles[candles.length - 1]!.timestamp;
    if (timestamp < first) return null;
    if (timestamp > last) {
      const interval = ChartTradeMarkers.estimateInterval(candles);
      return interval > 0 && timestamp < last + interval ? last : null;
    }
    // 二分查找不晚于事件的最后一根，避免订单多时逐根线性扫描。
    let lo = 0;
    let hi = candles.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (candles[mid]!.timestamp <= timestamp) lo = mid;
      else hi = mid - 1;
    }
    return candles[lo]!.timestamp;
  }

  /** 用相邻 K 线时间差中位数估算周期时长，容忍个别缺口。 */
  private static estimateInterval(candles: CandleLike[]): number {
    if (candles.length < 2) return 0;
    const gaps: number[] = [];
    for (let i = Math.max(1, candles.length - 20); i < candles.length; i += 1) {
      const gap = candles[i]!.timestamp - candles[i - 1]!.timestamp;
      if (gap > 0) gaps.push(gap);
    }
    if (gaps.length === 0) return 0;
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)]!;
  }

  /** 真实成交标记点：只保留当前币种、落在图表 K 线范围内的订单。 */
  public static livePoints(
    orders: DashboardOrder[],
    candles: CandleLike[],
    symbol: string,
  ): TradeMarkerPoint[] {
    const points: TradeMarkerPoint[] = [];
    for (const order of orders) {
      if (order.symbol && order.symbol !== symbol) continue;
      if (!Number.isFinite(order.price) || order.price <= 0) continue;
      const candleTimestamp = ChartTradeMarkers.alignToCandle(order.timestamp, candles);
      if (candleTimestamp === null) continue;
      points.push({
        candleTimestamp,
        timestamp: order.timestamp,
        side: order.side,
        label: ChartTradeMarkers.classifyOrder(order).label,
        price: order.price,
        source: "live",
      });
    }
    return points.sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * 当前策略信号点：状态里只有最新信号（无历史序列），落在最后一根 K 线，
   * 用圆点样式与成交箭头区分；无信号不画，不编造历史信号。
   */
  public static signalPoints(state: DashboardState, candles: CandleLike[]): TradeMarkerPoint[] {
    if (candles.length === 0) return [];
    const last = candles[candles.length - 1]!.timestamp;
    const price = state.market.latestPrice;
    if (!Number.isFinite(price) || price <= 0) return [];
    const points: TradeMarkerPoint[] = [];
    const buy = state.strategy.buy ?? state.strategyInstances.find((i) => i.running)?.buySignal ?? null;
    const sell = state.strategy.sell ?? state.strategyInstances.find((i) => i.running)?.sellSignal ?? null;
    if (buy) points.push({ candleTimestamp: last, timestamp: last, side: "BUY", label: "信号买", price, source: "signal" });
    if (sell) points.push({ candleTimestamp: last, timestamp: last, side: "SELL", label: "信号卖", price, source: "signal" });
    return points;
  }

  /** 保存回测交易点并通知图表重绘；存储失败（隐私模式等）静默降级。 */
  public static saveBacktest(payload: BacktestMarkerPayload): void {
    try {
      localStorage.setItem(BACKTEST_MARKERS_STORAGE_KEY, JSON.stringify(payload));
      window.dispatchEvent(new Event(BACKTEST_MARKERS_EVENT));
    } catch {
      // 本地存储不可用时回测标记不持久化，不影响回测本身。
    }
  }

  public static clearBacktest(): void {
    try {
      localStorage.removeItem(BACKTEST_MARKERS_STORAGE_KEY);
      window.dispatchEvent(new Event(BACKTEST_MARKERS_EVENT));
    } catch {
      // 同上，静默降级。
    }
  }

  /** 读取并校验回测标记：结构不合法整体丢弃，不让坏数据崩图表。 */
  public static loadBacktest(): BacktestMarkerPayload | null {
    try {
      const raw = localStorage.getItem(BACKTEST_MARKERS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<BacktestMarkerPayload>;
      if (typeof parsed.symbol !== "string" || typeof parsed.interval !== "string" || !Array.isArray(parsed.points)) {
        return null;
      }
      const points = parsed.points.filter((p) =>
        p && Number.isFinite(p.timestamp) && Number.isFinite(p.price) && p.price > 0
        && (p.side === "BUY" || p.side === "SELL") && typeof p.label === "string");
      return { symbol: parsed.symbol, interval: parsed.interval, createdAt: parsed.createdAt ?? 0, points };
    } catch {
      return null;
    }
  }

  /** 回测标记点：币种+周期都一致才画，切换后自动过滤，避免错位误导。 */
  public static backtestPoints(
    payload: BacktestMarkerPayload | null,
    candles: CandleLike[],
    symbol: string,
    interval: string,
  ): TradeMarkerPoint[] {
    if (!payload || payload.symbol !== symbol || payload.interval !== interval) return [];
    const points: TradeMarkerPoint[] = [];
    for (const point of payload.points) {
      const candleTimestamp = ChartTradeMarkers.alignToCandle(point.timestamp, candles);
      if (candleTimestamp === null) continue;
      points.push({ ...point, candleTimestamp, source: "backtest" });
    }
    return points.sort((a, b) => a.timestamp - b.timestamp);
  }
}
