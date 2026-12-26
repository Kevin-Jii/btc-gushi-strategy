/**
 * AI 数学模型上下文组装器：把数学模型实时读数、开关、绩效与当前行情持仓
 * 组装成一份结构化只读上下文，供 AI 聊天、交易审核与「AI 数学分析」共用。
 *
 * 设计口径：
 * - 只组装、不计算新指标：数字全部来自状态推送同一口径（settingsRuntime.mathRisk），
 *   保证 AI 引用的数字与数据模型 tab 看到的一致，不另算一套。
 * - 缺失就是缺失：样本不足的读数保留 null 并汇总进 missingData，
 *   提示词要求 AI 明说无数据、禁止编造；最近回测指标没跑过回测时为 null。
 * - 不含任何密钥/凭证；AI 拿到上下文也只有分析权，没有下单工具。
 */

/** 组装输入：仪表盘状态的只读子集，字段与 DashboardState 同名同口径。 */
export interface AiMathContextInput {
  symbol: string;
  interval: string;
  latestPrice: number;
  /** 当前策略持仓摘要；无持仓为 null。 */
  position: unknown;
  /** 账户摘要（可用/权益）；不传为 null。 */
  account?: unknown;
  /** 当前策略信号摘要（买卖信号/趋势过滤/支撑阻力）；不传为 null。 */
  strategy?: unknown;
  /** 全局设置（含数学风控与 AI 自动分析开关）；只读展示口径。 */
  settings: {
    masterTradingEnabled?: boolean;
    autoTradingEnabled?: boolean;
    directionMode?: string;
    garchEnabled?: boolean;
    garchTargetVolPct?: number;
    garchLookbackBars?: number;
    kellyEnabled?: boolean;
    varEnabled?: boolean;
    varLimitPct?: number;
    varLookbackBars?: number;
    aiMathAutoAnalysisEnabled?: boolean;
    aiMathAutoAnalysisIntervalMinutes?: number;
  } | null | undefined;
  /** 数学模型实时读数（DashboardState.settingsRuntime.mathRisk 同结构）。 */
  mathRisk: {
    interval?: string;
    garchForecastVolPct?: number | null;
    garchScale?: number;
    var99Pct?: number | null;
    cvar99Pct?: number | null;
    evt?: {
      samples: number;
      exceedances: number;
      thresholdPct: number;
      shapeXi: number;
      var99Pct: number;
      var999Pct: number;
      cvar999Pct: number;
      maxObservedLossPct: number;
    } | null;
    kalman?: {
      bars: number;
      filteredClose: number | null;
      latestClose: number | null;
      deviationPct: number | null;
      slopePctPerBar: number | null;
    } | null;
    ou?: {
      instanceName: string;
      lookbackBars: number;
      entryZ: number;
      exitZ: number;
      maxHalfLifeBars: number;
      zScore: number | null;
      prevZScore: number | null;
      halfLifeBars: number | null;
      meanReverting: boolean | null;
      buy: boolean | null;
      sell: boolean | null;
      reason: string;
    } | null;
    /** EMA+威廉分型读数（排列/分型/多空信号；做空仅展示，引擎只做多）。 */
    emaFractal?: {
      ema20: number | null;
      ema50: number | null;
      ema100: number | null;
      alignment: string | null;
      latestUpFractalPrice: number | null;
      latestDownFractalPrice: number | null;
      longEntry: boolean | null;
      shortSignal: boolean | null;
      reason: string;
      note: string;
    } | null;
    /** 马尔可夫概率矩阵读数（转移矩阵/稳态/n 步/持仓先触发概率）；只分析不下单。 */
    markov?: {
      /** 矩阵计算周期（可与 market.interval 图表/实盘周期不同，分析时必须注明）。 */
      interval?: string;
      symbol?: string;
      sufficient?: boolean;
      bars?: number;
      returns?: number;
      sigmaPct?: number | null;
      thresholdsPct?: number[];
      stateLabels?: string[];
      stateMeanReturnPct?: number[];
      transitionMatrix?: number[][];
      stationary?: number[];
      currentStateLabel?: string | null;
      currentReturnPct?: number | null;
      nextProbabilities?: number[];
      horizons?: Array<{ steps: number; upProbability: number; downProbability: number; flatProbability: number; expectedReturnPct: number }>;
      positionAnalysis?: unknown;
      positionSummary?: unknown;
      note?: string;
    } | null;
    kelly?: Array<{
      strategyId: string;
      samples: number;
      winRatePct: number;
      payoffRatio: number | null;
      halfKellyCapPct: number | null;
      note: string;
    }>;
  } | null | undefined;
  /** 策略绩效（已完成/胜率/盈亏比/已实现/未实现）；不传为空数组。 */
  executions?: unknown[];
  /** 策略实例摘要（启用/运行/卡尔曼开关/仓位杠杆）；不传为空数组。 */
  strategyInstances?: unknown[];
  /** 自动交易有效状态；不传为 null。 */
  automation?: unknown;
  /** 当日盈亏摘要；不传为 null。 */
  dailyPnl?: unknown;
  /**
   * 最近一次历史回测的评价指标（夏普/Calmar/DSR 等）；
   * 本次启动后没跑过回测为 null，AI 必须明说无回测数据、不得编造。
   */
  lastBacktest?: unknown;
}

/** 有限数字才保留，否则 null（防 NaN/Infinity 进提示词变成假数字）。 */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 递归清洗：非有限数字一律变 null，其余原样保留（只读上下文防脏数据）。 */
function sanitize(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = sanitize(item);
    return out;
  }
  return value ?? null;
}

