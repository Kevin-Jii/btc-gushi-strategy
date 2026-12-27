/**
 * ApiClient —— 后端 HTTP 接口客户端（服务层）。
 * 职责：集中封装全部 /api/* 调用，组件只调语义化方法、不直接 fetch，
 * 后端路径或错误格式变化时只改这一个文件。
 * 协作：App 创建单例并分发给各页面/面板；实时状态推送不在这里，走 DashboardSocket。
 * 约定：非 2xx 一律抛 Error，消息优先取后端返回的 error 字段，调用方负责提示用户。
 * loading 分级（scope）：回测、下单、策略增删改、设置保存、进化、重连、
 * 查币种、概率矩阵等 scope=global，慢请求全屏「正在加载中」防重复点击；
 * 切币种/周期 scope=local-chart，只在图表卡片内局部 loading、旧图半透明保留，
 * 页面其他区域可操作，防重复切换由 App 的 switching 锁保证；
 * AI 类（数学分析/聊天/审核/仓位审核/历史删改）scope=local，
 * 不触发全屏，只由对应卡片在自身区域显示局部 loading 并禁用自身按钮，
 * 页面其他区域照常可看可操作。首屏快照、进化进度轮询、AI 历史分页
 * 不上报任何 loading。每个请求带超时，超时明示不无限转。
 */
import type { DashboardState, GlobalTradingSettings } from "../../../src/dashboard/dashboard-types.js";
import type { EvolutionChallenger, EvolutionJobStatus } from "../../../src/evolution/evolution-types.js";
import { GlobalLoading } from "./GlobalLoading.js";

/** 接口路径 → loading 文案；未登记的 POST 用通用文案，不漏触发。 */
const LOADING_LABELS: Record<string, string> = {
  "/api/retry-connection": "正在重新连接 OKX",
  "/api/symbol": "正在切换交易对",
  "/api/interval": "正在切换 K 线周期",
  "/api/trade-review": "正在 AI 审核",
  "/api/trade": "正在提交订单",
  "/api/automation": "正在更新自动执行",
  "/api/strategy-instances": "正在新增策略",
  "/api/strategy-instances/update": "正在保存策略",
  "/api/strategy-instances/toggle": "正在更新策略状态",
  "/api/strategy-instances/delete": "正在删除策略",
  "/api/strategy-instances/backtest": "正在历史回测",
  "/api/strategy-instances/pause-all": "正在暂停全部策略",
  "/api/evolution/start": "正在启动进化",
  "/api/evolution/promote": "正在晋升挑战者",
  "/api/evolution/discard": "正在丢弃挑战者",
  "/api/settings": "正在保存设置",
  "/api/ai-review": "正在 AI 审核",
  "/api/ai-math-analysis": "正在 AI 数学分析",
  "/api/ai-chat": "正在 AI 回复",
  "/api/ai-history/delete": "正在删除历史记录",
  "/api/ai-history/clear": "正在清空历史记录",
  "/api/instruments": "正在查询币种",
  "/api/markov": "正在计算概率矩阵",
};

/** loading 层级：global=全屏覆盖，local=发起卡片内，local-chart=图表卡片内。 */
type LoadingScope = "global" | "local" | "local-chart";

/**
 * 接口路径 → loading 层级；未登记默认 global（新接口宁可全屏也不漏防重复）。
 * AI 类全部 local：生成耗时长，全屏盖住整页看不到图表与持仓不合理，
 * 局部细线动画 + 卡片按钮禁用已足够防重复消耗配额。
 */
const LOADING_SCOPES: Record<string, LoadingScope> = {
  // 切币种/周期只盖图表卡片（App chartLoading），不全屏、不遮持仓与右侧栏。
  "/api/symbol": "local-chart",
  "/api/interval": "local-chart",
  "/api/trade-review": "local",
  "/api/ai-review": "local",
  "/api/ai-math-analysis": "local",
  "/api/ai-chat": "local",
  "/api/ai-history/delete": "local",
  "/api/ai-history/clear": "local",
};

/** 慢接口超时（毫秒）：回测拉历史 K 线、AI 生成都可能几十秒，给足但有上限。 */
function timeoutMsFor(path: string): number {
  if (path.startsWith("/api/strategy-instances/backtest")) return 180_000;
  if (path.startsWith("/api/ai-") || path.startsWith("/api/trade-review")) return 120_000;
  return 30_000;
}

