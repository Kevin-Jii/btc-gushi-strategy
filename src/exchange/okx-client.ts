/**
 * OKX 客户端：REST 签名请求、行情/账户/下单/查单与持仓同步。
 *  * 主要 class：OkxClient。幂等口径：每单带 clOrdId，响应异常先查单对账绝不盲重试；
 *  * 平仓带 reduceOnly 且按交易所实际持仓封顶；持仓模式为净仓（posSide=net）：
 *  * buy 开多/平空、sell 开空/平多，反手须先平后开（开仓前查反向净仓并拒绝一单反手）；
 *  * 账户切到 long_short 双向模式前绝不发 posSide=long/short（净仓账户会拒单）。
 */
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import type { Candle } from "../data/types.js";
import type { AccountBalance, ExchangePosition, OrderFill, SpotInstrument, SymbolRules, TradingClient, UserDataEvent } from "./trading-types.js";
import type { OkxConfig } from "./okx-config.js";
import { logger } from "../utils/logger.js";
import { describeProxy, httpsRequestText } from "../utils/proxy.js";
import { OkxWebSocketConnector } from "./okx-websocket.js";
import { ChartInterval } from "./interval.js";

type JsonRecord = Record<string, unknown>;
/** OKX REST/WebSocket 适配层，使用 OKX V5 签名接口并保持与策略层相同的交易契约。 */
export class OkxClient implements TradingClient {
private static asNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

private static intervalToBar(interval: string): string {
  return ChartInterval.toBar(interval);
}

private static intervalMilliseconds(interval: string): number {
  // 大小写敏感：1m=分钟、1M=月；旧实现 toLowerCase 会把月线算成 1 分钟。
  return ChartInterval.milliseconds(interval);
}

private static baseAsset(instId: string, quoteAsset: string): string {
  return instId.endsWith(`-${quoteAsset}`) ? instId.slice(0, -(quoteAsset.length + 1)) : instId.split("-")[0] ?? "";
}


  public interval: string;
  private readonly restBase = "https://www.okx.com";
  private readonly baseAssetName: string;

  private readonly websocket: OkxWebSocketConnector;

  public constructor(private readonly config: OkxConfig) {
    this.websocket = new OkxWebSocketConnector(config);
    this.interval = config.interval;
    this.baseAssetName = OkxClient.baseAsset(config.instId, config.quoteAsset);
  }

  public setInterval(interval: string): void {
    this.interval = interval;
    this.config.bar = OkxClient.intervalToBar(interval);
  }

  public async getSpotInstruments(quoteAsset?: string): Promise<SpotInstrument[]> {
    const response = await this.publicRequest("/api/v5/public/instruments", { instType: this.config.instrumentType });
    const rows = Array.isArray(response.data) ? response.data as JsonRecord[] : [];
    return rows.flatMap((row): SpotInstrument[] => {
      const symbol = String(row.instId ?? "");
      const state = String(row.state ?? "");
      // SWAP 的 baseCcy/quoteCcy 为空：基础币在 ctValCcy、计价/结算币在 settleCcy，
      // 再兜底从 instId 拆（BTC-USDT-SWAP -> BTC/USDT），否则 USDT 过滤会把永续列表滤空。
      const parts = symbol.split("-");
      const quote = String(row.quoteCcy || row.settleCcy || parts[1] || "").toUpperCase();
      if (!symbol || state !== "live" || (quoteAsset && quote !== quoteAsset.toUpperCase())) return [];
      return [{
        symbol,
        baseAsset: String(row.baseCcy || row.ctValCcy || parts[0] || ""),
        quoteAsset: quote,
        state,
        tickSize: OkxClient.asNumber(row.tickSz),
        quantityStep: OkxClient.asNumber(row.lotSz ?? row.minSz),
        minQuantity: OkxClient.asNumber(row.minSz),
        minNotional: OkxClient.asNumber(row.minSz),
        contractValue: this.config.instrumentType === "SWAP" ? OkxClient.asNumber(row.ctVal, 1) : 1,
      }];
    }).sort((left, right) => {
      // 默认币种 BTC 置顶，其余按名称排序，方便选择器首屏定位。
      const rank = (item: SpotInstrument): number => item.baseAsset === "BTC" ? 0 : 1;
      return rank(left) - rank(right) || left.symbol.localeCompare(right.symbol);
    });
  }

