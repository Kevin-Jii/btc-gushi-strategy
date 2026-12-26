/**
 * 交易客户端类型定义
 * 统一交易所适配层的接口
 */

/** 账户余额 */
export interface AccountBalance {
  asset: string;
  free: number;
  locked: number;
}

/** 交易所当前未平仓位，数量统一为标的等价值数量。 */
export interface ExchangePosition {
  symbol: string;
  side: "long" | "short";
  quantity: number;
  entryPrice: number;
  markPrice: number;
  unrealizedProfit: number;
  leverage: number;
  marginMode: string;
  liquidationPrice?: number;
  updatedAt: number;
}

/** 订单成交结果 */
export interface OrderFill {
  orderId: string;
  status: string;
  executedQuantity: number;
  averagePrice: number;
  transactTime: number;
}

/** OKX 可交易现货交易对 */
export interface SpotInstrument {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  state: string;
  tickSize: number;
  quantityStep: number;
  minQuantity: number;
  minNotional: number;
  contractValue?: number;
}

/** 交易对规则 */
export interface SymbolRules {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  quantityStep: number;
  minQuantity: number;
  maxQuantity: number;
  priceTick: number;
  minNotional: number;
  contractValue?: number;
}

/** 用户数据事件 */
export interface UserDataEvent {
  symbol?: string;
  orderStatus?: string;
  side?: string;
  orderId?: string;
  executedQty: number;
  price: number;
}

/** 交易客户端接口 */
export interface TradingClient {
  /** 当前 K 线间隔 */
  interval?: string;

  /** 切换 K 线间隔 */
  setInterval?(interval: string): void;

  /** 获取交易对规则 */
  getSymbolRules(symbol: string): Promise<SymbolRules>;

  /** 获取可交易的现货交易对 */
  getSpotInstruments(quoteAsset?: string): Promise<SpotInstrument[]>;

  /** 获取账户余额 */
  getBalances(): Promise<AccountBalance[]>;

  /** 获取交易所当前持仓；现货客户端返回空数组。 */
  getPositions(symbol?: string): Promise<ExchangePosition[]>;

  /** 设置永续合约杠杆；现货客户端可以不实现。 */
  setLeverage?(symbol: string, leverage: number): Promise<void>;

  /** 市价买入；永续合约时 quoteOrderQty 表示保证金金额（名义=保证金×杠杆），现货时表示花费金额。 */
  marketBuy(symbol: string, quoteOrderQty: number, leverage?: number, contracts?: number): Promise<OrderFill>;

  /** 市价卖出平多（使用基础货币数量，reduceOnly 封顶，绝不卖超反手）。 */
  marketSell(symbol: string, quantity: number): Promise<OrderFill>;

  /**
   * 市价开空（永续）：quoteOrderQty=保证金，名义=保证金×杠杆。
   * 净仓模式 posSide=net + side=sell（不带 reduceOnly）；已有净多头时必须拒绝，
   * 反手须先平多再开空，绝不一单净额反手。现货客户端不实现。
   */
  marketOpenShort?(symbol: string, quoteOrderQty: number, leverage?: number, contracts?: number): Promise<OrderFill>;

  /** 市价平空（基础货币数量）：side=buy + reduceOnly，按实际空头持仓封顶防买超反手开多。 */
  marketCloseShort?(symbol: string, quantity: number): Promise<OrderFill>;

  /** 获取订单详情 */
  getOrder(symbol: string, orderId: string): Promise<OrderFill>;

  /** 获取交易对最新成交价，用于 Dashboard 实时行情展示。 */
  getLatestPrice(symbol: string): Promise<number>;

  /** 加载历史 K 线 */
  loadCandles(symbol: string, interval: string, limit?: number): Promise<import("../data/types.js").Candle[]>;

  /** 分页拉取历史已收盘 K 线（回测用）；不支持的客户端可不实现。 */
  loadHistoryCandles?(symbol: string, interval: string, options?: { limit?: number; startTime?: number; endTime?: number }): Promise<import("../data/types.js").Candle[]>;

  /** 订阅 K 线数据流 */
  subscribeKlines(symbol: string, interval: string, callback: (candle: import("../data/types.js").Candle) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>>;

  /** 订阅用户数据流 */
  subscribeUserData(callback: (event: UserDataEvent) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>>;
}
