/**
 * 仪表盘运行时：装配交易平台、LiveTrader、AI 审核器与 PostgreSQL 仓储，
 * 维护账户/订单/活动/绩效等仪表盘状态，并向 WebSocket 客户端广播。
 * 只做状态聚合与转发，交易决策仍在 LiveTrader 与策略层，此处不下单逻辑。
 */
import { WebSocket } from "ws";
import { createStrategyConfig } from "../config/strategy.config.js";
import { loadCandlesFromCsvContent } from "../data/market-data.js";
import { runBacktest } from "../backtest/backtest-engine.js";
import { CsvCandleParser, HistoryBacktestEngine } from "../backtest/history-backtest.js";
import { EvtTailRisk, GarchVolatility, HistoricalVar, KalmanTrendFilter, KellySizer, MarkovChainModel, OuMeanReversion, SigmoidBalanceLayer, defaultOuConfig } from "../math-models/index.js";
import type { AccountBalance } from "../exchange/trading-types.js";
import { LiveTrader } from "../live/live-trader.js";
import type { LiveTraderAction, LiveTraderStatus } from "../live/live-trader.js";
import type { DashboardActivity, DashboardOrder, DashboardState, StrategyDashboardSummary, StrategyInstanceView } from "./dashboard-types.js";
import { logger } from "../utils/logger.js";
import { createPlatformRuntime, type PlatformRuntime } from "../exchange/platform-factory.js";
import { createLangChainAdvisorConfig, LangChainAdvisor } from "../ai/langchain-advisor.js";
import { AiMathContextBuilder } from "../ai/math-context.js";
import type { AiMathAnalysis } from "../ai/ai-types.js";
import { createPostgresRepository, PostgresRepository } from "../persistence/postgres-repository.js";
import type { PersistedAiReviewRecord, PersistedOrder, StrategyPerformance } from "../persistence/persistence-types.js";
import { DashboardHttp } from "./dashboard-http.js";
import { StrategyInstanceModel, type StrategyInstance, type StrategyType } from "../strategies/strategy-instance.js";
import { EmaFractalRules } from "../strategies/ema-fractal/ema-fractal-rules.js";
import { StrategyInstanceStore } from "../persistence/strategy-instance-store.js";
import { ChartInterval } from "../exchange/interval.js";
import { GlobalTradingSettingsModel, type GlobalTradingSettings } from "../control/global-trading-settings.js";
import { GlobalSettingsStore } from "../persistence/global-settings-store.js";
import { AiHistoryStore } from "../persistence/ai-history-store.js";
import type { AiHistoryKind } from "../persistence/persistence-types.js";
import { EvolutionService } from "../evolution/evolution-service.js";

/**
 * 仪表盘运行时：构造时装配各子系统，start() 后开始行情/账户刷新与广播。
 * 手动交易入口在此做 AI 审核指纹核对，再转发 LiveTrader 串行锁执行（下单密码已移除）。
 */
export class DashboardRuntime {
  private balances: AccountBalance[] = [];
  private exchangePositions: import("../exchange/trading-types.js").ExchangePosition[] = [];
  private lastAccountUpdate = 0;
  private accountError: string | null = null;
  private startupError: string | null = null;
  /** 交易服务启动状态机：失败后进入 retrying，后台定时重试，用户换节点后无需重启后端。 */
  private startupStatus: DashboardState["connection"]["startupStatus"] = "starting";
  /** 已连续失败次数；退避间隔据此计算，成功后清零。 */
  private startupAttempt = 0;
  private nextRetryAt: number | null = null;
  private startupRetryDelayMs: number | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  /** 正在排队/执行的首次启动 Promise；重复 start() 复用同一 Promise，防重复初始化。 */
  private startupPromise: Promise<void> | null = null;
  /**
   * 生命周期串行链：初始化重试、手动切周期/币种、手动交易审核与下单排队执行。
   * 这样重试成功与手动切换不会同时拆建行情/账户订阅。
   */
  private lifecycleChain: Promise<void> = Promise.resolve();
  /** 重试代次：恢复/停止时递增，已入队但过期的重试回调会自行作废。 */
  private startupGeneration = 0;
  private stopped = false;
  private repositoryInitialized = false;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private latestPrice = 0;
  private activityId = 0;
  private previousBalance = new Map<string, number>();
  private previousActionTimestamp = 0;
  private previousAiTimestamp = 0;
  private activity: DashboardActivity[] = [];
  private orders: DashboardOrder[] = [];
  private instruments: import("../exchange/trading-types.js").SpotInstrument[] = [];
  /** 交易对列表缓存时间戳：OKX instruments 变化慢，10 分钟内复用，防选择器频繁请求。 */
  private instrumentsFetchedAt = 0;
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
  /** 策略实例列表（策略页新增/编辑/启停）；启动时从存储加载，空则种默认实例。 */
  private strategyInstances: StrategyInstance[] = [];
  private readonly instanceStore: StrategyInstanceStore;
  /** 全局策略控制设置（设置页开关）：启动加载、改动即时保存并下发执行引擎。 */
  private globalSettings: GlobalTradingSettings = GlobalTradingSettingsModel.defaults();
  private readonly settingsStore: GlobalSettingsStore;
  /** AI 历史统一存储：审核/聊天/数学分析/复盘落库（PG 优先、无 PG 文件兜底）。 */
  private readonly aiHistoryStore: AiHistoryStore;
  /** 进化实验室服务：GA 参数进化任务与挑战者包（人工晋升才生成实例，默认停用）。 */
  private readonly evolutionService: EvolutionService;
  /** 每日亏损停机已触发标记（按本地日期）：同一天只自动关一次自动开关，不反复打日志。 */
  private dailyLossHaltedDate = "";
  /** AI 数学分析最近结果与历史（只分析不下单）；定时开关默认关。 */
  private aiMathAnalysis: AiMathAnalysis | null = null;
  private aiMathAnalysisHistory: AiMathAnalysis[] = [];
  private aiMathTimer: ReturnType<typeof setInterval> | null = null;
  private aiMathInFlight: Promise<AiMathAnalysis> | null = null;
  /** 最近一次历史回测指标摘要（夏普/Calmar/DSR 等）；未跑过为 null，AI 上下文据此明说无数据。 */
  private lastBacktestSummary: unknown = null;
  /** 概率矩阵页所选周期矩阵（AI 上下文引用此口径并注明周期）；未选过为 null，用图表周期矩阵。 */
  private selectedMarkovView: DashboardState["settingsRuntime"]["mathRisk"]["markov"] | null = null;
  /** 非图表周期矩阵 K 线缓存（标的+周期 -> 收盘价序列）：60 秒内复用，防频繁切换打 OKX。 */
  private markovCandleCache = new Map<string, { closes: number[]; fetchedAt: number }>();