  public async getSymbolRules(symbol: string): Promise<SymbolRules> {
    const response = await this.publicRequest("/api/v5/public/instruments", { instType: this.config.instrumentType, instId: symbol });
    const row = this.firstRow(response);
    const quantityStep = OkxClient.asNumber(row.lotSz ?? row.minSz, 0);
    if (quantityStep <= 0) throw new Error(`OKX returned no valid lot size for ${symbol}`);
    return {
      symbol,
      // 同 getSpotInstruments：SWAP 基础/计价币从 ctValCcy/settleCcy 或 instId 推导，不写死币种。
      baseAsset: String(row.baseCcy || row.ctValCcy || symbol.split("-")[0] || this.baseAssetName),
      quoteAsset: String(row.quoteCcy || row.settleCcy || symbol.split("-")[1] || this.config.quoteAsset),
      quantityStep,
      minQuantity: OkxClient.asNumber(row.minSz),
      maxQuantity: OkxClient.asNumber(row.maxLmtSz ?? row.maxMktSz, Number.POSITIVE_INFINITY),
      priceTick: OkxClient.asNumber(row.tickSz),
      minNotional: 0,
      contractValue: this.config.instrumentType === "SWAP" ? OkxClient.asNumber(row.ctVal, 1) : 1,
    };
  }

  public async getPositions(symbol?: string): Promise<ExchangePosition[]> {
    if (this.config.instrumentType !== "SWAP") return [];
    const response = await this.privateRequest("GET", "/api/v5/account/positions", undefined, { instType: "SWAP", ...(symbol ? { instId: symbol } : {}) });
    const rows = Array.isArray(response.data) ? response.data as JsonRecord[] : [];
    if (rows.length === 0) return [];
    // positions 接口不返回 ctVal，必须从 instruments 规则取，否则数量会差 contractValue 倍。
    const rules = await this.getSymbolRules(symbol ?? this.config.instId);
    const contractValue = Math.max(rules.contractValue ?? 1, 1e-12);
    return rows.flatMap((row): ExchangePosition[] => {
      const rawQuantity = OkxClient.asNumber(row.pos);
      if (rawQuantity === 0) return [];
      const quantity = Math.abs(rawQuantity) * contractValue;
      const side = String(row.posSide ?? "net") === "short" || (String(row.posSide ?? "net") === "net" && rawQuantity < 0) ? "short" : "long";
      const entryPrice = OkxClient.asNumber(row.avgPx ?? row.openAvgPx);
      const markPrice = OkxClient.asNumber(row.markPx ?? row.last);
      return [{ symbol: String(row.instId ?? symbol ?? this.config.instId), side, quantity, entryPrice, markPrice, unrealizedProfit: OkxClient.asNumber(row.upl), leverage: OkxClient.asNumber(row.lever, 1), marginMode: String(row.mgnMode ?? "cross"), ...(OkxClient.asNumber(row.liqPx) > 0 ? { liquidationPrice: OkxClient.asNumber(row.liqPx) } : {}), updatedAt: OkxClient.asNumber(row.uTime, Date.now()) }];
    });
  }

  public async getBalances(): Promise<AccountBalance[]> {
    const response = await this.privateRequest("GET", "/api/v5/account/balance");
    const data = Array.isArray(response.data) ? response.data as JsonRecord[] : [];
    const details = data.flatMap((account) => Array.isArray(account.details) ? account.details as JsonRecord[] : []);
    return details.flatMap((row) => {
      const asset = String(row.ccy ?? "");
      if (!asset) return [];
      return [{ asset, free: OkxClient.asNumber(row.availBal ?? row.cashBal), locked: OkxClient.asNumber(row.frozenBal) }];
    });
  }

