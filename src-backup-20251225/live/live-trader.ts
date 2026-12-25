import type { StrategyConfig } from "../config/strategy.config.js";
import type { Candle, GushiBuySignal, Position, StrategySignal as DataStrategySignal } from "../data/types.js";
import { evaluateRiskExit, RiskManager } from "../risk/risk-manager.js";
import { StrategyEngine } from "../strategy/strategy.js";
import type { TradingClient } from "../exchange/trading-types.js";
import { OrderExecutor } from "../exchange/order-executor.js";
import { logger } from "../utils/logger.js";
import type { StrategyEvaluation } from "../strategy/strategy.js";
import { evaluateMacdKdj, shouldBuy as shouldBuyMacdKdj, shouldSell as shouldSellMacdKdj } from "../strategy/macd-kdj/macd-kdj-rules.js";
import { defaultMacdKdjConfig } from "../strategy/macd-kdj/macd-kdj-config.js";
import type { MacdKdjSnapshot } from "../strategy/macd-kdj/macd-kdj-types.js";
import type { AiReviewInput, AiValidation } from "../ai/ai-types.js";
import { LangChainAdvisor } from "../ai/langchain-advisor.js";

export interface LiveTraderAction {
  strategyId: "gushi-ma" | "macd-kdj-momentum";
  exchangeOrderId: string;
  side: "BUY" | "SELL";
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
  enabledStrategyIds: Array<"gushi-ma" | "macd-kdj-momentum">;
  positionStrategyId: "gushi-ma" | "macd-kdj-momentum" | null;
  strategyEvaluations: Partial<Record<"gushi-ma" | "macd-kdj-momentum", StrategyEvaluation>>;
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
}

/** 将回测策略接到交易所收盘 K 线，订单状态仍以交易所返回为准。 */
export class LiveTrader {
  private strategy: StrategyEngine;
  private executor: OrderExecutor;
  private readonly riskManager = new RiskManager();
  private currentSymbol: string;
  private currentQuoteAsset: string;
  private readonly candles: Candle[] = [];
  private position: Position | null = null;
  private stopMarketStream: (() => Promise<void>) | null = null;
  private stopUserStream: (() => Promise<void>) | null = null;
  private lastCandleTimestamp = 0;
  private lastEvaluatedCandleTimestamp = 0;
  private latestCandle: Candle | null = null;
  private latestEvaluation: StrategyEvaluation | null = null;
  private lastAction: LiveTraderAction | null = null;
  private marketConnected = false;
  private userDataConnected = false;
  private aiValidation: AiValidation | null = null;
  private readonly aiHistory: AiValidation[] = [];
  private entryOrderId: string | null = null;
  private manualReviewFingerprint: string | null = null;
  private manualReviewResult: AiValidation | null = null;
  private automationEnabled = false;
  private readonly enabledStrategyIds = new Set<"gushi-ma" | "macd-kdj-momentum">();
  private readonly strategyEvaluations: Partial<Record<"gushi-ma" | "macd-kdj-momentum", StrategyEvaluation>> = {};
  private positionStrategyId: "gushi-ma" | "macd-kdj-momentum" | null = null;
  private latestMacdKdj: MacdKdjSnapshot | null = null;
  private tradeQueue: Promise<void> = Promise.resolve();

  /** 交易串行锁：手动/自动/切交易对等入口排队执行，杜绝并发重复下单。 */
  private withTradeLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tradeQueue.then(operation, operation);
    this.tradeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  public constructor(
    private readonly client: TradingClient,
    private readonly options: LiveTraderOptions,
  ) {
    this.strategy = new StrategyEngine(options.config);
    this.currentSymbol = options.symbol;
    this.currentQuoteAsset = options.quoteAsset;
    this.executor = new OrderExecutor(client, this.currentSymbol);
  }

