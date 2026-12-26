/**
 * 实盘交易器：收盘 K 线触发策略评估、AI 审核、串行锁下单、止损与持仓同步。
 *  * 主要 class：LiveTrader。口径：只吃已收盘 K 线；先评估止损再更新峰值；
 *  * 手动/自动共用串行锁防并发重复下单；订单状态以交易所返回为准。
 */
import type { StrategyConfig } from "../config/strategy.config.js";
import type { Candle, GushiBuySignal, Position, StrategySignal as DataStrategySignal } from "../data/types.js";
import { evaluateRiskExit, RiskManager } from "../risk/risk-manager.js";
import type { TradingClient } from "../exchange/trading-types.js";
import { OrderExecutor } from "../exchange/order-executor.js";
import { logger } from "../utils/logger.js";
import type { StrategyEvaluation } from "../strategies/strategy.js";
import { defaultMacdKdjConfig } from "../strategies/macd-kdj/macd-kdj-config.js";
import type { AiReviewInput, AiValidation } from "../ai/ai-types.js";
import { LangChainAdvisor } from "../ai/langchain-advisor.js";
import type { LiveTraderAction, LiveTraderOptions, LiveTraderStatus } from "./live-trader-types.js";
import { TradeLock } from "../utils/trade-lock.js";
import { LiveStrategyEvaluator } from "./live-strategy-evaluator.js";
import { ChartInterval } from "../exchange/interval.js";
import { GlobalTradingSettingsModel, type CloseKind, type GlobalTradingSettings, type TradeSource } from "../control/global-trading-settings.js";
import { EntrySizer } from "../math-models/entry-sizer.js";
import { SigmoidBalanceLayer } from "../math-models/sigmoid-balance.js";
import { EmaFractalRules } from "../strategies/ema-fractal/ema-fractal-rules.js";

export type { LiveTraderAction, LiveTraderOptions, LiveTraderStatus } from "./live-trader-types.js";

/** 当前运行实例下发的执行参数：仓位/杠杆/止损 + OU/MACD+KDJ 入场条件 + 卡尔曼开关。 */
export interface LiveStrategyParams {
  positionFraction: number;
  leverage: number;
  stopLossPct: number;
  trailingStopPct: number;
  ouLookbackBars?: number;
  ouEntryZ?: number;
  ouExitZ?: number;
  ouMaxHalfLifeBars?: number;
  macdKdjVolumeMultiplier?: number;
  macdKdjKdjOversold?: number;
  macdKdjJOversold?: number;
  macdKdjRequireDifPositive?: boolean;
  macdKdjRequireKdjOversold?: boolean;
  kalmanSmoothing?: boolean;
  /** 实例交易方向：缺失=只做多（存量行为不变），both/short 才允许空头入场。 */
  direction?: "long" | "short" | "both";
  /** 葛氏均线/阈值（仅 gushi-ma）：缺失=全局默认 20/60/120/1.1/0.08/0.12。 */
  gushiFastMA?: number;
  gushiMidMA?: number;
  gushiSlowMA?: number;
  gushiVolumeMultiplier?: number;
  gushiG4BiasThreshold?: number;
  gushiG5BiasThreshold?: number;
}

/** 将回测策略接到交易所收盘 K 线，订单状态仍以交易所返回为准。 */
export class LiveTrader {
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
  /** 是否已完成启动且行情订阅有效；供仪表盘判断初始化是否真正恢复。 */
  private started = false;
  private aiValidation: AiValidation | null = null;
  private readonly aiHistory: AiValidation[] = [];
  private entryOrderId: string | null = null;
  private manualReviewFingerprint: string | null = null;
  private manualReviewResult: AiValidation | null = null;
  private automationEnabled = false;
  private readonly enabledStrategyIds = new Set<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal">();
  /**
   * 当前运行实例的执行参数（仓位比例/杠杆/止损），由仪表盘按启用实例下发。
   * 未下发时全部回退全局配置，默认实例参数与全局一致，行为不回退。
   */
  private readonly strategyParams: Partial<Record<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", LiveStrategyParams>> = {};
  private readonly strategyEvaluations: Partial<Record<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", StrategyEvaluation>> = {};
  private positionStrategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal" | null = null;
  private readonly tradeLock = new TradeLock();
  /**
   * 生命周期串行链：启动、周期/交易对切换、停止全部排队执行。
   * 后台自动重试与用户手动切换即使同时发生，也不会重复订阅或互相拆流。
   */
  private lifecycleChain: Promise<void> = Promise.resolve();
  private readonly evaluator: LiveStrategyEvaluator;
  /** 全局策略控制设置（设置页开关）：仪表盘启动时加载下发，改动即时同步。 */
  private globalSettings: GlobalTradingSettings = GlobalTradingSettingsModel.defaults();
  /** 最近一次拦截通知键（原因+K线时间）：同一根 K 线同一原因只通知一次，防日志刷屏。 */
  private lastBlockedKey = "";

