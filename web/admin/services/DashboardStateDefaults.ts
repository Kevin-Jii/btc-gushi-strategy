/**
 * DashboardStateDefaults —— 前端状态默认值与归一化服务。
 * 职责：后端未连通（首屏空状态）、旧后端状态缺新字段、推送字段不完整时，
 * 给 settings / settingsRuntime.mathRisk 等嵌套结构补齐安全默认值，
 * 页面只管渲染、单个读数缺失显示占位，绝不因解构 undefined 整页崩溃。
 * 口径：默认值与后端 GlobalTradingSettingsModel.defaults() 一致
 * （全部放行、数学风控三项默认关）；数学读数缺失一律 null=样本不足，
 * 不编造数字。归一化只补缺失/非法字段，不覆盖后端真实值。
 */
import type { DashboardState, GlobalTradingSettings } from "../../../src/dashboard/dashboard-types.js";

type MathRisk = DashboardState["settingsRuntime"]["mathRisk"];
type SettingsRuntime = DashboardState["settingsRuntime"];

/** 去掉 undefined 字段：旧后端缺字段时不能把默认值覆盖成 undefined。 */
function definedOnly<T extends object>(value: Partial<T> | null | undefined): Partial<T> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) out[key] = item;
  }
  return out as Partial<T>;
}

