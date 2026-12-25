import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { createStrategyConfig } from "../config/strategy.config.js";
import { loadCandlesFromCsvContent } from "../data/market-data.js";
import { runBacktest } from "../backtest/backtest-engine.js";
import type { AccountBalance } from "../exchange/trading-types.js";
import { LiveTrader } from "../live/live-trader.js";
import type { LiveTraderAction, LiveTraderStatus } from "../live/live-trader.js";
import type { DashboardActivity, DashboardOrder, DashboardState, StrategyDashboardSummary } from "./dashboard-types.js";
import { logger } from "../utils/logger.js";
import { createPlatformRuntime, type PlatformRuntime } from "../exchange/platform-factory.js";
import { createLangChainAdvisorConfig, LangChainAdvisor } from "../ai/langchain-advisor.js";
import { createPostgresRepository, PostgresRepository } from "../persistence/postgres-repository.js";
import type { PersistedAiReviewRecord, PersistedOrder, StrategyPerformance } from "../persistence/persistence-types.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const webDist = path.join(projectRoot, "web", "dist");
const port = Number(process.env.DASHBOARD_PORT ?? 8787);
const host = process.env.DASHBOARD_HOST ?? "127.0.0.1";
const dashboardToken = process.env.DASHBOARD_TOKEN?.trim() || null;
const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
if (!loopbackHosts.has(host) && !dashboardToken) {
  throw new Error("DASHBOARD_HOST 非本机地址时必须设置 DASHBOARD_TOKEN，拒绝无鉴权对外监听");
}

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function tokenMatches(candidate: string | null | undefined): boolean {
  if (!dashboardToken || !candidate) return false;
  const expected = Buffer.from(dashboardToken);
  const actual = Buffer.from(candidate);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isAuthorized(request: http.IncomingMessage, requestUrl?: URL): boolean {
  if (!dashboardToken) return isLoopbackAddress(request.socket.remoteAddress);
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ") && tokenMatches(authorization.slice(7))) return true;
  const headerToken = request.headers["x-dashboard-token"];
  if (typeof headerToken === "string" && tokenMatches(headerToken)) return true;
  const cookie = request.headers.cookie ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "dashboard_token" && tokenMatches(decodeURIComponent(rest.join("=")))) return true;
  }
  return tokenMatches(requestUrl?.searchParams.get("token"));
}