/**
 * AI 数学上下文组装器（纯逻辑无 IO，可单测）。
 * build() 返回结构化对象；promptText() 把它渲染成提示词片段，
 * 三处 AI 入口（聊天/审核/数学分析）共用同一份口径与防编造要求。
 */
export class AiMathContextBuilder {
  /** 组装结构化数学上下文；缺失读数保留 null 并列入 missingData。 */
  public static build(input: AiMathContextInput): Record<string, unknown> {
    const settings = input.settings ?? {};
    const math = input.mathRisk ?? {};
    const missingData: string[] = [];
    const note = (label: string, value: unknown): void => {
      if (value === null || value === undefined) missingData.push(label);
    };

    const garchForecastVolPct = finiteOrNull(math.garchForecastVolPct);
    const var99Pct = finiteOrNull(math.var99Pct);
    const cvar99Pct = finiteOrNull(math.cvar99Pct);
    note("GARCH 预测波动（样本不足）", garchForecastVolPct);
    note("VaR/CVaR（样本不足）", var99Pct);
    note("EVT 尾部风险（样本不足）", math.evt ?? null);
    note("卡尔曼平滑价（样本不足）", math.kalman?.filteredClose ?? null);
    note("OU z 分数（数据不足窗口）", math.ou?.zScore ?? null);
    note("EMA+分型读数（数据不足 102 根）", math.emaFractal?.ema100 ?? null);
    note("马尔可夫概率矩阵（样本不足）", math.markov?.sufficient ? math.markov : null);
    note("最近回测指标（本次启动后未跑历史回测）", input.lastBacktest ?? null);
    if (!Array.isArray(math.kelly) || math.kelly.length === 0) missingData.push("Kelly 上限（无样本）");

    return sanitize({
      generatedAt: new Date().toISOString(),
      market: {
        symbol: input.symbol,
        interval: input.interval,
        latestPrice: finiteOrNull(input.latestPrice),
      },
      position: input.position ?? null,
      account: input.account ?? null,
      strategySignal: input.strategy ?? null,
      automation: input.automation ?? null,
      dailyPnl: input.dailyPnl ?? null,
      switches: {
        masterTradingEnabled: settings.masterTradingEnabled ?? null,
        autoTradingEnabled: settings.autoTradingEnabled ?? null,
        directionMode: settings.directionMode ?? null,
        garchEnabled: settings.garchEnabled ?? false,
        kellyEnabled: settings.kellyEnabled ?? false,
        varEnabled: settings.varEnabled ?? false,
        aiMathAutoAnalysisEnabled: settings.aiMathAutoAnalysisEnabled ?? false,
        aiMathAutoAnalysisIntervalMinutes: finiteOrNull(settings.aiMathAutoAnalysisIntervalMinutes),
      },
      models: {
        garch: {
          forecastAnnualizedVolPct: garchForecastVolPct,
          targetAnnualizedVolPct: finiteOrNull(settings.garchTargetVolPct),
          scaleFactor: finiteOrNull(math.garchScale) ?? 1,
          lookbackBars: finiteOrNull(settings.garchLookbackBars),
          note: "缩放因子只降不升，下限 0.10；开关关时只展示不降仓",
        },
        varCvar: {
          var99Pct,
          cvar99Pct,
          limitPctOfEquity: finiteOrNull(settings.varLimitPct),
          lookbackBars: finiteOrNull(settings.varLookbackBars),
          note: "单根 99% 历史模拟口径；开关开时开仓预检超限拦截",
        },
        evt: math.evt ?? null,
        kalman: math.kalman ?? null,
        ou: math.ou ?? null,
        emaFractal: math.emaFractal ?? null,
        markov: math.markov ?? null,
        kelly: Array.isArray(math.kelly) ? math.kelly : [],
      },
      strategyPerformance: Array.isArray(input.executions) ? input.executions : [],
      strategyInstances: Array.isArray(input.strategyInstances) ? input.strategyInstances : [],
      lastBacktest: input.lastBacktest ?? null,
      missingData,
    }) as Record<string, unknown>;
  }

  /**
   * 渲染提示词片段：数字口径说明 + 防编造要求 + 上下文 JSON。
   * 三处 AI 入口共用，保证「引用具体数字、无数据明说、只分析不下单」一致。
   */
  public static promptText(context: Record<string, unknown>): string {
    return [
      "【数学模型实时上下文】以下数字与数据模型 tab 同口径，分析时必须引用具体数字（如 GARCH 预测波动、缩放因子、VaR/CVaR、EVT 99.9%、卡尔曼偏离、OU z/半衰期、Kelly 上限与样本数、马尔可夫当前状态/下一根与 n 步涨跌概率/稳态分布/持仓止损止盈先触发概率）；",
      "字段为 null 或列在 missingData 里表示无数据/样本不足，必须明说无数据，禁止编造或用经验值填充；",
      "开关为关的模型只作读数参考、不参与实盘定仓/拦截，分析时要区分；",
      "马尔可夫矩阵周期见 models.markov.interval，可与 market.interval（图表/实盘周期）不同，引用矩阵概率时必须注明矩阵周期，不得冒充实盘周期读数；",
      "数学模型只能用于风险与仓位一致性判断，不能创造买入信号、不能下单、不能绕过止损与全局开关。",
      JSON.stringify(context),
    ].join("\n");
  }
}
