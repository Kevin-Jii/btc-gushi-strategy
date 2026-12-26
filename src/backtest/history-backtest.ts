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
 * - 只模拟、绝不下真实单；不计资金费率与维持保证金，爆仓价用
 *   入场价 × (1 - 1/杠杆) 近似并在结果中标注。
 */
import { parse } from "csv-parse/sync";
import { createStrategyConfig, type StrategyConfig } from "../config/strategy.config.js";
import type { Candle, Position } from "../data/types.js";
import { LiveStrategyEvaluator } from "../live/live-strategy-evaluator.js";
import { evaluateRiskExit, RiskManager } from "../risk/risk-manager.js";
import { defaultMacdKdjConfig } from "../strategies/macd-kdj/macd-kdj-config.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { PerformanceCalculator } from "./performance.js";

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
}

/** 一笔已平仓模拟交易。returnPct 为净盈亏 / 保证金。 */
export interface HistoryBacktestTrade {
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
  };
  openPosition: HistoryBacktestOpenPosition | null;
  /** 最后一根已收盘 K 线的结论：现在严格按策略有没有可下单信号。 */
  latest: {
    canOrder: boolean;
    action: "buy-next-open" | "sell-next-open" | "hold-position" | "none";
    signal: string | null;
    reason: string;
    at: number;
    price: number;
  };
  methodology: string[];
  warnings: string[];
}

interface SimulatedPosition {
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
 */
export class CsvCandleParser {
  public static parse(content: string): { candles: Candle[]; warnings: string[] } {
    const text = content.replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("CSV 内容为空，请选择包含历史 K 线的文件");
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    const delimiter = ["\t", ";", ","].sort(
      (a, b) => firstLine.split(b).length - firstLine.split(a).length,
    )[0] ?? ",";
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
    if (rows.length < 2) throw new Error("CSV 至少需要表头加一行数据");
    if (rows.length > 20_001) throw new Error("CSV 数据行超过 20000 行上限，请缩小时间范围后重试");

    const header = (rows[0] ?? []).map((cell) => String(cell).trim().toLowerCase());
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
    for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex] ?? [];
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
  private static normalizeOptions(options: HistoryBacktestOptions): Required<HistoryBacktestOptions> {
    const initialCapital = options.initialCapital ?? 10_000;
    const feeRate = options.feeRate ?? 0.0005;
    const slippageRate = options.slippageRate ?? 0.0005;
    if (!Number.isFinite(initialCapital) || initialCapital <= 0) throw new Error("初始资金必须大于 0");
    if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 0.1) throw new Error("手续费率必须在 0 到 10% 之间");
    if (!Number.isFinite(slippageRate) || slippageRate < 0 || slippageRate >= 0.1) throw new Error("滑点率必须在 0 到 10% 之间");
    return { initialCapital, feeRate, slippageRate };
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
    const { initialCapital, feeRate, slippageRate } = HistoryBacktestEngine.normalizeOptions(options);
    // 回测周期：默认实例实盘周期，用户可在弹窗改选 4h/1d/1w 等；
    // 策略评估只认喂进来的 K 线粒度，周期差异只体现在数据与结果标注。
    const backtestInterval = options.interval ?? instance.interval;
    // 葛氏配置：实例止损/仓位覆盖全局默认，其余阈值与实盘同一份默认配置。
    const config: StrategyConfig = createStrategyConfig({
      targetPercent: instance.positionFraction,
      stopLossPct: instance.stopLossPct,
      trailingStopPct: instance.trailingStopPct,
    });
    const evaluator = new LiveStrategyEvaluator(config);
    const riskManager = new RiskManager();