  public constructor() {
    this.runtime = createPlatformRuntime(process.env, createStrategyConfig());
    this.aiAdvisor = new LangChainAdvisor(createLangChainAdvisorConfig(process.env));
    this.repository = createPostgresRepository(process.env);
    this.instanceStore = new StrategyInstanceStore(this.repository);
    this.settingsStore = new GlobalSettingsStore(this.repository);
    this.aiHistoryStore = new AiHistoryStore(this.repository);
    this.evolutionService = new EvolutionService(this.repository);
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
      getDailyPnlUsdt: () => this.dailyPnl().total,
      onTradeBlocked: (detail) => this.addActivity({ type: "system", title: "下单被全局设置拦截", detail }),
      onRiskNotice: (detail) => this.addActivity({ type: "system", title: "数学风控定仓", detail }),
      getStrategyTradeReturns: (strategyId) => this.strategyTradeReturns(strategyId),
      // AI 交易审核带数学模型上下文：与数据模型 tab 同口径，只作风险证据。
      getAiMathContext: () => this.aiMathContext(),
      onAiReview: (input, result) => { const inferredStrategyId = String(input.evaluation.signal.buy) === "MACD_KDJ_BUY" || String(input.evaluation.signal.sell) === "MACD_KDJ_EXIT" ? "macd-kdj-momentum" : String(input.evaluation.signal.buy) === "OU_BUY" || String(input.evaluation.signal.sell) === "OU_EXIT" ? "ou-mean-reversion" : String(input.evaluation.signal.buy) === "EMA_FRACTAL_LONG" || String(input.evaluation.signal.shortEntry) === "EMA_FRACTAL_SHORT" ? "ema-fractal" : "gushi-ma"; const strategyId = this.trader.getStatus().positionStrategyId ?? inferredStrategyId; const interval = this.runtime.client.interval ?? this.runtime.interval;
        return Promise.all([
          this.repository?.saveAiReview({ strategyId, strategyName: this.trader.strategyNames[strategyId], strategyVersion: "1.0.0", interval, input, result }),
          this.saveAiHistory({ kind: "review", createdAt: result.generatedAt, symbol: input.symbol, interval, title: `AI 审核 · ${this.trader.strategyNames[strategyId] ?? strategyId}`, prompt: input.tradeIntent ? "手动下单仓位审核" : "策略信号审核", summary: result.summary, conclusion: result.recommendation, confidence: result.confidence, model: result.model, payload: result }),
        ]).then(() => undefined); },
    });
  }

  /**
   * 启动交易服务。首次失败不抛给 HTTP 层，而是进入后台自动重试：
   * 30 秒后第一次重试、60 秒后第二次、之后每 2 分钟一次，直到成功或进程停止。
   * 静态页面与状态接口在此期间保持可用，前端能看到“连接错误/重试中”。
   */
  public start(): Promise<void> {
    if (this.startupStatus === "ready" && this.trader.isStarted) return Promise.resolve();
    if (this.startupPromise) return this.startupPromise;
    this.stopped = false;
    const generation = ++this.startupGeneration;
    this.startupPromise = this.enqueueLifecycle(() => this.attemptStartup(generation))
      .finally(() => { this.startupPromise = null; });
    return this.startupPromise;
  }

  /**
   * 立即重试连接（前端全屏覆盖层「立即重试」按钮）：取消等待中的自动重试定时器，
   * 马上再执行一次初始化。防并发：已就绪直接返回；已有启动/重试在排队或执行时
   * 复用同一 Promise，不重复初始化；与手动切换共用生命周期串行链，不并发拆建订阅。
   * 失败仍走 scheduleStartupRetry 安排下一次自动重试，口径与后台重试一致。
   */
  public retryStartupNow(): Promise<void> {
    if (this.startupStatus === "ready" && this.trader.isStarted) return Promise.resolve();
    if (this.startupPromise) return this.startupPromise;
    this.stopped = false;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    const generation = ++this.startupGeneration;
    this.startupPromise = this.enqueueLifecycle(() => this.attemptStartup(generation))
      .finally(() => { this.startupPromise = null; });
    return this.startupPromise;
  }

  /** 生命周期操作统一入队；单次失败不堵死后续手动操作。 */
  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.catch(() => undefined).then(operation);
    this.lifecycleChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 执行一次完整初始化；失败只记录状态并安排下一次重试，不向上抛错。 */
  private async attemptStartup(generation: number): Promise<void> {
    if (this.stopped || generation !== this.startupGeneration) return;
    if (this.trader.isStarted) {
      this.markStartupReady("交易服务已恢复");
      return;
    }
    this.startupStatus = "starting";
    this.nextRetryAt = null;
    this.startupRetryDelayMs = null;
    this.broadcast();
    try {
      await this.initializeRepositoryOnce();
      const rawLimit = Number(process.env.BINANCE_HISTORY_LIMIT ?? process.env.OKX_HISTORY_LIMIT ?? 300);
      const historyLimit = Number.isInteger(rawLimit) && rawLimit >= 130 && rawLimit <= 1000 ? rawLimit : 300;
      await this.trader.start(historyLimit);
      this.latestPrice = this.trader.getStatus().latestCandle?.close ?? 0;
      try { await this.getInstruments(); } catch (error) { logger.warn(`加载 OKX 交易对失败：${error instanceof Error ? error.message : String(error)}`); }
      await this.refreshAccount();
      if (this.stopped || generation !== this.startupGeneration) return;
      this.markStartupReady(this.startupAttempt > 0 ? "交易服务已自动恢复" : "交易服务已启动");
    } catch (error) {
      if (this.stopped || generation !== this.startupGeneration) return;
      this.scheduleStartupRetry(error, generation);
    }
  }

  /** PostgreSQL 只初始化/加载一次；网络重试不能重复灌入历史订单和活动记录。 */
  private async initializeRepositoryOnce(): Promise<void> {
    if (this.repositoryInitialized) return;
    if (this.repository) {
      await this.repository.initialize();
      await this.loadStrategyInstances();
      await this.loadGlobalSettings();
      const [orders] = await Promise.all([this.repository.loadRecentOrders(100), this.refreshPerformance()]);
      this.orders = orders.map((order, index) => this.toDashboardOrder(order, index));
      this.outcomeReviews = await this.repository.loadTradeOutcomeReviews(20);
      await this.restoreAiHistory();
      logger.info(`PostgreSQL 已连接，加载 ${orders.length} 条历史订单`);
    } else {
      logger.warn("PostgreSQL 持久化已通过 POSTGRES_ENABLED=false 关闭，策略实例与全局设置改存 data/ 目录 JSON 文件");
      await this.loadStrategyInstances();
      await this.loadGlobalSettings();
      await this.restoreAiHistory();
    }
    this.repositoryInitialized = true;
  }

  /** 安排下一次后台重试；同一时刻只保留一个定时器，退避上限 2 分钟。 */
  private scheduleStartupRetry(error: unknown, generation = this.startupGeneration): void {
    if (this.stopped || this.trader.isStarted) return;
    this.startupAttempt += 1;
    this.startupError = DashboardHttp.errorMessage(error);
    this.startupStatus = "retrying";
    this.startupRetryDelayMs = Math.min(30_000 * 2 ** (this.startupAttempt - 1), 120_000);
    this.nextRetryAt = Date.now() + this.startupRetryDelayMs;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      // 入队而非直接执行：若用户正在手动切换，重试排在其后，不并发拆建订阅。
      // 登记 startupPromise：手动「立即重试」据此复用本次重试，不再重复发起。
      if (!this.startupPromise) {
        this.startupPromise = this.enqueueLifecycle(() => this.attemptStartup(generation))
          .finally(() => { this.startupPromise = null; });
      }
    }, this.startupRetryDelayMs);
    this.startupTimer.unref?.();
    const retryAt = new Date(this.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false });
    logger.error(`交易服务初始化失败（第 ${this.startupAttempt} 次），${Math.round(this.startupRetryDelayMs / 1000)} 秒后自动重试（${retryAt}）：${this.startupError}`);
    if (this.startupAttempt === 1) {
      this.addActivity({ type: "system", title: "交易服务初始化失败，后台重试中", detail: `${this.startupError}；下次重试 ${retryAt}` });
    } else {
      this.broadcast();
    }
  }

  /** 初始化或手动切换成功后统一收口：停重试、清错误、只启动一次周期刷新。 */
  private markStartupReady(title: string): void {
    const attempts = this.startupAttempt;
    this.startupGeneration += 1;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    this.startupStatus = "ready";
    this.startupError = null;
    this.startupAttempt = 0;
    this.nextRetryAt = null;
    this.startupRetryDelayMs = null;
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => { void this.refreshAccount(); void this.refreshLatestPrice(); void this.persistMonitorSnapshot(); }, 3000);
      this.refreshTimer.unref?.();
    }
    this.addActivity({
      type: "system",
      title,
      detail: `${this.runtime.platform.toUpperCase()} 实盘 · ${this.trader.symbol} · ${this.runtime.client.interval ?? this.runtime.interval}${attempts > 0 ? ` · 失败 ${attempts} 次后恢复` : ""}`,
    });
  }

  /** 手动切换若把已断开的服务带起来，立即取消后台重试并广播恢复状态。 */
  private markReadyIfTraderStarted(): void {
    if (this.trader.isStarted && this.startupStatus !== "ready") this.markStartupReady("交易服务已自动恢复");
  }

  /** 手动切换失败且交易服务已不在运行状态时，接回后台重试，避免再次变成死服务。 */
  private scheduleRetryIfTraderStopped(error: unknown): void {
    if (!this.trader.isStarted && !this.startupTimer && !this.startupPromise && this.startupStatus !== "ready") {
      this.scheduleStartupRetry(error);
    }
  }

  /** 未恢复前拒绝审核/下单/启用自动交易，避免拿旧状态做交易决策；停用自动交易不受限。 */
  private assertTradingReady(): void {
    if (this.startupStatus === "ready" && this.trader.isStarted) return;
    const retryText = this.nextRetryAt
      ? `，下次重试 ${new Date(this.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false })}`
      : "";
    throw new Error(`交易服务连接错误，正在后台重试（已失败 ${this.startupAttempt} 次${retryText}），恢复后再操作`);
  }

  /**
   * 兼容旧调用方：外部报告启动错误时同样进入后台重试。
   * start() 内部已处理失败时不会重复计数或重复安排定时器。
   */
  public reportStartupError(error: unknown): void {
    if (this.startupStatus === "ready" || this.startupStatus === "retrying" || this.startupPromise) return;
    this.scheduleStartupRetry(error);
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
      mode: "live",
      platform: this.runtime.platform,
      symbol: this.trader.symbol,
      interval: this.runtime.client.interval ?? this.runtime.interval,
      instruments: this.instruments,
      connection: {
        market: status.marketConnected,
        userData: status.userDataConnected,
        lastAccountUpdate: this.lastAccountUpdate,
        error: this.startupError ?? this.accountError,
        startupStatus: this.startupStatus,
        startupAttempt: this.startupAttempt,
        nextRetryAt: this.nextRetryAt,
        retryDelayMs: this.startupRetryDelayMs,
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
        mathAnalysis: this.aiMathAnalysis,
        mathAnalysisHistory: this.aiMathAnalysisHistory,
      },
      activity: this.activity,
      strategies: this.strategySummaries(status),
      strategyInstances: this.strategyInstanceViews(status),
      orders: this.orders,
      automation: {
        // 有效自动状态 = 总开关 × 自动开关 × 有运行实例，三处页面口径一致。
        enabled: this.globalSettings.masterTradingEnabled && this.globalSettings.autoTradingEnabled && this.enabledStrategyIds.size > 0,
        strategyIds: [...this.enabledStrategyIds],
      },
      settings: { ...this.globalSettings },
      settingsRuntime: this.settingsRuntime(),
      executions: this.strategyExecutions(status),
    };
  }

  public async getOrders(query: { limit?: number; strategyId?: string; symbol?: string; side?: "BUY" | "SELL" }): Promise<PersistedOrder[]> {
    return this.repository ? this.repository.loadOrders(query) : [];
  }

  public async getAiReviews(query: { limit?: number; strategyId?: string; symbol?: string }): Promise<PersistedAiReviewRecord[]> {
    return this.repository ? this.repository.loadAiReviews(query) : [];
  }

  /** AI 历史落库（失败只记日志不阻断审核/聊天/下单主流程，页面仍能看到当次结果）。 */
  private async saveAiHistory(input: Parameters<AiHistoryStore["append"]>[0]): Promise<void> {
    try { await this.aiHistoryStore.append(input); }
    catch (error) { logger.warn(`AI 历史保存失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** 启动恢复：旧 PG 审核/复盘回填统一表，并把最近数学分析恢复进状态推送（重启不丢）。 */
  private async restoreAiHistory(): Promise<void> {
    try {
      await this.aiHistoryStore.migrateLegacy();
      const { items } = await this.aiHistoryStore.list({ kind: "math", limit: 10 });
      const analyses = items.map((item) => item.payload as AiMathAnalysis).filter((item) => item && typeof item.summary === "string");
      if (analyses.length > 0) { this.aiMathAnalysis = analyses[0] ?? null; this.aiMathAnalysisHistory = analyses; }
    } catch (error) { logger.warn(`AI 历史恢复失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** 历史抽屉列表：分页 + 类型过滤，鉴权在服务器入口统一执行。 */
  public async getAiHistory(query: { limit?: number; offset?: number; kind?: string }): Promise<{ items: unknown[]; total: number }> {
    const kind = (["review", "chat", "math", "outcome"] as const).includes(query.kind as AiHistoryKind) ? (query.kind as AiHistoryKind) : undefined;
    return this.aiHistoryStore.list({ ...(query.limit !== undefined ? { limit: query.limit } : {}), ...(query.offset !== undefined ? { offset: query.offset } : {}), ...(kind ? { kind } : {}) });
  }

  /** 历史详情：按 id 取全文，不存在抛中文错误。 */
  public async getAiHistoryDetail(id: string): Promise<unknown> {
    const record = id ? await this.aiHistoryStore.get(id) : null;
    if (!record) throw new Error("AI 历史记录不存在或已被删除");
    return record;
  }

  /** 删除单条历史（抽屉二次确认后调用）。 */
  public async deleteAiHistory(body: string): Promise<{ deleted: boolean }> {
    const parsed = JSON.parse(body) as { id?: unknown };
    if (typeof parsed.id !== "string" || !parsed.id) throw new Error("缺少要删除的历史 id");
    return { deleted: await this.aiHistoryStore.delete(parsed.id) };
  }

  /** 清空全部历史（抽屉二次确认后调用）。 */
  public async clearAiHistory(): Promise<{ deleted: number }> {
    return { deleted: await this.aiHistoryStore.clear() };
  }

  public async getTradeOutcomeReviews(query: { limit?: number; strategyId?: string }): Promise<import("../persistence/persistence-types.js").PersistedTradeOutcomeReview[]> {
    return this.repository ? this.repository.loadTradeOutcomeReviews(query.limit, query.strategyId) : [];
  }

  public async getPerformance(strategyId?: string): Promise<StrategyPerformance[]> {
    return this.repository ? this.repository.loadStrategyPerformance(strategyId) : [];
  }

  /**
   * 查询 OKX 可用交易对（当前 instrumentType、state=live、计价币为配置 quoteAsset，
   * 默认 USDT 永续即全部币种的 BTC/ETH/...-USDT-SWAP）。10 分钟缓存；
   * 刷新失败时有旧缓存则返回旧缓存，没有才抛错让前端提示具体原因。
   */
  public async getInstruments(): Promise<import("../exchange/trading-types.js").SpotInstrument[]> {
    const cacheMs = 10 * 60 * 1000;
    if (this.instruments.length > 0 && Date.now() - this.instrumentsFetchedAt < cacheMs) return this.instruments;
    try {
      this.instruments = await this.runtime.client.getSpotInstruments(this.runtime.quoteAsset);
      this.instrumentsFetchedAt = Date.now();
    } catch (error) {
      if (this.instruments.length === 0) throw error;
      logger.warn(`刷新 OKX 交易对失败，继续使用缓存：${error instanceof Error ? error.message : String(error)}`);
    }
    return this.instruments;
  }

  public async switchInterval(body: string): Promise<void> {
    let parsed: { interval?: unknown };
    try {
      parsed = JSON.parse(body) as { interval?: unknown };
    } catch {
      throw new Error("周期切换请求格式无效");
    }
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    if (!interval) throw new Error("缺少 interval 参数");
    // 与后台重试共用生命周期队列；合法性由 LiveTrader/ChartInterval 统一校验。
    await this.enqueueLifecycle(async () => {
      // 先按目标周期重算运行实例再切换：否则 MACD+KDJ 在跑时切到非 5m/15m
      // 会被引擎守卫拒绝；切换失败则恢复原运行集合。
      this.refreshAutomationFromInstances(this.trader.symbol, interval);
      try {
        await this.trader.switchInterval(interval);
        this.markReadyIfTraderStarted();
      } catch (error) {
        this.refreshAutomationFromInstances();
        this.scheduleRetryIfTraderStopped(error);
        throw error;
      }
    });
    this.addActivity({ type: "system", title: "时间周期已切换", detail: interval });
  }

  public async reviewLatest(): Promise<void> {
    this.assertTradingReady();
    await this.enqueueLifecycle(async () => {
      this.assertTradingReady();
      await this.trader.reviewLatest();
    });
  }

  /** 启动加载全局设置并下发执行引擎；必须在 trader.start 前完成，首根 K 线就受开关约束。 */
  private async loadGlobalSettings(): Promise<void> {
    this.globalSettings = await this.settingsStore.load();
    this.trader.setGlobalSettings(this.globalSettings);
    this.rescheduleAiMathAnalysis();
    logger.info(`全局策略控制设置已加载（总开关 ${this.globalSettings.masterTradingEnabled ? "开" : "关"} · 自动 ${this.globalSettings.autoTradingEnabled ? "开" : "关"} · 方向 ${this.globalSettings.directionMode}）`);
  }

  /**
   * 设置页局部更新：合并校验 → 持久化 → 即时下发执行引擎 → 写活动日志。
   * 保存失败直接抛错，页面提示且开关回滚到后端状态，不假装已生效。
   */
  public async updateGlobalSettings(body: string): Promise<DashboardState> {
    let parsed: unknown;
    try { parsed = JSON.parse(body) as unknown; } catch { throw new Error("设置请求格式无效"); }
    const before = this.globalSettings;
    const next = GlobalTradingSettingsModel.applyPatch(before, parsed);
    const changes = GlobalTradingSettingsModel.describeChanges(before, next);
    if (changes.length === 0) return this.state();
    next.updatedAt = Date.now();
    await this.settingsStore.save(next);
    this.globalSettings = next;
    this.trader.setGlobalSettings(next);
    this.rescheduleAiMathAnalysis();
    this.addActivity({ type: "system", title: "全局设置已更新", detail: changes.join("；") });
    return this.state();
  }

  /** 当日盈亏：本地日期内已实现（卖出订单）+ 当前持仓未实现，每日亏损停机口径。 */
  private dailyPnl(): { realized: number; unrealized: number; total: number } {
    const now = new Date();
    const realized = this.orders
      .filter((order) => order.realizedProfit !== undefined)
      .filter((order) => {
        const at = new Date(order.timestamp);
        return at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
      })
      .reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0);
    const status = this.trader.getStatus();
    const markPrice = this.latestPrice || status.latestCandle?.close || 0;
    const unrealized = status.position && markPrice > 0
      ? (status.position.side === "short" ? -1 : 1) * (markPrice - status.position.entryPrice) * status.position.quantity
      : 0;
    return { realized, unrealized, total: realized + unrealized };
  }

  /**
   * 某策略已平仓交易保证金收益率（升序）：Kelly 样本。
   * 订单只存已实现价格收益百分比，保证金收益 ≈ 价格收益 × 该类型实例杠杆
   * （忽略手续费的近似，设置页文案明示）；无对应实例时杠杆按 3 近似。
   */
  private strategyTradeReturns(strategyId: string): number[] {
    const instance = this.strategyInstances.find((item) => item.type === strategyId && item.enabled)
      ?? this.strategyInstances.find((item) => item.type === strategyId);
    const leverage = instance?.leverage ?? 3;
    return this.orders
      .filter((order) => order.strategyId === strategyId && order.realizedProfitPercent !== undefined)
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((order) => ((order.realizedProfitPercent ?? 0) / 100) * leverage);
  }


  /**
   * 组装马尔可夫矩阵视图：给定收盘价序列与矩阵周期，算转移矩阵并叠加持仓分析。
   * 持仓止损参数取运行实例（按图表周期匹配），与矩阵周期无关；
   * 系统无固定止盈，假设止盈价 = 入场价 ± 2 倍止损距离，页面与 AI 均明示为假设。
   * 只分析展示，不参与信号与下单。
   */
  private buildMarkovView(closes: number[], interval: string): DashboardState["settingsRuntime"]["mathRisk"]["markov"] {
    const status = this.trader.getStatus();
    const chartInterval = this.runtime.client.interval ?? this.runtime.interval;
    const latestClose = closes.at(-1) ?? null;
    // 马尔可夫概率矩阵：近 300 根已收盘 K 线离散化建转移矩阵，只分析展示不下单。
    // 有持仓时叠加持仓分析：止损价按运行实例固定/移动止损近似，
    // 系统无固定止盈，假设止盈价 = 入场价 ± 2 倍止损距离，页面与 AI 均明示为假设。
    const markovSnapshot = MarkovChainModel.estimate(closes, 300);
    const markPrice = this.latestPrice || status.latestCandle?.close || latestClose || 0;
    const runningInstance = this.strategyInstances.find((item) => item.enabled && item.symbol === this.trader.symbol && item.interval === chartInterval)
      ?? this.strategyInstances.find((item) => item.enabled && item.symbol === this.trader.symbol);
    const stopLossPct = runningInstance?.stopLossPct ?? this.runtime.config.strategy.stopLossPct;
    const trailingStopPct = runningInstance?.trailingStopPct ?? this.runtime.config.strategy.trailingStopPct;
    const exchangePosition = this.exchangePositions.find((item) => item.symbol === this.trader.symbol && item.quantity > 0)
      ?? this.exchangePositions.find((item) => item.quantity > 0);
    const positionSummary = status.position && markPrice > 0
      ? { side: status.position.side, entryPrice: status.position.entryPrice, markPrice, quantity: status.position.quantity, source: "策略持仓" }
      : exchangePosition
        ? { side: exchangePosition.side, entryPrice: exchangePosition.entryPrice, markPrice: exchangePosition.markPrice || markPrice, quantity: exchangePosition.quantity, source: "交易所持仓" }
        : null;
    let positionAnalysis: ReturnType<typeof MarkovChainModel.analyzePosition> = null;
    if (positionSummary && stopLossPct > 0) {
      const direction = positionSummary.side === "long" ? 1 : -1;
      const fixedStop = positionSummary.entryPrice * (1 - direction * stopLossPct);
      const peakPrice = status.position?.peakPrice ?? positionSummary.markPrice;
      const trailingStop = direction > 0 ? peakPrice * (1 - trailingStopPct) : peakPrice * (1 + trailingStopPct);
      const stopPrice = direction > 0 ? Math.max(fixedStop, trailingStop) : Math.min(fixedStop, trailingStop);
      const takeProfitPrice = positionSummary.entryPrice * (1 + direction * stopLossPct * 2);
      positionAnalysis = MarkovChainModel.analyzePosition(closes, markovSnapshot, {
        side: positionSummary.side,
        entryPrice: positionSummary.entryPrice,
        markPrice: positionSummary.markPrice,
        quantity: positionSummary.quantity,
        stopPrice,
        takeProfitPrice,
      });
      if (positionAnalysis) {
        positionAnalysis = { ...positionAnalysis, note: `${positionAnalysis.note}；止损价按实例固定 ${(stopLossPct * 100).toFixed(1)}%/移动 ${(trailingStopPct * 100).toFixed(1)}% 近似，止盈价为假设（入场 ±2 倍止损距离，系统无固定止盈）` };
      }
    }
    return { ...markovSnapshot, interval, symbol: this.trader.symbol, positionAnalysis, positionSummary };
  }

  /**
   * 按所选周期拉取马尔可夫概率矩阵（概率矩阵页周期切换）。
   * 与图表周期相同时直接用已订阅的已收盘 K 线；不同则走 OKX 历史 K 线分页拉取
   * 近 300 根已收盘 K 线重算（60 秒缓存）。不切换图表/实盘策略周期，不下单；
   * 非法周期明确报错，不静默回退冒充所选周期。所选矩阵记入 AI 上下文并注明周期。
   */
  public async markovForInterval(rawInterval?: string): Promise<DashboardState["settingsRuntime"]["mathRisk"]["markov"]> {
    const chartInterval = this.runtime.client.interval ?? this.runtime.interval;
    const interval = ChartInterval.normalize(rawInterval?.trim() ? rawInterval : chartInterval);
    let closes: number[];
    if (interval === chartInterval) {
      closes = this.trader.getStatus().recentCandles.map((candle) => candle.close);
    } else {
      const cacheKey = `${this.trader.symbol}:${interval}`;
      const cached = this.markovCandleCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < 60_000) {
        closes = cached.closes;
      } else {
        if (!this.runtime.client.loadHistoryCandles) throw new Error("当前交易客户端不支持历史 K 线拉取，无法切换矩阵周期");
        const candles = await this.runtime.client.loadHistoryCandles(this.trader.symbol, interval, { limit: 300 });
        closes = candles.map((candle) => candle.close);
        this.markovCandleCache.set(cacheKey, { closes, fetchedAt: Date.now() });
      }
    }
    const view = this.buildMarkovView(closes, interval);
    this.selectedMarkovView = view;
    return view;
  }

  /** 数学风控当前读数：用当前标的已收盘 K 线算 GARCH/VaR，Kelly 按两策略历史成交。 */
  private mathRiskRuntime(): DashboardState["settingsRuntime"]["mathRisk"] {
    const status = this.trader.getStatus();
    const interval = this.runtime.client.interval ?? this.runtime.interval;
    const closes = status.recentCandles.map((candle) => candle.close);
    const forecast = GarchVolatility.forecastAnnualizedVol(closes, interval, this.globalSettings.garchLookbackBars);
    const varEstimate = HistoricalVar.estimate(closes, this.globalSettings.varLookbackBars);
    // EVT 尾部展示：与 VaR 同一收盘价序列，只展示不拦截（样本不足为 null）。
    const evt = EvtTailRisk.estimate(closes, 1000);
    // 卡尔曼展示读数：用近 300 根已收盘 K 线重放同一滤波器，不触碰实盘信号层状态；
    // 实盘信号层是否启用以设置页开关为准，这里只回答「平滑价/趋势现在在哪」。
    const kalmanFilter = new KalmanTrendFilter();
    for (const close of closes) kalmanFilter.update(close);
    const latestClose = closes.at(-1) ?? null;
    const filteredClose = closes.length >= 2 ? kalmanFilter.filteredClose : null;
    // OU 展示读数：优先取已启用且标的匹配的 OU 实例参数，其次任意 OU 实例，无则默认参数。
    const ouInstance = this.strategyInstances.find((item) => item.type === "ou-mean-reversion" && item.enabled && item.symbol === this.trader.symbol)
      ?? this.strategyInstances.find((item) => item.type === "ou-mean-reversion");
    const ouConfig = ouInstance
      ? { lookbackBars: ouInstance.ouLookbackBars, entryZ: ouInstance.ouEntryZ, exitZ: ouInstance.ouExitZ, maxHalfLifeBars: ouInstance.ouMaxHalfLifeBars }
      : defaultOuConfig;
    const ouSnapshot = OuMeanReversion.evaluate(status.recentCandles, ouConfig);
    // EMA+分型展示读数：当前图表 K 线同函数评估（含仅展示的做空信号），只展示不下单。
    const emaFractalSnapshot = EmaFractalRules.evaluate(status.recentCandles);
    // Sigmoid 天平展示读数：与实盘定仓/调仓同一函数（多头口径展示，
    // 空头持仓时信号镜像在实盘判定内处理）；开关关时也展示、只看不下单。
    const sigmoidSnapshot = SigmoidBalanceLayer.signalSnapshot(closes);
    const runningInstance = this.strategyInstances.find((item) => item.enabled && item.symbol === this.trader.symbol);
    const sigmoidCap = runningInstance?.positionFraction ?? 0.5;
    const sigmoidPosition = status.position;
    const sigmoidLeverage = runningInstance?.leverage ?? 3;
    const quoteBalance = this.balances.find((balance) => balance.asset === this.trader.quoteAsset);
    const sigmoidMargin = sigmoidPosition && latestClose !== null && sigmoidLeverage > 0
      ? sigmoidPosition.quantity * latestClose / sigmoidLeverage : 0;
    const sigmoidEquity = (quoteBalance?.free ?? 0) + sigmoidMargin
      + (sigmoidPosition && latestClose !== null
        ? (sigmoidPosition.side === "short" ? -1 : 1) * sigmoidPosition.quantity * (latestClose - sigmoidPosition.entryPrice)
        : 0);
    const sigmoidCurrentWeight = sigmoidPosition
      ? (sigmoidEquity > 0 && sigmoidMargin > 0 ? sigmoidMargin / sigmoidEquity : null)
      : 0;
    const sigmoidDecision = SigmoidBalanceLayer.evaluate({
      closes, side: sigmoidPosition?.side ?? "long",
      currentWeight: sigmoidCurrentWeight ?? 0, instanceCap: sigmoidCap,
      settings: {
        enabled: this.globalSettings.sigmoidEnabled, beta: this.globalSettings.sigmoidBeta,
        gamma: this.globalSettings.sigmoidGamma,
        minRebalancePct: this.globalSettings.sigmoidMinRebalancePct,
      },
      holding: sigmoidPosition !== null,
    });
    // 马尔可夫概率矩阵：默认跟随图表周期；概率矩阵页可另选周期单独拉取重算，
    // 不改变实盘策略周期与自动下单口径，只分析展示不下单。
    const markovView = this.buildMarkovView(closes, interval);
    return {
      interval,
      garchForecastVolPct: forecast === null ? null : forecast * 100,
      garchScale: forecast === null ? 1 : GarchVolatility.scaleFactor(forecast, this.globalSettings.garchTargetVolPct),
      var99Pct: varEstimate?.var99Pct ?? null,
      cvar99Pct: varEstimate?.cvar99Pct ?? null,
      evt: evt === null ? null : {
        samples: evt.samples,
        exceedances: evt.exceedances,
        thresholdPct: evt.thresholdPct,
        shapeXi: evt.shapeXi,
        var99Pct: evt.var99Pct,
        var999Pct: evt.var999Pct,
        cvar999Pct: evt.cvar999Pct,
        maxObservedLossPct: evt.maxObservedLossPct,
      },
      kalman: {
        bars: closes.length,
        filteredClose,
        latestClose,
        deviationPct: filteredClose !== null && latestClose !== null && filteredClose > 0
          ? (latestClose / filteredClose - 1) * 100 : null,
        slopePctPerBar: closes.length >= 2 ? kalmanFilter.trendSlopePerBar * 100 : null,
      },
      ou: {
        instanceName: ouInstance ? ouInstance.name : "默认参数（无 OU 实例）",
        lookbackBars: ouConfig.lookbackBars,
        entryZ: ouConfig.entryZ,
        exitZ: ouConfig.exitZ,
        maxHalfLifeBars: ouConfig.maxHalfLifeBars,
        zScore: ouSnapshot?.zScore ?? null,
        prevZScore: ouSnapshot?.prevZScore ?? null,
        halfLifeBars: ouSnapshot?.halfLifeBars ?? null,
        meanReverting: ouSnapshot?.meanReverting ?? null,
        buy: ouSnapshot?.buy ?? null,
        sell: ouSnapshot?.sell ?? null,
        reason: ouSnapshot?.reason ?? `数据不足：OU 需要至少 ${ouConfig.lookbackBars + 1} 根已收盘 K 线，当前 ${status.recentCandles.length} 根`,
      },
      emaFractal: {
        ema20: emaFractalSnapshot?.ema20 ?? null,
        ema50: emaFractalSnapshot?.ema50 ?? null,
        ema100: emaFractalSnapshot?.ema100 ?? null,
        alignment: emaFractalSnapshot?.alignment ?? null,
        latestUpFractalPrice: emaFractalSnapshot?.latestUpFractal?.price ?? null,
        latestDownFractalPrice: emaFractalSnapshot?.latestDownFractal?.price ?? null,
        longEntry: emaFractalSnapshot?.longEntry ?? null,
        shortSignal: emaFractalSnapshot?.shortSignal ?? null,
        reason: emaFractalSnapshot?.reason ?? `数据不足：EMA+分型需要至少 102 根已收盘 K 线，当前 ${status.recentCandles.length} 根`,
        note: "多空双向（实例方向默认只做多，改双向/只做空并启用才下空单）；止盈15%/止损10%锁定",
      },
      markov: markovView,
      sigmoid: {
        bullishScore: sigmoidSnapshot?.bullishScore ?? null,
        trendBias: sigmoidSnapshot?.trendBias ?? null,
        momentum: sigmoidSnapshot?.momentum ?? null,
        structure: sigmoidSnapshot?.structure ?? null,
        signal: sigmoidDecision.signal,
        targetWeightPct: sigmoidSnapshot ? sigmoidDecision.targetWeight * 100 : null,
        currentWeightPct: sigmoidCurrentWeight === null ? null : sigmoidCurrentWeight * 100,
        inventoryBias: sigmoidPosition ? sigmoidDecision.inventoryBias : null,
        note: sigmoidDecision.note,
      },
      kelly: (["gushi-ma", "macd-kdj-momentum", "ou-mean-reversion", "ema-fractal"] as const).map((strategyId) => {
        const estimate = KellySizer.estimate(this.strategyTradeReturns(strategyId));
        return {
          strategyId,
          samples: estimate.samples,
          winRatePct: estimate.winRatePct,
          payoffRatio: estimate.payoffRatio,
          halfKellyCapPct: estimate.halfKellyCapFraction === null ? null : estimate.halfKellyCapFraction * 100,
          note: estimate.note,
        };
      }),
    };
  }

  /** 设置运行态组装：当日盈亏与停机触发状态，设置页直接展示不自己算。 */
  private settingsRuntime(): DashboardState["settingsRuntime"] {
    const pnl = this.dailyPnl();
    return {
      dailyRealizedPnl: pnl.realized,
      dailyUnrealizedPnl: pnl.unrealized,
      dailyPnl: pnl.total,
      dailyLossLimitReached: this.globalSettings.dailyMaxLossUsdt > 0 && pnl.total <= -this.globalSettings.dailyMaxLossUsdt,
      mathRisk: this.mathRiskRuntime(),
    };
  }

  /**
   * 每日亏损停机执行：达到上限且自动开关还开着时，自动关闭自动交易并持久化，
   * 同一天只触发一次。入场守卫同时独立拦截，双保险不依赖本检查时机。
   */
  private async checkDailyLossHalt(): Promise<void> {
    const limit = this.globalSettings.dailyMaxLossUsdt;
    if (limit <= 0 || !this.globalSettings.autoTradingEnabled) return;
    const today = new Date().toLocaleDateString("zh-CN");
    if (this.dailyLossHaltedDate === today) return;
    const pnl = this.dailyPnl();
    if (pnl.total > -limit) return;
    this.dailyLossHaltedDate = today;
    const next = { ...this.globalSettings, autoTradingEnabled: false, updatedAt: Date.now() };
    try {
      await this.settingsStore.save(next);
    } catch (error) {
      logger.error(`每日亏损停机保存设置失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.globalSettings = next;
    this.trader.setGlobalSettings(next);
    this.addActivity({
      type: "system",
      title: "每日最大亏损停机已触发",
      detail: `当日盈亏 ${pnl.total.toFixed(2)} USDT 达到上限 -${limit} USDT，自动交易已关闭（已有仓位止损仍生效，设置页可重新打开）`,
    });
  }

  /**
   * 兼容旧自动执行接口：按策略类型启停对应默认实例，再同步到执行引擎。
   * 策略页新入口走实例级启停（setStrategyInstanceEnabled），两者共用同一同步口径。
   * 下单密码已移除，此处不再校验任何密码。
   */
  public async configureAutomation(body: string): Promise<DashboardState> {
    const parsed = JSON.parse(body) as { strategyIds?: unknown; enabled?: unknown };
    const strategyIds = Array.isArray(parsed.strategyIds) ? [...new Set(parsed.strategyIds.filter((id): id is StrategyType => id === "gushi-ma" || id === "macd-kdj-momentum" || id === "ou-mean-reversion" || id === "ema-fractal"))] : [];
    if (strategyIds.length > 0) {
      if (strategyIds.includes("macd-kdj-momentum") && this.runtime.config.instrumentType !== "SWAP") throw new Error("MACD + KDJ 策略必须使用 OKX 永续合约（OKX_INSTRUMENT_TYPE=SWAP）");
      this.assertTradingReady();
      if (strategyIds.includes("macd-kdj-momentum") && !["5m", "15m"].includes(this.runtime.client.interval ?? this.runtime.interval)) throw new Error("MACD + KDJ 策略只支持 5m 或 15m，请先切换周期");
    }
    // 启停落到默认实例上并持久化，重启后开关状态不丢。
    for (const instance of this.strategyInstances) {
      if (!instance.builtin) continue;
      const nextEnabled = strategyIds.includes(instance.type);
      if (instance.enabled !== nextEnabled) {
        instance.enabled = nextEnabled;
        instance.updatedAt = Date.now();
        await this.instanceStore.save(instance);
      }
    }
    this.refreshAutomationFromInstances();
    this.addActivity(strategyIds.length === 0
      ? { type: "system", title: "策略自动交易已暂停", detail: "所有策略均已停止接受新入场" }
      : { type: "system", title: "策略自动交易已启动", detail: `${strategyIds.join(", ")} · ${this.trader.symbol} · AI 审核入场，策略条件平仓` });
    return this.state();
  }

  /** 新增策略实例：参数校验 + 标的必须在 OKX 可交易列表内，保存后默认停用，由用户手动启用。 */
  public async createStrategyInstance(body: string): Promise<DashboardState> {
    const input = StrategyInstanceModel.validateInput(JSON.parse(body) as unknown);
    await this.assertSymbolTradable(input.symbol);
    const now = Date.now();
    const instance: StrategyInstance = { ...input, id: StrategyInstanceModel.newId(), enabled: false, builtin: false, createdAt: now, updatedAt: now };
    await this.instanceStore.save(instance);
    this.strategyInstances = [...this.strategyInstances, instance];
    this.addActivity({ type: "system", title: "策略实例已新增", detail: `${instance.name} · ${instance.symbol} · ${instance.interval}（未启用）` });
    return this.state();
  }

  /** 编辑策略实例参数；类型不可改（改类型等于新建），标的/周期变更后运行状态按新配置重算。 */
  public async updateStrategyInstance(body: string): Promise<DashboardState> {
    const parsed = JSON.parse(body) as { id?: unknown };
    const instance = this.findInstance(parsed.id);
    const input = StrategyInstanceModel.validateInput(parsed);
    if (input.type !== instance.type) throw new Error("策略类型不可修改，如需换类型请新增一条实例");
    await this.assertSymbolTradable(input.symbol);
    Object.assign(instance, input, { updatedAt: Date.now() });
    await this.instanceStore.save(instance);
    this.refreshAutomationFromInstances();
    this.addActivity({ type: "system", title: "策略实例已更新", detail: `${instance.name} · ${instance.symbol} · ${instance.interval}` });
    return this.state();
  }

  /**
   * 启用/停用单个实例。启用前拦截同类型+同标的+同周期已有启用实例，
   * 避免两份参数同时下发引擎互相覆盖；停用永远放行（退出优先）。
   */
  public async setStrategyInstanceEnabled(body: string): Promise<DashboardState> {
    const parsed = JSON.parse(body) as { id?: unknown; enabled?: unknown };
    const instance = this.findInstance(parsed.id);
    const enabled = parsed.enabled === true;
    if (enabled) {
      this.assertTradingReady();
      if (instance.type === "macd-kdj-momentum" && this.runtime.config.instrumentType !== "SWAP") throw new Error("MACD + KDJ 策略必须使用 OKX 永续合约（OKX_INSTRUMENT_TYPE=SWAP）");
      const conflict = this.strategyInstances.find((item) => item.id !== instance.id && item.enabled && item.type === instance.type && item.symbol === instance.symbol && item.interval === instance.interval);
      if (conflict) throw new Error(`同类型同标的同周期已有启用实例「${conflict.name}」，请先停用它`);
    }
    instance.enabled = enabled;
    instance.updatedAt = Date.now();
    await this.instanceStore.save(instance);
    this.refreshAutomationFromInstances();
    const running = enabled && instance.symbol === this.trader.symbol && instance.interval === (this.runtime.client.interval ?? this.runtime.interval);
    this.addActivity({ type: "system", title: enabled ? "策略实例已启用" : "策略实例已停用", detail: `${instance.name} · ${instance.symbol} · ${instance.interval}${enabled && !running ? "（与当前标的/周期不一致，暂未运行）" : ""}` });
    return this.state();
  }

  /** 删除策略实例；内置默认实例不可删除，只能停用，保证原有行为可恢复。 */
  public async deleteStrategyInstance(body: string): Promise<DashboardState> {
    const parsed = JSON.parse(body) as { id?: unknown };
    const instance = this.findInstance(parsed.id);
    if (instance.builtin) throw new Error("内置默认实例不可删除，只能停用");
    await this.instanceStore.remove(instance.id);
    this.strategyInstances = this.strategyInstances.filter((item) => item.id !== instance.id);
    this.refreshAutomationFromInstances();
    this.addActivity({ type: "system", title: "策略实例已删除", detail: `${instance.name} · ${instance.symbol} · ${instance.interval}` });
    return this.state();
  }

  /** 全部暂停：策略页全局开关，一键停用所有实例（不影响已有持仓的止损平仓）。 */
  public async pauseAllStrategyInstances(): Promise<DashboardState> {
    for (const instance of this.strategyInstances) {
      if (!instance.enabled) continue;
      instance.enabled = false;
      instance.updatedAt = Date.now();
      await this.instanceStore.save(instance);
    }
    this.refreshAutomationFromInstances();
    this.addActivity({ type: "system", title: "策略自动交易已全部暂停", detail: "所有实例均已停止接受新入场" });
    return this.state();
  }

  /** 按 id 找实例，找不到抛明确错误而不是静默忽略。 */
  private findInstance(id: unknown): StrategyInstance {
    const instance = typeof id === "string" ? this.strategyInstances.find((item) => item.id === id) : undefined;
    if (!instance) throw new Error("策略实例不存在，可能已被删除，请刷新页面");
    return instance;
  }

  /** 标的必须在 OKX instruments 实时列表内，与币种切换同一校验口径。 */
  private async assertSymbolTradable(symbol: string): Promise<void> {
    const instruments = await this.getInstruments();
    if (!instruments.some((instrument) => instrument.symbol === symbol)) {
      throw new Error(`标的不在 OKX 可交易列表中：${symbol}（当前为 ${this.runtime.config.instrumentType} / ${this.runtime.quoteAsset} 计价）`);
    }
  }

  /**
   * 启动时加载策略实例；存储为空则种两个默认实例（参数与改造前全局配置一致）。
   * 加载后立即同步自动执行开关，重启前启用的实例恢复运行（仍受标的/周期一致约束）。
   */
  private async loadStrategyInstances(): Promise<void> {
    this.strategyInstances = await this.instanceStore.loadAll();
    if (this.strategyInstances.length === 0) {
      this.strategyInstances = StrategyInstanceModel.defaults({
        symbol: this.runtime.symbol,
        interval: this.runtime.interval,
        positionFraction: this.runtime.positionFraction,
        leverage: Number(process.env.OKX_AUTO_LEVERAGE ?? 3),
        stopLossPct: this.runtime.config.strategy.stopLossPct,
        trailingStopPct: this.runtime.config.strategy.trailingStopPct,
      });
      for (const instance of this.strategyInstances) await this.instanceStore.save(instance);
      logger.info("策略实例存储为空，已种入葛氏/MACD+KDJ/OU 默认实例（全部默认停用）");
    } else if (!this.strategyInstances.some((item) => item.type === "ou-mean-reversion")) {
      // 第二批升级补种：老存储没有 OU 实例时补一条内置默认（停用，不自动启用）。
      const ouDefault = StrategyInstanceModel.defaults({
        symbol: this.runtime.symbol,
        interval: this.runtime.interval,
        positionFraction: this.runtime.positionFraction,
        leverage: Number(process.env.OKX_AUTO_LEVERAGE ?? 3),
        stopLossPct: this.runtime.config.strategy.stopLossPct,
        trailingStopPct: this.runtime.config.strategy.trailingStopPct,
      }).find((item) => item.type === "ou-mean-reversion");
      if (ouDefault) {
        await this.instanceStore.save(ouDefault);
        this.strategyInstances = [...this.strategyInstances, ouDefault];
        logger.info("已补种 OU 均值回归默认实例（默认停用，需手动启用）");
      }
    }
    if (this.strategyInstances.length > 0 && !this.strategyInstances.some((item) => item.type === "ema-fractal")) {
      // EMA+分型升级补种：老存储没有该类型时补一条内置默认（5m、默认停用）。
      const emaDefault = StrategyInstanceModel.defaults({
        symbol: this.runtime.symbol,
        interval: this.runtime.interval,
        positionFraction: this.runtime.positionFraction,
        leverage: Number(process.env.OKX_AUTO_LEVERAGE ?? 3),
        stopLossPct: this.runtime.config.strategy.stopLossPct,
        trailingStopPct: this.runtime.config.strategy.trailingStopPct,
      }).find((item) => item.type === "ema-fractal");
      if (emaDefault) {
        await this.instanceStore.save(emaDefault);
        this.strategyInstances = [...this.strategyInstances, emaDefault];
        logger.info("已补种 EMA+威廉分型默认实例（5m、默认停用，需手动启用）");
      }
    }
    this.refreshAutomationFromInstances();
  }

  /**
   * 把实例开关同步到执行引擎：只有已启用且标的+周期与当前图表一致的实例
   * 才真正运行（按类型下发仓位/杠杆/止损参数）；其余实例不下发、不假装运行。
   * 标的/周期切换后也要调用本方法重算。
   */
  private refreshAutomationFromInstances(symbol = this.trader.symbol, interval = this.runtime.client.interval ?? this.runtime.interval): void {
    const runningTypes = new Set<StrategyType>();
    for (const type of ["gushi-ma", "macd-kdj-momentum", "ou-mean-reversion", "ema-fractal"] as const) {
      const instance = this.strategyInstances.find((item) => item.enabled && item.type === type && item.symbol === symbol && item.interval === interval);
      if (instance) {
        runningTypes.add(type);
        this.trader.setStrategyParams(type, {
          positionFraction: instance.positionFraction,
          leverage: instance.leverage,
          stopLossPct: instance.stopLossPct,
          trailingStopPct: instance.trailingStopPct,
          ouLookbackBars: instance.ouLookbackBars,
          ouEntryZ: instance.ouEntryZ,
          ouExitZ: instance.ouExitZ,
          ouMaxHalfLifeBars: instance.ouMaxHalfLifeBars,
          macdKdjVolumeMultiplier: instance.macdKdjVolumeMultiplier,
          macdKdjKdjOversold: instance.macdKdjKdjOversold,
          macdKdjJOversold: instance.macdKdjJOversold,
          macdKdjRequireDifPositive: instance.macdKdjRequireDifPositive,
          macdKdjRequireKdjOversold: instance.macdKdjRequireKdjOversold,
          kalmanSmoothing: instance.kalmanSmoothing,
          direction: instance.direction ?? "long",
          gushiFastMA: instance.gushiFastMA ?? 20,
          gushiMidMA: instance.gushiMidMA ?? 60,
          gushiSlowMA: instance.gushiSlowMA ?? 120,
          gushiVolumeMultiplier: instance.gushiVolumeMultiplier ?? 1.1,
          gushiG4BiasThreshold: instance.gushiG4BiasThreshold ?? 0.08,
          gushiG5BiasThreshold: instance.gushiG5BiasThreshold ?? 0.12,
        });
      } else {
        this.trader.setStrategyParams(type, null);
      }
    }
    this.enabledStrategyIds = new Set(runningTypes);
    this.trader.setAutomationStrategies([...runningTypes]);
  }

  /** 组装策略页实例视图：运行状态、未运行原因、当前信号与按类型汇总的绩效。 */
  private strategyInstanceViews(status: LiveTraderStatus): StrategyInstanceView[] {
    const currentInterval = this.runtime.client.interval ?? this.runtime.interval;
    return this.strategyInstances.map((instance) => {
      const evaluation = status.strategyEvaluations[instance.type];
      const performance = this.strategyPerformance.get(instance.type);
      const running = instance.enabled && instance.symbol === this.trader.symbol && instance.interval === currentInterval;
      const notRunningReason = running ? null
        : !instance.enabled ? "未启用"
        : `与当前 ${this.trader.symbol} · ${currentInterval} 不一致，切到该标的/周期后自动运行`;
      return {
        ...instance,
        running,
        notRunningReason,
        buySignal: running ? evaluation?.signal.buy ?? null : null,
        sellSignal: running ? evaluation?.signal.sell ?? null : null,
        profit: performance?.realizedProfit ?? 0,
        profitPercent: performance?.realizedProfitPercent ?? 0,
        orderCount: this.orders.filter((order) => order.strategyId === instance.type).length,
      };
    });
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


  /**
   * 策略实例历史回测：按实例标的 + 所选回测周期（4h/1d/1w 等，可与实例
   * 实盘周期不同，未传默认实例周期）拉 OKX 历史已收盘 K 线，或解析用户
   * 导入的 CSV（按所选周期解读、不重采样），严格按策略逐根模拟。
   * 只模拟不下单，不受全局开关/AI 审核约束（口径在结果 methodology 明示）；
   * 仓位/杠杆/止损取实例当前保存值，回测周期不回写实例配置。
   */
  public async historyBacktest(body: string): Promise<unknown> {
    const parsed = JSON.parse(body) as {
      instanceId?: unknown; source?: unknown; csv?: unknown; interval?: unknown;
      limit?: unknown; startTime?: unknown; endTime?: unknown;
      initialCapital?: unknown; feeRate?: unknown; slippageRate?: unknown;
      trialCount?: unknown;
      mathRisk?: { garchEnabled?: unknown; kellyEnabled?: unknown; varEnabled?: unknown };
      /** Sigmoid 天平回测开关（默认跟随设置页，参数取设置页 β/γ/阈值）。 */
      sigmoidBalance?: { enabled?: unknown };
      kalmanFilter?: unknown;
      /** 最优停止可选出场（默认关，仅回测对比）。 */
      optimalStopping?: unknown;
    };
    const instance = this.strategyInstances.find((item) => item.id === parsed.instanceId);
    if (!instance) throw new Error("策略实例不存在，请刷新策略列表后重试");
    // 回测周期校验：非法周期明确报错，不静默回退到实例周期冒充所选周期。
    const backtestInterval = ChartInterval.normalizeBacktest(parsed.interval, instance.interval);
    const source = parsed.source === "csv" ? "csv" : parsed.source === "okx" ? "okx" : null;
    if (!source) throw new Error("数据来源无效，请选择 OKX 历史 K 线或 CSV 导入");
    let candles: import("../data/types.js").Candle[];
    let warnings: string[] = [];
    if (source === "csv") {
      if (typeof parsed.csv !== "string" || parsed.csv.trim().length === 0) {
        throw new Error("请先选择 CSV 历史数据文件");
      }
      const parsedCsv = CsvCandleParser.parse(parsed.csv);
      candles = parsedCsv.candles;
      warnings = parsedCsv.warnings;
    } else {
      if (!this.runtime.client.loadHistoryCandles) throw new Error("当前交易客户端不支持历史 K 线拉取");
      const limit = parsed.limit === undefined ? 1000 : Number(parsed.limit);
      if (!Number.isFinite(limit) || limit < 130 || limit > 5000) {
        throw new Error("拉取根数必须在 130 到 5000 之间");
      }
      const startTime = parsed.startTime === undefined ? undefined : Number(parsed.startTime);
      const endTime = parsed.endTime === undefined ? undefined : Number(parsed.endTime);
      if (startTime !== undefined && !Number.isFinite(startTime)) throw new Error("起始时间无效");
      if (endTime !== undefined && !Number.isFinite(endTime)) throw new Error("结束时间无效");
      if (startTime !== undefined && endTime !== undefined && startTime >= endTime) {
        throw new Error("起始时间必须早于结束时间");
      }
      // 起止留空=按根数往前拉（默认口径）；填了起始时间先按周期估算根数，
      // 范围太小（如 1w 只选 1 天）必然不足 130 根，拉取前就拦下并给具体建议。
      // 只填结束时间不拦：拉取从结束时间往前翻页，能拉满根数。
      const durationMs = ChartInterval.milliseconds(backtestInterval);
      const suggestedStartText = new Date((endTime ?? Date.now()) - 130 * durationMs).toLocaleDateString("zh-CN");
      if (startTime !== undefined) {
        const estimated = Math.floor(((endTime ?? Date.now()) - startTime) / durationMs) + 1;
        if (estimated < 130) {
          throw new Error(
            `所选时间范围按 ${backtestInterval} 周期大约只有 ${Math.max(estimated, 0)} 根 K 线，至少需要 130 根。` +
            `请清空起止时间（按拉取根数往前拉），或把起始时间提前到 ${suggestedStartText} 之前`,
          );
        }
      }
      candles = await this.runtime.client.loadHistoryCandles(instance.symbol, backtestInterval, {
        limit: Math.floor(limit),
        ...(startTime !== undefined ? { startTime } : {}),
        ...(endTime !== undefined ? { endTime } : {}),
      });
      if (candles.length < 130) {
        throw new Error(
          `OKX 只拉到 ${candles.length} 根已收盘 K 线（${instance.symbol} · ${backtestInterval}），至少需要 130 根。` +
          (startTime !== undefined
            ? `请清空起止时间（按拉取根数往前拉），或把起始时间提前到 ${suggestedStartText} 之前`
            : "该标的该周期历史数据可能不足，请换更小周期或确认标的存在"),
        );
      }
    }
    // 数学风控：参数（目标波动/限额/回看）取设置页当前值，
    // 开关以回测弹窗勾选为准（未传则跟随设置页开关），与实盘同一计算口径。
    const boolOr = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);
    const result = HistoryBacktestEngine.run(instance, candles, source, {
      interval: backtestInterval,
      ...(parsed.initialCapital !== undefined ? { initialCapital: Number(parsed.initialCapital) } : {}),
      ...(parsed.feeRate !== undefined ? { feeRate: Number(parsed.feeRate) } : {}),
      ...(parsed.slippageRate !== undefined ? { slippageRate: Number(parsed.slippageRate) } : {}),
      ...(parsed.trialCount !== undefined ? { trialCount: Number(parsed.trialCount) } : {}),
      // 卡尔曼信号平滑：弹窗勾选为准，未传跟随该实例的开关（默认关，策略无关）。
      kalmanFilter: boolOr(parsed.kalmanFilter, instance.kalmanSmoothing),
      // 最优停止出场：默认关，弹窗勾选才开，只影响本次回测不进实盘。
      optimalStopping: boolOr(parsed.optimalStopping, false),
      mathRisk: {
        garchEnabled: boolOr(parsed.mathRisk?.garchEnabled, this.globalSettings.garchEnabled),
        garchTargetVolPct: this.globalSettings.garchTargetVolPct,
        garchLookbackBars: this.globalSettings.garchLookbackBars,
        kellyEnabled: boolOr(parsed.mathRisk?.kellyEnabled, this.globalSettings.kellyEnabled),
        varEnabled: boolOr(parsed.mathRisk?.varEnabled, this.globalSettings.varEnabled),
        varLimitPct: this.globalSettings.varLimitPct,
        varLookbackBars: this.globalSettings.varLookbackBars,
      },
      // 天平：弹窗勾选为准，未传跟随设置页开关（默认关）；β/γ/阈值取设置页。
      sigmoidBalance: {
        enabled: boolOr(parsed.sigmoidBalance?.enabled, this.globalSettings.sigmoidEnabled),
        beta: this.globalSettings.sigmoidBeta,
        gamma: this.globalSettings.sigmoidGamma,
        minRebalancePct: this.globalSettings.sigmoidMinRebalancePct,
      },
    }, warnings);
    // 记住最近回测指标供 AI 数学上下文引用（夏普/Calmar/DSR）；只存摘要不存明细。
    this.lastBacktestSummary = {
      instanceName: result.instance.name,
      symbol: result.instance.symbol,
      interval: result.interval,
      candleCount: result.candleCount,
      returnPct: result.summary.returnPct,
      maxDrawdownPct: result.summary.maxDrawdownPct,
      totalTrades: result.summary.totalTrades,
      winRatePct: result.summary.winRatePct,
      profitFactor: result.summary.profitFactor,
      metrics: result.summary.metrics,
      latest: result.latest,
      ranAt: Date.now(),
    };
    return result;
  }


  /**
   * 进化实验室：启动 GA 参数进化（后台运行，立即返回任务状态）。
   * 数据口径与历史回测一致：OKX 历史已收盘 K 线或 CSV 导入；
   * 只评估产出挑战者，绝不下单、绝不改原实例、绝不自动上线。
   */
  public async startEvolution(body: string): Promise<unknown> {
    const parsed = JSON.parse(body) as {
      instanceId?: unknown; source?: unknown; csv?: unknown; interval?: unknown; limit?: unknown;
      populationSize?: unknown; generations?: unknown; fatalDrawdownPct?: unknown; seed?: unknown;
    };
    const instance = this.strategyInstances.find((item) => item.id === parsed.instanceId);
    if (!instance) throw new Error("策略实例不存在，请刷新策略列表后重试");
    const interval = ChartInterval.normalizeBacktest(parsed.interval, instance.interval);
    const source = parsed.source === "csv" ? "csv" : parsed.source === "okx" ? "okx" : null;
    if (!source) throw new Error("数据来源无效，请选择 OKX 历史 K 线或 CSV 导入");
    let candles: import("../data/types.js").Candle[];
    if (source === "csv") {
      if (typeof parsed.csv !== "string" || parsed.csv.trim().length === 0) {
        throw new Error("请先选择 CSV 历史数据文件");
      }
      candles = CsvCandleParser.parse(parsed.csv).candles;
    } else {
      if (!this.runtime.client.loadHistoryCandles) throw new Error("当前交易客户端不支持历史 K 线拉取");
      const limit = parsed.limit === undefined ? 3000 : Number(parsed.limit);
      if (!Number.isFinite(limit) || limit < 390 || limit > 5000) {
        throw new Error("进化拉取根数必须在 390 到 5000 之间（默认 3000）");
      }
      candles = await this.runtime.client.loadHistoryCandles(instance.symbol, interval, { limit: Math.floor(limit) });
    }
    const status = await this.evolutionService.start(instance, candles, interval, {
      ...(parsed.populationSize !== undefined ? { populationSize: Number(parsed.populationSize) } : {}),
      ...(parsed.generations !== undefined ? { generations: Number(parsed.generations) } : {}),
      ...(parsed.fatalDrawdownPct !== undefined ? { fatalDrawdownPct: Number(parsed.fatalDrawdownPct) } : {}),
      ...(parsed.seed !== undefined ? { seed: Number(parsed.seed) } : {}),
    });
    this.addActivity({
      type: "system", title: "进化实验室已启动",
      detail: `${instance.name} · ${instance.symbol} · ${interval} · ${candles.length} 根 K 线（只评估不下单，挑战者需人工晋升）`,
    });
    return { status, challengers: (await this.evolutionService.snapshot()).challengers };
  }

  /** 进化实验室查进度：任务状态 + 挑战者参数包列表。 */
  public async evolutionSnapshot(): Promise<unknown> {
    return this.evolutionService.snapshot();
  }

  /**
   * 人工晋升挑战者：以来源实例为模板生成一条新实例（挑战者参数覆盖、
   * 默认停用），原实例原样保留；启用与否由用户在策略页手动决定，
   * 绝不自动上线。来源实例已删除时明确报错，不凭空造实例。
   */
  public async promoteChallenger(body: string): Promise<unknown> {
    const parsed = JSON.parse(body) as { challengerId?: unknown };
    const challenger = await this.evolutionService.findChallenger(parsed.challengerId);
    const source = this.strategyInstances.find((item) => item.id === challenger.sourceInstanceId);
    if (!source) throw new Error("来源实例已被删除，无法晋升；请丢弃该挑战者后对现有实例重新进化");
    const now = Date.now();
    const name = `${source.name}·进化`.slice(0, 40);
    // 经模型校验组装：挑战者参数逐字段覆盖来源实例，其余（杠杆/方向等）沿用来源。
    const input = StrategyInstanceModel.validateInput({ ...source, ...challenger.params, name });
    const instance: StrategyInstance = {
      ...input, id: StrategyInstanceModel.newId(), enabled: false, builtin: false,
      createdAt: now, updatedAt: now,
    };
    await this.instanceStore.save(instance);
    this.strategyInstances = [...this.strategyInstances, instance];
    await this.evolutionService.markPromoted(challenger.id, instance.id);
    this.addActivity({
      type: "system", title: "挑战者已晋升为新实例",
      detail: `${instance.name} · ${instance.symbol} · ${instance.interval}（默认停用，需手动启用）`,
    });
    return { state: this.state(), ...(await this.evolutionService.snapshot()) };
  }

  /** 丢弃挑战者参数包（保留记录可追溯）。 */
  public async discardChallenger(body: string): Promise<unknown> {
    const parsed = JSON.parse(body) as { challengerId?: unknown };
    const challenger = await this.evolutionService.discard(parsed.challengerId);
    this.addActivity({ type: "system", title: "挑战者已丢弃", detail: `${challenger.sourceInstanceName} 的进化参数包已丢弃` });
    return this.evolutionService.snapshot();
  }

  /** 组装 AI 数学上下文：与数据模型 tab 同一份状态口径，聊天/审核/数学分析共用。 */
  private aiMathContext(): Record<string, unknown> {
    const snapshot = this.state();
    return AiMathContextBuilder.build({
      symbol: snapshot.symbol,
      interval: snapshot.interval,
      latestPrice: snapshot.market.latestPrice,
      position: snapshot.position,
      account: {
        quoteAsset: snapshot.account.quoteAsset,
        quoteFree: snapshot.account.quoteFree,
        estimatedEquity: snapshot.account.estimatedEquity,
      },
      strategy: snapshot.strategy,
      settings: snapshot.settings,
      // AI 引用的马尔可夫矩阵以概率矩阵页所选周期为准（注明 interval），
      // 标的已切换时旧矩阵作废、回退图表周期矩阵，防跨标的引用。
      mathRisk: this.selectedMarkovView && this.selectedMarkovView.symbol === snapshot.symbol
        ? { ...snapshot.settingsRuntime.mathRisk, markov: this.selectedMarkovView }
        : snapshot.settingsRuntime.mathRisk,
      executions: snapshot.executions,
      strategyInstances: snapshot.strategyInstances.map((item) => ({
        name: item.name, type: item.type, symbol: item.symbol, interval: item.interval,
        enabled: item.enabled, running: item.running, kalmanSmoothing: item.kalmanSmoothing,
        positionFraction: item.positionFraction, leverage: item.leverage,
        buySignal: item.buySignal, sellSignal: item.sellSignal,
      })),
      automation: snapshot.automation,
      dailyPnl: {
        realized: snapshot.settingsRuntime.dailyRealizedPnl,
        unrealized: snapshot.settingsRuntime.dailyUnrealizedPnl,
        total: snapshot.settingsRuntime.dailyPnl,
        dailyLossLimitReached: snapshot.settingsRuntime.dailyLossLimitReached,
      },
      lastBacktest: this.lastBacktestSummary,
    });
  }

  /**
   * AI 数学分析（一键/定时共用）：组装数学上下文 -> AI 结构化五段分析 ->
   * 结果进状态推送与活动日志。只分析不下单；防并发复用同一 Promise；
   * AI 未启用/输出不合规时抛中文错误（定时触发则只写日志不刷屏重试）。
   */
  public async analyzeMathWithAi(trigger: "manual" | "scheduled" = "manual"): Promise<DashboardState> {
    if (this.aiMathInFlight) {
      await this.aiMathInFlight.catch(() => undefined);
      return this.state();
    }
    const snapshot = this.state();
    this.aiMathInFlight = this.aiAdvisor.analyzeMath(this.aiMathContext(), {
      symbol: snapshot.symbol,
      interval: snapshot.interval,
      trigger,
    });
    try {
      const analysis = await this.aiMathInFlight;
      this.aiMathAnalysis = analysis;
      this.aiMathAnalysisHistory = [analysis, ...this.aiMathAnalysisHistory].slice(0, 10);
      await this.saveAiHistory({ kind: "math", createdAt: analysis.generatedAt, symbol: analysis.symbol, interval: analysis.interval, title: trigger === "scheduled" ? "AI 数学分析（定时）" : "AI 数学分析", prompt: "数学模型上下文分析（只分析不下单）", summary: analysis.summary, conclusion: analysis.summary, confidence: analysis.confidence, model: analysis.model, payload: analysis });
      this.addActivity({
        type: "ai",
        title: trigger === "scheduled" ? "AI 数学分析（定时）" : "AI 数学分析",
        detail: `${analysis.symbol} · ${analysis.interval}：${analysis.summary}`,
      });
      this.broadcast();
      return this.state();
    } finally {
      this.aiMathInFlight = null;
    }
  }

  /** 按设置重排 AI 数学分析定时器：开关关或已停机则清除；间隔分钟转毫秒。 */
  private rescheduleAiMathAnalysis(): void {
    if (this.aiMathTimer) clearInterval(this.aiMathTimer);
    this.aiMathTimer = null;
    if (!this.globalSettings.aiMathAutoAnalysisEnabled || this.stopped) return;
    const intervalMs = Math.max(5, this.globalSettings.aiMathAutoAnalysisIntervalMinutes) * 60_000;
    this.aiMathTimer = setInterval(() => {
      // 定时分析失败只写日志（AI 未启用/配额等），不重试不刷屏，下个周期再试。
      void this.analyzeMathWithAi("scheduled").catch((error: unknown) => {
        this.addActivity({
          type: "ai",
          title: "AI 数学分析（定时）失败",
          detail: error instanceof Error ? error.message : String(error),
        });
        this.broadcast();
      });
    }, intervalMs);
    this.aiMathTimer.unref?.();
  }

  public async chatWithAi(body: string): Promise<{ answer: string }> {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message !== "string" || parsed.message.trim().length === 0) throw new Error("请输入要询问 AI 的内容");
    const snapshot = this.state();
    const answer = await this.aiAdvisor.chat(parsed.message.trim(), { symbol: snapshot.symbol, latestPrice: snapshot.market.latestPrice, position: snapshot.position, orders: snapshot.orders.slice(0, 20), account: { quoteAsset: snapshot.account.quoteAsset, quoteFree: snapshot.account.quoteFree, estimatedEquity: snapshot.account.estimatedEquity }, mathContext: this.aiMathContext() });
    await this.saveAiHistory({ kind: "chat", symbol: snapshot.symbol, interval: snapshot.interval, title: "AI 提问", prompt: parsed.message.trim(), summary: answer.slice(0, 200), conclusion: "", model: this.aiAdvisor.modelName, payload: { question: parsed.message.trim(), answer } });
    return { answer };
  }

  public async reviewManualTrade(body: string): Promise<DashboardState> {
    this.assertTradingReady();
    return this.enqueueLifecycle(async () => {
      this.assertTradingReady();
      const parsed = JSON.parse(body) as { strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown; direction?: unknown };
      const input = this.parseManualInput(parsed);
      try {
        if (input.interval !== (this.runtime.client.interval ?? this.runtime.interval)) {
          this.refreshAutomationFromInstances(this.trader.symbol, input.interval);
          await this.trader.switchInterval(input.interval);
        }
      } catch (error) {
        this.refreshAutomationFromInstances();
        this.scheduleRetryIfTraderStopped(error);
        throw error;
      }
      const result = await this.trader.reviewManualBuy(input);
      if (!result || result.source === "error") throw new Error("AI 仓位审核失败，已阻止下单");
      this.pendingManualReview = { fingerprint: this.manualFingerprint(input), reviewedAt: Date.now() };
      return this.state();
    });
  }

  public async manualTrade(body: string): Promise<void> {
    this.assertTradingReady();
    await this.enqueueLifecycle(async () => {
      this.assertTradingReady();
      const parsed = JSON.parse(body) as { side?: unknown; strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown; direction?: unknown };
      // BUY=开多、SHORT=开空、SELL=平仓（平多/平空按持仓方向）。
      const side = parsed.side === "BUY" || parsed.side === "SELL" || parsed.side === "SHORT" ? parsed.side : null;
      if (!side) throw new Error("交易方向无效");
      if (side === "SHORT") parsed.direction = "short";
      if (side === "BUY" || side === "SHORT") {
        if (parsed.strategyId !== "gushi-ma") throw new Error("买入前必须选择有效策略");
        const interval = typeof parsed.interval === "string" ? parsed.interval : "";
        if (!["1h", "1d", "1w", "1M"].includes(interval)) throw new Error("葛氏策略手动交易只支持 1h / 1d / 1w / 1M 周期");
        try {
          if (interval !== (this.runtime.client.interval ?? this.runtime.interval)) {
            this.refreshAutomationFromInstances(this.trader.symbol, interval);
            await this.trader.switchInterval(interval);
          }
        } catch (error) {
          this.refreshAutomationFromInstances();
          this.scheduleRetryIfTraderStopped(error);
          throw error;
        }
        const input = this.parseManualInput(parsed);
        const fingerprint = this.manualFingerprint(input);
        if (!this.pendingManualReview || this.pendingManualReview.fingerprint !== fingerprint || Date.now() - this.pendingManualReview.reviewedAt > 5 * 60 * 1000) throw new Error("请先完成本次参数的 AI 仓位审核，审核有效期为 5 分钟");
        await this.trader.manualBuy(input);
        this.pendingManualReview = null;
      } else await this.trader.manualSell();
    });
  }


  private parseManualInput(parsed: { strategyId?: unknown; interval?: unknown; leverage?: unknown; marginAmount?: unknown; contracts?: unknown; direction?: unknown }): { strategyId?: never; interval: string; leverage: number; marginAmount: number; contracts?: number; direction: "long" | "short" } {
    if (parsed.strategyId !== "gushi-ma") throw new Error("买入前必须选择有效策略");
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    if (!["1h", "1d", "1w", "1M"].includes(interval)) throw new Error("葛氏策略手动交易只支持 1h / 1d / 1w / 1M 周期");
    const leverage = Number(parsed.leverage); const marginAmount = Number(parsed.marginAmount); const contracts = parsed.contracts === undefined || parsed.contracts === "" ? undefined : Number(parsed.contracts);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    if (!Number.isFinite(marginAmount) || marginAmount <= 0 || (contracts !== undefined && (!Number.isFinite(contracts) || contracts <= 0))) throw new Error("下单数量参数无效");
    if (parsed.direction !== undefined && parsed.direction !== "long" && parsed.direction !== "short") throw new Error("手动开仓方向无效（long=开多，short=开空）");
    return { interval, leverage, marginAmount, direction: parsed.direction === "short" ? "short" : "long", ...(contracts !== undefined ? { contracts } : {}) };
  }

  private manualFingerprint(input: { interval: string; leverage: number; marginAmount: number; contracts?: number; direction?: "long" | "short" }): string { return JSON.stringify({ direction: "long", ...input }); }

  public async switchSymbol(body: string): Promise<void> {
    let parsed: { symbol?: unknown };
    try { parsed = JSON.parse(body) as { symbol?: unknown }; } catch { throw new Error("币种切换请求格式无效"); }
    const symbol = typeof parsed.symbol === "string" ? parsed.symbol.trim().toUpperCase() : "";
    if (!symbol) throw new Error("缺少 symbol 参数");
    // 以 OKX instruments 实时列表为准校验（缓存过期/为空时先刷新），任意上线币种都可切，不写死 BTC。
    const instruments = await this.getInstruments();
    if (!instruments.some((instrument) => instrument.symbol === symbol)) {
      throw new Error(`币种不在 OKX 可交易列表中：${symbol}（当前为 ${this.runtime.config.instrumentType} / ${this.runtime.quoteAsset} 计价）`);
    }
    await this.enqueueLifecycle(async () => {
      this.refreshAutomationFromInstances(symbol);
      try {
        await this.trader.switchSymbol(symbol);
        this.markReadyIfTraderStarted();
      } catch (error) {
        this.refreshAutomationFromInstances();
        this.scheduleRetryIfTraderStopped(error);
        throw error;
      }
    });
    this.addActivity({ type: "system", title: "交易对已切换", detail: `${this.runtime.platform.toUpperCase()} · ${symbol}` });
  }

  public addClient(socket: WebSocket): void {
    this.clients.add(socket);
    socket.send(JSON.stringify({ type: "state", payload: this.state() }));
    socket.on("close", () => this.clients.delete(socket));
    // 断连类错误（EPIPE 等）直接剔除并终止，避免半开连接继续被广播写入。
    socket.on("error", () => { this.clients.delete(socket); socket.terminate(); });
  }

  public async stop(): Promise<void> {
    // 先作废重试代次并清定时器，再等正在进行的初始化/切换收尾，防停机后又被重试拉起。
    this.stopped = true;
    this.startupGeneration += 1;
    this.startupStatus = "stopped";
    this.nextRetryAt = null;
    this.startupRetryDelayMs = null;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (this.aiMathTimer) clearInterval(this.aiMathTimer);
    this.aiMathTimer = null;
    await this.lifecycleChain;
    await this.trader.stop();
    await this.repository?.close();
    for (const socket of this.clients) socket.close();
    this.clients.clear();
  }

  private async handleOrderAction(action: import("../live/live-trader.js").LiveTraderAction): Promise<void> {
    const order: PersistedOrder = { exchangeOrderId: action.exchangeOrderId, strategyId: action.strategyId, strategyName: this.trader.strategyNames[action.strategyId], strategyVersion: "1.0.0", platform: this.runtime.platform, mode: this.runtime.mode, symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, side: action.side, ...(action.positionSide ? { positionSide: action.positionSide } : {}), quantity: action.quantity, price: action.price, reason: action.reason, executedAt: action.timestamp, ...(action.entryOrderId ? { entryOrderId: action.entryOrderId } : {}), ...(action.realizedProfit !== undefined ? { realizedProfit: action.realizedProfit } : {}), ...(action.realizedProfitPercent !== undefined ? { realizedProfitPercent: action.realizedProfitPercent } : {}) };
    await this.repository?.saveOrder(order);
    await this.refreshPerformance();
    if (action.realizedProfit === undefined || !action.entryOrderId || !this.aiAdvisor.enabled) return;
    const entry = this.orders.find((item) => item.exchangeOrderId === action.entryOrderId) ?? (this.repository ? await this.findPersistedEntryOrder(action.entryOrderId) : null);
    if (!entry) return;
    const priorReviews = this.repository ? await this.repository.loadTradeOutcomeReviews(10, action.strategyId) : [];
    const review = await this.aiAdvisor.reviewTradeOutcome({ strategyId: action.strategyId, symbol: this.trader.symbol, interval: order.interval, entry: { orderId: entry.exchangeOrderId, price: entry.price, quantity: entry.quantity, reason: entry.reason, timestamp: entry.timestamp }, exit: { orderId: action.exchangeOrderId, price: action.price, reason: action.reason, timestamp: action.timestamp }, realizedProfit: action.realizedProfit, realizedProfitPercent: action.realizedProfitPercent ?? 0, strategyContext: this.trader.getStatus().latestEvaluation, priorReviews });
    const persistedReview = { id: 0, strategyId: action.strategyId, symbol: this.trader.symbol, interval: order.interval, entryOrderId: entry.exchangeOrderId, exitOrderId: action.exchangeOrderId, entryPrice: entry.price, exitPrice: action.price, quantity: action.quantity, realizedProfit: action.realizedProfit, realizedProfitPercent: action.realizedProfitPercent ?? 0, review };
    this.outcomeReviews = [persistedReview, ...this.outcomeReviews].slice(0, 20);
    if (this.repository) await this.repository.saveTradeOutcomeReview(persistedReview);
    await this.saveAiHistory({ kind: "outcome", createdAt: review.reviewedAt, symbol: this.trader.symbol, interval: order.interval, title: "AI 交易复盘", prompt: "平仓后自动复盘", summary: review.summary, conclusion: review.outcome, confidence: review.confidence, payload: review });
    this.addActivity({ type: "ai", title: `AI 交易复盘 ${review.outcome}`, detail: review.summary });
  }

  private handleTraderUpdate(status: LiveTraderStatus): void {
    const action = status.lastAction;
    if (action && action.timestamp > this.previousActionTimestamp) {
      this.previousActionTimestamp = action.timestamp;
      this.orders = [{ id: this.activityId + 1, exchangeOrderId: action.exchangeOrderId, strategyId: action.strategyId, strategyName: this.trader.strategyNames[action.strategyId], symbol: this.trader.symbol, side: action.side, ...(action.positionSide ? { positionSide: action.positionSide } : {}), quantity: action.quantity, price: action.price, reason: action.reason, timestamp: action.timestamp, ...(action.realizedProfit !== undefined ? { realizedProfit: action.realizedProfit } : {}), ...(action.realizedProfitPercent !== undefined ? { realizedProfitPercent: action.realizedProfitPercent } : {}) }, ...this.orders].slice(0, 100);
      this.addActivity({
        type: "order",
        side: action.side,
        title: `${action.positionSide === "short" ? (action.realizedProfit !== undefined ? "平空" : "开空") : action.realizedProfit !== undefined ? "平多" : "开多"} ${this.trader.symbol}`,
        detail: `${DashboardHttp.formatNumber(action.quantity)} · ${DashboardHttp.formatNumber(action.price)} · ${action.reason}`,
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
      void this.checkDailyLossHalt();
      if (changed && this.previousBalance.size > 0) {
        this.addActivity({ type: "balance", title: "账户余额已更新", detail: `${this.trader.quoteAsset} 可用 ${DashboardHttp.formatNumber(next.find((row) => row.asset === this.trader.quoteAsset)?.free ?? 0)}` });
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
      { id: "ou-mean-reversion", name: "OU 均值回归 · 震荡", category: "均值回归" },
      { id: "ema-fractal", name: "EMA20/50/100 + 威廉分型 · 5分钟", category: "趋势" },
    ] as const;
    return summaries.map((definition) => {
      const evaluation = status.strategyEvaluations[definition.id];
      const performance = this.strategyPerformance.get(definition.id);
      const ownsPosition = status.positionStrategyId === definition.id;
      const unrealizedProfit = ownsPosition && status.position ? (status.position.side === "short" ? -1 : 1) * ((status.latestCandle?.close ?? status.position.entryPrice) - status.position.entryPrice) * status.position.quantity : 0;
      const unrealizedPercent = ownsPosition && status.position && status.position.entryPrice > 0 ? unrealizedProfit / (status.position.entryPrice * status.position.quantity) * 100 : 0;
      return { id: definition.id, name: definition.name, version: "1.0.0", category: definition.category, status: this.enabledStrategyIds.has(definition.id) && status.marketConnected ? "running" as const : "stopped" as const, executionSupported: true, profit: (performance?.realizedProfit ?? 0) + unrealizedProfit, profitPercent: (performance?.realizedProfitPercent ?? 0) + unrealizedPercent, orderCount: this.orders.filter((order) => order.strategyId === definition.id).length, buySignal: evaluation?.signal.buy ?? null, sellSignal: evaluation?.signal.sell ?? null };
    });
  }

  private strategyExecutions(status: LiveTraderStatus): import("./dashboard-types.js").StrategyExecution[] {
    return this.strategySummaries(status).map((summary) => {
      const strategyOrders = this.orders.filter((order) => order.strategyId === summary.id);
      const exits = strategyOrders.filter((order) => order.realizedProfit !== undefined);
      const realizedProfit = exits.reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0);
      const winners = exits.filter((order) => (order.realizedProfit ?? 0) > 0).length;
      const losers = exits.filter((order) => (order.realizedProfit ?? 0) < 0).length;
      const grossProfit = exits.filter((order) => (order.realizedProfit ?? 0) > 0).reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0);
      const grossLoss = Math.abs(exits.filter((order) => (order.realizedProfit ?? 0) < 0).reduce((sum, order) => sum + (order.realizedProfit ?? 0), 0));
      const position = status.positionStrategyId === summary.id ? status.position : null;
      const unrealizedProfit = position ? (position.side === "short" ? -1 : 1) * ((status.latestCandle?.close ?? position.entryPrice) - position.entryPrice) * position.quantity : 0;
      return { strategyId: summary.id, strategyName: summary.name, symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, status: summary.status, executionSupported: summary.executionSupported, startedAt: this.enabledStrategyIds.has(summary.id) ? (this.activity.find((item) => item.title === "策略自动交易已启动")?.at ?? null) : null, lastSignal: summary.buySignal ?? summary.sellSignal, position, realizedProfit, unrealizedProfit, completedTrades: exits.length, winningTrades: winners, losingTrades: losers, winRatePct: exits.length ? winners / exits.length * 100 : 0, profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Number.POSITIVE_INFINITY : 0, lastActionAt: strategyOrders[0]?.timestamp ?? null };
    });
  }

  private async persistMonitorSnapshot(): Promise<void> {
    if (!this.repository) return;
    const status = this.trader.getStatus();
    const candle = status.latestCandle;
    const position = status.position;
    const markPrice = candle?.close ?? 0;
    const unrealizedProfit = position ? (position.side === "short" ? -1 : 1) * (markPrice - position.entryPrice) * position.quantity : 0;
    const terminationCondition = position ? `固定止损 ${(this.runtime.config.strategy.stopLossPct * 100).toFixed(2)}% · 移动止损 ${(this.runtime.config.strategy.trailingStopPct * 100).toFixed(2)}% · 峰值激活 ${(this.runtime.config.strategy.trailingActivationProfit * 100).toFixed(2)}%` : "无持仓：等待策略入场信号";
    try { await this.repository.saveMonitorSnapshot({ strategyId: "gushi-ma", symbol: this.trader.symbol, interval: this.runtime.client.interval ?? this.runtime.interval, timestamp: Date.now(), equity: this.state().account.estimatedEquity, unrealizedProfit, positionQuantity: position?.quantity ?? 0, entryPrice: position?.entryPrice ?? 0, markPrice, terminationCondition, signal: status.latestEvaluation?.signal.buy ?? status.latestEvaluation?.signal.sell ?? "NONE" }); } catch (error) { logger.warn(`策略监控快照保存失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  private async refreshPerformance(): Promise<void> {
    if (!this.repository) return;
    const rows = await this.repository.loadStrategyPerformance();
    this.strategyPerformance = new Map(rows.map((row) => [row.strategyId, row]));
  }

  private toDashboardOrder(order: PersistedOrder, index: number): DashboardOrder {
    return { id: index + 1, exchangeOrderId: order.exchangeOrderId, strategyId: order.strategyId, strategyName: order.strategyName, symbol: order.symbol, side: order.side, ...(order.positionSide ? { positionSide: order.positionSide } : {}), quantity: order.quantity, price: order.price, reason: order.reason, timestamp: order.executedAt, ...(order.realizedProfit !== undefined ? { realizedProfit: order.realizedProfit } : {}), ...(order.realizedProfitPercent !== undefined ? { realizedProfitPercent: order.realizedProfitPercent } : {}) };
  }

  private addActivity(input: Omit<DashboardActivity, "id" | "at">): void {
    this.activity = [{ id: ++this.activityId, at: Date.now(), ...input }, ...this.activity].slice(0, 30);
    this.broadcast();
  }

  private broadcast(): void {
    const message = JSON.stringify({ type: "state", payload: this.state() });
    for (const socket of this.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      // 发送失败（客户端已断开）立即剔除，不等 close 事件，避免反复写死连接。
      socket.send(message, (error) => {
        if (error) { this.clients.delete(socket); socket.terminate(); }
      });
    }
  }
}