export class ApiClient {
  /**
   * 带超时的 fetch：超时主动 abort 并抛中文错误。
   * 下单接口超时文案单独警告结果未确认，防止用户误以为没下成重复下单。
   */
  private async fetchWithTimeout(path: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = timeoutMsFor(path);
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(path, { ...init, signal: controller.signal });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        const seconds = Math.round(timeoutMs / 1000);
        throw new Error(path === "/api/trade"
          ? `下单请求超时（${seconds} 秒），结果未确认：请先核对持仓与订单，不要重复下单`
          : `请求超时（${seconds} 秒），请检查后端与网络后重试`);
      }
      throw new Error("无法连接后端服务，请确认后端已启动（npm run dev）");
    } finally {
      window.clearTimeout(timer);
    }
  }

  /**
   * 用户主动请求统一通道，按 scope 分级：
   * local/local-chart 直接执行、不上报全局，局部态由发起卡片/图表自己渲染；
   * global 上报 GlobalLoading（180ms 内完成不露面），失败把原因交给
   * loading 层留提示，同时原样抛给调用方处理。
   */
  private async withLoadingScope<T>(path: string, run: () => Promise<T>): Promise<T> {
    if ((LOADING_SCOPES[path] ?? "global") !== "global") return run();
    const token = GlobalLoading.shared().begin(LOADING_LABELS[path] ?? "正在加载中");
    try {
      const result = await run();
      GlobalLoading.shared().end(token);
      return result;
    } catch (error) {
      GlobalLoading.shared().end(token, error instanceof Error ? error.message : "请求失败");
      throw error;
    }
  }

  /** 统一 POST JSON 并解析响应；失败抛错，成功返回解析后的数据。 */
  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.withLoadingScope(path, async () => {
      const response = await this.fetchWithTimeout(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json().catch(() => ({}))) as T & { error?: string };
      if (!response.ok) throw new Error(data.error ?? `请求失败（${response.status}）`);
      return data;
    });
  }

  /** 拉取状态快照（首屏用）；失败返回 null 而不是抛错，页面先以空状态渲染、等推送补齐。 */
  public async getState(): Promise<DashboardState | null> {
    const response = await this.fetchWithTimeout("/api/state").catch(() => null);
    if (!response || !response.ok) return null;
    return (await response.json()) as DashboardState;
  }

  /** 查询 OKX 可用交易对列表（后端带 10 分钟缓存）；失败抛带后端原因的 Error。 */
  public async getInstruments(): Promise<DashboardState["instruments"]> {
    return this.withLoadingScope("/api/instruments", async () => {
      const response = await this.fetchWithTimeout("/api/instruments");
      const data = (await response.json().catch(() => ({}))) as DashboardState["instruments"] & { error?: string };
      if (!response.ok) throw new Error(data.error ?? `查询币种失败（${response.status}）`);
      return data;
    });
  }

  /** 立即重试连接 OKX：后端取消等待中的自动重试并马上再试，防并发由后端保证；返回当前状态，恢复进度经推送回流。 */
  public retryConnection(): Promise<DashboardState> {
    return this.post<DashboardState>("/api/retry-connection", {});
  }

  public switchSymbol(symbol: string): Promise<DashboardState> {
    return this.post<DashboardState>("/api/symbol", { symbol });
  }

  /** 切换周期；后端返回切换后的完整状态，失败抛带后端原因的 Error。 */
  public switchInterval(interval: string): Promise<DashboardState> {
    return this.post<DashboardState>("/api/interval", { interval });
  }

  public tradeReview(payload: TradePayload): Promise<{ ai?: DashboardState["ai"] }> {
    return this.post("/api/trade-review", payload);
  }

  /** 手动下单（下单密码已移除，AI 审核指纹仍由后端核对）。 */
  /** BUY=开多、SHORT=开空、SELL=平仓（平多/平空按持仓方向）。 */
  public trade(payload: TradePayload & { side: "BUY" | "SELL" | "SHORT" }): Promise<unknown> {
    return this.post("/api/trade", payload);
  }

  /** 兼容旧自动执行开关：按策略类型启停默认实例。 */
  public setAutomation(strategyIds: string[]): Promise<DashboardState> {
    return this.post("/api/automation", { strategyIds });
  }

  /** 新增策略实例，默认停用，返回最新状态。 */
  public createStrategyInstance(input: StrategyInstanceInput): Promise<DashboardState> {
    return this.post("/api/strategy-instances", input);
  }

  /** 编辑策略实例参数（类型不可改）。 */
  public updateStrategyInstance(id: string, input: StrategyInstanceInput): Promise<DashboardState> {
    return this.post("/api/strategy-instances/update", { id, ...input });
  }

  /** 启用/停用单个策略实例。 */
  public toggleStrategyInstance(id: string, enabled: boolean): Promise<DashboardState> {
    return this.post("/api/strategy-instances/toggle", { id, enabled });
  }

  /** 删除策略实例（内置默认实例后端会拒绝）。 */
  public deleteStrategyInstance(id: string): Promise<DashboardState> {
    return this.post("/api/strategy-instances/delete", { id });
  }

  /** 策略实例历史回测：OKX 历史 K 线或 CSV 导入，严格按策略逐根模拟，只模拟不下单。 */
  public runStrategyBacktest(input: StrategyBacktestInput): Promise<StrategyBacktestResult> {
    return this.post("/api/strategy-instances/backtest", input);
  }

  /** 进化实验室查进度：任务状态 + 挑战者参数包列表。 */
  public async getEvolution(): Promise<EvolutionSnapshot> {
    const response = await this.fetchWithTimeout("/api/evolution");
    const data = (await response.json().catch(() => ({}))) as EvolutionSnapshot & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `进化状态拉取失败（${response.status}）`);
    return data;
  }

  /** 启动 GA 参数进化（后台运行）：只产出挑战者，不下单、不自动上线。 */
  public startEvolution(input: EvolutionStartInput): Promise<EvolutionSnapshot> {
    return this.post("/api/evolution/start", input);
  }

  /** 人工晋升挑战者：生成新实例且默认停用，原实例保留。 */
  public promoteChallenger(challengerId: string): Promise<EvolutionSnapshot & { state: DashboardState }> {
    return this.post("/api/evolution/promote", { challengerId });
  }

  /** 丢弃挑战者参数包（保留记录）。 */
  public discardChallenger(challengerId: string): Promise<EvolutionSnapshot> {
    return this.post("/api/evolution/discard", { challengerId });
  }

  /** 全部暂停：停用所有实例，不影响已有持仓止损。 */
  public pauseAllStrategyInstances(): Promise<DashboardState> {
    return this.post("/api/strategy-instances/pause-all", {});
  }

  /** 更新全局策略控制设置（局部字段）：后端合并校验+持久化+即时生效，返回最新状态。 */
  public updateSettings(patch: Partial<GlobalTradingSettings>): Promise<DashboardState> {
    return this.post("/api/settings", patch);
  }

  public aiReview(analysisType: string): Promise<unknown> {
    return this.post("/api/ai-review", { analysisType });
  }

  /**
   * 按所选周期拉取马尔可夫概率矩阵：只重算矩阵展示，不切换图表/实盘策略周期，
   * 不下单；失败抛带后端原因的 Error，页面保留旧矩阵并提示。
   */
  public async getMarkov(interval: string): Promise<DashboardState["settingsRuntime"]["mathRisk"]["markov"]> {
    return this.withLoadingScope("/api/markov", async () => {
      const response = await this.fetchWithTimeout(`/api/markov?interval=${encodeURIComponent(interval)}`);
      const data = (await response.json().catch(() => ({}))) as DashboardState["settingsRuntime"]["mathRisk"]["markov"] & { error?: string };
      if (!response.ok) throw new Error(data.error ?? `概率矩阵拉取失败（${response.status}）`);
      return data;
    });
  }

  /** AI 数学分析一键触发：返回最新状态（含 ai.mathAnalysis），只分析不下单。 */
  public aiMathAnalysis(): Promise<DashboardState> {
    return this.post("/api/ai-math-analysis", {});
  }

  public aiChat(message: string): Promise<{ answer?: string }> {
    return this.post("/api/ai-chat", { message });
  }

  /** AI 历史分页列表（抽屉滚动加载）；不走全屏 loading，抽屉内自有加载态。 */
  public async getAiHistory(limit = 20, offset = 0): Promise<{ items: AiHistoryRecord[]; total: number }> {
    const response = await this.fetchWithTimeout(`/api/ai-history?limit=${limit}&offset=${offset}`);
    const data = (await response.json().catch(() => ({}))) as { items?: AiHistoryRecord[]; total?: number; error?: string };
    if (!response.ok) throw new Error(data.error ?? `历史记录拉取失败（${response.status}）`);
    return { items: Array.isArray(data.items) ? data.items : [], total: Number(data.total ?? 0) };
  }

  /** 删除单条 AI 历史（抽屉已二次确认）。 */
  public deleteAiHistory(id: string): Promise<{ deleted: boolean }> {
    return this.post("/api/ai-history/delete", { id });
  }

  /** 清空全部 AI 历史（抽屉已二次确认）。 */
  public clearAiHistory(): Promise<{ deleted: number }> {
    return this.post("/api/ai-history/clear", {});
  }
}