  /** 交易串行锁入口：手动/自动/平仓排队执行，杜绝并发重复下单。 */
  private withTradeLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.tradeLock.run(operation);
  }

  public constructor(
    private readonly client: TradingClient,
    private readonly options: LiveTraderOptions,
  ) {
    this.evaluator = new LiveStrategyEvaluator(options.config);
    this.currentSymbol = options.symbol;
    this.currentQuoteAsset = options.quoteAsset;
    this.executor = new OrderExecutor(client, this.currentSymbol);
  }

  /** 生命周期操作统一入队；单次失败不堵死后续操作，错误仍抛给本次调用方。 */
  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.catch(() => undefined).then(operation);
    this.lifecycleChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 切换 K 线周期（含 1m）；串行执行，失败回滚到原周期，不留半死状态。 */
  public switchInterval(interval: string, historyLimit = ChartInterval.HISTORY_LIMIT): Promise<void> {
    return this.enqueueLifecycle(() => this.switchIntervalLocked(interval, historyLimit));
  }

  private async switchIntervalLocked(interval: string, historyLimit: number): Promise<void> {
    // 先校验再动任何状态：非法周期直接明确报错，旧行情流保持不动。
    const normalized = ChartInterval.normalize(interval);
    if (this.enabledStrategyIds.has("macd-kdj-momentum") && !/^(5m|15m)$/.test(normalized)) throw new Error("MACD + KDJ 策略只支持 5m 或 15m 周期，请先停用该策略再切换");
    if (this.enabledStrategyIds.has("ou-mean-reversion") && !/^(1h|4h|1d|1w)$/.test(normalized)) throw new Error("OU 均值回归只支持 1h / 4h / 1d / 1w 周期，请先停用该策略再切换");
    if (this.enabledStrategyIds.has("ema-fractal") && !/^(5m|15m|1h)$/.test(normalized)) throw new Error("EMA+威廉分型只支持 5m / 15m / 1h 周期（定版默认 5m），请先停用该策略再切换");
    const previousInterval = this.client.interval ?? "1d";
    if (normalized === previousInterval && this.started) return;
    // 预加载新周期历史：拉不到就报错且不拆旧流（旧实现先拆流清数据、失败后界面全空）。
    try {
      await this.client.loadCandles(this.currentSymbol, normalized, historyLimit);
    } catch (error) {
      throw new Error(`切换到 ${normalized} 失败：加载历史 K 线出错（${error instanceof Error ? error.message : String(error)}），已保留原周期 ${previousInterval}`);
    }
    try {
      await this.restartStreams(normalized, historyLimit);
    } catch (error) {
      // 新周期启动失败则回滚原周期，尽量恢复行情；回滚也失败时把两个错误都报清。
      try {
        await this.restartStreams(previousInterval, historyLimit);
      } catch (rollbackError) {
        throw new Error(`切换到 ${normalized} 失败（${error instanceof Error ? error.message : String(error)}），且回滚 ${previousInterval} 也失败（${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}），请重启后端`);
      }
      throw new Error(`切换到 ${normalized} 失败（${error instanceof Error ? error.message : String(error)}），已回滚原周期 ${previousInterval}`);
    }
  }

  /** 拆旧行情/用户流并按新周期重建；用户流必须一起拆，否则每次切换泄漏一条。 */
  private async restartStreams(interval: string, historyLimit: number): Promise<void> {
    if (this.stopMarketStream) await this.stopMarketStream();
    if (this.stopUserStream) await this.stopUserStream();
    this.stopMarketStream = null;
    this.stopUserStream = null;
    this.marketConnected = false;
    this.userDataConnected = false;
    this.client.setInterval?.(interval);
    this.evaluator.reset(this.options.config);
    this.candles.length = 0;
    this.latestCandle = null;
    this.latestEvaluation = null;
    this.lastCandleTimestamp = 0;
    this.lastEvaluatedCandleTimestamp = 0;
    this.started = false;
    // 已在生命周期队列内，必须调用 Locked 版本，不能再入队等自己。
    await this.startLocked(historyLimit);
  }

  /** 切换交易对；与后台重试/周期切换共用生命周期队列，避免并发拆建订阅。 */
  public switchSymbol(symbol: string, historyLimit = 300): Promise<void> {
    return this.enqueueLifecycle(() => this.switchSymbolLocked(symbol, historyLimit));
  }

  private async switchSymbolLocked(symbol: string, historyLimit = 300): Promise<void> {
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
    this.evaluator.reset(this.options.config);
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
    this.started = false;
    await this.startLocked(historyLimit);
  }

  public get symbol(): string { return this.currentSymbol; }
  /** 交易服务是否已成功启动；后台重试据此决定是否停止重试。 */
  public get isStarted(): boolean { return this.started; }
  public get isAutomationEnabled(): boolean { return this.automationEnabled; }
  public get activeStrategyIds(): Array<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal"> { return [...this.enabledStrategyIds]; }
  public get strategyNames(): Record<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", string> { return { "gushi-ma": "葛氏八法则 · MA 趋势", "macd-kdj-momentum": "MACD + KDJ 动量策略", "ou-mean-reversion": "OU 均值回归 · 震荡", "ema-fractal": "EMA20/50/100 + 威廉分型 · 5分钟" }; }
  public setAutomationStrategies(strategyIds: Array<"gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal">): void {
    this.enabledStrategyIds.clear();
    for (const id of strategyIds) this.enabledStrategyIds.add(id);
    this.automationEnabled = this.enabledStrategyIds.size > 0;
    this.emitUpdate();
  }
  public setAutomationEnabled(enabled: boolean): void { this.setAutomationStrategies(enabled ? ["gushi-ma"] : []); }
  /**
   * 下发某策略类型当前运行实例的执行参数；传 null 清除并回退全局配置。
   * 只影响之后的自动入场与持仓止损评估，不改已开仓位的入场价/数量。
   */
  public setStrategyParams(strategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", params: LiveStrategyParams | null): void {
    if (params) this.strategyParams[strategyId] = params;
    else delete this.strategyParams[strategyId];
    // 卡尔曼信号平滑是实例级开关（数学模型预处理层，策略无关）：
    // 按当前运行实例下发到评估器；无运行实例时关闭。切换后重放已收盘
    // 历史重建该策略状态，保证信号输入全程同口径（全平滑或全原始）。
    // 葛氏均线/阈值是实例级参数（进化晋升后同口径生效）：仅 gushi-ma 下发，
    // 无运行实例时清除覆盖回退全局默认；变化后重放历史重建增量状态。
    if (strategyId === "gushi-ma") {
      const overrides = params ? {
        fastMA: params.gushiFastMA ?? 20,
        midMA: params.gushiMidMA ?? 60,
        slowMA: params.gushiSlowMA ?? 120,
        volumeMultiplier: params.gushiVolumeMultiplier ?? 1.1,
        g4BiasThreshold: params.gushiG4BiasThreshold ?? 0.08,
        g5BiasThreshold: params.gushiG5BiasThreshold ?? 0.12,
      } : null;
      if (this.evaluator.setGushiOverrides(overrides)) {
        for (const candle of this.candles) {
          if (candle.isClosed === false) continue;
          const evaluation = this.processStrategyCandle(strategyId, candle);
          if (evaluation) this.strategyEvaluations[strategyId] = evaluation;
        }
        logger.info(`葛氏均线/阈值已${overrides ? `下发实例参数 ${overrides.fastMA}/${overrides.midMA}/${overrides.slowMA}` : "恢复全局默认"}，已重放 ${this.candles.length} 根历史重建状态`);
      }
    }
    const kalmanSmoothing = params?.kalmanSmoothing === true;
    if (this.evaluator.setKalmanSmoothing(strategyId, kalmanSmoothing)) {
      for (const candle of this.candles) {
        if (candle.isClosed === false) continue;
        const evaluation = this.processStrategyCandle(strategyId, candle);
        if (evaluation) this.strategyEvaluations[strategyId] = evaluation;
      }
      logger.info(`卡尔曼信号平滑（${strategyId}）已${kalmanSmoothing ? "开启（信号输入经卡尔曼平滑，成交/止损仍用真实价）" : "关闭（信号输入恢复原始 K 线）"}，已重放 ${this.candles.length} 根历史重建状态`);
    }
  }
  /** 下发全局设置（设置页改动/启动加载）：只影响之后的下单判定，不动已有持仓。 */
  public setGlobalSettings(settings: GlobalTradingSettings): void {
    // 卡尔曼平滑不在全局设置里：它是策略实例级开关（见 setStrategyParams），
    // 数学模型预处理层与策略解耦，不绑某个策略类型。
    this.globalSettings = { ...settings };
    this.emitUpdate();
  }
  public get quoteAsset(): string { return this.currentQuoteAsset; }

  /** 拦截通知：日志 + 回调仪表盘写活动记录；同一根 K 线同一原因只报一次。 */
  private notifyBlocked(detail: string): void {
    const key = `${this.lastEvaluatedCandleTimestamp}:${detail}`;
    if (key === this.lastBlockedKey) return;
    this.lastBlockedKey = key;
    logger.warn(`下单被全局设置拦截：${detail}`);
    try { this.options.onTradeBlocked?.(detail); } catch { /* 日志回调失败不影响交易主流程 */ }
  }

  /** 手动交易入口，供受控 Dashboard 操作使用。 */
  public async reviewManualBuy(input: { leverage: number; marginAmount: number; contracts?: number; direction?: "long" | "short" }): Promise<AiValidation | null> {
    const direction = input.direction ?? "long";
    const guard = GlobalTradingSettingsModel.checkEntry(this.globalSettings, "manual", input.marginAmount, input.leverage, 0, direction);
    if (!guard.allowed) throw new Error(guard.reason ?? "手动开仓被全局设置拦截");
    if (this.position) throw new Error(`当前已有${this.position.side === "short" ? "空" : "多"}头持仓，不能重复开仓（反手须先平仓）`);
    if (!Number.isInteger(input.leverage) || input.leverage < 1 || input.leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(input.marginAmount) || input.marginAmount <= 0) throw new Error("保证金金额必须大于 0");
    const balances = await this.client.getBalances();
    const availableBalance = balances.find((balance) => balance.asset === this.currentQuoteAsset)?.free ?? 0;
    if (input.marginAmount > availableBalance) throw new Error(`保证金超过可用 ${this.currentQuoteAsset}：${input.marginAmount}`);
    const latestPrice = await this.client.getLatestPrice(this.currentSymbol);
    const intent = { side: direction === "short" ? "SELL" as const : "BUY" as const, leverage: input.leverage, marginAmount: input.marginAmount, availableBalance, latestPrice, notionalValue: input.marginAmount * input.leverage, ...(input.contracts !== undefined ? { contracts: input.contracts } : {}) };
    const result = await this.reviewLatest(intent);
    this.manualReviewFingerprint = JSON.stringify(input);
    this.manualReviewResult = result;
    return result;
  }

  public async manualBuy(input: { leverage: number; marginAmount: number; contracts?: number; direction?: "long" | "short" }): Promise<void> {
    return this.withTradeLock(() => this.manualBuyLocked(input));
  }

  /** 手动开空：与开多同一 AI 审核指纹口径（方向进指纹，审多不能下空）。 */
  public async manualShort(input: { leverage: number; marginAmount: number; contracts?: number }): Promise<void> {
    return this.manualBuy({ ...input, direction: "short" });
  }

  private async manualBuyLocked(input: { leverage: number; marginAmount: number; contracts?: number; direction?: "long" | "short" }): Promise<void> {
    const direction = input.direction ?? "long";
    if (this.position) throw new Error(`当前已有${this.position.side === "short" ? "空" : "多"}头持仓，不能重复开仓（反手须先平仓）`);
    if (this.options.aiAdvisor?.enabled && (this.manualReviewFingerprint !== JSON.stringify(input) || !this.manualReviewResult || this.manualReviewResult.source === "error" || !this.manualReviewResult.positionSizingApproved)) throw new Error("本次下单参数尚未通过 AI 仓位审核，已阻止手动下单");
    if (!Number.isInteger(input.leverage) || input.leverage < 1 || input.leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(input.marginAmount) || input.marginAmount <= 0) throw new Error("保证金金额必须大于 0");
    await this.openPosition(this.latestCandle?.close ?? 0, `${direction === "short" ? "manual-short 开空" : "manual-buy 开多"} · ${input.leverage}x · ${input.marginAmount} USDT`, input.marginAmount, input.leverage, input.contracts, "gushi-ma", "manual", direction);
  }

  /** 手动平仓（平多/平空按当前持仓方向）；manualSell 为存量别名。 */
  public async manualSell(): Promise<void> {
    return this.withTradeLock(async () => {
      if (!this.position) throw new Error("当前没有可平仓的持仓");
      const guard = GlobalTradingSettingsModel.checkClose(this.globalSettings, "manual", this.position.side);
      if (!guard.allowed) throw new Error(guard.reason ?? "手动平仓被全局设置拦截");
      await this.closePosition(this.position.side === "short" ? "manual-close-short 平空" : "manual-sell 平多", "manual");
    });
  }

  /** 手动审核最近一根已收盘 K 线，不触发下单。 */
  public async reviewLatest(intent?: import("../ai/ai-types.js").AiTradeIntent): Promise<AiValidation | null> {
    const closedCandle = [...this.candles].reverse().find((candle) => candle.isClosed !== false) ?? this.latestCandle;
    if (!closedCandle || !this.latestEvaluation) throw new Error("暂无可审核的已收盘 K 线或策略评估");
    return this.runAiReview(closedCandle, this.latestEvaluation, true, intent);
  }

  /**
   * 启动交易服务；重复调用只入队一次有效启动，已启动时直接返回。
   * 与手动切换/停止串行，避免后台重试时重复订阅行情和账户流。
   */
  public start(historyLimit = 300): Promise<void> {
    return this.enqueueLifecycle(() => this.startLocked(historyLimit));
  }

  /** 真正执行启动：先清理上次失败残留，再加载规则/历史并建立订阅。 */
  private async startLocked(historyLimit = 300): Promise<void> {
    if (this.started) return;
    try {
      // 上次可能在历史加载后、订阅前失败；重试前清掉半成品状态，防 K 线重复叠加。
      if (this.stopMarketStream) await this.stopMarketStream();
      if (this.stopUserStream) await this.stopUserStream();
      this.stopMarketStream = null;
      this.stopUserStream = null;
      this.marketConnected = false;
      this.userDataConnected = false;
      this.candles.length = 0;
      this.latestCandle = null;
      this.latestEvaluation = null;
      this.lastCandleTimestamp = 0;
      this.lastEvaluatedCandleTimestamp = 0;
      delete this.strategyEvaluations["gushi-ma"];
      delete this.strategyEvaluations["macd-kdj-momentum"];
      delete this.strategyEvaluations["ou-mean-reversion"];
      delete this.strategyEvaluations["ema-fractal"];
      this.evaluator.reset(this.options.config);
    } catch (error) {
      throw new Error(`清理上次启动残留失败：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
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
      const ou = this.processStrategyCandle("ou-mean-reversion", candle);
      const emaFractal = this.processStrategyCandle("ema-fractal", candle);
      if (gushi) this.strategyEvaluations["gushi-ma"] = gushi;
      if (macdKdj) this.strategyEvaluations["macd-kdj-momentum"] = macdKdj;
      if (ou) this.strategyEvaluations["ou-mean-reversion"] = ou;
      if (emaFractal) this.strategyEvaluations["ema-fractal"] = emaFractal;
      this.latestEvaluation = gushi ?? macdKdj ?? ou ?? emaFractal;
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
    this.started = true;
    logger.info(`Live trader started for ${this.currentSymbol}`);
    this.emitUpdate();
    } catch (error) {
      // 任一步失败都拆掉可能已建立的订阅并复位，后台下次重试从干净状态开始。
      this.started = false;
      this.marketConnected = false;
      this.userDataConnected = false;
      const stopMarket = this.stopMarketStream;
      const stopUser = this.stopUserStream;
      this.stopMarketStream = null;
      this.stopUserStream = null;
      await Promise.allSettled([stopMarket?.(), stopUser?.()]);
      throw error;
    }
  }

  /** 委托评估器对单策略做收盘评估；口径见 LiveStrategyEvaluator。 */
  private processStrategyCandle(strategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal", candle: Candle): StrategyEvaluation | null {
    const params = this.strategyParams["ou-mean-reversion"];
    const macdParams = this.strategyParams["macd-kdj-momentum"];
    return this.evaluator.process(strategyId, candle, this.candles, {
      lookbackBars: params?.ouLookbackBars ?? 60,
      entryZ: params?.ouEntryZ ?? 2,
      exitZ: params?.ouExitZ ?? 0,
      maxHalfLifeBars: params?.ouMaxHalfLifeBars ?? 30,
    }, {
      // MACD+KDJ 实例入场条件：未下发时逐项回退原硬条件默认值，行为不变。
      volumeMultiplier: macdParams?.macdKdjVolumeMultiplier ?? 1.2,
      kdjOversold: macdParams?.macdKdjKdjOversold ?? 35,
      jOversold: macdParams?.macdKdjJOversold ?? 20,
      requireDifPositive: macdParams?.macdKdjRequireDifPositive ?? true,
      requireKdjOversold: macdParams?.macdKdjRequireKdjOversold ?? true,
    });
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
    const ou = this.processStrategyCandle("ou-mean-reversion", candle);
    const emaFractal = this.processStrategyCandle("ema-fractal", candle);
    if (gushi) this.strategyEvaluations["gushi-ma"] = gushi;
    if (macdKdj) this.strategyEvaluations["macd-kdj-momentum"] = macdKdj;
    if (ou) this.strategyEvaluations["ou-mean-reversion"] = ou;
    if (emaFractal) this.strategyEvaluations["ema-fractal"] = emaFractal;
    // 入场方向由实例 direction 决定：默认只做多；both/short 且策略有做空
    // 规则（目前仅 EMA+分型）才选空头入场，其余策略无做空信号不编造。
    const entryPick = ((): { id: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal"; side: "long" | "short"; signal: string } | null => {
      for (const id of this.activeStrategyIds) {
        const evaluation = this.strategyEvaluations[id];
        if (!evaluation?.entrySignal) continue;
        const direction = this.strategyParams[id]?.direction ?? "long";
        if (direction !== "short" && evaluation.signal.buy) return { id, side: "long", signal: evaluation.signal.buy };
        if (direction !== "long" && evaluation.signal.shortEntry) return { id, side: "short", signal: evaluation.signal.shortEntry };
      }
      return null;
    })();
    const entryStrategyId = entryPick?.id;
    const entryEvaluation = entryStrategyId ? this.strategyEvaluations[entryStrategyId] : null;
    const exitEvaluation = this.positionStrategyId ? this.strategyEvaluations[this.positionStrategyId] : null;
    this.latestCandle = candle;
    this.latestEvaluation = exitEvaluation ?? entryEvaluation ?? gushi ?? macdKdj ?? ou ?? emaFractal;
    this.emitUpdate();

    await this.withTradeLock(async () => {
      if (this.position) {
        // 先用此前有利极值评估止损，再更新极值，避免同根 K 线乐观假设。
        const riskExit = this.evaluatePositionRisk(candle);
        if (riskExit) { await this.closePosition(riskExit, "stopLoss"); return; }
        // 信号平仓只平多（存量 sell 语义）；空头出场走止盈/止损，不被多头信号误平。
        if (this.position.side === "long" && exitEvaluation?.signal.sell) { await this.closePosition(exitEvaluation.signal.sell, "signal"); return; }
        // 反向入场信号持仓期间忽略：出场只走止盈/止损/信号平仓口径，
        // 平仓后下一信号才开反向；手动反手须先平后开，绝不一单净额反手。
        this.position.peakPrice = this.position.side === "short"
          ? Math.min(this.position.peakPrice, candle.low)
          : Math.max(this.position.peakPrice, candle.high);
        // Sigmoid 天平持仓调仓（默认关）：止损/信号平仓优先，之后才按
        // 楔形粉尘阈值加/减仓；调仓失败只记日志不打断收盘评估主流程。
        if (this.globalSettings.sigmoidEnabled && this.automationEnabled) {
          try { await this.rebalancePosition(candle); }
          catch (error) { logger.warn(`Sigmoid 天平调仓失败（保留原仓位）：${error instanceof Error ? error.message : String(error)}`); }
        }
      }

      const wantsEntry = this.automationEnabled && !this.position && entryStrategyId !== undefined && entryEvaluation !== null && entryPick !== null
        && this.riskManager.canEnter(this.candles.length - 1, this.options.config.cooldownBars);
      if (!wantsEntry || !entryStrategyId || !entryEvaluation || !entryPick) return;
      const entrySignalName = entryPick.signal;
      const entrySide = entryPick.side;
      // 全局设置守卫在 AI 审核之前：被拦截就不再浪费审核，原因写日志前端可见。
      const leverage = this.strategyParams[entryStrategyId]?.leverage ?? this.options.autoLeverage ?? 3;
      const balances = await this.client.getBalances();
      const freeQuote = balances.find((balance) => balance.asset === this.currentQuoteAsset)?.free ?? 0;
      // Sigmoid 天平（默认关）：开时入场基数权重=天平目标（封顶实例仓位），
      // 再经 GARCH 缩放/Kelly 取小/VaR 预检（叠加顺序与回测同一口径）；
      // 关时基数=实例固定仓位，行为与加天平前完全一致。
      const instanceCap = this.strategyParams[entryStrategyId]?.positionFraction ?? this.options.positionFraction;
      const sigmoidDecision = this.globalSettings.sigmoidEnabled
        ? SigmoidBalanceLayer.evaluate({
            closes: this.candles.slice(-1000).map((item) => item.close),
            side: entrySide, currentWeight: 0, instanceCap,
            settings: {
              enabled: true, beta: this.globalSettings.sigmoidBeta,
              gamma: this.globalSettings.sigmoidGamma,
              minRebalancePct: this.globalSettings.sigmoidMinRebalancePct,
            },
            holding: false,
          })
        : null;
      // 数学风控定仓（GARCH 只降不升 / Kelly 半 Kelly 上限 / VaR 预检）：
      // 与回测同一 EntrySizer，只管策略入场；拦截写活动日志，降仓也打日志不静默。
      const sizing = EntrySizer.plan({
        settings: this.globalSettings,
        instanceFraction: sigmoidDecision ? sigmoidDecision.targetWeight : instanceCap,
        leverage,
        interval: this.client.interval ?? "1d",
        closes: this.candles.slice(-1000).map((item) => item.close),
        tradeReturns: this.options.getStrategyTradeReturns?.(entryStrategyId) ?? [],
      });
      if (!sizing.allowed) {
        this.notifyBlocked(`${entryStrategyId} 入场信号 ${entrySignalName}：${sizing.blockReason}`);
        return;
      }
      if (sigmoidDecision || sizing.notes.length > 0) {
        const detail = `${entryStrategyId} 入场信号 ${entrySignalName}：${[sigmoidDecision?.note, ...sizing.notes].filter(Boolean).join("；")}`;
        logger.info(`数学风控定仓：${detail}`);
        try { this.options.onRiskNotice?.(detail); } catch { /* 日志回调失败不影响交易主流程 */ }
      }
      const desiredMargin = freeQuote * sizing.marginFraction;
      const guard = GlobalTradingSettingsModel.checkEntry(
        this.globalSettings, "strategy", desiredMargin, leverage, this.options.getDailyPnlUsdt?.() ?? 0, entrySide,
      );
      if (!guard.allowed) { this.notifyBlocked(`${entryStrategyId} 入场信号 ${entrySignalName}：${guard.reason}`); return; }
      if (guard.capped) logger.info(`策略入场保证金按设置上限缩量：${desiredMargin.toFixed(2)} → ${(guard.marginUsdt ?? 0).toFixed(2)} USDT`);
      const review = await this.runAiReview(candle, entryEvaluation, true);
      if (this.options.aiAdvisor?.enabled && !review?.allowEntry) {
        logger.info(`AI 未放行 ${entryStrategyId} 本次策略入场`);
        return;
      }
      await this.openPosition(candle.close, `${entrySignalName} ${entrySide === "short" ? "开空" : "开多"}`, guard.marginUsdt, leverage, undefined, entryStrategyId, "strategy", entrySide);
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
      // 数学模型上下文随审核一起给 AI：只作风险/仓位一致性证据，不创造信号。
      ...(this.options.getAiMathContext ? { mathContext: this.options.getAiMathContext() } : {}),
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

  private async openPosition(price: number, reason: string, manualMarginAmount?: number, leverage?: number, contracts?: number, strategyId: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal" = "gushi-ma", source: TradeSource = "strategy", side: "long" | "short" = "long"): Promise<void> {
    if (this.position) throw new Error(`当前已有${this.position.side === "short" ? "空" : "多"}头持仓，拒绝重复开仓（反手须先平仓）`);
    const balances = await this.client.getBalances();
    const quote = balances.find((balance) => balance.asset === this.currentQuoteAsset);
    // quoteAmount 语义：永续=保证金（名义=保证金×杠杆，由 marketBuy 换算），现货=花费金额。
    const desiredAmount = manualMarginAmount !== undefined ? manualMarginAmount : (quote?.free ?? 0) * (this.strategyParams[strategyId]?.positionFraction ?? this.options.positionFraction);
    // 下单前最后一道统一校验：设置在信号评估后被改动也能拦住；手动只看总开关。
    const guard = GlobalTradingSettingsModel.checkEntry(
      this.globalSettings, source, desiredAmount, leverage ?? 1, this.options.getDailyPnlUsdt?.() ?? 0, side,
    );
    if (!guard.allowed) {
      if (source === "manual") throw new Error(guard.reason ?? "手动开仓被全局设置拦截");
      this.notifyBlocked(`${strategyId} 入场 ${reason}：${guard.reason}`);
      return;
    }
    const quoteAmount = guard.marginUsdt ?? desiredAmount;
    if (manualMarginAmount !== undefined && manualMarginAmount > (quote?.free ?? 0)) throw new Error(`保证金超过可用 ${this.currentQuoteAsset}：${manualMarginAmount}`);
    if (leverage && this.client.setLeverage) await this.client.setLeverage(this.currentSymbol, leverage);
    const fill = side === "short"
      ? await this.executor.openShortWithQuote(quoteAmount, leverage, contracts)
      : await this.executor.buyWithQuote(quoteAmount, leverage, contracts);
    if (fill.executedQuantity <= 0 || fill.averagePrice <= 0) throw new Error(`交易所${side === "short" ? "开空" : "买"}单没有成交`);
    this.position = { side, entryPrice: fill.averagePrice || price, quantity: fill.executedQuantity, entryTimestamp: fill.transactTime, entryBarIndex: this.candles.length - 1, peakPrice: fill.averagePrice || price };
    this.positionStrategyId = strategyId;
    this.entryOrderId = fill.orderId;
    this.lastAction = { strategyId, exchangeOrderId: fill.orderId, side: side === "short" ? "SELL" : "BUY", positionSide: side, quantity: fill.executedQuantity, price: fill.averagePrice || price, reason, timestamp: fill.transactTime };
    await this.persistSafely(side === "short" ? "开空订单" : "买入订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
    logger.info(`${side === "short" ? "OPEN_SHORT 开空" : "BUY 开多"} ${this.currentSymbol} ${fill.executedQuantity} at ${fill.averagePrice} (${reason})`);
    this.emitUpdate();
  }

  /**
   * Sigmoid 天平持仓调仓：收盘判定、突破楔形粉尘阈值才下单（每根收盘至多一次）。
   * 口径：当前权重=估算保证金（数量×现价/杠杆）/估算权益（可用+保证金+未实现），
   * 实盘无本地保证金账本故用市价估算（回测用账面保证金，差异明示）；
   * 加仓走入场守卫（总开关/自动/方向/禁止新开仓/上限缩量），
   * 减仓走信号平仓守卫（禁止平仓/方向），止损永远优先于调仓。
   * GARCH/Kelly/VaR 只作用于入场定仓，调仓目标已封顶实例仓位、不再叠加。
   * 调仓保证金差 <5 USDT 视为粉尘跳过（交易所最小量级），不下碎单。
   */
  private async rebalancePosition(candle: Candle): Promise<void> {
    if (!this.position || !this.positionStrategyId) return;
    if (!this.enabledStrategyIds.has(this.positionStrategyId)) return;
    const position = this.position;
    const strategyId = this.positionStrategyId;
    const params = this.strategyParams[strategyId];
    const leverage = params?.leverage ?? this.options.autoLeverage ?? 3;
    const instanceCap = params?.positionFraction ?? this.options.positionFraction;
    const balances = await this.client.getBalances();
    const freeQuote = balances.find((balance) => balance.asset === this.currentQuoteAsset)?.free ?? 0;
    const direction = position.side === "short" ? -1 : 1;
    const marginEstimate = leverage > 0 ? position.quantity * candle.close / leverage : 0;
    const unrealized = direction * position.quantity * (candle.close - position.entryPrice);
    const equityEstimate = freeQuote + marginEstimate + unrealized;
    if (!(equityEstimate > 0) || !(marginEstimate > 0)) return;
    const decision = SigmoidBalanceLayer.evaluate({
      closes: this.candles.slice(-1000).map((item) => item.close),
      side: position.side, currentWeight: marginEstimate / equityEstimate,
      instanceCap,
      settings: {
        enabled: true, beta: this.globalSettings.sigmoidBeta,
        gamma: this.globalSettings.sigmoidGamma,
        minRebalancePct: this.globalSettings.sigmoidMinRebalancePct,
      },
      holding: true,
    });
    if (!decision.shouldRebalance) return;
    const deltaMargin = decision.weightDiff * equityEstimate;
    if (Math.abs(deltaMargin) < 5) return;
    if (decision.rebalanceSide === "add") {
      const guard = GlobalTradingSettingsModel.checkEntry(
        this.globalSettings, "strategy", deltaMargin, leverage,
        this.options.getDailyPnlUsdt?.() ?? 0, position.side,
      );
      if (!guard.allowed) { this.notifyBlocked(`${strategyId} 天平加仓调仓：${guard.reason}`); return; }
      const margin = Math.min(guard.marginUsdt ?? deltaMargin, freeQuote);
      if (margin < 5) return;
      if (this.client.setLeverage) await this.client.setLeverage(this.currentSymbol, leverage);
      const fill = position.side === "short"
        ? await this.executor.openShortWithQuote(margin, leverage)
        : await this.executor.buyWithQuote(margin, leverage);
      if (fill.executedQuantity <= 0 || fill.averagePrice <= 0) throw new Error("天平加仓调仓单没有成交");
      position.entryPrice = (position.entryPrice * position.quantity + fill.averagePrice * fill.executedQuantity)
        / (position.quantity + fill.executedQuantity);
      position.quantity += fill.executedQuantity;
      this.lastAction = { strategyId, exchangeOrderId: fill.orderId, side: position.side === "short" ? "SELL" : "BUY", positionSide: position.side, quantity: fill.executedQuantity, price: fill.averagePrice, reason: `Sigmoid天平加仓调仓（目标权重 ${(decision.targetWeight * 100).toFixed(1)}%）`, timestamp: fill.transactTime };
      await this.persistSafely("天平加仓调仓订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
      logger.info(`天平加仓调仓 ${this.currentSymbol} +${fill.executedQuantity} @ ${fill.averagePrice}：${decision.note}`);
      try { this.options.onRiskNotice?.(`${strategyId} ${decision.note}`); } catch { /* 日志回调失败不影响交易主流程 */ }
      this.emitUpdate();
      return;
    }
    // 减仓：按目标/当前权重比例部分平仓（reduceOnly 封顶在执行器内）。
    const guard = GlobalTradingSettingsModel.checkClose(this.globalSettings, "signal", position.side);
    if (!guard.allowed) { this.notifyBlocked(`${strategyId} 天平减仓调仓：${guard.reason}`); return; }
    const fraction = Math.min(0.999, Math.max(0, 1 - decision.targetWeight / decision.currentWeight));
    const quantityReduce = position.quantity * fraction;
    if (!(quantityReduce > 0)) return;
    const fill = await this.executor.closeQuantity(position.side, quantityReduce);
    if (fill.executedQuantity <= 0) throw new Error("天平减仓调仓单没有成交");
    const realizedProfit = direction * (fill.averagePrice - position.entryPrice) * fill.executedQuantity;
    const realizedProfitPercent = position.entryPrice > 0
      ? direction * ((fill.averagePrice - position.entryPrice) / position.entryPrice) * 100 : 0;
    position.quantity = Math.max(0, position.quantity - fill.executedQuantity);
    this.lastAction = { strategyId, exchangeOrderId: fill.orderId, side: position.side === "short" ? "BUY" : "SELL", positionSide: position.side, quantity: fill.executedQuantity, price: fill.averagePrice, reason: `Sigmoid天平减仓调仓（目标权重 ${(decision.targetWeight * 100).toFixed(1)}%）`, timestamp: fill.transactTime, realizedProfit, realizedProfitPercent };
    await this.persistSafely("天平减仓调仓订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
    logger.info(`天平减仓调仓 ${this.currentSymbol} -${fill.executedQuantity} @ ${fill.averagePrice} 已实现 ${realizedProfit.toFixed(4)} USDT：${decision.note}`);
    try { this.options.onRiskNotice?.(`${strategyId} ${decision.note}`); } catch { /* 日志回调失败不影响交易主流程 */ }
    this.emitUpdate();
  }

  private evaluatePositionRisk(candle: Candle): string | null {
    if (!this.position) return null;
    // EMA+分型出场只走锁定止盈+15%/止损-10%（同根双触保守先止损），
    // 不走移动止损/信号卖出；收盘根盘中高低点触发、下一动作市价平仓。
    if (this.positionStrategyId === "ema-fractal") {
      return EmaFractalRules.checkExit(candle, this.position.entryPrice, this.position.side)?.reason ?? null;
    }
    if (this.position.side === "long" && this.positionStrategyId === "macd-kdj-momentum" && this.evaluator.latestMacdKdj) {
      const snapshot = this.evaluator.latestMacdKdj;
      const hardStop = this.position.entryPrice - snapshot.atr * defaultMacdKdjConfig.atrStopMultiplier;
      const activated = this.position.peakPrice >= this.position.entryPrice * (1 + this.options.config.trailingActivationProfit);
      const trailingStop = this.position.peakPrice - snapshot.atr * defaultMacdKdjConfig.atrTrailingMultiplier;
      if (candle.low <= hardStop) return "MACD-KDJ ATR 固定止损";
      if (activated && candle.low <= trailingStop) return "MACD-KDJ ATR 移动止损";
      return null;
    }
    // 止损参数优先取持仓所属实例的配置，未下发时用全局策略配置。
    const params = this.positionStrategyId ? this.strategyParams[this.positionStrategyId] : undefined;
    const riskConfig = params
      ? { ...this.options.config, stopLossPct: params.stopLossPct, trailingStopPct: params.trailingStopPct }
      : this.options.config;
    const riskExit = evaluateRiskExit(candle, this.position, riskConfig);
    return riskExit?.reason ?? null;
  }

  private async closePosition(reason: string, kind: CloseKind = "signal"): Promise<void> {
    if (!this.position) return;
    // 平仓前统一校验：信号/止损/手动分开控制，被拦截保留仓位并写日志不静默。
    const guard = GlobalTradingSettingsModel.checkClose(this.globalSettings, kind, this.position.side);
    if (!guard.allowed) {
      if (kind === "manual") throw new Error(guard.reason ?? "手动平仓被全局设置拦截");
      this.notifyBlocked(`${kind === "stopLoss" ? "止损" : "信号"}${this.position.side === "short" ? "平空" : "平多"} ${reason}：${guard.reason}`);
      // 信号平仓被拦时仍更新有利极值，止损保护口径不因拦截而失真。
      if (kind === "signal" && this.latestCandle) {
        this.position.peakPrice = this.position.side === "short"
          ? Math.min(this.position.peakPrice, this.latestCandle.low)
          : Math.max(this.position.peakPrice, this.latestCandle.high);
      }
      return;
    }
    const position = this.position;
    const fill = await this.executor.closeQuantity(position.side, position.quantity);
    if (fill.executedQuantity > 0) {
      // 盈亏镜像：多头 (出-入)×量，空头 (入-出)×量；收益率同理带方向。
      const direction = position.side === "short" ? -1 : 1;
      const realizedProfit = direction * (fill.averagePrice - position.entryPrice) * fill.executedQuantity;
      const realizedProfitPercent = position.entryPrice > 0 ? direction * ((fill.averagePrice - position.entryPrice) / position.entryPrice) * 100 : 0;
      const remaining = position.quantity - fill.executedQuantity;
      if (remaining > 1e-12) {
        // 部分成交：保留剩余持仓继续受止损保护，不当作已平仓。
        logger.warn(`平仓部分成交 ${fill.executedQuantity}/${position.quantity}，剩余 ${remaining} 继续持有`);
        this.position = { ...position, quantity: remaining };
      } else {
        this.position = null;
      }
      this.riskManager.registerExit(this.candles.length - 1);
      this.lastAction = { strategyId: this.positionStrategyId ?? "gushi-ma", exchangeOrderId: fill.orderId, side: position.side === "short" ? "BUY" : "SELL", positionSide: position.side, quantity: fill.executedQuantity, price: fill.averagePrice, reason, timestamp: fill.transactTime, ...(this.entryOrderId ? { entryOrderId: this.entryOrderId } : {}), realizedProfit, realizedProfitPercent };
      if (!this.position) {
        this.positionStrategyId = null;
        this.entryOrderId = null;
      }
      await this.persistSafely(position.side === "short" ? "平空订单" : "卖出订单", () => this.options.onOrder?.(this.lastAction as LiveTraderAction));
      logger.info(`${position.side === "short" ? "CLOSE_SHORT 平空" : "SELL 平多"} ${this.currentSymbol} ${fill.executedQuantity} at ${fill.averagePrice} (${reason}) 已实现 ${realizedProfit.toFixed(4)} USDT`);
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
      const existing = positions.find((item) => item.symbol === this.currentSymbol && item.quantity > 0);
      if (existing) {
        const entryPrice = existing.entryPrice > 0 ? existing.entryPrice : markPrice;
        this.position = { side: existing.side, entryPrice, quantity: existing.quantity, entryTimestamp: Date.now(), entryBarIndex: this.candles.length - 1, peakPrice: existing.side === "short" ? Math.min(markPrice, entryPrice) : Math.max(markPrice, entryPrice) };
        logger.warn(`Adopted existing SWAP ${existing.side} position ${existing.quantity} @ ${entryPrice}`);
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
        const existing = positions.find((item) => item.symbol === this.currentSymbol && item.side === this.position?.side && item.quantity > 0);
        if (!existing) {
          logger.warn(`交易所已无${this.position.side === "short" ? "空" : "多"}头持仓，本地持仓同步清除`);
          this.position = null;
          this.positionStrategyId = null;
          this.entryOrderId = null;
        } else {
          this.position.quantity = existing.quantity;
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
      // 回传 300 根供图表算 MA120（只回 120 根时均线几乎画不出来）。
      recentCandles: this.candles.slice(-300).map((candle) => ({ ...candle })),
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

  /** 停止服务；排在正在进行的启动/切换之后，避免边启动边拆流。 */
  public stop(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      if (this.stopMarketStream) await this.stopMarketStream();
      if (this.stopUserStream) await this.stopUserStream();
      this.started = false;
      this.marketConnected = false;
      this.userDataConnected = false;
      this.stopMarketStream = null;
      this.stopUserStream = null;
    });
  }
}