  /** 切换交易对；会重置该交易对的行情和本地策略状态。 */
  public async switchInterval(interval: string, historyLimit = 300): Promise<void> {
    const normalized = interval.trim();
    if (this.enabledStrategyIds.has("macd-kdj-momentum") && !/^(5m|15m)$/.test(normalized)) throw new Error("MACD + KDJ 策略只支持 5m 或 15m 周期");
    if (!/^(5m|15m|1h|1d|1w|1M|1y)$/.test(normalized)) throw new Error("Unsupported chart interval");
    if (this.stopMarketStream) await this.stopMarketStream();
    this.stopMarketStream = null;
    this.marketConnected = false;
    this.client.setInterval?.(normalized);
    this.strategy = new StrategyEngine(this.options.config);
    this.candles.length = 0;
    this.latestCandle = null;
    this.latestEvaluation = null;
    this.lastCandleTimestamp = 0;
    this.lastEvaluatedCandleTimestamp = 0;
    await this.start(historyLimit);
  }

  public async switchSymbol(symbol: string, historyLimit = 300): Promise<void> {
    const nextSymbol = symbol.trim().toUpperCase();
    if (!/^[A-Z0-9]+-[A-Z0-9]+(?:-[A-Z0-9]+)?$/.test(nextSymbol)) throw new Error("Invalid OKX instrument");
    if (this.stopMarketStream) await this.stopMarketStream();
    if (this.stopUserStream) await this.stopUserStream();
    this.stopMarketStream = null;
    this.stopUserStream = null;
    this.userDataConnected = false;
    this.marketConnected = false;
    this.currentSymbol = nextSymbol;
    this.currentQuoteAsset = nextSymbol.split("-")[1] ?? this.currentQuoteAsset;
    this.strategy = new StrategyEngine(this.options.config);
    this.executor = new OrderExecutor(this.client, nextSymbol);
    this.candles.length = 0;
    this.latestCandle = null;
    this.latestEvaluation = null;
    this.lastCandleTimestamp = 0;
    this.lastEvaluatedCandleTimestamp = 0;
    this.position = null;
    this.entryOrderId = null;
    this.manualReviewFingerprint = null;
    this.manualReviewResult = null;
    await this.start(historyLimit);
  }

  public get symbol(): string { return this.currentSymbol; }
  public get isAutomationEnabled(): boolean { return this.automationEnabled; }
  public get activeStrategyIds(): Array<"gushi-ma" | "macd-kdj-momentum"> { return [...this.enabledStrategyIds]; }
  public get strategyNames(): Record<"gushi-ma" | "macd-kdj-momentum", string> { return { "gushi-ma": "葛氏八法则 · MA 趋势", "macd-kdj-momentum": "MACD + KDJ 动量策略" }; }
  public setAutomationStrategies(strategyIds: Array<"gushi-ma" | "macd-kdj-momentum">): void {
    this.enabledStrategyIds.clear();
    for (const id of strategyIds) this.enabledStrategyIds.add(id);
    this.automationEnabled = this.enabledStrategyIds.size > 0;
    this.emitUpdate();
  }
  public setAutomationEnabled(enabled: boolean): void { this.setAutomationStrategies(enabled ? ["gushi-ma"] : []); }
  public get quoteAsset(): string { return this.currentQuoteAsset; }

  /** 手动交易入口，供受控 Dashboard 操作使用。 */
  public async reviewManualBuy(input: { leverage: number; marginAmount: number; contracts?: number }): Promise<AiValidation | null> {
    if (this.position) throw new Error("当前已有持仓，不能重复买入");
    if (!Number.isInteger(input.leverage) || input.leverage < 1 || input.leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(input.marginAmount) || input.marginAmount <= 0) throw new Error("保证金金额必须大于 0");
    const balances = await this.client.getBalances();
    const availableBalance = balances.find((balance) => balance.asset === this.currentQuoteAsset)?.free ?? 0;
    if (input.marginAmount > availableBalance) throw new Error(`保证金超过可用 ${this.currentQuoteAsset}：${input.marginAmount}`);
    const latestPrice = await this.client.getLatestPrice(this.currentSymbol);
    const intent = { side: "BUY" as const, leverage: input.leverage, marginAmount: input.marginAmount, availableBalance, latestPrice, notionalValue: input.marginAmount * input.leverage, ...(input.contracts !== undefined ? { contracts: input.contracts } : {}) };
    const result = await this.reviewLatest(intent);
    this.manualReviewFingerprint = JSON.stringify(input);
    this.manualReviewResult = result;
    return result;
  }

