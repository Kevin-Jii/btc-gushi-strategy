/**
 * 历史数据回测服务：把策略实例放到一段已收盘历史 K 线上逐根模拟。
 *
 * 口径（与实盘严格对齐信号、成交时点明示）：
 * - 信号函数与实盘共用 LiveStrategyEvaluator（葛氏 StrategyEngine 增量评估 /
 *   MACD+KDJ evaluateMacdKdj + shouldBuy/shouldSell），不在回测里另写一套规则；
 * - 只吃已收盘 K 线，第 i 根收盘评估信号、第 i+1 根开盘成交（含滑点），
 *   杜绝同根收盘成交与未来数据；实盘是收盘确认后市价单，回测用下一根开盘
 *   是更保守的近似，差异在结果 methodology 中明示；
 * - 仓位/杠杆/止损取策略实例参数：保证金 = 可用资金 × 仓位比例，
 *   名义价值 = 保证金 × 杠杆；葛氏止损走实例固定/移动百分比（RiskExitEvaluator
 *   与实盘同一函数），MACD+KDJ 与实盘一致走 ATR 止损（实例百分比不生效）；
 * - 止损盘中触发、用此前峰值与上一根 ATR，不假设同根先高后低；
 * - 评价指标（夏普/信息比率/Calmar/水下期/DSR）后端计算；数学风控
 *   （GARCH 只降不升/Kelly 半 Kelly 上限/VaR 预检）可选启用，与实盘同一函数；
 * - 只模拟、绝不下真实单；不计资金费率（多空都不计，方向性资金费未建模）
 *   与维持保证金，爆仓价多头入场×(1-1/杠杆)、空头入场×(1+1/杠杆) 近似并标注。
 * - 做空镜像：实例 direction=both/short 且策略有做空规则（EMA+分型）才开空；
 *   盈亏 (入-出)×量，滑点开空向下/平空向上，手续费同率按名义计。
 * - Sigmoid 动态天平（可选，默认关）：与实盘同一 SigmoidBalanceLayer，
 *   入场目标权重封顶实例仓位后再经 GARCH/Kelly/VaR；持仓中收盘判定、
 *   突破楔形粉尘阈值才排队下一根开盘调仓（加/减仓都计手续费与滑点，
 *   减仓已实现盈亏单独统计、不冒充平仓交易污染 Kelly 样本）。
 */
import { parse } from "csv-parse/sync";
import { createStrategyConfig, type StrategyConfig } from "../config/strategy.config.js";
import type { Candle, Position } from "../data/types.js";
import { LiveStrategyEvaluator } from "../live/live-strategy-evaluator.js";
import { evaluateRiskExit, RiskManager } from "../risk/risk-manager.js";
import { defaultMacdKdjConfig } from "../strategies/macd-kdj/macd-kdj-config.js";
import { EmaFractalRules } from "../strategies/ema-fractal/ema-fractal-rules.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { PerformanceCalculator } from "./performance.js";
import {
  BacktestMetrics, EntrySizer, EvtTailRisk, KellySizer, MonteCarloResampler,
  OptimalStoppingExit, SigmoidBalanceLayer, defaultOptimalStoppingConfig,
  defaultSigmoidBalanceSettings,
  type BacktestRiskMetrics, type EvtEstimate, type KellyEstimate, type MathRiskSettings,
  type MonteCarloRobustness, type SigmoidBalanceSettings,
} from "../math-models/index.js";

/** 回测可调参数：初始资金与交易成本；仓位/杠杆/止损不在这里，取实例参数。 */
export interface HistoryBacktestOptions {
  /**
   * 回测周期（如 4h/1d/1w）：可与实例实盘周期不同，只决定本次回测用
   * 哪种粒度的 K 线逐根评估，不改变实例实盘配置；未传用实例周期。
   * 合法性由调用方（DashboardRuntime）按 ChartInterval 回测白名单校验。
   */
  interval?: string;
  initialCapital?: number;
  /** 单边手续费率（按名义价值），默认 0.05%（OKX 永续 taker 量级）。 */
  feeRate?: number;
  /** 单边滑点率，默认 0.05%。 */
  slippageRate?: number;
  /** 调参尝试次数（Deflated Sharpe 输入），默认 1；调过几次参数就填几。 */
  trialCount?: number;
  /**
   * 数学风控（GARCH/Kelly/VaR）回测开关与参数：未传全部关闭，
   * 与加本功能前的回测结果完全一致；开启后定仓/预检与实盘同一函数，
   * Kelly 用回测内已完成交易滚动计算（只用信号根之前已平仓的样本）。
   */
  mathRisk?: Partial<MathRiskSettings>;
  /**
   * Sigmoid 动态天平仓位层（第二阶段）：未传/关时结果与加本功能前完全一致；
   * 开=入场权重由天平目标（封顶实例仓位）决定、持仓中楔形突破调仓，
   * 与实盘同一函数、只用信号根及之前的收盘价。
   */
  sigmoidBalance?: Partial<SigmoidBalanceSettings>;
  /**
   * 卡尔曼信号平滑（数学模型预处理层，策略无关）：开=本实例信号输入先经
   * 卡尔曼平滑再喂策略（葛氏/MACD+KDJ/OU 通用），成交/止损仍用真实价；
   * 默认关，与加本功能前结果完全一致。用于回测对比 MA 口径，不改葛氏规则。
   */
  kalmanFilter?: boolean;
  /**
   * 最优停止可选出场（数学远期批）：默认关，关时结果与加本功能前完全一致；
   * 开=持仓浮盈越界且漂移衰竭时提前止盈离场（下一根开盘成交），
   * 只提前止盈、绝不延迟硬止损；仅回测对比，不进实盘。
   */
  optimalStopping?: boolean;
  /** 蒙特卡洛重采样路径数（稳健性分布），默认 1000，范围 10~20000。 */
  monteCarloPaths?: number;
  /**
   * 轻量模式（进化实验室批量评估专用）：跳过 EVT/蒙特卡洛/Kelly 事后估计，
   * 只保留收益/回撤/交易数与夏普/DSR 等核心指标，单次评估快一个量级；
   * 信号与成交口径与完整模式完全一致。默认关，关时结果与此前完全一致。
   */
  lightweight?: boolean;
}

/** 一笔已平仓模拟交易。returnPct 为净盈亏 / 保证金。 */
export interface HistoryBacktestTrade {
  /** 仓位方向：long=多头，short=空头。 */
  positionSide: "long" | "short";
  entryTimestamp: number;
  exitTimestamp: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  margin: number;
  notional: number;
  fees: number;
  netPnl: number;
  returnPct: number;
  entryReason: string;
  exitReason: string;
}

/**
 * 一次形态信号事件：side 只表示出现了买入/卖出形态，不等于已经下单。
 * action=ignored 表示被趋势过滤、已有持仓、冷却期等条件拦下，未入场/未平仓；
 * action=queued-entry/queued-exit 表示已排队到下一根开盘，executed 再区分
 * 是否已经在回测数据内实际成交（最后一根排队的信号 executed=false）。
 */
export interface HistoryBacktestSignal {
  timestamp: number;
  side: "BUY" | "SELL";
  signal: string;
  action: "queued-entry" | "queued-exit" | "ignored";
  /** 是否已在下一根开盘实际模拟成交；被忽略或最后一根待执行时为 false。 */
  executed: boolean;
  reason: string;
  price: number;
}