/** AI 历史一条记录，与后端 ai_history 表同口径。 */
export interface AiHistoryRecord {
  id: string;
  kind: "review" | "chat" | "math" | "outcome";
  createdAt: number;
  symbol: string;
  interval: string;
  title: string;
  prompt: string;
  summary: string;
  conclusion: string;
  confidence: number | null;
  model: string;
  payload: unknown;
}


/** 策略历史回测请求：数据来源二选一，仓位/杠杆/止损取实例参数。 */
export interface StrategyBacktestInput {
  instanceId: string;
  source: "okx" | "csv";
  /** 回测周期（4h/1d/1w 等），可与实例实盘周期不同；未传后端用实例周期。 */
  interval?: string;
  limit?: number;
  startTime?: number;
  endTime?: number;
  csv?: string;
  initialCapital?: number;
  feeRate?: number;
  slippageRate?: number;
  /** 调参尝试次数（Deflated Sharpe 输入），默认 1。 */
  trialCount?: number;
  /** 数学风控回测开关；参数取设置页当前值，未传跟随设置页开关。 */
  mathRisk?: { garchEnabled?: boolean; kellyEnabled?: boolean; varEnabled?: boolean };
  /** 卡尔曼信号平滑（策略无关）：未传跟随该实例开关，默认关。 */
  kalmanFilter?: boolean;
  /** 最优停止可选出场：默认关，勾选只影响本次回测对比，不进实盘。 */
  optimalStopping?: boolean;
  /** Sigmoid 天平：未传跟随设置页开关（默认关），β/γ/阈值取设置页。 */
  sigmoidBalance?: { enabled?: boolean };
}

