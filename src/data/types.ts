/**
 * 核心数据类型：K线、指标、信号、持仓、交易与净值曲线。策略/回测/实盘共用的基础契约。
 */
export interface Candle {
  timestamp: number;

  /** Binance REST K 线提供的收盘时间；CSV 数据没有该字段。 */
  closeTime?: number;

  /** WebSocket K 线是否已收盘；实时未收盘 K 线用于价格跳动展示。 */
  isClosed?: boolean;

  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface IndicatorData {
  ma20: number;
  ma60: number;
  ma120: number;

  volumeMa20: number;

  support: number;
  resistance: number;

  bias60: number;

  /** 成交量均值不包含当前 K 线，用于避免未来数据泄漏。 */
  volumeConfirm: boolean;
}

export type GushiBuySignal = "G1" | "G2" | "G3" | "G4" | null;

export type GushiSellSignal = "G5" | "G6" | "G7" | "G8" | null;

export interface StrategySignal {
  buy: GushiBuySignal;
  sell: GushiSellSignal;
  /** 做空入场信号（如 EMA_FRACTAL_SHORT）；无做空规则的策略恒为 null/缺失，绝不编造。 */
  shortEntry?: string | null;
  shortEntryReason?: string;
  buyReason?: string;
  sellReason?: string;
}

export interface Position {
  /** 持仓方向：long=多头，short=空头（净仓模式下同一标的至多一个方向）。 */
  side: "long" | "short";
  entryPrice: number;
  quantity: number;
  entryTimestamp: number;
  entryBarIndex: number;
  /** 有利极值：多头为最高价、空头为最低价（移动止损镜像用，字段名沿用兼容存量）。 */
  peakPrice: number;
}

export type ExitReason =
  | Exclude<GushiSellSignal, null>
  | "fixed-stop"
  | "trailing-stop"
  | "end-of-data";

export interface Trade {
  entryTimestamp: number;
  exitTimestamp: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  fees: number;
  netPnl: number;
  returnPct: number;
  entryReason: GushiBuySignal;
  exitReason: ExitReason;
}

export interface EquityPoint {
  timestamp: number;
  equity: number;
}
