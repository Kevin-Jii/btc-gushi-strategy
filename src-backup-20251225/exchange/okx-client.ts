import { createHmac } from "node:crypto";
import WebSocket from "ws";
import type { Candle } from "../data/types.js";
import type { AccountBalance, ExchangePosition, OrderFill, SpotInstrument, SymbolRules, TradingClient, UserDataEvent } from "./trading-types.js";
import type { OkxConfig } from "./okx-config.js";
import { logger } from "../utils/logger.js";
import { createProxyAgent, httpsRequestText, proxyUrlFromEnv } from "../utils/proxy.js";

type JsonRecord = Record<string, unknown>;
const asNumber = (value: unknown, fallback = 0): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

function intervalToBar(interval: string): string {
  const known: Record<string, string> = { "5m": "5m", "15m": "15m", "1h": "1H", "1d": "1D", "1w": "1W", "1M": "1M", "1y": "1Y" };
  return known[interval] ?? interval;
}

function intervalMilliseconds(interval: string): number {
  const match = interval.toLowerCase().match(/^(\d+)(m|h|d|w)$/);
  if (!match) return 24 * 60 * 60 * 1000;
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 604_800_000;
  return amount * multiplier;
}

function baseAsset(instId: string, quoteAsset: string): string {
  return instId.endsWith(`-${quoteAsset}`) ? instId.slice(0, -(quoteAsset.length + 1)) : instId.split("-")[0] ?? "BTC";
}

/** OKX REST/WebSocket 适配层，使用 OKX V5 签名接口并保持与策略层相同的交易契约。 */
export class OkxClient implements TradingClient {
  public interval: string;
  private readonly restBase = "https://www.okx.com";
  private readonly baseAssetName: string;

  public constructor(private readonly config: OkxConfig) {
    this.interval = config.interval;
    this.baseAssetName = baseAsset(config.instId, config.quoteAsset);
  }

  public setInterval(interval: string): void {
    this.interval = interval;
    this.config.bar = intervalToBar(interval);
  }

  public async getSpotInstruments(quoteAsset?: string): Promise<SpotInstrument[]> {
    const response = await this.publicRequest("/api/v5/public/instruments", { instType: this.config.instrumentType });
    const rows = Array.isArray(response.data) ? response.data as JsonRecord[] : [];
    return rows.flatMap((row): SpotInstrument[] => {
      const symbol = String(row.instId ?? "");
      const state = String(row.state ?? "");
      const quote = String(row.quoteCcy ?? "").toUpperCase();
      if (!symbol || state !== "live" || (quoteAsset && quote !== quoteAsset.toUpperCase())) return [];
      return [{
        symbol,
        baseAsset: String(row.baseCcy ?? symbol.split("-")[0] ?? ""),
        quoteAsset: quote,
        state,
        tickSize: asNumber(row.tickSz),
        quantityStep: asNumber(row.lotSz ?? row.minSz),
        minQuantity: asNumber(row.minSz),
        minNotional: asNumber(row.minSz),
        contractValue: this.config.instrumentType === "SWAP" ? asNumber(row.ctVal, 1) : 1,
      }];
    }).sort((left, right) => left.symbol.localeCompare(right.symbol));
  }

