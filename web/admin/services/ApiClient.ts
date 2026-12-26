/**
 * ApiClient —— 后端 HTTP 接口客户端（服务层）。
 * 职责：集中封装全部 /api/* 调用，组件只调语义化方法、不直接 fetch，
 * 后端路径或错误格式变化时只改这一个文件。
 * 协作：App 创建单例并分发给各页面/面板；实时状态推送不在这里，走 DashboardSocket。
 * 约定：非 2xx 一律抛 Error，消息优先取后端返回的 error 字段，调用方负责提示用户。
 */
import type { DashboardState, GlobalTradingSettings } from "../../../src/dashboard/dashboard-types.js";
import type { EvolutionChallenger, EvolutionJobStatus } from "../../../src/evolution/evolution-types.js";
export class ApiClient {
  /** 统一 POST JSON 并解析响应；失败抛错，成功返回解析后的数据。 */
  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `请求失败（${response.status}）`);
    return data;
  }

  /** 拉取状态快照（首屏用）；失败返回 null 而不是抛错，页面先以空状态渲染、等推送补齐。 */
  public async getState(): Promise<DashboardState | null> {
    const response = await fetch("/api/state");
    if (!response.ok) return null;
    return (await response.json()) as DashboardState;
  }

  /** 查询 OKX 可用交易对列表（后端带 10 分钟缓存）；失败抛带后端原因的 Error。 */
  public async getInstruments(): Promise<DashboardState["instruments"]> {
    const response = await fetch("/api/instruments");
    const data = (await response.json().catch(() => ({}))) as DashboardState["instruments"] & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `查询币种失败（${response.status}）`);
    return data;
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
    const response = await fetch("/api/evolution");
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
    const response = await fetch(`/api/markov?interval=${encodeURIComponent(interval)}`);
    const data = (await response.json().catch(() => ({}))) as DashboardState["settingsRuntime"]["mathRisk"]["markov"] & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `概率矩阵拉取失败（${response.status}）`);
    return data;
  }

  /** AI 数学分析一键触发：返回最新状态（含 ai.mathAnalysis），只分析不下单。 */
  public aiMathAnalysis(): Promise<DashboardState> {
    return this.post("/api/ai-math-analysis", {});
  }

  public aiChat(message: string): Promise<{ answer?: string }> {
    return this.post("/api/ai-chat", { message });
  }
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