/** 回测结束时仍持有的模拟仓位（不强制平仓，按最后收盘价盯市）。 */
export interface HistoryBacktestOpenPosition {
  positionSide: "long" | "short";
  entryTimestamp: number;
  entryPrice: number;
  quantity: number;
  margin: number;
  unrealizedPnl: number;
  entryReason: string;
}

export interface HistoryBacktestResult {
  instance: {
    id: string;
    name: string;
    type: StrategyInstance["type"];
    symbol: string;
    interval: string;
    positionFraction: number;
    leverage: number;
    stopLossPct: number;
    trailingStopPct: number;
    takeProfitPct: number;
    ouLookbackBars: number;
    ouEntryZ: number;
    ouExitZ: number;
    ouMaxHalfLifeBars: number;
    macdKdjVolumeMultiplier: number;
    macdKdjKdjOversold: number;
    macdKdjJOversold: number;
    macdKdjRequireDifPositive: boolean;
    macdKdjRequireKdjOversold: boolean;
    /** 实例的卡尔曼信号平滑开关（回测弹窗可临时覆盖，见 summary.kalmanFilter）。 */
    kalmanSmoothing: boolean;
    /** 实例交易方向（回测按此决定是否开空；默认 long 与存量一致）。 */
    direction: "long" | "short" | "both";
    /** 葛氏均线/阈值（实例级，进化晋升后回测与实盘同口径）。 */
    gushiFastMA: number;
    gushiMidMA: number;
    gushiSlowMA: number;
    gushiVolumeMultiplier: number;
    gushiG4BiasThreshold: number;
    gushiG5BiasThreshold: number;
  };
  source: "okx" | "csv";
  /** 本次回测实际使用的 K 线周期；与 instance.interval（实盘周期）可不同。 */
  interval: string;
  candleCount: number;
  startTime: number;
  endTime: number;
  trades: HistoryBacktestTrade[];
  signals: HistoryBacktestSignal[];
  equity: Array<{ timestamp: number; equity: number }>;
  summary: {
    initialCapital: number;
    finalEquity: number;
    totalPnl: number;
    returnPct: number;
    maxDrawdownPct: number;
    totalTrades: number;
    winningTrades: number;
    losingTrades: number;
    winRatePct: number;
    profitFactor: number;
    averageWin: number;
    averageLoss: number;
    /** 买入/卖出形态信号总数，包含未入场/未平仓的被忽略信号，不等于交易笔数。 */
    buySignals: number;
    sellSignals: number;
    /** 已排队入场/平仓的信号数；其中最后一根待下一根开盘的尚未实际成交。 */
    queuedEntrySignals: number;
    queuedExitSignals: number;
    /** 被条件拦下、没有下单的形态信号数。 */
    ignoredBuySignals: number;
    ignoredSellSignals: number;
    /** 风险调整评价指标（夏普/信息比率/Calmar/水下期/DSR），后端计算。 */
    metrics: BacktestRiskMetrics;
    /** 按全部已平仓交易估的 Kelly 建议（事后口径，仅展示不影响本次回测）。 */
    kelly: KellyEstimate;
    /** 被 VaR 预检拦截的入场信号数（数学风控开启时）。 */
    varBlockedSignals: number;
    /** 被 Kelly 拦截的入场信号数（上限为 0 已改 5% 下限探仓自愈，正常为 0，保留字段兼容）。 */
    kellyBlockedSignals: number;
    /** 被 GARCH 降仓的入场次数。 */
    garchScaledEntries: number;
    /** EVT 尾部风险（全回测段估计，只展示不拦截）；样本不足为 null。 */
    evt: EvtEstimate | null;
    /** 本次回测是否启用卡尔曼信号平滑（对本实例策略类型生效）。 */
    kalmanFilter: boolean;
    /** 蒙特卡洛路径重采样稳健性分布（收益/回撤分位数）；样本不足为 null。 */
    monteCarlo: MonteCarloRobustness | null;
    /** 最优停止出场：是否启用与实际触发次数（默认关、触发 0）。 */
    optimalStopping: { enabled: boolean; exits: number };
    /** Sigmoid 天平：参数、实际调仓次数/手续费/减仓已实现盈亏（默认关、全 0）。 */
    sigmoidBalance: {
      enabled: boolean; beta: number; gamma: number; minRebalancePct: number;
      rebalances: number; rebalanceFees: number; rebalanceRealizedPnl: number;
    };
  };
  openPosition: HistoryBacktestOpenPosition | null;
  /** 最后一根已收盘 K 线的结论：现在严格按策略有没有可下单信号。 */
  latest: {
    canOrder: boolean;
    action: "buy-next-open" | "sell-next-open" | "short-next-open" | "hold-position" | "none";
    signal: string | null;
    reason: string;
    at: number;
    price: number;
  };
  methodology: string[];
  warnings: string[];
}

interface SimulatedPosition {
  side: "long" | "short";
  entryPrice: number;
  quantity: number;
  margin: number;
  notional: number;
  entryFee: number;
  entryTimestamp: number;
  entryBarIndex: number;
  peakPrice: number;
  entryReason: string;
}

/** CSV 列别名：交易所导出与常见工具的表头都认，映射不到就明确报错。 */
const CSV_ALIASES: Record<string, string[]> = {
  timestamp: ["timestamp", "time", "date", "datetime", "ts", "open_time", "opentime", "时间", "日期"],
  open: ["open", "o", "开盘", "开盘价"],
  high: ["high", "h", "最高", "最高价"],
  low: ["low", "l", "最低", "最低价"],
  close: ["close", "c", "收盘", "收盘价"],
  volume: ["volume", "vol", "v", "amount", "成交量", "量"],
};

/**
 * CSV 历史 K 线解析器：表头别名映射、分隔符探测、逐行校验。
 * 时间支持 Unix 秒/毫秒与 ISO 日期；重复时间戳保留最后一行并计数警告；
 * 结果按时间升序。任何一行 OHLC 不合法直接抛带行号的中文错误，不静默丢行。
 * 行数上限 200000 行（ETH 1h 全历史 78569 行可整段导入）；无引号的常规
 * OHLCV 按 5000 行分片逐行解析，不再把整表建成 string[][] 占内存，
 * 含引号字段（可能跨行）才回退 csv-parse 全量解析，校验口径一致。
 */
export class CsvCandleParser {
  /** 数据行上限（不含表头）：覆盖 1h 全历史并留余量，防超大文件打爆内存。 */
  public static readonly maxDataRows = 200_000;
  /** 分片行数：逐片解析校验，峰值内存只与分片和结果数组有关。 */
  private static readonly chunkRows = 5_000;