/** 有限数字才保留，否则回退默认值（防 NaN/字符串混入后 .toFixed 抛错）。 */
function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export class DashboardStateDefaults {
  /** 全局设置默认值：与后端 defaults() 同口径，数学风控默认关。 */
  public static settings(partial?: Partial<GlobalTradingSettings> | null): GlobalTradingSettings {
    const merged: GlobalTradingSettings = {
      masterTradingEnabled: true,
      autoTradingEnabled: true,
      directionMode: "both",
      blockNewPositions: false,
      blockStrategySellExisting: false,
      blockStopLossSell: false,
      maxSingleMarginUsdt: 0,
      maxPositionNotionalUsdt: 0,
      dailyMaxLossUsdt: 0,
      garchEnabled: false,
      garchTargetVolPct: 60,
      garchLookbackBars: 250,
      kellyEnabled: false,
      varEnabled: false,
      varLimitPct: 10,
      varLookbackBars: 250,
      sigmoidEnabled: false,
      sigmoidBeta: 2,
      sigmoidGamma: 1,
      sigmoidMinRebalancePct: 5,
      aiMathAutoAnalysisEnabled: false,
      aiMathAutoAnalysisIntervalMinutes: 60,
      updatedAt: 0,
      ...definedOnly(partial),
    };
    merged.maxSingleMarginUsdt = finiteOr(merged.maxSingleMarginUsdt, 0);
    merged.maxPositionNotionalUsdt = finiteOr(merged.maxPositionNotionalUsdt, 0);
    merged.dailyMaxLossUsdt = finiteOr(merged.dailyMaxLossUsdt, 0);
    merged.garchTargetVolPct = finiteOr(merged.garchTargetVolPct, 60);
    merged.garchLookbackBars = finiteOr(merged.garchLookbackBars, 250);
    merged.varLimitPct = finiteOr(merged.varLimitPct, 10);
    merged.varLookbackBars = finiteOr(merged.varLookbackBars, 250);
    merged.sigmoidEnabled = merged.sigmoidEnabled === true;
    merged.sigmoidBeta = finiteOr(merged.sigmoidBeta, 2);
    merged.sigmoidGamma = finiteOr(merged.sigmoidGamma, 1);
    merged.sigmoidMinRebalancePct = finiteOr(merged.sigmoidMinRebalancePct, 5);
    merged.aiMathAutoAnalysisIntervalMinutes = finiteOr(merged.aiMathAutoAnalysisIntervalMinutes, 60);
    merged.aiMathAutoAnalysisEnabled = merged.aiMathAutoAnalysisEnabled === true;
    merged.updatedAt = finiteOr(merged.updatedAt, 0);
    return merged;
  }

  /** 数学模型读数默认值：全部样本不足（null），Kelly 空列表，缩放因子 1。 */
  public static mathRisk(partial?: Partial<MathRisk> | null, interval = "1d"): MathRisk {
    const base: MathRisk = {
      interval,
      garchForecastVolPct: null,
      garchScale: 1,
      var99Pct: null,
      cvar99Pct: null,
      evt: null,
      kalman: { bars: 0, filteredClose: null, latestClose: null, deviationPct: null, slopePctPerBar: null },
      ou: {
        instanceName: "默认参数",
        lookbackBars: 60,
        entryZ: 2,
        exitZ: 0,
        maxHalfLifeBars: 30,
        zScore: null,
        prevZScore: null,
        halfLifeBars: null,
        meanReverting: null,
        buy: null,
        sell: null,
        reason: "数据未到达，暂无 OU 读数",
      },
      emaFractal: {
        ema20: null, ema50: null, ema100: null, alignment: null,
        latestUpFractalPrice: null, latestDownFractalPrice: null,
        longEntry: null, shortSignal: null,
        reason: "数据未到达，暂无 EMA+分型读数",
        note: "引擎只做多，做空信号仅展示；止盈+15%/止损-10%锁定",
      },
      markov: {
        interval, symbol: "",
        sufficient: false, bars: 0, returns: 0, sigmaPct: null, thresholdsPct: [],
        stateLabels: ["大跌", "小跌", "横盘", "小涨", "大涨"],
        stateMeanReturnPct: [], stateCounts: [], countMatrix: [], transitionMatrix: [],
        stationary: [], currentState: null, currentStateLabel: null, currentReturnPct: null,
        nextProbabilities: [], horizons: [], note: "数据未到达，暂无马尔可夫矩阵",
        positionAnalysis: null, positionSummary: null,
      },
      sigmoid: {
        bullishScore: null, trendBias: null, momentum: null, structure: null,
        signal: null, targetWeightPct: null, currentWeightPct: null,
        inventoryBias: null, note: "数据未到达，暂无 Sigmoid 天平读数",
      },
      kelly: [],
    };
    if (!partial || typeof partial !== "object") return base;
    const merged: MathRisk = { ...base, ...definedOnly(partial) };
    merged.interval = typeof merged.interval === "string" && merged.interval ? merged.interval : interval;
    merged.garchScale = finiteOr(merged.garchScale, 1);
    merged.kalman = { ...base.kalman, ...definedOnly(partial.kalman) };
    merged.kalman.bars = finiteOr(merged.kalman.bars, 0);
    merged.ou = { ...base.ou, ...definedOnly(partial.ou) };
    merged.ou.lookbackBars = finiteOr(merged.ou.lookbackBars, base.ou.lookbackBars);
    merged.ou.entryZ = finiteOr(merged.ou.entryZ, base.ou.entryZ);
    merged.ou.exitZ = finiteOr(merged.ou.exitZ, base.ou.exitZ);
    merged.ou.maxHalfLifeBars = finiteOr(merged.ou.maxHalfLifeBars, base.ou.maxHalfLifeBars);
    merged.ou.instanceName = typeof merged.ou.instanceName === "string" && merged.ou.instanceName ? merged.ou.instanceName : base.ou.instanceName;
    merged.ou.reason = typeof merged.ou.reason === "string" && merged.ou.reason ? merged.ou.reason : base.ou.reason;
    if (merged.evt !== null) {
      const evt = merged.evt as Partial<NonNullable<MathRisk["evt"]>>;
      const numericKeys = ["samples", "exceedances", "thresholdPct", "shapeXi", "var99Pct", "var999Pct", "cvar999Pct", "maxObservedLossPct"] as const;
      merged.evt = numericKeys.every((key) => typeof evt[key] === "number" && Number.isFinite(evt[key])) ? (evt as NonNullable<MathRisk["evt"]>) : null;
    }
    // 马尔可夫矩阵归一化：结构不完整（旧后端/脏数据）整体降为样本不足占位，不崩页。
    const markov = partial.markov;
    const matrixOk = (value: unknown): value is number[][] => Array.isArray(value)
      && value.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === "number" && Number.isFinite(cell)));
    const vectorOk = (value: unknown): value is number[] => Array.isArray(value)
      && value.every((cell) => typeof cell === "number" && Number.isFinite(cell));
    merged.markov = markov && typeof markov === "object" && markov.sufficient === true
      && matrixOk(markov.transitionMatrix) && vectorOk(markov.stationary)
      && Array.isArray(markov.stateLabels) && Array.isArray(markov.horizons)
      ? {
          ...base.markov,
          ...definedOnly(markov),
          positionAnalysis: markov.positionAnalysis && typeof markov.positionAnalysis === "object" ? markov.positionAnalysis : null,
          positionSummary: markov.positionSummary && typeof markov.positionSummary === "object" ? markov.positionSummary : null,
        }
      : { ...base.markov, interval: typeof markov?.interval === "string" && markov.interval ? markov.interval : interval, symbol: typeof markov?.symbol === "string" ? markov.symbol : "", note: typeof markov?.note === "string" && markov.note ? markov.note : base.markov.note };
    merged.sigmoid = { ...base.sigmoid, ...definedOnly(partial.sigmoid) };
    merged.sigmoid.note = typeof merged.sigmoid.note === "string" && merged.sigmoid.note ? merged.sigmoid.note : base.sigmoid.note;
    merged.kelly = Array.isArray(partial.kelly)
      ? partial.kelly.filter((item) => item && typeof item === "object").map((item) => ({
          strategyId: typeof item.strategyId === "string" ? item.strategyId : "unknown",
          samples: finiteOr(item.samples, 0),
          winRatePct: finiteOr(item.winRatePct, 0),
          payoffRatio: typeof item.payoffRatio === "number" && Number.isFinite(item.payoffRatio) ? item.payoffRatio : null,
          halfKellyCapPct: typeof item.halfKellyCapPct === "number" && Number.isFinite(item.halfKellyCapPct) ? item.halfKellyCapPct : null,
          note: typeof item.note === "string" ? item.note : "",
        }))
      : [];
    return merged;
  }

  /** 设置运行态默认值：当日盈亏 0、未触发停机、数学读数样本不足。 */
  public static settingsRuntime(partial?: Partial<SettingsRuntime> | null, interval = "1d"): SettingsRuntime {
    const merged: SettingsRuntime = {
      dailyRealizedPnl: 0,
      dailyUnrealizedPnl: 0,
      dailyPnl: 0,
      dailyLossLimitReached: false,
      mathRisk: DashboardStateDefaults.mathRisk(null, interval),
      ...definedOnly(partial),
    };
    merged.dailyRealizedPnl = finiteOr(merged.dailyRealizedPnl, 0);
    merged.dailyUnrealizedPnl = finiteOr(merged.dailyUnrealizedPnl, 0);
    merged.dailyPnl = finiteOr(merged.dailyPnl, 0);
    merged.dailyLossLimitReached = merged.dailyLossLimitReached === true;
    merged.mathRisk = DashboardStateDefaults.mathRisk(partial?.mathRisk, interval);
    return merged;
  }

  /**
   * 状态归一化：快照/推送/切换接口返回的任意状态先过这里再进页面。
   * 只补 settings、settingsRuntime.mathRisk 与数组字段的缺失，
   * 其余字段原样保留；旧后端（无数学字段）也能安全渲染新前端。
   */
  public static normalize(raw: DashboardState): DashboardState {
    if (!raw || typeof raw !== "object") return raw;
    const interval = typeof raw.interval === "string" && raw.interval ? raw.interval : "1d";
    return {
      ...raw,
      instruments: Array.isArray(raw.instruments) ? raw.instruments : [],
      activity: Array.isArray(raw.activity) ? raw.activity : [],
      strategies: Array.isArray(raw.strategies) ? raw.strategies : [],
      strategyInstances: Array.isArray(raw.strategyInstances) ? raw.strategyInstances : [],
      orders: Array.isArray(raw.orders) ? raw.orders : [],
      executions: Array.isArray(raw.executions) ? raw.executions : [],
      exchangePositions: Array.isArray(raw.exchangePositions) ? raw.exchangePositions : [],
      ai: {
        ...(raw.ai ?? { enabled: false, decisionMode: "advisory" as const, model: "", latest: null, history: [], outcomeReviews: [] }),
        mathAnalysis: raw.ai?.mathAnalysis ?? null,
        mathAnalysisHistory: Array.isArray(raw.ai?.mathAnalysisHistory) ? raw.ai.mathAnalysisHistory : [],
      },
      settings: DashboardStateDefaults.settings(raw.settings),
      settingsRuntime: DashboardStateDefaults.settingsRuntime(raw.settingsRuntime, interval),
    };
  }
}