/** 策略历史回测结果，与后端 HistoryBacktestResult 同口径。 */
export interface StrategyBacktestResult {
  instance: { id: string; name: string; type: string; symbol: string; interval: string; positionFraction: number; leverage: number; stopLossPct: number; trailingStopPct: number; kalmanSmoothing?: boolean; direction?: "long" | "short" | "both" };
  source: "okx" | "csv";
  /** 本次回测实际周期，与 instance.interval（实盘周期）可不同。 */
  interval: string;
  candleCount: number;
  startTime: number;
  endTime: number;
  trades: Array<{ positionSide?: "long" | "short"; entryTimestamp: number; exitTimestamp: number; entryPrice: number; exitPrice: number; quantity: number; margin: number; notional: number; fees: number; netPnl: number; returnPct: number; entryReason: string; exitReason: string }>;
  /** side 是形态方向，不等于下单；action/executed 决定已入场、待入场还是未入场。 */
  signals: Array<{ timestamp: number; side: "BUY" | "SELL"; signal: string; action: "queued-entry" | "queued-exit" | "ignored"; executed: boolean; reason: string; price: number }>;
  equity: Array<{ timestamp: number; equity: number }>;
  summary: {
    initialCapital: number; finalEquity: number; totalPnl: number; returnPct: number; maxDrawdownPct: number;
    totalTrades: number; winningTrades: number; losingTrades: number; winRatePct: number; profitFactor: number;
    averageWin: number; averageLoss: number; buySignals: number; sellSignals: number;
    queuedEntrySignals: number; queuedExitSignals: number; ignoredBuySignals: number; ignoredSellSignals: number;
    /** 风险调整评价指标（后端计算）：夏普/信息比率/Calmar/水下期/DSR。 */
    metrics: {
      sharpeRatio: number; informationRatio: number; calmarRatio: number; annualizedReturnPct: number;
      maxUnderwaterBars: number; maxUnderwaterDays: number; benchmarkReturnPct: number;
      trialCount: number; deflatedSharpePct: number; deflatedSharpeVerdict: string;
    };
    /** Kelly 事后建议（全部已平仓交易口径）。 */
    kelly: {
      samples: number; winRatePct: number; payoffRatio: number | null;
      fullKellyFraction: number | null; halfKellyCapFraction: number | null; note: string;
    };
    varBlockedSignals: number; kellyBlockedSignals: number; garchScaledEntries: number;
    /** EVT 尾部风险（只展示不拦截）；样本不足为 null。 */
    evt: { samples: number; exceedances: number; thresholdPct: number; shapeXi: number; var99Pct: number; var999Pct: number; cvar999Pct: number; maxObservedLossPct: number } | null;
    kalmanFilter: boolean;
    /** 蒙特卡洛重采样分布（收益/回撤分位数 %）；旧后端/样本不足为 null。 */
    monteCarlo: {
      paths: number; blockLength: number; seed: number; samples: number;
      returnQuantiles: { p5: number; p25: number; p50: number; p75: number; p95: number };
      drawdownQuantiles: { p5: number; p25: number; p50: number; p75: number; p95: number };
      probLossPct: number; probDrawdownOver20Pct: number; probDrawdownOver30Pct: number;
      medianFinalEquity: number;
    } | null;
    /** 最优停止出场启用状态与触发次数。 */
    optimalStopping: { enabled: boolean; exits: number };
    /** Sigmoid 天平参数与调仓统计（旧后端缺失时前端按未启用展示）。 */
    sigmoidBalance?: { enabled: boolean; beta: number; gamma: number; minRebalancePct: number; rebalances: number; rebalanceFees: number; rebalanceRealizedPnl: number };
  };
  openPosition: { positionSide?: "long" | "short"; entryTimestamp: number; entryPrice: number; quantity: number; margin: number; unrealizedPnl: number; entryReason: string } | null;
  latest: { canOrder: boolean; action: string; signal: string | null; reason: string; at: number; price: number };
  methodology: string[];
  warnings: string[];
}