  public static parse(content: string): { candles: Candle[]; warnings: string[] } {
    const text = content.replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("CSV 内容为空，请选择包含历史 K 线的文件");
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    const delimiter = ["\t", ";", ","].sort(
      (a, b) => firstLine.split(b).length - firstLine.split(a).length,
    )[0] ?? ",";
    // 行来源统一成「按下标取一行单元格」：含引号走 csv-parse 全量，
    // 否则只切行字符串、分片时才逐行 split，避免整表二维数组。
    let rowCount: number;
    let rowAt: (index: number) => string[];
    if (text.includes('"')) {
      let rows: string[][];
      try {
        rows = parse(text, {
          bom: true,
          delimiter,
          skip_empty_lines: true,
          trim: true,
          relax_column_count: true,
        }) as string[][];
      } catch (error) {
        throw new Error(`CSV 解析失败：${error instanceof Error ? error.message : String(error)}`);
      }
      rowCount = rows.length;
      rowAt = (index) => rows[index] ?? [];
    } else {
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
      rowCount = lines.length;
      rowAt = (index) => (lines[index] ?? "").split(delimiter).map((cell) => cell.trim());
    }
    if (rowCount < 2) throw new Error("CSV 至少需要表头加一行数据");
    if (rowCount - 1 > CsvCandleParser.maxDataRows) {
      throw new Error(`CSV 数据行超过 ${CsvCandleParser.maxDataRows} 行上限，请缩小时间范围后重试`);
    }

    const header = rowAt(0).map((cell) => String(cell).trim().toLowerCase());
    const columnOf = (field: string): number => {
      const aliases = CSV_ALIASES[field] ?? [field];
      return header.findIndex((name) => aliases.includes(name));
    };
    const columns = {
      timestamp: columnOf("timestamp"),
      open: columnOf("open"),
      high: columnOf("high"),
      low: columnOf("low"),
      close: columnOf("close"),
      volume: columnOf("volume"),
    };
    const missing = Object.entries(columns).filter(([, index]) => index < 0).map(([field]) => field);
    if (missing.length > 0) {
      throw new Error(
        `CSV 缺少必需列：${missing.join("、")}。表头需包含 timestamp/time、open、high、low、close、volume（支持常见别名）`,
      );
    }

    const byTimestamp = new Map<number, Candle>();
    let duplicates = 0;
    // 分片逐行解析校验：每片 5000 行，行号口径与整表解析一致（表头为第 1 行）。
    for (let chunkStart = 1; chunkStart < rowCount; chunkStart += CsvCandleParser.chunkRows) {
    const chunkEnd = Math.min(rowCount, chunkStart + CsvCandleParser.chunkRows);
    for (let rowIndex = chunkStart; rowIndex < chunkEnd; rowIndex += 1) {
      const row = rowAt(rowIndex);
      const line = rowIndex + 1;
      const rawTime = String(row[columns.timestamp] ?? "").trim();
      const numericTime = Number(rawTime);
      let timestamp = rawTime !== "" && Number.isFinite(numericTime) ? numericTime : Date.parse(rawTime);
      if (Number.isFinite(timestamp) && timestamp > 0 && timestamp < 1_000_000_000_000) timestamp *= 1000;
      const candle: Candle = {
        timestamp,
        open: Number(row[columns.open]),
        high: Number(row[columns.high]),
        low: Number(row[columns.low]),
        close: Number(row[columns.close]),
        volume: Number(row[columns.volume]),
      };
      const values = [candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume];
      if (values.some((value) => !Number.isFinite(value))) {
        throw new Error(`CSV 第 ${line} 行有非数字字段，请检查时间与 OHLCV 列`);
      }
      if (candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0) {
        throw new Error(`CSV 第 ${line} 行价格必须大于 0`);
      }
      if (candle.high < Math.max(candle.open, candle.close, candle.low)
        || candle.low > Math.min(candle.open, candle.close, candle.high)) {
        throw new Error(`CSV 第 ${line} 行最高/最低价与开收盘矛盾（high 应为最高、low 应为最低）`);
      }
      if (candle.volume < 0) throw new Error(`CSV 第 ${line} 行成交量不能为负`);
      if (byTimestamp.has(candle.timestamp)) duplicates += 1;
      byTimestamp.set(candle.timestamp, candle);
    }
    }
    const candles = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
    const warnings = duplicates > 0 ? [`CSV 有 ${duplicates} 行重复时间戳，已保留每组最后一行`] : [];
    return { candles, warnings };
  }
}

/**
 * 历史回测引擎：逐根喂已收盘 K 线给实盘同一评估器，模拟成交与止损。
 * 无状态静态入口，同一输入必得同一结果；不读账户、不下单。
 */