function hasSameOrigin(request: http.IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function json(response: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

function safeFilePath(urlPath: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(webDist, relative);
  return candidate.startsWith(`${webDist}${path.sep}`) ? candidate : null;
}

function contentType(filePath: string): string {
  const extension = path.extname(filePath);
  if (extension === ".html") return "text/html; charset=utf-8";
  if (extension === ".js") return "text/javascript; charset=utf-8";
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toFixed(8) : "0";
}

class DashboardRuntime {
  private balances: AccountBalance[] = [];
  private exchangePositions: import("../exchange/trading-types.js").ExchangePosition[] = [];
  private lastAccountUpdate = 0;
  private accountError: string | null = null;
  private startupError: string | null = null;
  private latestPrice = 0;
  private activityId = 0;
  private previousBalance = new Map<string, number>();
  private previousActionTimestamp = 0;
  private previousAiTimestamp = 0;
  private activity: DashboardActivity[] = [];
  private orders: DashboardOrder[] = [];
  private instruments: import("../exchange/trading-types.js").SpotInstrument[] = [];
  private refreshing = false;
  private readonly clients = new Set<WebSocket>();
  private readonly trader: LiveTrader;
  private readonly runtime: PlatformRuntime;
  private readonly aiAdvisor: LangChainAdvisor;
  private readonly repository: PostgresRepository | null;
  private strategyPerformance = new Map<string, StrategyPerformance>();
  private outcomeReviews: Array<import("../persistence/persistence-types.js").PersistedTradeOutcomeReview> = [];
  private pendingManualReview: { fingerprint: string; reviewedAt: number } | null = null;
  private enabledStrategyIds = new Set<string>();

  public constructor() {
    this.runtime = createPlatformRuntime(process.env, createStrategyConfig());
    this.aiAdvisor = new LangChainAdvisor(createLangChainAdvisorConfig(process.env));
    this.repository = createPostgresRepository(process.env);
    this.trader = new LiveTrader(this.runtime.client, {
      config: this.runtime.config.strategy,
      symbol: this.runtime.symbol,
      quoteAsset: this.runtime.quoteAsset,
      positionFraction: this.runtime.positionFraction,
      aiAdvisor: this.aiAdvisor,
      platform: this.runtime.platform,
      mode: this.runtime.mode,
      adoptExistingPosition: process.env.OKX_ADOPT_EXISTING_POSITION === "true",
      onUpdate: (status) => this.handleTraderUpdate(status),
      onOrder: (action) => this.handleOrderAction(action),
      getRecentOrders: () => this.orders.slice(0, 20).map((order) => ({ exchangeOrderId: order.exchangeOrderId, side: order.side, quantity: order.quantity, price: order.price, reason: order.reason, timestamp: order.timestamp })),
      autoLeverage: Number(process.env.OKX_AUTO_LEVERAGE ?? 3),
      onAiReview: (input, result) => { const inferredStrategyId = String(input.evaluation.signal.buy) === "MACD_KDJ_BUY" || String(input.evaluation.signal.sell) === "MACD_KDJ_EXIT" ? "macd-kdj-momentum" : "gushi-ma"; const strategyId = this.trader.getStatus().positionStrategyId ?? inferredStrategyId; return this.repository?.saveAiReview({ strategyId, strategyName: this.trader.strategyNames[strategyId], strategyVersion: "1.0.0", interval: this.runtime.client.interval ?? this.runtime.interval, input, result }); },
    });
  }

  public async start(): Promise<void> {
    this.startupError = null;
    if (this.repository) {
      await this.repository.initialize();
      const [orders] = await Promise.all([this.repository.loadRecentOrders(100), this.refreshPerformance()]);
      this.orders = orders.map((order, index) => this.toDashboardOrder(order, index));
      this.outcomeReviews = await this.repository.loadTradeOutcomeReviews(20);
      logger.info(`PostgreSQL 已连接，加载 ${orders.length} 条历史订单`);
    } else {
      logger.warn("PostgreSQL 持久化已通过 POSTGRES_ENABLED=false 关闭");
    }
    const rawLimit = Number(process.env.BINANCE_HISTORY_LIMIT ?? process.env.OKX_HISTORY_LIMIT ?? 300);
    const historyLimit = Number.isInteger(rawLimit) && rawLimit >= 130 && rawLimit <= 1000 ? rawLimit : 300;
    await this.trader.start(historyLimit);
    this.latestPrice = this.trader.getStatus().latestCandle?.close ?? 0;
    try { this.instruments = await this.runtime.client.getSpotInstruments(this.runtime.quoteAsset); } catch (error) { logger.warn(`加载 OKX 交易对失败：${error instanceof Error ? error.message : String(error)}`); }
    await this.refreshAccount();
    this.startupError = null;
    this.addActivity({ type: "system", title: "交易服务已启动", detail: `${this.runtime.platform.toUpperCase()} ${this.runtime.mode} · ${this.trader.symbol} · ${this.runtime.interval}` });
    setInterval(() => { void this.refreshAccount(); void this.refreshLatestPrice(); void this.persistMonitorSnapshot(); }, 3000);
  }

  public reportStartupError(error: unknown): void {
    this.startupError = errorMessage(error);
    this.addActivity({ type: "system", title: "交易服务初始化失败", detail: this.startupError });
  }

  public state(): DashboardState {
    const status = this.trader.getStatus();
    const strategy = status.latestEvaluation;
    const rules = this.balances;
    const quote = rules.find((balance) => balance.asset === this.trader.quoteAsset);
    const baseAsset = this.trader.symbol.split("-")[0] ?? "";
    const base = rules.find((balance) => balance.asset === baseAsset);
    const latestPrice = this.latestPrice || status.latestCandle?.close || 0;
    const estimatedEquity = (quote?.free ?? 0) + (quote?.locked ?? 0) + ((base?.free ?? 0) + (base?.locked ?? 0)) * latestPrice;
    return {
      updatedAt: Date.now(),
      mode: this.runtime.mode === "testnet" || this.runtime.mode === "demo" ? this.runtime.mode : "live",
      platform: this.runtime.platform,
      symbol: this.trader.symbol,
      interval: this.runtime.client.interval ?? this.runtime.interval,
      instruments: this.instruments,
      connection: {
        market: status.marketConnected,
        userData: status.userDataConnected,
        lastAccountUpdate: this.lastAccountUpdate,
        error: this.startupError ?? this.accountError,
      },
      market: {
        latestPrice,
        latestCandle: status.latestCandle,
        recentCandles: status.recentCandles,
        candleCount: status.candleCount,
        lastCandleTimestamp: status.lastCandleTimestamp,
      },
      strategy: {
        buy: strategy?.signal.buy ?? null,
        sell: strategy?.signal.sell ?? null,
        trendFilter: strategy?.trendFilter ?? null,
        entrySignal: strategy?.entrySignal ?? null,
        support: strategy?.context.support ?? null,
        resistance: strategy?.context.resistance ?? null,
      },
      account: {
        balances: this.balances,
        quoteAsset: this.trader.quoteAsset,
        quoteFree: quote?.free ?? 0,
        quoteLocked: quote?.locked ?? 0,
        baseAsset,
        baseFree: base?.free ?? 0,
        baseLocked: base?.locked ?? 0,
        estimatedEquity,
      },
      position: status.position,
      exchangePositions: this.exchangePositions,
      lastAction: status.lastAction,
      ai: {
        enabled: this.aiAdvisor.enabled,
        decisionMode: this.aiAdvisor.decisionMode,
        model: this.aiAdvisor.modelName,
        latest: status.aiValidation,
        history: status.aiHistory,
        outcomeReviews: this.outcomeReviews.map((item) => ({ strategyId: item.strategyId, symbol: item.symbol, realizedProfit: item.realizedProfit, realizedProfitPercent: item.realizedProfitPercent, review: item.review })),
      },
      activity: this.activity,
      strategies: this.strategySummaries(status),
      orders: this.orders,
      automation: { enabled: this.enabledStrategyIds.size > 0, strategyIds: [...this.enabledStrategyIds] },
      executions: this.strategyExecutions(status),
    };
  }

  public async getOrders(query: { limit?: number; strategyId?: string; symbol?: string; side?: "BUY" | "SELL" }): Promise<PersistedOrder[]> {
    return this.repository ? this.repository.loadOrders(query) : [];
  }

  public async getAiReviews(query: { limit?: number; strategyId?: string; symbol?: string }): Promise<PersistedAiReviewRecord[]> {
    return this.repository ? this.repository.loadAiReviews(query) : [];
  }

  public async getTradeOutcomeReviews(query: { limit?: number; strategyId?: string }): Promise<import("../persistence/persistence-types.js").PersistedTradeOutcomeReview[]> {
    return this.repository ? this.repository.loadTradeOutcomeReviews(query.limit, query.strategyId) : [];
  }

  public async getPerformance(strategyId?: string): Promise<StrategyPerformance[]> {
    return this.repository ? this.repository.loadStrategyPerformance(strategyId) : [];
  }

  public async getInstruments(): Promise<import("../exchange/trading-types.js").SpotInstrument[]> {
    this.instruments = await this.runtime.client.getSpotInstruments(this.runtime.quoteAsset);
    return this.instruments;
  }

  public async switchInterval(body: string): Promise<void> {
    const parsed = JSON.parse(body) as { interval?: unknown };
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    await this.trader.switchInterval(interval);
    this.addActivity({ type: "system", title: "时间周期已切换", detail: interval });
  }

  public async reviewLatest(): Promise<void> {
    await this.trader.reviewLatest();
  }

  public configureAutomation(body: string): DashboardState {
    const parsed = JSON.parse(body) as { strategyIds?: unknown; password?: unknown; enabled?: unknown };
    const strategyIds = Array.isArray(parsed.strategyIds) ? [...new Set(parsed.strategyIds.filter((id): id is string => id === "gushi-ma" || id === "macd-kdj-momentum"))] : [];
    this.verifyTradePassword(parsed.password);
    if (strategyIds.length === 0) {
      this.enabledStrategyIds.clear();
      this.trader.setAutomationEnabled(false);
      this.addActivity({ type: "system", title: "策略自动交易已暂停", detail: "所有策略均已停止接受新入场" });
      return this.state();
    }
    if (strategyIds.includes("macd-kdj-momentum") && this.runtime.config.instrumentType !== "SWAP") throw new Error("MACD + KDJ 策略必须使用 OKX 永续合约（OKX_INSTRUMENT_TYPE=SWAP）");
    const supported = new Set(["gushi-ma", "macd-kdj-momentum"]);
    const unsupported = strategyIds.filter((id) => !supported.has(id));
    if (unsupported.length > 0) throw new Error(`未知或不可执行策略：${unsupported.join(", ")}`);
    if (strategyIds.includes("macd-kdj-momentum") && !["5m", "15m"].includes(this.runtime.client.interval ?? this.runtime.interval)) throw new Error("MACD + KDJ 策略只支持 5m 或 15m，请先切换周期");
    this.enabledStrategyIds = new Set(strategyIds);
    this.trader.setAutomationStrategies(strategyIds as Array<"gushi-ma" | "macd-kdj-momentum">);
    this.addActivity({ type: "system", title: "策略自动交易已启动", detail: `${strategyIds.join(", ")} · ${this.trader.symbol} · AI 审核入场，策略条件平仓` });
    return this.state();
  }

  public async backtest(body: string): Promise<unknown> {
    const parsed = JSON.parse(body) as { csv?: unknown; initialCapital?: unknown; feeRate?: unknown; positionFraction?: unknown };
    if (typeof parsed.csv !== "string" || parsed.csv.trim().length === 0) throw new Error("请上传包含 timestamp, open, high, low, close, volume 的 CSV 历史数据");
    const candles = loadCandlesFromCsvContent(parsed.csv);
    if (candles.length < 130) throw new Error("历史数据至少需要 130 根 K 线，才能计算 MA120");
    const result = runBacktest(candles, {
      ...(parsed.initialCapital !== undefined ? { initialCapital: Number(parsed.initialCapital) } : {}),
      ...(parsed.feeRate !== undefined ? { feeRate: Number(parsed.feeRate) } : {}),
      ...(parsed.positionFraction !== undefined ? { positionFraction: Number(parsed.positionFraction) } : {}),
    });
    return { performance: result.performance, signals: result.signals, trades: result.trades.slice(-100), equity: result.equity };
  }

  public async chatWithAi(body: string): Promise<{ answer: string }> {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message !== "string" || parsed.message.trim().length === 0) throw new Error("请输入要询问 AI 的内容");
    const snapshot = this.state();
    const answer = await this.aiAdvisor.chat(parsed.message.trim(), { symbol: snapshot.symbol, latestPrice: snapshot.market.latestPrice, position: snapshot.position, orders: snapshot.orders.slice(0, 20), account: { quoteAsset: snapshot.account.quoteAsset, quoteFree: snapshot.account.quoteFree, estimatedEquity: snapshot.account.estimatedEquity } });
    return { answer };
  }

  public async reviewManualTrade(body: string): Promise<DashboardState> {
    const parsed = JSON.parse(body) as { strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown };
    const input = this.parseManualInput(parsed);
    if (input.interval !== (this.runtime.client.interval ?? this.runtime.interval)) await this.trader.switchInterval(input.interval);
    const result = await this.trader.reviewManualBuy(input);
    if (!result || result.source === "error") throw new Error("AI 仓位审核失败，已阻止下单");
    this.pendingManualReview = { fingerprint: this.manualFingerprint(input), reviewedAt: Date.now() };
    return this.state();
  }

  public async manualTrade(body: string): Promise<void> {
    const parsed = JSON.parse(body) as { side?: unknown; strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown; tradePassword?: unknown };
    const side = parsed.side === "BUY" || parsed.side === "SELL" ? parsed.side : null;
    if (!side) throw new Error("交易方向无效");
    this.verifyTradePassword(parsed.tradePassword);
    if (side === "BUY") {
      if (parsed.strategyId !== "gushi-ma") throw new Error("买入前必须选择有效策略");
      const interval = typeof parsed.interval === "string" ? parsed.interval : "";
      if (!["1h", "1d", "1w", "1M", "1y"].includes(interval)) throw new Error("策略不允许该时间周期");
      if (interval !== (this.runtime.client.interval ?? this.runtime.interval)) await this.trader.switchInterval(interval);
      const input = this.parseManualInput(parsed);
      const fingerprint = this.manualFingerprint(input);
      if (!this.pendingManualReview || this.pendingManualReview.fingerprint !== fingerprint || Date.now() - this.pendingManualReview.reviewedAt > 5 * 60 * 1000) throw new Error("请先完成本次参数的 AI 仓位审核，审核有效期为 5 分钟");
      await this.trader.manualBuy(input);
      this.pendingManualReview = null;
    } else await this.trader.manualSell();
  }

  private verifyTradePassword(candidate: unknown): void {
    const expected = process.env.TRADE_CONFIRM_PASSWORD ?? "";
    if (!expected) throw new Error("服务端未配置下单确认密码，已阻止交易");
    if (typeof candidate !== "string" || candidate.length === 0) throw new Error("请输入下单确认密码");
    const candidateBuffer = Buffer.from(candidate);
    const expectedBuffer = Buffer.from(expected);
    const valid = candidateBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(candidateBuffer, expectedBuffer);
    if (!valid) throw new Error("下单确认密码错误，已阻止交易");
  }

  private parseManualInput(parsed: { strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown }): { strategyId?: never; interval: string; leverage: number; marginAmount: number; contracts?: number } {
    if (parsed.strategyId !== "gushi-ma") throw new Error("买入前必须选择有效策略");
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    if (!["1h", "1d", "1w", "1M", "1y"].includes(interval)) throw new Error("策略不允许该时间周期");
    const leverage = Number(parsed.leverage); const marginAmount = Number(parsed.marginAmount); const contracts = parsed.contracts === undefined || parsed.contracts === "" ? undefined : Number(parsed.contracts);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(marginAmount) || marginAmount <= 0 || (contracts !== undefined && (!Number.isFinite(contracts) || contracts <= 0))) throw new Error("下单数量参数无效");
    return { interval, leverage, marginAmount, ...(contracts !== undefined ? { contracts } : {}) };
  }

  private manualFingerprint(input: { interval: string; leverage: number; marginAmount: number; contracts?: number }): string { return JSON.stringify(input); }

  public async switchSymbol(body: string): Promise<void> {
    const parsed = JSON.parse(body) as { symbol?: unknown };
    const symbol = typeof parsed.symbol === "string" ? parsed.symbol.toUpperCase() : "";
    if (!this.instruments.some((instrument) => instrument.symbol === symbol)) throw new Error(`交易对不可交易或不在 OKX 现货列表中：${symbol}`);
    await this.trader.switchSymbol(symbol);
    this.addActivity({ type: "system", title: "交易对已切换", detail: `${this.runtime.platform.toUpperCase()} · ${symbol}` });
  }

  public addClient(socket: WebSocket): void {
    this.clients.add(socket);
    socket.send(JSON.stringify({ type: "state", payload: this.state() }));
    socket.on("close", () => this.clients.delete(socket));
    socket.on("error", () => this.clients.delete(socket));
  }

  public async stop(): Promise<void> {
    await this.trader.stop();
    await this.repository?.close();
    for (const socket of this.clients) socket.close();
    this.clients.clear();
  }

  private async handleOrderAction(action: import("../live/live-trader.js").LiveTraderAction): Promise<void> {
    const order: PersistedOrder = { exchangeOrderId: action.exchangeOrderId, strategyId: action.strategyId, strategyName: this.trader.strategyNames[action.strategyId], strategyVersion: "1.0.0", platform: this.runtime.platform, mode: this.runtime.mode, symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, side: action.side, quantity: action.quantity, price: action.price, reason: action.reason, executedAt: action.timestamp, ...(action.entryOrderId ? { entryOrderId: action.entryOrderId } : {}), ...(action.realizedProfit !== undefined ? { realizedProfit: action.realizedProfit } : {}), ...(action.realizedProfitPercent !== undefined ? { realizedProfitPercent: action.realizedProfitPercent } : {}) };
    await this.repository?.saveOrder(order);
    await this.refreshPerformance();
    if (action.side !== "SELL" || action.realizedProfit === undefined || !action.entryOrderId || !this.aiAdvisor.enabled) return;
    const entry = this.orders.find((item) => item.exchangeOrderId === action.entryOrderId) ?? (this.repository ? await this.findPersistedEntryOrder(action.entryOrderId) : null);
    if (!entry) return;
    const priorReviews = this.repository ? await this.repository.loadTradeOutcomeReviews(10, action.strategyId) : [];
    const review = await this.aiAdvisor.reviewTradeOutcome({ strategyId: action.strategyId, symbol: this.trader.symbol, interval: order.interval, entry: { orderId: entry.exchangeOrderId, price: entry.price, quantity: entry.quantity, reason: entry.reason, timestamp: entry.timestamp }, exit: { orderId: action.exchangeOrderId, price: action.price, reason: action.reason, timestamp: action.timestamp }, realizedProfit: action.realizedProfit, realizedProfitPercent: action.realizedProfitPercent ?? 0, strategyContext: this.trader.getStatus().latestEvaluation, priorReviews });
    const persistedReview = { id: 0, strategyId: action.strategyId, symbol: this.trader.symbol, interval: order.interval, entryOrderId: entry.exchangeOrderId, exitOrderId: action.exchangeOrderId, entryPrice: entry.price, exitPrice: action.price, quantity: action.quantity, realizedProfit: action.realizedProfit, realizedProfitPercent: action.realizedProfitPercent ?? 0, review };
    this.outcomeReviews = [persistedReview, ...this.outcomeReviews].slice(0, 20);
    if (this.repository) await this.repository.saveTradeOutcomeReview(persistedReview);
    this.addActivity({ type: "ai", title: `AI 交易复盘 ${review.outcome}`, detail: review.summary });
  }

  private handleTraderUpdate(status: LiveTraderStatus): void {
    const action = status.lastAction;
    if (action && action.timestamp > this.previousActionTimestamp) {
      this.previousActionTimestamp = action.timestamp;
      this.orders = [{ id: this.activityId + 1, exchangeOrderId: action.exchangeOrderId, strategyId: action.strategyId, strategyName: this.trader.strategyNames[action.strategyId], symbol: this.trader.symbol, side: action.side, quantity: action.quantity, price: action.price, reason: action.reason, timestamp: action.timestamp, ...(action.realizedProfit !== undefined ? { realizedProfit: action.realizedProfit } : {}), ...(action.realizedProfitPercent !== undefined ? { realizedProfitPercent: action.realizedProfitPercent } : {}) }, ...this.orders].slice(0, 100);
      this.addActivity({
        type: "order",
        side: action.side,
        title: `${action.side === "BUY" ? "买入" : "卖出"} ${this.trader.symbol}`,
        detail: `${formatNumber(action.quantity)} · ${formatNumber(action.price)} · ${action.reason}`,
      });
    }
    const ai = status.aiValidation;
    if (ai && ai.generatedAt > this.previousAiTimestamp) {
      this.previousAiTimestamp = ai.generatedAt;
      this.addActivity({
        type: "ai",
        title: `AI 审核 ${ai.recommendation} · ${ai.ruleStatus}`,
        detail: `${Math.round(ai.confidence * 100)}% 置信度 · ${ai.summary}`,
      });
    }
    this.broadcast();
  }

  private async refreshLatestPrice(): Promise<void> {
    try {
      this.latestPrice = await this.runtime.client.getLatestPrice(this.trader.symbol);
      this.broadcast();
    } catch (error) {
      logger.warn(`实时价格刷新失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async refreshAccount(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const [next, positions] = await Promise.all([this.runtime.client.getBalances(), this.runtime.client.getPositions(this.trader.symbol)]);
      const changed = next.some((balance) => {
        const previous = this.previousBalance.get(balance.asset) ?? 0;
        return Math.abs(previous - balance.free - balance.locked) > 1e-12;
      });
      this.balances = next;
      this.exchangePositions = positions;
      this.previousBalance = new Map(next.map((balance) => [balance.asset, balance.free + balance.locked]));
      this.lastAccountUpdate = Date.now();
      this.accountError = null;
      if (changed && this.previousBalance.size > 0) {
        this.addActivity({ type: "balance", title: "账户余额已更新", detail: `${this.trader.quoteAsset} 可用 ${formatNumber(next.find((row) => row.asset === this.trader.quoteAsset)?.free ?? 0)}` });
      }
    } catch (error) {
      this.accountError = error instanceof Error ? error.message : String(error);
    } finally {
      this.refreshing = false;
      this.broadcast();
    }
  }

  private async findPersistedEntryOrder(exchangeOrderId: string): Promise<DashboardOrder | null> {
    const rows = await this.repository?.loadOrders({ limit: 100, strategyId: "gushi-ma" });
    const row = rows?.find((order) => order.exchangeOrderId === exchangeOrderId);
    return row ? this.toDashboardOrder(row, 0) : null;
  }

  private strategySummaries(status: LiveTraderStatus): StrategyDashboardSummary[] {
    const summaries = [
      { id: "gushi-ma", name: "葛氏八法则 · MA 趋势", category: "趋势" },
      { id: "macd-kdj-momentum", name: "MACD + KDJ 动量策略", category: "动量" },
    ] as const;
    return summaries.map((definition) => {
      const evaluation = status.strategyEvaluations[definition.id];
      const performance = this.strategyPerformance.get(definition.id);
      const ownsPosition = status.positionStrategyId === definition.id;
      const unrealizedProfit = ownsPosition && status.position ? ((status.latestCandle?.close ?? status.position.entryPrice) - status.position.entryPrice) * status.position.quantity : 0;
      const unrealizedPercent = ownsPosition && status.position && status.position.entryPrice > 0 ? unrealizedProfit / (status.position.entryPrice * status.position.quantity) * 100 : 0;
      return { id: definition.id, name: definition.name, version: "1.0.0", category: definition.category, status: this.enabledStrategyIds.has(definition.id) && status.marketConnected ? "running" as const : "stopped" as const, executionSupported: true, profit: (performance?.realizedProfit ?? 0) + unrealizedProfit, profitPercent: (performance?.realizedProfitPercent ?? 0) + unrealizedPercent, orderCount: this.orders.filter((order) => order.strategyId === definition.id).length, buySignal: evaluation?.signal.buy ?? null, sellSignal: evaluation?.signal.sell ?? null };
    });
  }

  private strategyExecutions(status: LiveTraderStatus): import("./dashboard-types.js").StrategyExecution[] {
    return this.strategySummaries(status).map((summary) => {
      const strategyOrders = this.orders.filter((order) => order.strategyId === summary.id);
      const exits = strategyOrders.filter((order) => order.side === "SELL" && order.realizedProfit !== undefined);
      const realizedProfit = exits.reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0);
      const winners = exits.filter((order) => (order.realizedProfit ?? 0) > 0).length;
      const losers = exits.filter((order) => (order.realizedProfit ?? 0) < 0).length;
      const grossProfit = exits.filter((order) => (order.realizedProfit ?? 0) > 0).reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0);
      const grossLoss = Math.abs(exits.filter((order) => (order.realizedProfit ?? 0) < 0).reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0));
      const position = status.positionStrategyId === summary.id ? status.position : null;
      const unrealizedProfit = position ? ((status.latestCandle?.close ?? position.entryPrice) - position.entryPrice) * position.quantity : 0;
      return { strategyId: summary.id, strategyName: summary.name, symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, status: summary.status, executionSupported: summary.executionSupported, startedAt: this.enabledStrategyIds.has(summary.id) ? (this.activity.find((item) => item.title === "策略自动交易已启动")?.at ?? null) : null, lastSignal: summary.buySignal ?? summary.sellSignal, position, realizedProfit, unrealizedProfit, completedTrades: exits.length, winningTrades: winners, losingTrades: losers, winRatePct: exits.length ? winners / exits.length * 100 : 0, profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Number.POSITIVE_INFINITY : 0, lastActionAt: strategyOrders[0]?.timestamp ?? null };
    });
  }

  private async persistMonitorSnapshot(): Promise<void> {
    if (!this.repository) return;
    const status = this.trader.getStatus();
    const candle = status.latestCandle;
    const position = status.position;
    const markPrice = candle?.close ?? 0;
    const unrealizedProfit = position ? (markPrice - position.entryPrice) * position.quantity : 0;
    const terminationCondition = position ? `固定止损 ${(this.runtime.config.strategy.stopLossPct * 100).toFixed(2)}% · 移动止损 ${(this.runtime.config.strategy.trailingStopPct * 100).toFixed(2)}% · 峰值激活 ${(this.runtime.config.strategy.trailingActivationProfit * 100).toFixed(2)}%` : "无持仓：等待策略入场信号";
    try { await this.repository.saveMonitorSnapshot({ strategyId: "gushi-ma", symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, timestamp: Date.now(), equity: this.state().account.estimatedEquity, unrealizedProfit, positionQuantity: position?.quantity ?? 0, entryPrice: position?.entryPrice ?? 0, markPrice, terminationCondition, signal: status.latestEvaluation?.signal.buy ?? status.latestEvaluation?.signal.sell ?? "NONE" }); } catch (error) { logger.warn(`策略监控快照保存失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  private async refreshPerformance(): Promise<void> {
    if (!this.repository) return;
    const rows = await this.repository.loadStrategyPerformance();
    this.strategyPerformance = new Map(rows.map((row) => [row.strategyId, row]));
  }

  private toDashboardOrder(order: PersistedOrder, index: number): DashboardOrder {
    return { id: index + 1, exchangeOrderId: order.exchangeOrderId, strategyId: order.strategyId, strategyName: order.strategyName, symbol: order.symbol, side: order.side, quantity: order.quantity, price: order.price, reason: order.reason, timestamp: order.executedAt, ...(order.realizedProfit !== undefined ? { realizedProfit: order.realizedProfit } : {}), ...(order.realizedProfitPercent !== undefined ? { realizedProfitPercent: order.realizedProfitPercent } : {}) };
  }

  private addActivity(input: Omit<DashboardActivity, "id" | "at">): void {
    this.activity = [{ id: ++this.activityId, at: Date.now(), ...input }, ...this.activity].slice(0, 30);
    this.broadcast();
  }

  private broadcast(): void {
    const message = JSON.stringify({ type: "state", payload: this.state() });
    for (const socket of this.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }
  }
}

type DashboardRouteHandler = (request: http.IncomingMessage, response: http.ServerResponse, requestUrl: URL) => Promise<void>;
interface DashboardRoute {
  method: "GET" | "POST";
  handler: DashboardRouteHandler;
  errorStatus?: number;
}

const maxBodyBytes = 16 * 1024 * 1024;

function readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let received = 0;
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > maxBodyBytes) {
        reject(new Error("请求体过大"));
        request.destroy();
        return;
      }
      body += chunk;
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const runtime = new DashboardRuntime();
  const routes: Record<string, DashboardRoute> = {
    "/api/state": { method: "GET", handler: async (_request, response) => { json(response, 200, runtime.state()); } },
    "/api/instruments": { method: "GET", errorStatus: 500, handler: async (_request, response) => { json(response, 200, await runtime.getInstruments()); } },
    "/api/orders": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      const query = { limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}), ...(requestUrl.searchParams.get("symbol") ? { symbol: requestUrl.searchParams.get("symbol")! } : {}), ...(requestUrl.searchParams.get("side") === "BUY" || requestUrl.searchParams.get("side") === "SELL" ? { side: requestUrl.searchParams.get("side") as "BUY" | "SELL" } : {}) };
      json(response, 200, await runtime.getOrders(query));
    } },
    "/api/ai-reviews": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      const query = { limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}), ...(requestUrl.searchParams.get("symbol") ? { symbol: requestUrl.searchParams.get("symbol")! } : {}) };
      json(response, 200, await runtime.getAiReviews(query));
    } },
    "/api/trade-outcome-reviews": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      json(response, 200, await runtime.getTradeOutcomeReviews({ limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}) }));
    } },
    "/api/performance": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => { json(response, 200, await runtime.getPerformance(requestUrl.searchParams.get("strategyId") ?? undefined)); } },
    "/api/interval": { method: "POST", handler: async (request, response) => { await runtime.switchInterval(await readBody(request)); json(response, 200, runtime.state()); } },
    "/api/ai-chat": { method: "POST", handler: async (request, response) => { json(response, 200, await runtime.chatWithAi(await readBody(request))); } },
    "/api/ai-review": { method: "POST", handler: async (_request, response) => { await runtime.reviewLatest(); json(response, 200, runtime.state()); } },
    "/api/automation": { method: "POST", handler: async (request, response) => { json(response, 200, runtime.configureAutomation(await readBody(request))); } },
    "/api/backtest": { method: "POST", errorStatus: 400, handler: async (request, response) => { json(response, 200, await runtime.backtest(await readBody(request))); } },
    "/api/trade-review": { method: "POST", handler: async (request, response) => { json(response, 200, await runtime.reviewManualTrade(await readBody(request))); } },
    "/api/trade": { method: "POST", handler: async (request, response) => { await runtime.manualTrade(await readBody(request)); json(response, 200, runtime.state()); } },
    "/api/symbol": { method: "POST", handler: async (request, response) => { await runtime.switchSymbol(await readBody(request)); json(response, 200, runtime.state()); } },
    "/api/health": { method: "GET", handler: async (_request, response) => { json(response, 200, { ok: true, updatedAt: Date.now() }); } },
  };
  const server = http.createServer((request, response) => {
    let requestUrl: URL;
    try {
      requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    } catch {
      json(response, 400, { error: "请求地址无效" });
      return;
    }
    if (dashboardToken && tokenMatches(requestUrl.searchParams.get("token"))) {
      response.setHeader("Set-Cookie", `dashboard_token=${encodeURIComponent(dashboardToken)}; HttpOnly; SameSite=Strict; Path=/`);
    }
    if (request.method === "POST" && !hasSameOrigin(request)) {
      json(response, 403, { error: "跨站请求被拒绝" });
      return;
    }
    if (requestUrl.pathname.startsWith("/api/") && requestUrl.pathname !== "/api/health" && !isAuthorized(request, requestUrl)) {
      json(response, 401, { error: "未授权：请设置 DASHBOARD_TOKEN 后通过 ?token= 访问一次" });
      return;
    }
    const route = routes[requestUrl.pathname];
    if (route) {
      if (request.method !== route.method) { json(response, 405, { error: `${route.method} required` }); return; }
      void route.handler(request, response, requestUrl).catch((error) => json(response, route.errorStatus ?? 400, { error: errorMessage(error) }));
      return;
    }
    let filePath = safeFilePath(requestUrl.pathname);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      if (request.method === "GET" && !path.extname(requestUrl.pathname)) filePath = path.join(webDist, "index.html");
      else {
        json(response, 404, { error: "页面资源不存在，请先运行 npm run build:web" });
        return;
      }
    }
    const isHashedAsset = requestUrl.pathname.startsWith("/assets/");
    response.writeHead(200, { "Content-Type": contentType(filePath), "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache" });
    fs.createReadStream(filePath).on("error", (error) => {
      if (!response.headersSent) json(response, 500, { error: errorMessage(error) });
      else response.destroy(error);
    }).pipe(response);
  });
  const websocketServer = new WebSocketServer({
    server,
    verifyClient: ({ req }, done) => {
      let requestUrl: URL | undefined;
      try { requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`); } catch { requestUrl = undefined; }
      if (isAuthorized(req, requestUrl) && hasSameOrigin(req)) done(true);
      else done(false, 401, "Unauthorized");
    },
  });
  websocketServer.on("connection", (socket) => runtime.addClient(socket));
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      logger.error(`端口 ${host}:${port} 已被占用，应该已有一个后端在运行。先执行 lsof -ti:${port} | xargs kill 再重启，或用 DASHBOARD_PORT 换端口。`);
    } else {
      logger.error(`Dashboard HTTP 服务错误：${errorMessage(error)}`);
    }
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    logger.info(`Dashboard running at http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
    void runtime.start().catch((error: unknown) => {
      runtime.reportStartupError(error);
      logger.error(`交易服务初始化失败，静态页面仍保持可用：${errorMessage(error)}`);
    });
  });

  const shutdown = async (): Promise<void> => {
    await runtime.stop();
    websocketServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.exitCode = 0;
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}

void main().catch((error: unknown) => {
  logger.error(`Dashboard HTTP 服务启动失败：${errorMessage(error)}`);
  process.exitCode = 1;
});