  public async getLatestPrice(symbol: string): Promise<number> {
    const ticker = await this.publicRequest("/api/v5/market/ticker", { instId: symbol });
    const price = OkxClient.asNumber(this.firstRow(ticker).last);
    if (price <= 0) throw new Error(`OKX returned no latest price for ${symbol}`);
    return price;
  }

  public async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (this.config.instrumentType !== "SWAP") return;
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    await this.privateRequest("POST", "/api/v5/account/set-leverage", { instId: symbol, ccy: this.config.quoteAsset, lever: String(leverage), mgnMode: "cross", posSide: "net" });
  }

  /** 开仓张数换算（开多/开空共用）：保证金×杠杆→名义→张数，含张数授权校验。 */
  private async openContracts(symbol: string, quoteOrderQty: number, leverage?: number, requestedContracts?: number): Promise<number> {
    const rules = await this.getSymbolRules(symbol);
    const price = await this.getLatestPrice(symbol);
    // quoteOrderQty 语义：永续=保证金金额，名义金额=保证金×杠杆；现货=花费金额。
    const contracts = requestedContracts === undefined
      ? Math.floor((quoteOrderQty * Math.max(leverage ?? 1, 1) / Math.max(price, 1)) / Math.max(rules.contractValue ?? 1, 1e-12))
      : Math.floor(requestedContracts / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    const impliedMargin = contracts * Math.max(rules.contractValue ?? 1, 1e-12) * price / Math.max(leverage ?? 1, 1);
    if (requestedContracts !== undefined && impliedMargin > quoteOrderQty * 1.02) throw new Error(`合约张数与保证金/杠杆不匹配：${contracts} 张约需 ${impliedMargin.toFixed(4)} ${this.config.quoteAsset} 保证金，但本次仅授权 ${quoteOrderQty.toFixed(4)}`);
    if (contracts < rules.minQuantity) throw new Error(`合约张数不足最小下单量：${contracts} < ${rules.minQuantity}`);
    if (contracts > rules.maxQuantity) throw new Error(`合约张数超过交易所上限：${contracts} > ${rules.maxQuantity}`);
    return contracts;
  }

  /** 净仓反手防护：开仓方向与现有净仓反向时拒绝（先平后开），同向已有仓也拒绝防重复加仓。 */
  private async assertNoNetPosition(symbol: string, opening: "long" | "short"): Promise<void> {
    const positions = await this.getPositions(symbol);
    const existing = positions.find((item) => item.symbol === symbol && item.quantity > 0);
    if (!existing) return;
    if (existing.side !== opening) {
      throw new Error(`当前有净${existing.side === "long" ? "多" : "空"}头持仓 ${existing.quantity}，反手须先平仓再开${opening === "long" ? "多" : "空"}，拒绝一单净额反手`);
    }
    throw new Error(`当前已有净${opening === "long" ? "多" : "空"}头持仓 ${existing.quantity}，拒绝重复开仓加仓`);
  }

  public async marketBuy(symbol: string, quoteOrderQty: number, _leverage?: number, requestedContracts?: number): Promise<OrderFill> {
    if (quoteOrderQty <= 0) throw new Error("Buy amount must be positive");
    if (this.config.instrumentType === "SPOT") return this.placeMarketOrder(symbol, "buy", quoteOrderQty, "quote_ccy");
    await this.assertNoNetPosition(symbol, "long");
    const contracts = await this.openContracts(symbol, quoteOrderQty, _leverage, requestedContracts);
    return this.placeMarketOrder(symbol, "buy", contracts, "base_ccy");
  }

  /** 市价开空：净仓模式 side=sell + posSide=net、不带 reduceOnly；有净多/净空都拒绝。 */
  public async marketOpenShort(symbol: string, quoteOrderQty: number, leverage?: number, requestedContracts?: number): Promise<OrderFill> {
    if (quoteOrderQty <= 0) throw new Error("开空保证金必须为正数");
    if (this.config.instrumentType !== "SWAP") throw new Error("开空仅支持 OKX 永续合约（SWAP），现货不能做空");
    await this.assertNoNetPosition(symbol, "short");
    const contracts = await this.openContracts(symbol, quoteOrderQty, leverage, requestedContracts);
    return this.placeMarketOrder(symbol, "sell", contracts, "base_ccy");
  }

  /** 市价平空：side=buy + reduceOnly，按实际空头持仓封顶，杜绝买超反手开多。 */
  public async marketCloseShort(symbol: string, quantity: number): Promise<OrderFill> {
    if (quantity <= 0) throw new Error("平空数量必须为正数");
    if (this.config.instrumentType !== "SWAP") throw new Error("平空仅支持 OKX 永续合约（SWAP）");
    const rules = await this.getSymbolRules(symbol);
    const contractValue = Math.max(rules.contractValue ?? 1, 1e-12);
    let contracts = Math.floor((quantity / contractValue) / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    const positions = await this.getPositions(symbol);
    const shortQuantity = positions.find((item) => item.symbol === symbol && item.side === "short")?.quantity ?? 0;
    const maxContracts = Math.floor((shortQuantity / contractValue) / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    contracts = Math.min(contracts, maxContracts);
    if (contracts < rules.minQuantity) throw new Error(`无可平空头持仓或张数不足最小下单量：${contracts} < ${rules.minQuantity}`);
    return this.placeMarketOrder(symbol, "buy", contracts, "base_ccy", true);
  }

  public async marketSell(symbol: string, quantity: number): Promise<OrderFill> {
    if (quantity <= 0) throw new Error("Sell quantity must be positive");
    if (this.config.instrumentType === "SPOT") return this.placeMarketOrder(symbol, "sell", quantity, "base_ccy");
    const rules = await this.getSymbolRules(symbol);
    const contractValue = Math.max(rules.contractValue ?? 1, 1e-12);
    let contracts = Math.floor((quantity / contractValue) / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    // 平仓数量以交易所实际多头持仓封顶，并带 reduceOnly，杜绝卖超反手开空。
    const positions = await this.getPositions(symbol);
    const longQuantity = positions.find((item) => item.symbol === symbol && item.side === "long")?.quantity ?? 0;
    const maxContracts = Math.floor((longQuantity / contractValue) / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    contracts = Math.min(contracts, maxContracts);
    if (contracts < rules.minQuantity) throw new Error(`无可平多头持仓或张数不足最小下单量：${contracts} < ${rules.minQuantity}`);
    return this.placeMarketOrder(symbol, "sell", contracts, "base_ccy", true);
  }

  public async getOrder(symbol: string, orderId: string): Promise<OrderFill> {
    const response = await this.privateRequest("GET", "/api/v5/trade/order", undefined, { instId: symbol, ordId: orderId });
    const row = this.firstRow(response);
    let quantity = OkxClient.asNumber(row.accFillSz);
    if (this.config.instrumentType === "SWAP") {
      const rules = await this.getSymbolRules(symbol);
      quantity *= Math.max(rules.contractValue ?? 1, 1e-12);
    }
    return {
      orderId: String(row.ordId ?? orderId),
      status: String(row.state ?? "unknown").toUpperCase(),
      executedQuantity: quantity,
      averagePrice: OkxClient.asNumber(row.avgPx ?? row.fillPx),
      transactTime: OkxClient.asNumber(row.uTime ?? row.cTime, Date.now()),
    };
  }

  public async loadCandles(symbol: string, interval: string, limit = 500): Promise<Candle[]> {
    // bar 必须由本次请求的 interval 推导，不能用 config.bar——切换预加载时它还是旧周期。
    const bar = ChartInterval.toBar(interval);
    const response = await this.publicRequest("/api/v5/market/candles", { instId: symbol, bar, limit: String(Math.min(limit, 300)) });
    const rows = Array.isArray(response.data) ? response.data as unknown[][] : [];
    const duration = OkxClient.intervalMilliseconds(interval);
    return rows.flatMap((row): Candle[] => {
      if (row.length < 6) return [];
      const timestamp = OkxClient.asNumber(row[0]);
      const closeTime = timestamp + duration - 1;
      if (closeTime >= Date.now()) return [];
      return [{ timestamp, closeTime, open: OkxClient.asNumber(row[1]), high: OkxClient.asNumber(row[2]), low: OkxClient.asNumber(row[3]), close: OkxClient.asNumber(row[4]), volume: OkxClient.asNumber(row[5]) }];
    }).sort((left, right) => left.timestamp - right.timestamp);
  }

  /**
   * 拉取历史已收盘 K 线（回测用）：走 OKX 公开 history-candles 接口分页，
   * 复用 publicRequest 的代理与网络重试；每页最多 100 根，用 after 向更早翻页。
   * 只返回已收盘根（confirm=1 或收盘时间已过），未收盘根绝不进回测，
   * 避免用未定型数据出信号。limit 上限 5000，防一次拉取过久。
   * startTime/endTime 为 Unix 毫秒（含），给了范围就按范围过滤并尽量拉满。
   */
  public async loadHistoryCandles(
    symbol: string,
    interval: string,
    options: { limit?: number; startTime?: number; endTime?: number } = {},
  ): Promise<Candle[]> {
    const bar = ChartInterval.toBar(interval);
    const duration = OkxClient.intervalMilliseconds(interval);
    const target = Math.min(Math.max(Math.floor(options.limit ?? 1000), 1), 5000);
    const byTimestamp = new Map<number, Candle>();
    // after 游标：返回比该时间更早的记录；从 endTime（或现在）往前翻。
    let after = options.endTime !== undefined ? options.endTime + duration : Date.now();
    for (let page = 0; page < 60 && byTimestamp.size < target; page += 1) {
      const response = await this.publicRequest("/api/v5/market/history-candles", {
        instId: symbol,
        bar,
        after: String(Math.floor(after)),
        limit: "100",
      });
      const rows = Array.isArray(response.data) ? response.data as unknown[][] : [];
      if (rows.length === 0) break;
      let oldest = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        if (row.length < 6) continue;
        const timestamp = OkxClient.asNumber(row[0]);
        if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
        oldest = Math.min(oldest, timestamp);
        const closeTime = timestamp + duration - 1;
        const confirmed = row.length > 8 ? String(row[8]) === "1" : closeTime < Date.now();
        if (!confirmed || closeTime >= Date.now()) continue;
        if (options.startTime !== undefined && timestamp < options.startTime) continue;
        if (options.endTime !== undefined && timestamp > options.endTime) continue;
        byTimestamp.set(timestamp, {
          timestamp,
          closeTime,
          isClosed: true,
          open: OkxClient.asNumber(row[1]),
          high: OkxClient.asNumber(row[2]),
          low: OkxClient.asNumber(row[3]),
          close: OkxClient.asNumber(row[4]),
          volume: OkxClient.asNumber(row[5]),
        });
      }
      if (!Number.isFinite(oldest) || oldest >= after) break;
      after = oldest;
      if (options.startTime !== undefined && oldest <= options.startTime) break;
      if (rows.length < 100) break;
    }
    const candles = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
    return candles.slice(-target);
  }

  /**
   * 订阅 K 线实时推送：未收盘 K 线（confirm=0）约每秒推送一次，收盘确认
   * confirm=1。注意 candle 频道只在 business 网关提供，订到 public 会被
   * OKX 拒绝（event=error）且永远不推送，图表只能靠 REST 历史静止不动。
   */
  public async subscribeKlines(symbol: string, interval: string, onCandle: (candle: Candle) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>> {
    const channel = `candle${ChartInterval.toBar(interval)}`;
    return this.websocket.connectWithReconnect("business", async (socket) => {
      socket.send(JSON.stringify({ op: "subscribe", args: [{ channel, instId: symbol }] }));
    }, (raw) => {
      const message = this.websocket.parse(raw);
      // 订阅被拒必须可见：旧实现静默吞掉 error 事件，K 线不跳动无从排查。
      if (message?.event === "error") {
        logger.warn(`OKX K线订阅失败 channel=${channel} instId=${symbol} code=${String(message.code ?? "")} msg=${String(message.msg ?? "")}`);
        return;
      }
      if (message?.event === "subscribe") {
        logger.info(`OKX K线订阅成功 channel=${channel} instId=${symbol}`);
        return;
      }
      if (message?.arg && (message.arg as JsonRecord).channel === channel && Array.isArray(message.data)) {
        const row = (message.data as unknown[][])[0];
        if (!row) return;
        const timestamp = OkxClient.asNumber(row[0]);
        const isClosed = String(row[8] ?? "0") === "1";
        void onCandle({ timestamp, isClosed, closeTime: timestamp + OkxClient.intervalMilliseconds(interval) - 1, open: OkxClient.asNumber(row[1]), high: OkxClient.asNumber(row[2]), low: OkxClient.asNumber(row[3]), close: OkxClient.asNumber(row[4]), volume: OkxClient.asNumber(row[5]) });
      }
    }, onConnectionChange);
  }

  public async subscribeUserData(onEvent: (event: UserDataEvent) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>> {
    return this.websocket.connectWithReconnect("private", async (socket) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const sign = createHmac("sha256", this.config.apiSecret).update(`${timestamp}GET/users/self/verify`).digest("base64");
      socket.send(JSON.stringify({ op: "login", args: [{ apiKey: this.config.apiKey, passphrase: this.config.passphrase, timestamp, sign }] }));
      await this.websocket.waitForMessage(socket, (message) => message.event === "login" && message.code === "0");
      socket.send(JSON.stringify({ op: "subscribe", args: [{ channel: "orders", instType: this.config.instrumentType }, { channel: "account" }] }));
    }, (raw) => {
      const message = this.websocket.parse(raw);
      const arg = message?.arg as JsonRecord | undefined;
      const row = (Array.isArray(message?.data) ? message.data[0] : undefined) as JsonRecord | undefined;
      if (!row || !arg || arg.channel !== "orders") return;
      const event: UserDataEvent = {
        ...(typeof row.instId === "string" ? { symbol: row.instId } : {}),
        ...(typeof row.state === "string" ? { orderStatus: row.state.toUpperCase() } : {}),
        ...(typeof row.ordId === "string" ? { orderId: row.ordId } : {}),
        ...(typeof row.side === "string" ? { side: row.side } : {}),
        executedQty: OkxClient.asNumber(row.accFillSz ?? row.fillSz),
        price: OkxClient.asNumber(row.avgPx ?? row.fillPx),
      };
      void onEvent(event);
    }, onConnectionChange);
  }

  private orderSequence = 0;

  private async placeMarketOrder(symbol: string, side: "buy" | "sell", size: number, targetCurrency: "quote_ccy" | "base_ccy", reduceOnly = false): Promise<OrderFill> {
    this.orderSequence += 1;
    const clOrdId = `btc${Date.now().toString(36)}${this.orderSequence.toString(36)}${side === "buy" ? "b" : "s"}`.slice(0, 32);
    let orderId = "";
    try {
      const response = await this.privateRequest("POST", "/api/v5/trade/order", {
        instId: symbol, tdMode: this.config.instrumentType === "SWAP" ? "cross" : "cash", side, ordType: "market", sz: String(size), clOrdId, ...(this.config.instrumentType === "SPOT" ? { tgtCcy: targetCurrency } : { posSide: "net", ...(reduceOnly ? { reduceOnly: true } : {}) }),
      });
      const row = this.firstRow(response);
      orderId = String(row.ordId ?? "");
      if (!orderId || String(row.sCode ?? "0") !== "0") throw new Error(`OKX order rejected: ${String(row.sMsg ?? "unknown error")}`);
    } catch (error) {
      // 结果未知（超时/断网）时先按 clOrdId 查单对账，确认订单不存在才抛错，绝不盲目重试下单。
      const existing = await this.findOrderByClOrdId(symbol, clOrdId).catch(() => null);
      if (!existing) throw error;
      logger.warn(`下单响应异常但订单已存在（clOrdId=${clOrdId}），按查单结果处理`);
      orderId = existing.orderId;
      if (existing.executedQuantity > 0 && (existing.status === "FILLED" || existing.status === "CANCELED")) return existing;
    }
    let fill = await this.getOrder(symbol, orderId);
    for (let attempt = 0; attempt < 20 && fill.status !== "FILLED" && fill.status !== "CANCELED"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      fill = await this.getOrder(symbol, orderId);
    }
    return fill;
  }

  private async findOrderByClOrdId(symbol: string, clOrdId: string): Promise<OrderFill | null> {
    try {
      const response = await this.privateRequest("GET", "/api/v5/trade/order", undefined, { instId: symbol, clOrdId });
      const row = this.firstRow(response);
      if (!row.ordId) return null;
      return this.getOrder(symbol, String(row.ordId));
    } catch {
      return null;
    }
  }

  /**
   * 公开接口请求（交易规则/行情/K线，均为幂等 GET）：网络/TLS 类错误自动退避重试，
   * 覆盖启动瞬间代理未就绪、切节点、隧道被重置等抖动；4xx 业务错误（如 401 Key 问题）
   * 重试无意义，直接抛。私有接口（尤其下单 POST）不走这里，防重复下单。
   */
  private async publicRequest(endpoint: string, params: Record<string, string>): Promise<JsonRecord> {
    const query = new URLSearchParams(params).toString();
    const target = `${endpoint}?${query}`;
    const delaysMs = [1_000, 2_000, 4_000, 8_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
      try {
        return await this.request(target, "GET");
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        // 只有 request() 标记的网络类错误才重试；HTTP/API 业务错误立即失败。
        if (!message.startsWith("OKX 网络请求失败") || attempt === delaysMs.length) throw error;
        const delay = delaysMs[attempt] ?? 8_000;
        logger.warn(`OKX 公开接口第 ${attempt + 1} 次失败，${delay}ms 后重试（共 ${delaysMs.length + 1} 次）：${message}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  private async privateRequest(method: "GET" | "POST", endpoint: string, body?: JsonRecord, params?: Record<string, string>): Promise<JsonRecord> {
    const query = params ? `?${new URLSearchParams(params).toString()}` : "";
    const timestamp = new Date().toISOString();
    const bodyText = body ? JSON.stringify(body) : "";
    const sign = createHmac("sha256", this.config.apiSecret).update(`${timestamp}${method}${endpoint}${query}${bodyText}`).digest("base64");
    return this.request(`${endpoint}${query}`, method, bodyText, { "OK-ACCESS-KEY": this.config.apiKey, "OK-ACCESS-SIGN": sign, "OK-ACCESS-TIMESTAMP": timestamp, "OK-ACCESS-PASSPHRASE": this.config.passphrase });
  }

  private async request(endpoint: string, method: "GET" | "POST", body = "", authHeaders: Record<string, string> = {}): Promise<JsonRecord> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...authHeaders };
    let response;
    try {
      response = await httpsRequestText(`${this.restBase}${endpoint}`, method, headers, method === "POST" ? body : "", 10_000);
    } catch (error) {
      // 报错带链路信息：走没走代理、代理 host:port（脱敏）、目标 URL，一眼分清代理问题还是代码问题。
      throw new Error(`OKX 网络请求失败：${this.restBase}${endpoint}；链路=${describeProxy()}；原因=${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`OKX HTTP ${response.status}: ${response.text}`);
    const data = JSON.parse(response.text) as JsonRecord;
    if (String(data.code ?? "0") !== "0") throw new Error(`OKX API ${String(data.code)}: ${String(data.msg ?? "unknown error")}`);
    const rows = Array.isArray(data.data) ? data.data as JsonRecord[] : [];
    const failed = rows.find((row) => String(row.sCode ?? "0") !== "0");
    if (failed) throw new Error(`OKX operation ${String(failed.sCode)}: ${String(failed.sMsg ?? data.msg ?? "unknown error")}`);
    return data;
  }

  private firstRow(response: JsonRecord): JsonRecord {
    const row = Array.isArray(response.data) ? response.data[0] : undefined;
    return typeof row === "object" && row !== null ? row as JsonRecord : {};
  }
}