    let cash = initialCapital;
    let position: SimulatedPosition | null = null;
    let pendingEntry: string | null = null;
    let pendingExit: string | null = null;
    /** 排队信号对象引用：下一根实际成交后回填 executed，展示层据此区分已入场/待入场。 */
    let pendingEntrySignal: HistoryBacktestSignal | null = null;
    let pendingExitSignal: HistoryBacktestSignal | null = null;
    /** 上一根收盘的 ATR：MACD+KDJ 止损只用已知数据，不偷看本根。 */
    let previousAtr: number | null = null;
    let latestBuy: string | null = null;
    let latestSell: string | null = null;
    let latestEntrySignal = false;
    let latestTrendFilter: boolean | null = null;

    const trades: HistoryBacktestTrade[] = [];
    const signals: HistoryBacktestSignal[] = [];
    const equity: Array<{ timestamp: number; equity: number }> = [];

    const closePosition = (barIndex: number, exitPrice: number, exitReason: string): void => {
      if (!position) return;
      const safeExit = Math.max(0, exitPrice);
      const exitFee = position.quantity * safeExit * feeRate;
      const grossPnl = position.quantity * (safeExit - position.entryPrice);
      const fees = position.entryFee + exitFee;
      const netPnl = grossPnl - fees;
      cash += position.margin + netPnl;
      if (cash < 0) cash = 0;
      trades.push({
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

    for (let index = 0; index < candles.length; index += 1) {
      const candle = candles[index];
      if (!candle) continue;

      // 1) 上一根收盘信号在本根开盘成交（含滑点），与信号评估严格错开一根。
      if (position && pendingExit) {
        closePosition(index, candle.open * (1 - slippageRate), pendingExit);
        if (pendingExitSignal) pendingExitSignal.executed = true;
        pendingExit = null;
        pendingExitSignal = null;
      }
      if (!position && pendingEntry) {
        const entryPrice = candle.open * (1 + slippageRate);
        const margin = cash * instance.positionFraction;
        const notional = margin * instance.leverage;
        if (entryPrice > 0 && margin > 0) {
          const quantity = notional / entryPrice;
          const entryFee = notional * feeRate;
          cash -= margin;
          position = {
            entryPrice,
            quantity,
            margin,
            notional,
            entryFee,
            entryTimestamp: candle.timestamp,
            entryBarIndex: index,
            peakPrice: entryPrice,
            entryReason: pendingEntry,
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

      // 2) 盘中止损/爆仓：峰值与 ATR 都只用本根之前已知的数据。
      if (position) {
        const liquidationPrice = instance.leverage > 1
          ? position.entryPrice * (1 - 1 / instance.leverage)
          : 0;
        let stopPrice: number | null = null;
        let stopReason = "";
        if (instance.type === "macd-kdj-momentum") {
          if (previousAtr !== null && previousAtr > 0) {
            const hardStop = position.entryPrice - previousAtr * defaultMacdKdjConfig.atrStopMultiplier;
            const activated = position.peakPrice >= position.entryPrice * (1 + config.trailingActivationProfit);
            const trailingStop = position.peakPrice - previousAtr * defaultMacdKdjConfig.atrTrailingMultiplier;
            if (activated && trailingStop > hardStop) {
              stopPrice = trailingStop;
              stopReason = "MACD-KDJ ATR 移动止损";
            } else {
              stopPrice = hardStop;
              stopReason = "MACD-KDJ ATR 固定止损";
            }
          }
        } else {
          const positionLike: Position = {
            side: "long",
            entryPrice: position.entryPrice,
            quantity: position.quantity,
            entryTimestamp: position.entryTimestamp,
            entryBarIndex: position.entryBarIndex,
            peakPrice: position.peakPrice,
          };
          const riskExit = evaluateRiskExit(candle, positionLike, config);
          if (riskExit) {
            stopPrice = riskExit.price;
            stopReason = riskExit.reason === "trailing-stop" ? "移动止损" : "固定止损";
          }
        }
        if (liquidationPrice > 0 && (stopPrice === null || liquidationPrice > stopPrice)) {
          if (candle.low <= liquidationPrice) {
            closePosition(index, Math.min(candle.open, liquidationPrice) * (1 - slippageRate), "爆仓（近似）");
            pendingExit = null;
            pendingExitSignal = null;
          }
        } else if (stopPrice !== null && candle.low <= stopPrice) {
          const fill = instance.type === "macd-kdj-momentum"
            ? Math.min(candle.open, stopPrice)
            : stopPrice;
          closePosition(index, fill * (1 - slippageRate), stopReason);
          pendingExit = null;
          pendingExitSignal = null;
        }
        if (position) position.peakPrice = Math.max(position.peakPrice, candle.high);
      }

      // 3) 收盘评估：只喂到本根为止的历史，信号排队下一根开盘执行。
      const evaluation = evaluator.process(instance.type, candle, candles.slice(0, index + 1));
      if (instance.type === "macd-kdj-momentum") {
        previousAtr = evaluator.latestMacdKdj?.atr ?? previousAtr;
      }
      const buy = evaluation?.signal.buy ?? null;
      const sell = evaluation?.signal.sell ?? null;
      latestBuy = buy;
      latestSell = sell;
      latestEntrySignal = evaluation?.entrySignal ?? false;
      latestTrendFilter = evaluation?.trendFilter ?? null;

      if (sell) {
        if (position && !pendingExit) {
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
            reason: position ? "已在等待平仓，本次卖出形态不重复执行" : "无持仓，卖出形态未平仓", price: candle.close,
          });
        }
      }
      if (buy) {
        if (position) {
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false, reason: "已有持仓，买入形态未重复入场", price: candle.close,
          });
        } else if (!latestEntrySignal) {
          // 关键口径：只有买入形态、入场条件未全过时只记录形态，绝不排队下单。
          signals.push({
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "ignored", executed: false,
            reason: latestTrendFilter === false ? "趋势过滤未通过，未买入" : "入场条件未全部满足，未买入",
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
          pendingEntry = buy;
          pendingEntrySignal = {
            timestamp: candle.timestamp, side: "BUY", signal: buy,
            action: "queued-entry", executed: false,
            reason: "买入形态与入场条件全部成立，下一根开盘买入", price: candle.close,
          };
          signals.push(pendingEntrySignal);
        }
      }

      const unrealized = position
        ? position.quantity * (candle.close - position.entryPrice) - position.entryFee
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
          entryTimestamp: position.entryTimestamp,
          entryPrice: position.entryPrice,
          quantity: position.quantity,
          margin: position.margin,
          unrealizedPnl: position.quantity * (lastCandle.close - position.entryPrice) - position.entryFee,
          entryReason: position.entryReason,
        }
      : null;

    // 最后一根结论：pending 信号就是「现在严格按策略可下单」的依据。
    const latest: HistoryBacktestResult["latest"] = pendingEntry
      ? {
          canOrder: true, action: "buy-next-open", signal: pendingEntry,
          reason: `最后一根已收盘 K 线出现入场信号 ${pendingEntry} 且入场条件全部满足，严格按策略可在下一根开盘买入（保证金 = 可用资金 × ${(instance.positionFraction * 100).toFixed(0)}%，杠杆 ${instance.leverage}x）`,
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
                ? `未买入：最后一根只有买入形态 ${latestBuy}，但入场条件未全部满足（${latestTrendFilter === false ? "趋势过滤未通过" : "量能/冷却等条件未满足"}），严格按策略不可下单`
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
    if (instance.leverage > 1) {
      warnings.push("杠杆回测未计资金费率与维持保证金，爆仓价为近似值，实际强平可能更早");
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
          : `止损与实盘一致：固定 ${(instance.stopLossPct * 100).toFixed(1)}% / 移动回撤 ${(instance.trailingStopPct * 100).toFixed(1)}%，盘中触发、用此前峰值`,
        "回测结束未平仓位不强制平仓，按最后收盘价盯市计入权益",
        "回测只模拟，不会下真实单；全局设置开关与 AI 审核不在回测内，实盘下单仍受其约束",
      ],
      warnings,
    };
  }
}