  public async manualBuy(input: { leverage: number; marginAmount: number; contracts?: number }): Promise<void> {
    return this.withTradeLock(() => this.manualBuyLocked(input));
  }

  private async manualBuyLocked(input: { leverage: number; marginAmount: number; contracts?: number }): Promise<void> {
    if (this.position) throw new Error("当前已有持仓，不能重复买入");
    if (this.options.aiAdvisor?.enabled && (this.manualReviewFingerprint !== JSON.stringify(input) || !this.manualReviewResult || this.manualReviewResult.source === "error" || !this.manualReviewResult.positionSizingApproved)) throw new Error("本次下单参数尚未通过 AI 仓位审核，已阻止手动下单");
    if (!Number.isInteger(input.leverage) || input.leverage < 1 || input.leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(input.marginAmount) || input.marginAmount <= 0) throw new Error("保证金金额必须大于 0");
    await this.openPosition(this.latestCandle?.close ?? 0, `manual-buy · ${input.leverage}x · ${input.marginAmount} USDT`, input.marginAmount, input.leverage, input.contracts);
  }

  public async manualSell(): Promise<void> {
    return this.withTradeLock(async () => {
      if (!this.position) throw new Error("当前没有可卖出的持仓");
      await this.closePosition("manual-sell");
    });
  }

  /** 手动审核最近一根已收盘 K 线，不触发下单。 */
  public async reviewLatest(intent?: import("../ai/ai-types.js").AiTradeIntent): Promise<AiValidation | null> {
    const closedCandle = [...this.candles].reverse().find((candle) => candle.isClosed !== false) ?? this.latestCandle;
    if (!closedCandle || !this.latestEvaluation) throw new Error("暂无可审核的已收盘 K 线或策略评估");
    return this.runAiReview(closedCandle, this.latestEvaluation, true, intent);
  }