export interface TradePayload {
  /** 开仓方向：long=开多（默认），short=开空；进 AI 审核指纹。 */
  direction?: "long" | "short";
  strategyId: string;
  interval: string;
  leverage: number;
  marginAmount: number;
  contracts?: number;
}

/** 策略实例表单参数，与后端 StrategyInstanceInput 同口径。 */
export interface StrategyInstanceInput {
  name: string;
  type: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal";
  symbol: string;
  interval: string;
  positionFraction: number;
  leverage: number;
  stopLossPct: number;
  trailingStopPct: number;
  /** OU 参数（仅 OU 类型生效）。 */
  ouLookbackBars: number;
  ouEntryZ: number;
  ouExitZ: number;
  ouMaxHalfLifeBars: number;
  /** MACD+KDJ 入场条件参数（仅该类型生效，默认原硬条件）。 */
  macdKdjVolumeMultiplier: number;
  macdKdjKdjOversold: number;
  macdKdjJOversold: number;
  macdKdjRequireDifPositive: boolean;
  macdKdjRequireKdjOversold: boolean;
  /** 卡尔曼信号平滑（数学模型预处理层，全策略类型通用，默认关）。 */
  kalmanSmoothing: boolean;
  /** 实例交易方向：long=只做多（默认），short=只做空，both=多空双向。 */
  direction: "long" | "short" | "both";
  /** 固定止盈（EMA+分型锁定 0.15，其余 0）。 */
  takeProfitPct: number;
  /** 葛氏均线/阈值（仅葛氏类型生效，默认 20/60/120/1.1/0.08/0.12）。 */
  gushiFastMA: number;
  gushiMidMA: number;
  gushiSlowMA: number;
  gushiVolumeMultiplier: number;
  gushiG4BiasThreshold: number;
  gushiG5BiasThreshold: number;
}

/** 进化实验室快照：任务状态 + 挑战者列表（与后端 evolution-types 同口径）。 */
export interface EvolutionSnapshot {
  status: EvolutionJobStatus;
  challengers: EvolutionChallenger[];
}

/** 启动进化请求：数据来源二选一，种群/代数可配（默认保守 32×10）。 */
export interface EvolutionStartInput {
  instanceId: string;
  source: "okx" | "csv";
  interval?: string;
  limit?: number;
  csv?: string;
  populationSize?: number;
  generations?: number;
  fatalDrawdownPct?: number;
  seed?: number;
}