  public async getSymbolRules(symbol: string): Promise<SymbolRules> {
    const response = await this.publicRequest("/api/v5/public/instruments", { instType: this.config.instrumentType, instId: symbol });
    const row = this.firstRow(response);
    const quantityStep = asNumber(row.lotSz ?? row.minSz, 0);
    if (quantityStep <= 0) throw new Error(`OKX returned no valid lot size for ${symbol}`);
    return {
      symbol,
      baseAsset: String(row.baseCcy ?? this.baseAssetName),
      quoteAsset: String(row.quoteCcy ?? this.config.quoteAsset),
      quantityStep,
      minQuantity: asNumber(row.minSz),
      maxQuantity: asNumber(row.maxLmtSz ?? row.maxMktSz, Number.POSITIVE_INFINITY),
      priceTick: asNumber(row.tickSz),
      minNotional: 0,
      contractValue: this.config.instrumentType === "SWAP" ? asNumber(row.ctVal, 1) : 1,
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
      const rawQuantity = asNumber(row.pos);
      if (rawQuantity === 0) return [];
      const quantity = Math.abs(rawQuantity) * contractValue;
      const side = String(row.posSide ?? "net") === "short" || (String(row.posSide ?? "net") === "net" && rawQuantity < 0) ? "short" : "long";
      const entryPrice = asNumber(row.avgPx ?? row.openAvgPx);
      const markPrice = asNumber(row.markPx ?? row.last);
      return [{ symbol: String(row.instId ?? symbol ?? this.config.instId), side, quantity, entryPrice, markPrice, unrealizedProfit: asNumber(row.upl), leverage: asNumber(row.lever, 1), marginMode: String(row.mgnMode ?? "cross"), ...(asNumber(row.liqPx) > 0 ? { liquidationPrice: asNumber(row.liqPx) } : {}), updatedAt: asNumber(row.uTime, Date.now()) }];
    });
  }

  public async getBalances(): Promise<AccountBalance[]> {
    const response = await this.privateRequest("GET", "/api/v5/account/balance");
    const data = Array.isArray(response.data) ? response.data as JsonRecord[] : [];
    const details = data.flatMap((account) => Array.isArray(account.details) ? account.details as JsonRecord[] : []);
    return details.flatMap((row) => {
      const asset = String(row.ccy ?? "");
      if (!asset) return [];
      return [{ asset, free: asNumber(row.availBal ?? row.cashBal), locked: asNumber(row.frozenBal) }];
    });
  }

  public async getLatestPrice(symbol: string): Promise<number> {
    const ticker = await this.publicRequest("/api/v5/market/ticker", { instId: symbol });
    const price = asNumber(this.firstRow(ticker).last);
    if (price <= 0) throw new Error(`OKX returned no latest price for ${symbol}`);
    return price;
  }

  public async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (this.config.instrumentType !== "SWAP") return;
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    await this.privateRequest("POST", "/api/v5/account/set-leverage", { instId: symbol, ccy: this.config.quoteAsset, lever: String(leverage), mgnMode: "cross", posSide: "net" });
  }

  public async marketBuy(symbol: string, quoteOrderQty: number, _leverage?: number, requestedContracts?: number): Promise<OrderFill> {
    if (quoteOrderQty <= 0) throw new Error("Buy amount must be positive");
    if (this.config.instrumentType === "SPOT") return this.placeMarketOrder(symbol, "buy", quoteOrderQty, "quote_ccy");
    const rules = await this.getSymbolRules(symbol);
    const price = await this.getLatestPrice(symbol);
    // quoteOrderQty 语义：永续=保证金金额，名义金额=保证金×杠杆；现货=花费金额。
    const contracts = requestedContracts === undefined
      ? Math.floor((quoteOrderQty * Math.max(_leverage ?? 1, 1) / Math.max(price, 1)) / Math.max(rules.contractValue ?? 1, 1e-12))
      : Math.floor(requestedContracts / Math.max(rules.quantityStep, 1e-12)) * rules.quantityStep;
    const impliedMargin = contracts * Math.max(rules.contractValue ?? 1, 1e-12) * price / Math.max(_leverage ?? 1, 1);
    if (requestedContracts !== undefined && impliedMargin > quoteOrderQty * 1.02) throw new Error(`合约张数与保证金/杠杆不匹配：${contracts} 张约需 ${impliedMargin.toFixed(4)} ${this.config.quoteAsset} 保证金，但本次仅授权 ${quoteOrderQty.toFixed(4)}`);
    if (contracts < rules.minQuantity) throw new Error(`合约张数不足最小下单量：${contracts} < ${rules.minQuantity}`);
    if (contracts > rules.maxQuantity) throw new Error(`合约张数超过交易所上限：${contracts} > ${rules.maxQuantity}`);
    return this.placeMarketOrder(symbol, "buy", contracts, "base_ccy");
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
    let quantity = asNumber(row.accFillSz);
    if (this.config.instrumentType === "SWAP") {
      const rules = await this.getSymbolRules(symbol);
      quantity *= Math.max(rules.contractValue ?? 1, 1e-12);
    }
    return {
      orderId: String(row.ordId ?? orderId),
      status: String(row.state ?? "unknown").toUpperCase(),
      executedQuantity: quantity,
      averagePrice: asNumber(row.avgPx ?? row.fillPx),
      transactTime: asNumber(row.uTime ?? row.cTime, Date.now()),
    };
  }

  public async loadCandles(symbol: string, interval: string, limit = 500): Promise<Candle[]> {
    const bar = this.config.bar || interval;
    const response = await this.publicRequest("/api/v5/market/candles", { instId: symbol, bar, limit: String(Math.min(limit, 300)) });
    const rows = Array.isArray(response.data) ? response.data as unknown[][] : [];
    const duration = intervalMilliseconds(interval);
    return rows.flatMap((row): Candle[] => {
      if (row.length < 6) return [];
      const timestamp = asNumber(row[0]);
      const closeTime = timestamp + duration - 1;
      if (closeTime >= Date.now()) return [];
      return [{ timestamp, closeTime, open: asNumber(row[1]), high: asNumber(row[2]), low: asNumber(row[3]), close: asNumber(row[4]), volume: asNumber(row[5]) }];
    }).sort((left, right) => left.timestamp - right.timestamp);
  }

  public async subscribeKlines(symbol: string, interval: string, onCandle: (candle: Candle) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>> {
    const channel = `candle${this.config.bar || interval}`;
    return this.connectWithReconnect("public", async (socket) => {
      socket.send(JSON.stringify({ op: "subscribe", args: [{ channel, instId: symbol }] }));
    }, (raw) => {
      const message = this.parse(raw);
      if (message?.arg && (message.arg as JsonRecord).channel === channel && Array.isArray(message.data)) {
        const row = (message.data as unknown[][])[0];
        if (!row) return;
        const timestamp = asNumber(row[0]);
        const isClosed = String(row[8] ?? "0") === "1";
        void onCandle({ timestamp, isClosed, closeTime: timestamp + intervalMilliseconds(interval) - 1, open: asNumber(row[1]), high: asNumber(row[2]), low: asNumber(row[3]), close: asNumber(row[4]), volume: asNumber(row[5]) });
      }
    }, onConnectionChange);
  }

  public async subscribeUserData(onEvent: (event: UserDataEvent) => void | Promise<void>, onConnectionChange?: (connected: boolean) => void): Promise<() => Promise<void>> {
    return this.connectWithReconnect("private", async (socket) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const sign = createHmac("sha256", this.config.apiSecret).update(`${timestamp}GET/users/self/verify`).digest("base64");
      socket.send(JSON.stringify({ op: "login", args: [{ apiKey: this.config.apiKey, passphrase: this.config.passphrase, timestamp, sign }] }));
      await this.waitForMessage(socket, (message) => message.event === "login" && message.code === "0");
      socket.send(JSON.stringify({ op: "subscribe", args: [{ channel: "orders", instType: this.config.instrumentType }, { channel: "account" }] }));
    }, (raw) => {
      const message = this.parse(raw);
      const arg = message?.arg as JsonRecord | undefined;
      const row = (Array.isArray(message?.data) ? message.data[0] : undefined) as JsonRecord | undefined;
      if (!row || !arg || arg.channel !== "orders") return;
      const event: UserDataEvent = {
        ...(typeof row.instId === "string" ? { symbol: row.instId } : {}),
        ...(typeof row.state === "string" ? { orderStatus: row.state.toUpperCase() } : {}),
        ...(typeof row.ordId === "string" ? { orderId: row.ordId } : {}),
        ...(typeof row.side === "string" ? { side: row.side } : {}),
        executedQty: asNumber(row.accFillSz ?? row.fillSz),
        price: asNumber(row.avgPx ?? row.fillPx),
      };
      void onEvent(event);
    }, onConnectionChange);
  }

  /** 建立带心跳与指数退避重连的 WS；首次连接失败抛错，之后断线自动重连并回调状态。 */
  private async connectWithReconnect(
    kind: "public" | "private",
    setup: (socket: WebSocket) => Promise<void>,
    onMessage: (raw: WebSocket.RawData) => void,
    onConnectionChange?: (connected: boolean) => void,
  ): Promise<() => Promise<void>> {
    let stopped = false;
    let socket: WebSocket | null = null;
    let wake: (() => void) | null = null;

    const runOnce = async (onReady: () => void): Promise<void> => {
      const current = this.openSocket(kind);
      socket = current;
      let lastSeenAt = Date.now();
      current.on("message", (raw: WebSocket.RawData) => {
        lastSeenAt = Date.now();
        if (raw.toString() === "pong") return;
        onMessage(raw);
      });
      const closed = new Promise<void>((resolve) => current.once("close", () => resolve()));
      try {
        await this.waitForOpen(current);
        await setup(current);
      } catch (error) {
        current.terminate();
        throw error;
      }
      onConnectionChange?.(true);
      onReady();
      const heartbeat = setInterval(() => {
        if (current.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastSeenAt > 35_000) {
          logger.warn(`OKX ${kind} WebSocket 心跳超时，主动断开重连`);
          current.terminate();
          return;
        }
        current.send("ping");
      }, 20_000);
      await closed;
      clearInterval(heartbeat);
      onConnectionChange?.(false);
    };

    // 首次连接就绪后即返回；断线后在后台指数退避重连，直到 stop。
    await new Promise<void>((resolveReady, rejectReady) => {
      let firstSettled = false;
      void (async () => {
        let attempt = 0;
        while (!stopped) {
          try {
            await runOnce(() => {
              attempt = 0;
              if (!firstSettled) { firstSettled = true; resolveReady(); }
            });
          } catch (error) {
            if (!firstSettled) { firstSettled = true; rejectReady(error); return; }
            logger.warn(`OKX ${kind} WebSocket 重连失败：${error instanceof Error ? error.message : String(error)}`);
          }
          if (stopped) break;
          attempt += 1;
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
          logger.warn(`OKX ${kind} WebSocket 已断开，${delay}ms 后第 ${attempt} 次重连`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            wake = () => { clearTimeout(timer); resolve(); };
          });
        }
      })();
    });

    return async () => {
      stopped = true;
      wake?.();
      if (socket && socket.readyState === WebSocket.OPEN) socket.close();
      socket = null;
    };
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

  private openSocket(kind: "public" | "private"): WebSocket {
    const host = this.config.mode === "demo" ? "wspap.okx.com" : "ws.okx.com";
    const agent = createProxyAgent();
    const socket = new WebSocket(`wss://${host}:8443/ws/v5/${kind}`, {
      ...(this.config.mode === "demo" ? { headers: { "x-simulated-trading": "1" } } : {}),
      ...(agent ? { agent } : {}),
    });
    socket.on("error", () => undefined);
    return socket;
  }

  private waitForOpen(socket: WebSocket): Promise<void> {
    if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onOpen = (): void => { cleanup(); resolve(); };
      const onError = (error: Error): void => { cleanup(); reject(error); };
      const cleanup = (): void => { socket.off("open", onOpen); socket.off("error", onError); };
      socket.once("open", onOpen);
      socket.once("error", onError);
    });
  }

  private waitForMessage(socket: WebSocket, predicate: (message: JsonRecord) => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const onMessage = (raw: WebSocket.RawData): void => {
        const message = this.parse(raw);
        if (message && predicate(message)) { cleanup(); resolve(); }
        else if (message?.event === "error") { cleanup(); reject(new Error(`OKX WebSocket login failed: ${String(message.msg ?? "unknown error")}`)); }
      };
      const onError = (error: Error): void => { cleanup(); reject(error); };
      const cleanup = (): void => { socket.off("message", onMessage); socket.off("error", onError); };
      socket.on("message", onMessage);
      socket.once("error", onError);
    });
  }

  private parse(raw: WebSocket.RawData): JsonRecord | null {
    try {
      const parsed: unknown = JSON.parse(raw.toString());
      return typeof parsed === "object" && parsed !== null ? parsed as JsonRecord : null;
    } catch {
      return null;
    }
  }

  private async publicRequest(endpoint: string, params: Record<string, string>): Promise<JsonRecord> {
    const query = new URLSearchParams(params).toString();
    return this.request(`${endpoint}?${query}`, "GET");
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
    if (this.config.mode === "demo") headers["x-simulated-trading"] = "1";
    let response;
    try {
      response = await httpsRequestText(`${this.restBase}${endpoint}`, method, headers, method === "POST" ? body : "", 10_000);
    } catch (error) {
      const proxyHint = proxyUrlFromEnv() ? "（已配置代理，请确认代理软件在运行且端口正确）" : "（未配置代理，如需走 Clash 请在 .env 设置 HTTPS_PROXY=http://127.0.0.1:7897）";
      throw new Error(`OKX 网络请求失败：${this.restBase}${endpoint}；${error instanceof Error ? error.message : String(error)}${proxyHint}`);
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