  /** 启动前加载足够的历史数据，使 MA120 和 G 规则立即可用。 */
  public async start(historyLimit = 300): Promise<void> {
    try {
      await this.executor.loadRules();
    } catch (error) {
      throw new Error(`加载交易所交易规则失败：${error instanceof Error ? error.message : String(error)}`);
    }
    let history: Candle[];
    try {
      history = await this.client.loadCandles(this.currentSymbol, this.client.interval ?? "1d", historyLimit);
    } catch (error) {
      throw new Error(`加载历史 K 线失败：${error instanceof Error ? error.message : String(error)}`);
    }
    for (const candle of history) {
      this.candles.push(candle);
      const gushi = this.processStrategyCandle("gushi-ma", candle);
      const macdKdj = this.processStrategyCandle("macd-kdj-momentum", candle);
      if (gushi) this.strategyEvaluations["gushi-ma"] = gushi;
      if (macdKdj) this.strategyEvaluations["macd-kdj-momentum"] = macdKdj;
      this.latestEvaluation = gushi ?? macdKdj;
      this.lastCandleTimestamp = Math.max(this.lastCandleTimestamp, candle.timestamp);
      this.lastEvaluatedCandleTimestamp = Math.max(this.lastEvaluatedCandleTimestamp, candle.timestamp);
      this.latestCandle = candle;
    }
    const latest = history.at(-1);
    if (latest && this.options.adoptExistingPosition) await this.syncExistingPosition(latest.close);

    try {
      this.stopMarketStream = await this.client.subscribeKlines(this.currentSymbol, this.client.interval ?? "1d", (candle) => this.onClosedCandle(candle), (connected) => { this.marketConnected = connected; this.emitUpdate(); });
      this.marketConnected = true;
    } catch (error) {
      throw new Error(`建立行情 WebSocket 订阅失败：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      this.stopUserStream = await this.client.subscribeUserData((event) => {
        // 成交/余额事件到达后重新读取账户，避免仅依赖本地状态。
        if (event.symbol === this.currentSymbol && event.orderStatus === "FILLED") {
          void this.refreshPositionFromBalance();
        }
      }, (connected) => { this.userDataConnected = connected; this.emitUpdate(); });
      this.userDataConnected = true;
    } catch (error) {
      // 行情流仍然可以驱动策略；用户流失败时定期通过 REST 读取余额，避免整个进程退出。
      logger.warn(`用户数据 WebSocket 订阅失败，将继续运行行情策略：${error instanceof Error ? error.message : String(error)}`);
      this.stopUserStream = null;
      this.userDataConnected = false;
    }
    logger.info(`Live trader started for ${this.currentSymbol}`);
    this.emitUpdate();
  }

  private processStrategyCandle(strategyId: "gushi-ma" | "macd-kdj-momentum", candle: Candle): StrategyEvaluation | null {
    if (strategyId === "gushi-ma") return this.strategy.process(candle);
    const snapshot = evaluateMacdKdj([...this.candles], defaultMacdKdjConfig);
    this.latestMacdKdj = snapshot;
    if (!snapshot) return null;
    const buy = shouldBuyMacdKdj(snapshot, defaultMacdKdjConfig);
    const sell = shouldSellMacdKdj(snapshot);
    const signal = { buy: buy ? "MACD_KDJ_BUY" : null, sell: sell ? "MACD_KDJ_EXIT" : null, ...(buy ? { buyReason: `MACD/KDJ 共振评分 ${snapshot.score}/10` } : {}), ...(sell ? { sellReason: "MACD 动能衰竭并跌破 EMA20" } : {}) } as unknown as DataStrategySignal;
    return { context: { currentPrice: candle.close, prevClose: candle.close, prev2Close: candle.close, prevOpen: candle.open, prevLow: candle.low, prevHigh: candle.high, ma20: snapshot.ema20, ma60: snapshot.ema20, ma120: snapshot.ema20, prevMA120: snapshot.ema20, ma120_6: snapshot.ema20, prevMA60: snapshot.ema20, ma60_3: snapshot.ema20, ma60_4: snapshot.ema20, ma60_5: snapshot.ema20, ma60_6: snapshot.ema20, prevBias60: 0, bias60: 0, volumeConfirm: snapshot.volumeConfirmed, resistance: candle.high, support: candle.low }, signal, trendFilter: snapshot.hardConditions.emaTrend, entrySignal: buy };
  }

  /** 处理一根已收盘 K 线；未收盘更新不会进入策略。 */
  public async onClosedCandle(candle: Candle): Promise<void> {
    if (candle.timestamp < this.lastCandleTimestamp) return;
    if (candle.timestamp === this.lastCandleTimestamp) {
      // 同一根 K 线的增量更新：刷新当前蜡烛；若这是收盘确认（isClosed 由 false 变 true）且尚未评估过，必须触发策略。
      const lastIndex = this.candles.length - 1;
      if (this.candles[lastIndex]?.timestamp === candle.timestamp) this.candles[lastIndex] = candle;
      else this.candles.push(candle);
      this.latestCandle = candle;
      if (!candle.isClosed || candle.timestamp <= this.lastEvaluatedCandleTimestamp) { this.emitUpdate(); return; }
    } else {
      this.lastCandleTimestamp = candle.timestamp;
      this.candles.push(candle);
      this.latestCandle = candle;
      if (!candle.isClosed) { this.emitUpdate(); return; }
    }
    this.lastEvaluatedCandleTimestamp = candle.timestamp;
    const gushi = this.processStrategyCandle("gushi-ma", candle);
    const macdKdj = this.processStrategyCandle("macd-kdj-momentum", candle);
    if (gushi) this.strategyEvaluations["gushi-ma"] = gushi;
    if (macdKdj) this.strategyEvaluations["macd-kdj-momentum"] = macdKdj;
    const entryStrategyId = this.activeStrategyIds.find((id) => this.strategyEvaluations[id]?.entrySignal && this.strategyEvaluations[id]?.signal.buy !== null);
    const entryEvaluation = entryStrategyId ? this.strategyEvaluations[entryStrategyId] : null;
    const exitEvaluation = this.positionStrategyId ? this.strategyEvaluations[this.positionStrategyId] : null;
    this.latestCandle = candle;
    this.latestEvaluation = exitEvaluation ?? entryEvaluation ?? gushi ?? macdKdj;
    this.emitUpdate();

    await this.withTradeLock(async () => {
      if (this.position) {
        // 先用此前峰值评估止损，再更新峰值，避免同根 K 线先高后低的乐观假设。
        const riskExit = this.evaluatePositionRisk(candle);
        if (riskExit) { await this.closePosition(riskExit); return; }
        if (exitEvaluation?.signal.sell) { await this.closePosition(exitEvaluation.signal.sell); return; }
        this.position.peakPrice = Math.max(this.position.peakPrice, candle.high);
      }

      const wantsEntry = this.automationEnabled && !this.position && entryStrategyId !== undefined && entryEvaluation !== null
        && this.riskManager.canEnter(this.candles.length - 1, this.options.config.cooldownBars);
      if (!wantsEntry || !entryStrategyId || !entryEvaluation?.signal.buy) return;
      const review = await this.runAiReview(candle, entryEvaluation, true);
      if (this.options.aiAdvisor?.enabled && !review?.allowEntry) {
        logger.info(`AI 未放行 ${entryStrategyId} 本次策略入场`);
        return;
      }
      await this.openPosition(candle.close, entryEvaluation.signal.buy, undefined, this.options.autoLeverage ?? 3, undefined, entryStrategyId);
    });
  }

  /** 将必要的行情、策略和非敏感持仓摘要交给 LangChain，不传递任何 API 凭证。 */
  private async runAiReview(
    candle: Candle,
    evaluation: StrategyEvaluation,
    force: boolean,
    tradeIntent?: import("../ai/ai-types.js").AiTradeIntent,
  ): Promise<AiValidation | null> {
    const advisor = this.options.aiAdvisor;
    if (!advisor) return null;
    const input: AiReviewInput = {
      symbol: this.currentSymbol,
      platform: this.options.platform ?? "okx",
      mode: this.options.mode ?? "unknown",
      candle,
      recentCandles: this.candles.slice(-30),
      evaluation,
      position: this.position ? { ...this.position } : null,
      recentOrders: this.options.getRecentOrders?.() ?? [],
      ...(tradeIntent ? { tradeIntent } : {}),
    };
    const result = await advisor.review(input, force);
    if (!result) return null;
    this.aiValidation = result;
    this.aiHistory.unshift({ ...result, evidence: [...result.evidence], risks: [...result.risks] });
    if (this.aiHistory.length > 30) this.aiHistory.length = 30;
    await this.persistSafely("AI 审核", () => this.options.onAiReview?.(input, result));
    this.emitUpdate();
    return result;
  }

  private async openPosition(price: number, reason: string, manualMarginAmount?: number, leverage?: number, contracts?: number, strategyId: "gushi-ma" | "macd-kdj-momentum" = "gushi-ma"): Promise<void> {
    const balances = await this.client.getBalances();
    const quote = balances.find((balance) => balance.asset === this.currentQuoteAsset);
    // quoteAmount 语义：永续=保证金（名义=保证金×杠杆，由 marketBuy 换算），现货=花费金额。
    const quoteAmount = manualMarginAmount !== undefined ? manualMarginAmount : (quote?.free ?? 0) * this.options.positionFraction;
    if (manualMarginAmount !== undefined && manualMarginAmount > (quote?.free ?? 0)) throw new Error(`保证金超过可用 ${this.currentQuoteAsset}：${manualMarginAmount}`);
    if (leverage && this.client.setLeverage) await this.client.setLeverage(this.currentSymbol, leverage);
    const fill = await this.executor.buyWithQuote(quoteAmount, leverage, contracts);
    if (fill.executedQuantity <= 0 || fill.averagePrice <= 0) throw new Error("交易所买单没有成交");
    this.position = { side: "long", entryPrice: fill.averagePrice || price, quantity: fill.executedQuantity, entryTimestamp: fill.transactTime, entryBarIndex: this.candles.length - 1, peakPrice: fill.averagePrice || price };
    this.positionStrategyId = strategyId;
    this.entryOrderId = fill.orderId;
    this.lastAction = { strategyId, exchangeOrderId: fill.orderId, side: "BUY", quantity: fill.executedQuantity, price: fill.averagePrice || price, reason, timestamp: fill.transactTime };
    await this.persistSafely("买入订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
    logger.info(`BUY ${this.currentSymbol} ${fill.executedQuantity} at ${fill.averagePrice} (${reason})`);
    this.emitUpdate();
  }

  private evaluatePositionRisk(candle: Candle): string | null {
    if (!this.position) return null;
    if (this.positionStrategyId === "macd-kdj-momentum" && this.latestMacdKdj) {
      const snapshot = this.latestMacdKdj;
      const hardStop = this.position.entryPrice - snapshot.atr * defaultMacdKdjConfig.atrStopMultiplier;
      const activated = this.position.peakPrice >= this.position.entryPrice * (1 + this.options.config.trailingActivationProfit);
      const trailingStop = this.position.peakPrice - snapshot.atr * defaultMacdKdjConfig.atrTrailingMultiplier;
      if (candle.low <= hardStop) return "MACD-KDJ ATR 固定止损";
      if (activated && candle.low <= trailingStop) return "MACD-KDJ ATR 移动止损";
      return null;
    }
    const riskExit = evaluateRiskExit(candle, this.position, this.options.config);
    return riskExit?.reason ?? null;
  }

  private async closePosition(reason: string): Promise<void> {
    if (!this.position) return;
    const position = this.position;
    const fill = await this.executor.sellQuantity(position.quantity);
    if (fill.executedQuantity > 0) {
      const realizedProfit = (fill.averagePrice - position.entryPrice) * fill.executedQuantity;
      const realizedProfitPercent = position.entryPrice > 0 ? ((fill.averagePrice - position.entryPrice) / position.entryPrice) * 100 : 0;
      const remaining = position.quantity - fill.executedQuantity;
      if (remaining > 1e-12) {
        // 部分成交：保留剩余持仓继续受止损保护，不当作已平仓。
        logger.warn(`平仓部分成交 ${fill.executedQuantity}/${position.quantity}，剩余 ${remaining} 继续持有`);
        this.position = { ...position, quantity: remaining };
      } else {
        this.position = null;
      }
      this.riskManager.registerExit(this.candles.length - 1);
      this.lastAction = { strategyId: this.positionStrategyId ?? "gushi-ma", exchangeOrderId: fill.orderId, side: "SELL", quantity: fill.executedQuantity, price: fill.averagePrice, reason, timestamp: fill.transactTime, ...(this.entryOrderId ? { entryOrderId: this.entryOrderId } : {}), realizedProfit, realizedProfitPercent };
      if (!this.position) {
        this.positionStrategyId = null;
        this.entryOrderId = null;
      }
      await this.persistSafely("卖出订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
      logger.info(`SELL ${this.currentSymbol} ${fill.executedQuantity} at ${fill.averagePrice} (${reason})`);
      this.emitUpdate();
    }
  }

  private async persistSafely(label: string, operation: () => void | Promise<void> | undefined): Promise<void> {
    try {
      await operation();
    } catch (error) {
      logger.error(`${label}已成交/生成，但 PostgreSQL 保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 重启时可选择接管已有 BTC；默认关闭，避免误接管人工持仓。 */
  private async syncExistingPosition(markPrice: number): Promise<void> {
    if (this.currentSymbol.endsWith("-SWAP")) {
      const positions = await this.client.getPositions(this.currentSymbol);
      const long = positions.find((item) => item.symbol === this.currentSymbol && item.side === "long" && item.quantity > 0);
      if (long) {
        const entryPrice = long.entryPrice > 0 ? long.entryPrice : markPrice;
        this.position = { side: "long", entryPrice, quantity: long.quantity, entryTimestamp: Date.now(), entryBarIndex: this.candles.length - 1, peakPrice: Math.max(markPrice, entryPrice) };
        logger.warn(`Adopted existing SWAP long position ${long.quantity} @ ${entryPrice}`);
      }
      return;
    }
    const rules = await this.client.getSymbolRules(this.currentSymbol);
    const balances = await this.client.getBalances();
    const base = balances.find((balance) => balance.asset === rules.baseAsset);
    const quantity = base?.free ?? 0;
    if (quantity >= rules.minQuantity) {
      this.position = { side: "long", entryPrice: markPrice, quantity, entryTimestamp: Date.now(), entryBarIndex: this.candles.length - 1, peakPrice: markPrice };
      logger.warn(`Adopted existing ${rules.baseAsset} balance as a position; entry price is marked at current price`);
    }
  }

  private async refreshPositionFromBalance(): Promise<void> {
    if (!this.position) return;
    try {
      if (this.currentSymbol.endsWith("-SWAP")) {
        // 永续持仓以交易所 positions 为准，绝不能用现货余额判断（开仓后现货余额通常为 0）。
        const positions = await this.client.getPositions(this.currentSymbol);
        const long = positions.find((item) => item.symbol === this.currentSymbol && item.side === "long" && item.quantity > 0);
        if (!long) {
          logger.warn("交易所已无多头持仓，本地持仓同步清除");
          this.position = null;
          this.positionStrategyId = null;
          this.entryOrderId = null;
        } else {
          this.position.quantity = long.quantity;
        }
        this.emitUpdate();
        return;
      }
      const rules = await this.client.getSymbolRules(this.currentSymbol);
      const balances = await this.client.getBalances();
      const base = balances.find((balance) => balance.asset === rules.baseAsset);
      const quantity = base?.free ?? 0;
      if (quantity < rules.minQuantity) this.position = null;
      else this.position.quantity = quantity;
      this.emitUpdate();
    } catch (error) {
      // 同步失败时保留本地持仓，避免误清导致止损失效或重复开仓。
      logger.warn(`持仓同步失败，保留本地状态：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 返回页面所需的策略状态；不暴露 API 密钥或原始交易客户端。 */
  public getStatus(): LiveTraderStatus {
    return {
      position: this.position ? { ...this.position } : null,
      latestCandle: this.latestCandle ? { ...this.latestCandle } : null,
      latestEvaluation: this.latestEvaluation,
      candleCount: this.candles.length,
      lastAction: this.lastAction ? { ...this.lastAction } : null,
      lastCandleTimestamp: this.lastCandleTimestamp,
      marketConnected: this.marketConnected,
      userDataConnected: this.userDataConnected,
      recentCandles: this.candles.slice(-120).map((candle) => ({ ...candle })),
      aiValidation: this.aiValidation ? {
        ...this.aiValidation,
        evidence: [...this.aiValidation.evidence],
        risks: [...this.aiValidation.risks],
      } : null,
      aiHistory: this.aiHistory.map((item) => ({ ...item, evidence: [...item.evidence], risks: [...item.risks] })),
      enabledStrategyIds: this.activeStrategyIds,
      positionStrategyId: this.positionStrategyId,
      strategyEvaluations: { ...this.strategyEvaluations },
    };
  }

  private emitUpdate(): void {
    const callback = this.options.onUpdate;
    if (!callback) return;
    void Promise.resolve(callback(this.getStatus())).catch((error: unknown) => {
      logger.warn(`仪表盘状态更新失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  public async stop(): Promise<void> {
    if (this.stopMarketStream) await this.stopMarketStream();
    if (this.stopUserStream) await this.stopUserStream();
    this.marketConnected = false;
    this.userDataConnected = false;
    this.stopMarketStream = null;
    this.stopUserStream = null;
  }
}