export class HistoryBacktestEngine {
  /** 校验并归一化回测参数；非法值抛中文错误，不静默修正。 */
  private static normalizeOptions(options: HistoryBacktestOptions): {
    initialCapital: number; feeRate: number; slippageRate: number;
    trialCount: number; mathRisk: MathRiskSettings; sigmoid: SigmoidBalanceSettings;
  } {
    const initialCapital = options.initialCapital ?? 10_000;
    const feeRate = options.feeRate ?? 0.0005;
    const slippageRate = options.slippageRate ?? 0.0005;
    const trialCount = options.trialCount ?? 1;
    if (!Number.isFinite(initialCapital) || initialCapital <= 0) throw new Error("初始资金必须大于 0");
    if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 0.1) throw new Error("手续费率必须在 0 到 10% 之间");
    if (!Number.isFinite(slippageRate) || slippageRate < 0 || slippageRate >= 0.1) throw new Error("滑点率必须在 0 到 10% 之间");
    if (!Number.isInteger(trialCount) || trialCount < 1 || trialCount > 100_000) {
      throw new Error("调参尝试次数必须是 1 到 100000 之间的整数");
    }
    // 数学风控默认全关；参数范围与设置页同一口径，非法直接报错不静默修正。
    const mathRisk: MathRiskSettings = {
      garchEnabled: options.mathRisk?.garchEnabled ?? false,
      garchTargetVolPct: options.mathRisk?.garchTargetVolPct ?? 60,
      garchLookbackBars: options.mathRisk?.garchLookbackBars ?? 250,
      kellyEnabled: options.mathRisk?.kellyEnabled ?? false,
      varEnabled: options.mathRisk?.varEnabled ?? false,
      varLimitPct: options.mathRisk?.varLimitPct ?? 10,
      varLookbackBars: options.mathRisk?.varLookbackBars ?? 250,
    };
    if (!(mathRisk.garchTargetVolPct >= 10 && mathRisk.garchTargetVolPct <= 300)) throw new Error("GARCH 目标年化波动率必须在 10% 到 300% 之间");
    if (!(mathRisk.varLimitPct >= 0.5 && mathRisk.varLimitPct <= 50)) throw new Error("VaR 限额必须在 0.5% 到 50% 权益之间");
    for (const bars of [mathRisk.garchLookbackBars, mathRisk.varLookbackBars]) {
      if (!Number.isInteger(bars) || bars < 50 || bars > 1000) throw new Error("数学风控回看根数必须是 50 到 1000 之间的整数");
    }
    // 天平参数范围与设置页同一口径，非法直接报错不静默修正。
    const sigmoid: SigmoidBalanceSettings = {
      enabled: options.sigmoidBalance?.enabled ?? defaultSigmoidBalanceSettings.enabled,
      beta: options.sigmoidBalance?.beta ?? defaultSigmoidBalanceSettings.beta,
      gamma: options.sigmoidBalance?.gamma ?? defaultSigmoidBalanceSettings.gamma,
      minRebalancePct: options.sigmoidBalance?.minRebalancePct ?? defaultSigmoidBalanceSettings.minRebalancePct,
    };
    if (!(sigmoid.beta >= 0 && sigmoid.beta <= 8)) throw new Error("天平 β 激进系数必须在 0 到 8 之间");
    if (!(sigmoid.gamma >= 0 && sigmoid.gamma <= 8)) throw new Error("天平 γ 库存偏置系数必须在 0 到 8 之间");
    if (!(sigmoid.minRebalancePct >= 0.5 && sigmoid.minRebalancePct <= 30)) throw new Error("天平最小调仓阈值必须在 0.5 到 30 个百分点之间");
    return { initialCapital, feeRate, slippageRate, trialCount, mathRisk, sigmoid };
  }

  /**
   * 运行回测。instance 决定策略类型与仓位/杠杆/止损；candles 必须是
   * 已收盘 K 线（调用方负责过滤未收盘根），至少 130 根保证 MA120 预热。
   */
  public static run(
    instance: StrategyInstance,
    candles: Candle[],
    source: "okx" | "csv",
    options: HistoryBacktestOptions = {},
    extraWarnings: string[] = [],
  ): HistoryBacktestResult {
    if (candles.length < 130) {
      throw new Error(`历史数据只有 ${candles.length} 根，至少需要 130 根 K 线才能完成指标预热（MA120）`);
    }
    const { initialCapital, feeRate, slippageRate, trialCount, mathRisk, sigmoid } = HistoryBacktestEngine.normalizeOptions(options);
    // 回测周期：默认实例实盘周期，用户可在弹窗改选 4h/1d/1w 等；
    // 策略评估只认喂进来的 K 线粒度，周期差异只体现在数据与结果标注。
    const backtestInterval = options.interval ?? instance.interval;
    // 葛氏配置：实例止损/仓位覆盖全局默认，其余阈值与实盘同一份默认配置。
    const config: StrategyConfig = createStrategyConfig({
      targetPercent: instance.positionFraction,
      stopLossPct: instance.stopLossPct,
      trailingStopPct: instance.trailingStopPct,
      // 葛氏均线/阈值取实例值（默认 20/60/120/1.1/0.08/0.12 与全局一致）：
      // 进化挑战者晋升成实例后，回测与实盘评估同一组参数，不另写口径。
      fastMA: instance.gushiFastMA ?? 20,
      midMA: instance.gushiMidMA ?? 60,
      slowMA: instance.gushiSlowMA ?? 120,
      volumeMultiplier: instance.gushiVolumeMultiplier ?? 1.1,
      g4BiasThreshold: instance.gushiG4BiasThreshold ?? 0.08,
      g5BiasThreshold: instance.gushiG5BiasThreshold ?? 0.12,
    });
    const evaluator = new LiveStrategyEvaluator(config);
    // 卡尔曼信号平滑：回测开始前按本实例类型定版开关，逐根同口径；
    // 默认关不改变原结果。预处理层策略无关，三种类型都可开。
    if (options.kalmanFilter) evaluator.setKalmanSmoothing(instance.type, true);
    const riskManager = new RiskManager();

    let cash = initialCapital;
    let position: SimulatedPosition | null = null;
    /** 排队入场信号 + 信号根算好的定仓比例（数学风控在信号根评估，防未来数据）。 */
    let pendingEntry: { reason: string; marginFraction: number; side: "long" | "short" } | null = null;
    let pendingExit: string | null = null;
    /** 排队调仓（天平）：信号根算好的目标权重，下一根开盘执行。 */
    let pendingRebalance: { targetWeight: number; reason: string } | null = null;
    let sigmoidRebalances = 0;
    let sigmoidRebalanceFees = 0;
    let sigmoidRebalanceRealizedPnl = 0;
    /** 排队信号对象引用：下一根实际成交后回填 executed，展示层据此区分已入场/待入场。 */
    let pendingEntrySignal: HistoryBacktestSignal | null = null;
    let pendingExitSignal: HistoryBacktestSignal | null = null;
    /** 上一根收盘的 ATR：MACD+KDJ 止损只用已知数据，不偷看本根。 */
    let previousAtr: number | null = null;
    let latestBuy: string | null = null;
    let latestSell: string | null = null;
    let latestEntrySignal = false;
    let latestTrendFilter: boolean | null = null;

    const allCloses = candles.map((candle) => candle.close);
    let optimalStoppingExits = 0;
    let varBlockedSignals = 0;
    let kellyBlockedSignals = 0;
    let garchScaledEntries = 0;
    const trades: HistoryBacktestTrade[] = [];
    const signals: HistoryBacktestSignal[] = [];
    const equity: Array<{ timestamp: number; equity: number }> = [];

    const closePosition = (barIndex: number, exitPrice: number, exitReason: string): void => {
      if (!position) return;
      const safeExit = Math.max(0, exitPrice);
      const exitFee = position.quantity * safeExit * feeRate;
      const grossPnl = (position.side === "short" ? -1 : 1) * position.quantity * (safeExit - position.entryPrice);
      const fees = position.entryFee + exitFee;
      const netPnl = grossPnl - fees;
      cash += position.margin + netPnl;
      if (cash < 0) cash = 0;
      trades.push({
        positionSide: position.side,
        entryTimestamp: position.entryTimestamp,
        exitTimestamp: candles[barIndex]?.timestamp ?? position.entryTimestamp,
        entryPrice: position.entryPrice,
        exitPrice: safeExit,
        quantity: position.quantity,
        margin: position.margin,
        notional: position.notional,
        fees,
        netPnl,
        returnPct: position.margin > 0 ? (netPnl / position.margin) * 100 : 0,
        entryReason: position.entryReason,
        exitReason,
      });
      position = null;
      riskManager.registerExit(barIndex);
    };

    /**
     * 入场基数权重：天平关=实例固定仓位（原口径）；开=天平目标封顶实例上限，
     * 再交给 EntrySizer 做 GARCH 缩放/Kelly 取小/VaR 预检（叠加顺序定版）。
     * 只用信号根（含）之前的收盘价，与实盘同一函数。
     */
    const entryBaseWeight = (side: "long" | "short", barIndex: number): { fraction: number; note: string | null } => {
      if (!sigmoid.enabled) return { fraction: instance.positionFraction, note: null };
      const decision = SigmoidBalanceLayer.evaluate({
        closes: allCloses.slice(Math.max(0, barIndex + 1 - 1000), barIndex + 1),
        side, currentWeight: 0, instanceCap: instance.positionFraction, settings: sigmoid, holding: false,
      });
      return { fraction: decision.targetWeight, note: decision.note };
    };

    for (let index = 0; index < candles.length; index += 1) {
      const candle = candles[index];
      if (!candle) continue;

      // 1) 上一根收盘信号在本根开盘成交（含滑点），与信号评估严格错开一根。
      if (position && pendingExit) {
        // 平多卖出滑点向下、平空买入滑点向上（都对持仓不利）。
        closePosition(index, candle.open * (position.side === "short" ? 1 + slippageRate : 1 - slippageRate), pendingExit);
        if (pendingExitSignal) pendingExitSignal.executed = true;
        pendingExit = null;
        pendingExitSignal = null;
      }
      if (position && pendingRebalance && !pendingExit) {
        // 天平调仓在开盘执行：加仓滑点不利方向、减仓同理，手续费按调仓名义计。
        // 目标保证金按开盘权益算（现金+保证金+未实现-已付入场费），不超总资金。
        const direction = position.side === "short" ? -1 : 1;
        const equityAtOpen = cash + position.margin
          + direction * position.quantity * (candle.open - position.entryPrice) - position.entryFee;
        const targetMargin = Math.min(pendingRebalance.targetWeight * Math.max(0, equityAtOpen), cash + position.margin);
        const deltaMargin = targetMargin - position.margin;
        if (deltaMargin > 1e-9 && cash >= deltaMargin) {
          const fillPrice = candle.open * (position.side === "short" ? 1 - slippageRate : 1 + slippageRate);
          const notionalDelta = deltaMargin * instance.leverage;
          const quantityDelta = fillPrice > 0 ? notionalDelta / fillPrice : 0;
          if (quantityDelta > 0) {
            const fee = notionalDelta * feeRate;
            position.entryPrice = (position.entryPrice * position.quantity + fillPrice * quantityDelta)
              / (position.quantity + quantityDelta);
            position.quantity += quantityDelta;
            position.margin += deltaMargin;
            position.notional = position.margin * instance.leverage;
            position.entryFee += fee;
            cash -= deltaMargin;
            sigmoidRebalances += 1;
            sigmoidRebalanceFees += fee;
          }
        } else if (deltaMargin < -1e-9) {
          const fillPrice = candle.open * (position.side === "short" ? 1 + slippageRate : 1 - slippageRate);
          const fraction = Math.min(0.999, -deltaMargin / position.margin);
          const reduceMargin = position.margin * fraction;
          const quantityReduce = position.quantity * fraction;
          const exitFee = quantityReduce * fillPrice * feeRate;
          const entryFeePart = position.entryFee * fraction;
          const realized = direction * quantityReduce * (fillPrice - position.entryPrice) - exitFee - entryFeePart;
          cash += reduceMargin + realized;
          if (cash < 0) cash = 0;
          position.margin -= reduceMargin;
          position.quantity -= quantityReduce;
          position.notional = position.margin * instance.leverage;
          position.entryFee -= entryFeePart;
          sigmoidRebalances += 1;
          sigmoidRebalanceFees += exitFee;
          sigmoidRebalanceRealizedPnl += realized;
        }
        pendingRebalance = null;
      }
      if (!position && pendingEntry) {
        // 开多买入滑点向上、开空卖出滑点向下。
        const entryPrice = candle.open * (pendingEntry.side === "short" ? 1 - slippageRate : 1 + slippageRate);
        const margin = cash * pendingEntry.marginFraction;
        const notional = margin * instance.leverage;
        if (entryPrice > 0 && margin > 0) {
          const quantity = notional / entryPrice;
          const entryFee = notional * feeRate;
          cash -= margin;
          position = {
            side: pendingEntry.side,
            entryPrice,
            quantity,
            margin,
            notional,
            entryFee,
            entryTimestamp: candle.timestamp,
            entryBarIndex: index,
            peakPrice: entryPrice,
            entryReason: pendingEntry.reason,
          };
          if (pendingEntrySignal) pendingEntrySignal.executed = true;
        } else if (pendingEntrySignal) {
          // 资金/价格异常导致排队信号没有成交：改回未入场口径，不冒充已买入。
          pendingEntrySignal.action = "ignored";
          pendingEntrySignal.reason = "可用资金不足或开盘价异常，未入场";
        }
        pendingEntry = null;
        pendingEntrySignal = null;
      }

      // 2) 盘中止损/止盈/爆仓：有利极值与 ATR 都只用本根之前已知的数据。
      if (position) {
        const isShort = position.side === "short";
        // 爆仓近似镜像：多头跌破入场×(1-1/杠杆)，空头涨破入场×(1+1/杠杆)；
        // 未计维持保证金与资金费，实际强平可能更早。
        const liquidationPrice = instance.leverage > 1
          ? position.entryPrice * (isShort ? 1 + 1 / instance.leverage : 1 - 1 / instance.leverage)
          : 0;
        let exitFill: number | null = null;
        let exitReason = "";
        if (instance.type === "ema-fractal") {
          // EMA+分型锁定出场多空镜像：止盈15%/止损10%盘中触发、同根双触先止损，
          // 与实盘同一 checkExit；不走移动止损。触发价已含跳空口径。
          const emaExit = EmaFractalRules.checkExit(candle, position.entryPrice, position.side);
          if (emaExit) { exitFill = emaExit.price; exitReason = emaExit.reason; }
        } else if (instance.type === "macd-kdj-momentum") {
          // MACD+KDJ 无做空规则，持仓恒多头，ATR 止损口径不变。
          if (previousAtr !== null && previousAtr > 0) {
            const hardStop = position.entryPrice - previousAtr * defaultMacdKdjConfig.atrStopMultiplier;
            const activated = position.peakPrice >= position.entryPrice * (1 + config.trailingActivationProfit);
            const trailingStop = position.peakPrice - previousAtr * defaultMacdKdjConfig.atrTrailingMultiplier;
            const stopPrice = activated && trailingStop > hardStop ? trailingStop : hardStop;
            if (candle.low <= stopPrice) {
              exitFill = Math.min(candle.open, stopPrice);
              exitReason = activated && trailingStop > hardStop ? "MACD-KDJ ATR 移动止损" : "MACD-KDJ ATR 固定止损";
            }
          }
        } else {
          const positionLike: Position = {
            side: position.side,
            entryPrice: position.entryPrice,
            quantity: position.quantity,
            entryTimestamp: position.entryTimestamp,
            entryBarIndex: position.entryBarIndex,
            peakPrice: position.peakPrice,
          };
          const riskExit = evaluateRiskExit(candle, positionLike, config);
          if (riskExit) {
            exitFill = riskExit.price;
            exitReason = riskExit.reason === "trailing-stop" ? "移动止损" : "固定止损";
          }
        }
        // 爆仓与止损谁先到：比较触发价与入场距离，近者先触发（同根保守取爆仓）。
        const liquidationHit = liquidationPrice > 0 && (isShort ? candle.high >= liquidationPrice : candle.low <= liquidationPrice);
        const liquidationCloser = exitFill === null
          || Math.abs(liquidationPrice - position.entryPrice) <= Math.abs(exitFill - position.entryPrice);
        if (liquidationHit && liquidationCloser) {
          const fill = isShort ? Math.max(candle.open, liquidationPrice) : Math.min(candle.open, liquidationPrice);
          closePosition(index, fill * (isShort ? 1 + slippageRate : 1 - slippageRate), "爆仓（近似）");
          pendingExit = null;
          pendingExitSignal = null;
        } else if (exitFill !== null) {
          closePosition(index, exitFill * (isShort ? 1 + slippageRate : 1 - slippageRate), exitReason);
          pendingExit = null;
          pendingExitSignal = null;
        }
        if (position) {
          position.peakPrice = position.side === "short"
            ? Math.min(position.peakPrice, candle.low)
            : Math.max(position.peakPrice, candle.high);
        }
      }

      // 3) 收盘评估：只喂到本根为止的历史，信号排队下一根开盘执行。
      // 葛氏增量评估不读历史数组（传原数组引用即可，避免 1h 长数据逐根拷贝）；
      // MACD+KDJ/OU 需要截至本根的历史，必须切片防未来数据。
      const evaluation = evaluator.process(
        instance.type, candle,
        instance.type === "gushi-ma" ? candles
          : instance.type === "ou-mean-reversion" ? candles.slice(Math.max(0, index + 1 - 600), index + 1)
          // MACD+KDJ 只喂最近 1000 根：指标递推种子影响按 (1-α)^n 衰减，
          // 1000 根后与全历史逐位差可忽略；全历史逐根重算为 O(n²)，
          // 1h 全历史 78569 根会卡死。实盘只加载 300 根，回测窗口仍更长。
          : candles.slice(Math.max(0, index + 1 - 1000), index + 1),
        {
          lookbackBars: instance.ouLookbackBars,
          entryZ: instance.ouEntryZ,
          exitZ: instance.ouExitZ,
          maxHalfLifeBars: instance.ouMaxHalfLifeBars,
        },
        {
          volumeMultiplier: instance.macdKdjVolumeMultiplier,
          kdjOversold: instance.macdKdjKdjOversold,
          jOversold: instance.macdKdjJOversold,
          requireDifPositive: instance.macdKdjRequireDifPositive,
          requireKdjOversold: instance.macdKdjRequireKdjOversold,
        },
      );
      if (instance.type === "macd-kdj-momentum") {
        previousAtr = evaluator.latestMacdKdj?.atr ?? previousAtr;
      }
      const buy = evaluation?.signal.buy ?? null;
      const sell = evaluation?.signal.sell ?? null;
      const shortEntry = evaluation?.signal.shortEntry ?? null;
      const instanceDirection = instance.direction ?? "long";
      latestBuy = buy;
      latestSell = sell;
      latestEntrySignal = evaluation?.entrySignal ?? false;
      latestTrendFilter = evaluation?.trendFilter ?? null;

      if (sell) {
        if (position?.side === "long" && !pendingExit) {
          pendingExit = sell;
          pendingExitSignal = {
            timestamp: candle.timestamp, side: "SELL", signal: sell,
            action: "queued-exit", executed: false,
            reason: "持仓中收到卖出形态且条件成立，下一根开盘平仓", price: candle.close,
          };
          signals.push(pendingExitSignal);
        } else {
          signals.push({
            timestamp: candle.timestamp, side: "SELL", signal: sell,
            action: "ignored", executed: false,
            reason: position?.side === "short" ? "当前空头持仓，卖出形态不平空（空头出场走止盈/止损）" : position ? "已在等待平仓，本次卖出形态不重复执行" : "无持仓，卖出形态未平仓", price: candle.close,
          });
        }
      }
      // 做空入场（目前仅 EMA+分型有规则）：实例方向 both/short 才排队开空；
      // 只做多时记录明细不下单。持仓期间反向信号忽略，出场后才开反向。
      if (shortEntry) {
        if (instanceDirection === "long") {
          signals.push({
            timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
            action: "ignored", executed: false,
            reason: "实例方向为只做多，做空信号不下单（改双向/只做空后回测才开空）", price: candle.close,
          });
        } else if (position?.side === "long") {
          signals.push({
            timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
            action: "ignored", executed: false,
            reason: "持多期间做空信号忽略：出场只走止盈/止损，平仓后才开空（反手先平后开）", price: candle.close,
          });
        } else if (position || pendingEntry) {
          signals.push({
            timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
            action: "ignored", executed: false,
            reason: position ? "已有空头持仓，做空信号未重复入场" : "已在等待下一根开盘入场，不重复下单", price: candle.close,
          });
        } else if (!riskManager.canEnter(index, config.cooldownBars)) {
          signals.push({
            timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
            action: "ignored", executed: false, reason: `平仓冷却期（${config.cooldownBars} 根）未结束，未开空`, price: candle.close,
          });
        } else {
          const baseWeight = entryBaseWeight("short", index);
          const plan = EntrySizer.plan({
            settings: mathRisk,
            instanceFraction: baseWeight.fraction,
            leverage: instance.leverage,
            interval: backtestInterval,
            closes: allCloses.slice(Math.max(0, index + 1 - 1000), index + 1),
            tradeReturns: trades.map((trade) => trade.returnPct / 100),
          });
          if (!plan.allowed) {
            if (plan.blockReason?.startsWith("VaR")) varBlockedSignals += 1;
            else kellyBlockedSignals += 1;
            signals.push({
              timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
              action: "ignored", executed: false,
              reason: plan.blockReason ?? "数学风控拦截，未开空", price: candle.close,
            });
          } else {
            if (plan.garchScale < 1) garchScaledEntries += 1;
            pendingEntry = { reason: shortEntry, marginFraction: plan.marginFraction, side: "short" };
            pendingEntrySignal = {
              timestamp: candle.timestamp, side: "SELL", signal: shortEntry,
              action: "queued-entry", executed: false,
              reason: ["做空入场条件全部成立，下一根开盘开空", ...(baseWeight.note ? [baseWeight.note] : []), ...plan.notes].join("；"),
              price: candle.close,
            };
            signals.push(pendingEntrySignal);
          }
        }
      }
      // 最优停止可选出场（默认关）：收盘评估、下一根开盘平仓，与卖出信号同口径；
      // 已有排队平仓时不重复触发，硬止损在盘中已优先处理。
      if (options.optimalStopping && position && !pendingExit) {
        const stopping = OptimalStoppingExit.evaluate(
          allCloses.slice(Math.max(0, index + 1 - 200), index + 1),
          position.entryPrice,
          index - position.entryBarIndex,
          { ...defaultOptimalStoppingConfig, enabled: true },
        );
        if (stopping?.shouldExit) {
          pendingExit = stopping.reason;
          optimalStoppingExits += 1;
          pendingExitSignal = {
            timestamp: candle.timestamp, side: "SELL", signal: "最优停止出场",
            action: "queued-exit", executed: false,
            reason: `${stopping.reason}，下一根开盘平仓`, price: candle.close,
          };
          signals.push(pendingExitSignal);
        }
      }
      if (buy) {
        if (instanceDirection === "short") {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false, reason: "实例方向为只做空，多头信号不下单", price: candle.close,
          });
        } else if (position?.side === "short" && latestEntrySignal) {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false,
            reason: "持空期间做多信号忽略：出场只走止盈/止损，平仓后才开多（反手先平后开）", price: candle.close,
          });
        } else if (position) {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false, reason: "已有持仓，买入形态未重复入场", price: candle.close,
          });
        } else if (!latestEntrySignal) {
          // 关键口径：只有买入形态、入场条件未全过时只记录形态，绝不排队下单。
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false,
            reason: latestTrendFilter === false
              ? (instance.type === "ou-mean-reversion" ? "OU 半衰期过滤未通过（非均值回归行情），未买入" : instance.type === "ema-fractal" ? "EMA 未完美多头排列或价格在 EMA100 下方，未买入" : "趋势过滤未通过，未买入")
              : "入场条件未全部满足，未买入",
            price: candle.close,
          });
        } else if (!riskManager.canEnter(index, config.cooldownBars)) {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false, reason: `平仓冷却期（${config.cooldownBars} 根）未结束，未买入`, price: candle.close,
          });
        } else if (pendingEntry) {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false, reason: "已在等待下一根开盘入场，本次买入形态不重复下单", price: candle.close,
          });
        } else {
          // 数学风控定仓/预检：只用信号根（含）之前的收盘价与已平仓交易，
          // 与实盘收盘信号立即下单同一口径；拦截/降仓原因写进信号明细。
          const baseWeight = entryBaseWeight("long", index);
          const plan = EntrySizer.plan({
            settings: mathRisk,
            instanceFraction: baseWeight.fraction,
            leverage: instance.leverage,
            interval: backtestInterval,
            closes: allCloses.slice(Math.max(0, index + 1 - 1000), index + 1),
            tradeReturns: trades.map((trade) => trade.returnPct / 100),
          });
          if (!plan.allowed) {
            if (plan.blockReason?.startsWith("VaR")) varBlockedSignals += 1;
            else kellyBlockedSignals += 1;
            signals.push({
              timestamp: candle.timestamp, side: "BUY", signal: buy,
              action: "ignored", executed: false,
              reason: plan.blockReason ?? "数学风控拦截，未买入", price: candle.close,
            });
          } else {
            if (plan.garchScale < 1) garchScaledEntries += 1;
            pendingEntry = { reason: buy, marginFraction: plan.marginFraction, side: "long" };
            pendingEntrySignal = {
              timestamp: candle.timestamp, side: "BUY", signal: buy,
              action: "queued-entry", executed: false,
              reason: ["买入形态与入场条件全部成立，下一根开盘买入", ...(baseWeight.note ? [baseWeight.note] : []), ...plan.notes].join("；"),
              price: candle.close,
            };
            signals.push(pendingEntrySignal);
          }
        }
      }

      // 天平持仓调仓判定（收盘评估、下一根开盘执行）：当前权重=保证金/权益，
      // 突破楔形粉尘阈值才排队；已排队平仓时不调仓（出场优先）。
      if (sigmoid.enabled && position && !pendingExit && !pendingRebalance) {
        const equityAtClose = cash + position.margin
          + (position.side === "short" ? -1 : 1) * position.quantity * (candle.close - position.entryPrice)
          - position.entryFee;
        const decision = SigmoidBalanceLayer.evaluate({
          closes: allCloses.slice(Math.max(0, index + 1 - 1000), index + 1),
          side: position.side,
          currentWeight: equityAtClose > 0 ? position.margin / equityAtClose : 0,
          instanceCap: instance.positionFraction, settings: sigmoid, holding: true,
        });
        if (decision.shouldRebalance) {
          pendingRebalance = { targetWeight: decision.targetWeight, reason: decision.note };
        }
      }

      const unrealized = position
        ? (position.side === "short" ? -1 : 1) * position.quantity * (candle.close - position.entryPrice) - position.entryFee
        : 0;
      equity.push({
        timestamp: candle.timestamp,
        equity: cash + (position ? position.margin + unrealized : 0),
      });
    }

    const lastCandle = candles[candles.length - 1] as Candle;
    const finalEquity = equity.at(-1)?.equity ?? initialCapital;
    const performance = PerformanceCalculator.calculatePerformance(
      initialCapital,
      trades.map((trade) => ({
        entryTimestamp: trade.entryTimestamp,
        exitTimestamp: trade.exitTimestamp,
        entryPrice: trade.entryPrice,
        exitPrice: trade.exitPrice,
        quantity: trade.quantity,
        grossPnl: trade.netPnl + trade.fees,
        fees: trade.fees,
        netPnl: trade.netPnl,
        returnPct: trade.returnPct / 100,
        entryReason: null,
        exitReason: "end-of-data" as const,
      })),
      equity,
    );

    const openPosition: HistoryBacktestOpenPosition | null = position
      ? {
          positionSide: position.side,
          entryTimestamp: position.entryTimestamp,
          entryPrice: position.entryPrice,
          quantity: position.quantity,
          margin: position.margin,
          unrealizedPnl: (position.side === "short" ? -1 : 1) * position.quantity * (lastCandle.close - position.entryPrice) - position.entryFee,
          entryReason: position.entryReason,
        }
      : null;

    // 最后一根结论：pending 信号就是「现在严格按策略可下单」的依据。
    const latest: HistoryBacktestResult["latest"] = pendingEntry
      ? {
          canOrder: true, action: pendingEntry.side === "short" ? "short-next-open" : "buy-next-open", signal: pendingEntry.reason,
          reason: `最后一根已收盘 K 线出现${pendingEntry.side === "short" ? "做空" : "做多"}入场信号 ${pendingEntry.reason} 且入场条件全部满足，严格按策略可在下一根开盘${pendingEntry.side === "short" ? "开空" : "买入"}（保证金 = 可用资金 × ${(pendingEntry.marginFraction * 100).toFixed(1)}%，杠杆 ${instance.leverage}x）`,
          at: lastCandle.timestamp, price: lastCandle.close,
        }
      : pendingExit
        ? {
            canOrder: true, action: "sell-next-open", signal: pendingExit,
            reason: `最后一根已收盘 K 线出现卖出信号 ${pendingExit} 且当前有模拟持仓，严格按策略可在下一根开盘平仓`,
            at: lastCandle.timestamp, price: lastCandle.close,
          }
        : position
          ? {
              canOrder: false, action: "hold-position", signal: latestBuy ?? latestSell,
              reason: "当前有模拟持仓且最后一根无卖出/止损信号，严格按策略继续持有，不新开仓",
              at: lastCandle.timestamp, price: lastCandle.close,
            }
          : {
              canOrder: false, action: "none", signal: latestBuy ?? latestSell,
              reason: latestBuy
                ? `未买入：最后一根只有买入形态 ${latestBuy}，但入场条件未全部满足（${latestTrendFilter === false ? (instance.type === "ou-mean-reversion" ? "OU 半衰期过滤未通过" : "趋势过滤未通过") : "量能/冷却等条件未满足"}），严格按策略不可下单`
                : "未买入：最后一根已收盘 K 线无入场信号，严格按策略不可下单，继续等待",
              at: lastCandle.timestamp, price: lastCandle.close,
            };

    const warnings = [...extraWarnings];
    if (source === "csv") {
      // CSV 不做重采样：选的回测周期只是对文件粒度的声明，文件本身不是该周期
      // K 线时结果口径会偏，必须明示而不是假装已按周期聚合。
      warnings.push(`CSV 按所选回测周期 ${backtestInterval} 解读、未做重采样，请确认文件本身就是 ${backtestInterval} K 线`);
    }
    if (instance.type === "macd-kdj-momentum") {
      warnings.push("MACD+KDJ 止损与实盘一致走 ATR 口径，实例的固定/移动止损百分比不生效；仓位比例与杠杆生效");
    }
    if (instance.type === "ema-fractal") {
      warnings.push(`EMA+威廉分型多空镜像：完美多头+突破上分型做多、完美空头 EMA20<EMA50<EMA100+跌破下分型做空（左右各2根确认、未越 EMA100）；本次实例方向=${instance.direction ?? "long"}（long 只做多、both 双向、short 只做空）；止盈15%/止损10%锁定，同根双触保守先止损`);
    }
    if (instance.type === "ou-mean-reversion") {
      warnings.push(`OU 均值回归逆势入场（窗口 ${instance.ouLookbackBars} 根、z 穿越 −${instance.ouEntryZ}σ 入场、回归 −${instance.ouExitZ}σ 离场、半衰期上限 ${instance.ouMaxHalfLifeBars} 根），单边行情靠实例硬止损兜底`);
    }
    if (instance.leverage > 1) {
      warnings.push("杠杆回测未计资金费率（多空都不计，资金费方向未建模）与维持保证金，爆仓价多头入场×(1-1/杠杆)、空头入场×(1+1/杠杆) 近似，实际强平可能更早");
    }

    return {
      instance: {
        id: instance.id,
        name: instance.name,
        type: instance.type,
        symbol: instance.symbol,
        interval: instance.interval,
        positionFraction: instance.positionFraction,
        leverage: instance.leverage,
        stopLossPct: instance.stopLossPct,
        trailingStopPct: instance.trailingStopPct,
        takeProfitPct: instance.takeProfitPct ?? 0,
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
      },
      source,
      interval: backtestInterval,
      candleCount: candles.length,
      startTime: candles[0]?.timestamp ?? 0,
      endTime: lastCandle.timestamp,
      trades,
      signals,
      equity,
      summary: {
        initialCapital,
        finalEquity,
        totalPnl: finalEquity - initialCapital,
        returnPct: performance.totalReturnPct,
        maxDrawdownPct: performance.maxDrawdownPct,
        totalTrades: performance.totalTrades,
        winningTrades: performance.winningTrades,
        losingTrades: performance.losingTrades,
        winRatePct: performance.winRatePct,
        profitFactor: Number.isFinite(performance.profitFactor) ? performance.profitFactor : -1,
        averageWin: performance.averageWin * 100,
        averageLoss: performance.averageLoss * 100,
        buySignals: signals.filter((item) => item.side === "BUY").length,
        sellSignals: signals.filter((item) => item.side === "SELL").length,
        queuedEntrySignals: signals.filter((item) => item.action === "queued-entry").length,
        queuedExitSignals: signals.filter((item) => item.action === "queued-exit").length,
        ignoredBuySignals: signals.filter((item) => item.side === "BUY" && item.action === "ignored").length,
        ignoredSellSignals: signals.filter((item) => item.side === "SELL" && item.action === "ignored").length,
        metrics: BacktestMetrics.calculate({
          initialCapital,
          equity: equity.map((point) => point.equity),
          closes: allCloses,
          interval: backtestInterval,
          maxDrawdownPct: performance.maxDrawdownPct,
          trialCount,
        }),
        kelly: options.lightweight ? KellySizer.estimate([]) : KellySizer.estimate(trades.map((trade) => trade.returnPct / 100)),
        varBlockedSignals,
        kellyBlockedSignals,
        garchScaledEntries,
        evt: options.lightweight ? null : EvtTailRisk.estimate(allCloses, 5000),
        kalmanFilter: options.kalmanFilter === true,
        // 蒙特卡洛稳健性：对本次权益曲线区块自助重采样，只展示分布不改交易。
        monteCarlo: options.lightweight ? null : MonteCarloResampler.fromEquity(
          equity.map((point) => point.equity), initialCapital,
          options.monteCarloPaths === undefined ? {} : { paths: options.monteCarloPaths },
        ),
        optimalStopping: { enabled: options.optimalStopping === true, exits: optimalStoppingExits },
        sigmoidBalance: {
          enabled: sigmoid.enabled, beta: sigmoid.beta, gamma: sigmoid.gamma,
          minRebalancePct: sigmoid.minRebalancePct, rebalances: sigmoidRebalances,
          rebalanceFees: sigmoidRebalanceFees, rebalanceRealizedPnl: sigmoidRebalanceRealizedPnl,
        },
      },
      openPosition,
      latest,
      methodology: [
        `回测周期 ${backtestInterval}（实例实盘周期 ${instance.interval}）；回测周期可不同，只影响本次模拟，不改变实盘实例配置`,
        "信号与实盘共用同一评估函数，只用已收盘 K 线逐根评估，无未来数据",
        "信号在收盘确认、下一根开盘成交（含滑点与手续费）；实盘为收盘后市价单，回测口径更保守",
        "信号明细的买入/卖出只表示形态；状态为未入场/未平仓的信号没有下单，不计入交易明细，实际交易以交易明细和实际交易笔数为准",
        `保证金 = 可用资金 × ${(instance.positionFraction * 100).toFixed(0)}%，名义价值 = 保证金 × ${instance.leverage}x，手续费与滑点按名义价值计`,
        instance.type === "macd-kdj-momentum"
          ? "止损与实盘一致：ATR 固定/移动止损（用上一根 ATR），盘中触发"
          : instance.type === "ema-fractal"
            ? "出场与实盘一致：固定止盈15%/止损10%锁定（盈亏比1.5，多空镜像），盘中触发、同根双触先止损，无移动止损"
            : `止损与实盘一致：固定 ${(instance.stopLossPct * 100).toFixed(1)}% / 移动回撤 ${(instance.trailingStopPct * 100).toFixed(1)}%，盘中触发、用此前峰值`,
        "回测结束未平仓位不强制平仓，按最后收盘价盯市计入权益",
        "评价指标：夏普/信息比率按根收益年化（无风险利率 0，信息比率基准为同期买入持有）；Calmar=年化收益/最大回撤；Deflated Sharpe 按调参尝试次数打折，>95% 可信、50%~95% 存疑、<50% 疑似过拟合",
        mathRisk.garchEnabled || mathRisk.kellyEnabled || mathRisk.varEnabled
          ? `数学风控已在回测内启用（GARCH ${mathRisk.garchEnabled ? `开·目标波动 ${mathRisk.garchTargetVolPct}%/回看 ${mathRisk.garchLookbackBars} 根` : "关"}；Kelly ${mathRisk.kellyEnabled ? "开·半 Kelly 上限、样本<30 不约束、上限为 0 按 5% 下限探仓自愈" : "关"}；VaR ${mathRisk.varEnabled ? `开·99% 历史模拟/限额 ${mathRisk.varLimitPct}% 权益/回看 ${mathRisk.varLookbackBars} 根` : "关"}），定仓/预检与实盘同一函数，拦截与降仓原因见信号明细`
          : "数学风控（GARCH/Kelly/VaR）本次回测未启用，仓位为实例固定比例；勾选后可与实盘同口径对比",
        options.kalmanFilter
          ? "卡尔曼信号平滑已开启（数学模型预处理层，策略无关）：本实例信号输入经局部线性趋势卡尔曼平滑，成交与止损仍用真实价格；与关闭时对比看假突破与回撤变化"
          : "卡尔曼信号平滑未开启：信号输入为原始 K 线（策略实例表单/回测弹窗可开，默认关）",
        "EVT 尾部风险为广义帕累托外推的 99.9% 单根损失量级，只展示不拦截；与历史最大单根损失对照看合理性",
        "蒙特卡洛稳健性：对权益曲线逐根收益做区块自助重采样（默认 1000 条路径、区块 10 根、固定种子可复现），报告最终收益与最大回撤的 p5/p25/p50/p75/p95 分位数；分布越宽、亏损概率越高，单条历史路径越不可靠",
        options.optimalStopping
          ? "最优停止出场已开启（仅回测对比）：浮盈越过 1.5σ√H 止盈边界且漂移衰竭、或动量转负时提前止盈，下一根开盘成交；硬止损仍优先，不进实盘"
          : "最优停止出场未开启（默认关）：勾选后可对比提前止盈对收益/回撤的影响，不进实盘",
        sigmoid.enabled
          ? `Sigmoid 动态天平已开启（β=${sigmoid.beta}、γ=${sigmoid.gamma}、粉尘阈值 ${sigmoid.minRebalancePct} 个百分点）：入场目标权重=1/(1+e^(β·Signal+γ·库存偏置)) 封顶实例仓位后再经 GARCH/Kelly/VaR，持仓中楔形突破才调仓（本轮调仓 ${sigmoidRebalances} 次、调仓手续费 ${sigmoidRebalanceFees.toFixed(2)} USDT），与实盘同一函数`
          : "Sigmoid 动态天平未开启（默认关）：仓位为实例固定比例；开启后入场权重由天平目标决定、持仓中按楔形阈值调仓，可与固定仓位基线对比",
        "回测只模拟，不会下真实单；全局设置开关与 AI 审核不在回测内，实盘下单仍受其约束",
      ],
      warnings,
    };
  }
}
