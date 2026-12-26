/**
 * 数学方法第一批核心计算：回测评价指标 + GARCH 动态仓位 + Kelly 上限 + VaR/CVaR。
 *
 * 口径总览（方案 docs/数学方法融入方案.md 第一批，实盘与回测共用本文件同一函数）：
 * - 评价指标只评价、不下单：夏普/信息比率按根收益年化（无风险利率取 0 并明示），
 *   信息比率基准为同期买入持有；Calmar = 年化收益 / 最大回撤绝对值；
 *   Deflated Sharpe 按调参尝试次数、偏度、峰度对夏普打折，给出可信概率。
 * - GARCH(1,1) 只降不升：实际仓位比例 = 实例仓位 × min(1, 目标波动/预测波动)，
 *   低波动期绝不放大仓位；缩放因子下限 0.1，避免保证金小到交易所拒单。
 * - Kelly 用半 Kelly 做仓位上限：样本不足（<30 笔已平仓）不约束并明示，
 *   f*≤0 时上限为 0（拦截开仓），关掉设置页开关即恢复原行为。
 * - VaR/CVaR 历史模拟法：近 N 根收益的 99% 分位尾部损失，不假设正态；
 *   开仓预检按「名义价值/权益 × 单根 VaR」估算，超限额拦截。
 * 本文件纯计算无 IO：输入收盘价序列/权益序列/已平仓收益，输出数字与中文说明，
 * 调用方（LiveTrader / HistoryBacktestEngine）负责日志与拦截动作。
 */
import { ChartInterval } from "../exchange/interval.js";

/** 数学风控参数（设置页开关的计算口径；百分比字段均为百分数，如 60 表示 60%）。 */
export interface MathRiskSettings {
  /** GARCH 波动率动态仓位开关：开=高波动自动降仓（只降不升）。 */
  garchEnabled: boolean;
  /** GARCH 目标年化波动率（%）：预测波动高于它就按比例降仓。 */
  garchTargetVolPct: number;
  /** GARCH 回看根数：用最近这么多根收盘价算收益序列拟合。 */
  garchLookbackBars: number;
  /** Kelly 半 Kelly 仓位上限开关：开=仓位不超过半 Kelly 上限。 */
  kellyEnabled: boolean;
  /** VaR/CVaR 事前限额开关：开=开仓预检超限拦截。 */
  varEnabled: boolean;
  /** 单笔预估 VaR 限额（占权益 %）：预估超过就拦截本次开仓。 */
  varLimitPct: number;
  /** VaR 历史模拟回看根数：用最近这么多根收益算尾部分位。 */
  varLookbackBars: number;
}

/** 开仓定仓计划：三项风控依次作用后的最终仓位比例与说明。 */
export interface EntrySizingPlan {
  /** 是否允许开仓；false 时 blockReason 为拦截原因。 */
  allowed: boolean;
  blockReason: string | null;
  /** 最终保证金比例（占可用资金/权益），已含 GARCH 缩放与 Kelly 上限。 */
  marginFraction: number;
  /** GARCH 缩放因子（≤1）；未启用或样本不足为 1。 */
  garchScale: number;
  /** GARCH 预测年化波动率（%）；未启用/样本不足为 null。 */
  garchForecastVolPct: number | null;
  /** Kelly 半 Kelly 上限（保证金比例）；样本不足/未启用为 null（不约束）。 */
  kellyCapFraction: number | null;
  /** Kelly 样本笔数（已平仓交易数）。 */
  kellySamples: number;
  /** 预估单笔 VaR（占权益 %）；未启用/样本不足为 null。 */
  estimatedVarPctOfEquity: number | null;
  /** 99% CVaR（标的单根尾部平均损失 %）；未启用/样本不足为 null。 */
  cvarPct: number | null;
  /** 给日志/回测信号原因看的中文说明（降仓、样本不足等），无说明为空数组。 */
  notes: string[];
}

/** Kelly 估计结果：胜率/赔率/上限与样本依据。 */
export interface KellyEstimate {
  samples: number;
  winRatePct: number;
  /** 赔率 b = 平均盈利（保证金收益）/ 平均亏损绝对值；无亏损样本时为 null。 */
  payoffRatio: number | null;
  /** 全 Kelly f*（保证金比例口径）；样本不足为 null。 */
  fullKellyFraction: number | null;
  /** 半 Kelly 上限（保证金比例）；样本不足为 null，f*≤0 时为 0。 */
  halfKellyCapFraction: number | null;
  note: string;
}

/** VaR/CVaR 历史模拟结果（标的单根收益口径，百分数）。 */
export interface VarEstimate {
  samples: number;
  /** 99% VaR：单根损失的 99% 分位（正数表示损失幅度 %）。 */
  var99Pct: number;
  /** 99% CVaR：超过 VaR 的尾部平均损失 %。 */
  cvar99Pct: number;
}

/** 回测评价指标：风险调整收益与防过拟合判定。 */
export interface BacktestRiskMetrics {
  /** 年化夏普（无风险利率 0，按周期根数年化）。 */
  sharpeRatio: number;
  /** 信息比率（基准=同期买入持有）。 */
  informationRatio: number;
  /** Calmar = 年化收益 / 最大回撤绝对值。 */
  calmarRatio: number;
  /** 年化收益率（%）。 */
  annualizedReturnPct: number;
  /** 最长水下期（根数）：权益低于历史峰值的最长连续根数。 */
  maxUnderwaterBars: number;
  /** 最长水下期折合天数（按回测周期换算）。 */
  maxUnderwaterDays: number;
  /** 同期买入持有收益率（%），信息比率的基准。 */
  benchmarkReturnPct: number;
  /** 调参尝试次数（DSR 输入，默认 1）。 */
  trialCount: number;
  /** Deflated Sharpe 可信概率（%）：真实夏普 > 0 的置信度。 */
  deflatedSharpePct: number;
  /** DSR 判定：>95 可信 / 50~95 存疑 / <50 疑似过拟合。 */
  deflatedSharpeVerdict: "可信" | "存疑" | "疑似过拟合";
}

/** Kelly 启用所需的最少已平仓样本；不足不约束，避免小样本乱给上限。 */
export const KELLY_MIN_SAMPLES = 30;
/** Kelly 只看最近这么多笔已平仓交易，太久远的胜率不代表当前策略状态。 */
export const KELLY_MAX_SAMPLES = 100;
/** GARCH 缩放下限：再高波动也至少保留实例仓位的 10%，防保证金过小被拒单。 */
export const GARCH_MIN_SCALE = 0.1;

/** 基础统计工具：均值/标准差/分位/正态分布函数，评价与风控共用。 */
export class Stats {
  public static mean(values: number[]): number {
    if (values.length === 0) return 0;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  /** 样本标准差（n-1）；样本 <2 返回 0。 */
  public static stdev(values: number[]): number {
    if (values.length < 2) return 0;
    const avg = Stats.mean(values);
    const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1);
    return Math.sqrt(variance);
  }

  /** 线性插值分位数（q 为 0~1）；输入不要求预排序。 */
  public static quantile(values: number[], q: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const pos = Math.min(Math.max(q, 0), 1) * (sorted.length - 1);
    const lower = Math.floor(pos);
    const upper = Math.ceil(pos);
    const lowValue = sorted[lower] ?? 0;
    const highValue = sorted[upper] ?? lowValue;
    return lowValue + (highValue - lowValue) * (pos - lower);
  }

  /** 标准正态 CDF（erf 近似，精度足够 DSR 判定）。 */
  public static normalCdf(x: number): number {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const density = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
    const upper = density * poly;
    return x >= 0 ? 1 - upper : upper;
  }

  /** 标准正态分位函数（Acklam 近似）；p 须在 (0,1) 内。 */
  public static normalQuantile(p: number): number {
    const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
    const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
    // Horner 求值：系数按高次到低次排列。
    const poly = (coeffs: number[], x: number): number =>
      coeffs.reduce((acc, coeff) => acc * x + coeff, 0);
    const pLow = 0.02425;
    const pHigh = 1 - pLow;
    if (p < pLow) {
      const q = Math.sqrt(-2 * Math.log(p));
      return poly(c, q) / (poly(d, q) * q + 1);
    }
    if (p <= pHigh) {
      const q = p - 0.5;
      const r = q * q;
      return (poly(a, r) * q) / (poly(b, r) * r + 1);
    }
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -poly(c, q) / (poly(d, q) * q + 1);
  }

  /** 收盘价序列转对数收益序列（波动率/VaR 用对数收益，尾部更稳）。 */
  public static logReturns(closes: number[]): number[] {
    const returns: number[] = [];
    for (let i = 1; i < closes.length; i += 1) {
      const prev = closes[i - 1] ?? 0;
      const curr = closes[i] ?? 0;
      if (prev > 0 && curr > 0) returns.push(Math.log(curr / prev));
    }
    return returns;
  }
}

/**
 * GARCH(1,1) 波动率预测：σ²ₜ = ω + α·r²ₜ₋₁ + β·σ²ₜ₋₁。
 * 参数用加密市场经验值 α=0.08、β=0.90（方案建议起步值），
 * ω 由样本方差锚定长期方差：ω = (1-α-β)·样本方差，保证预测不漂移。
 * 递推本身即平滑（β=0.90 使预测对单根冲击不敏感），不再额外 EMA。
 */
export class GarchVolatility {
  public static readonly ALPHA = 0.08;
  public static readonly BETA = 0.9;

  /** 每年根数：按周期毫秒数换算（1d=365、4h=2190、1h=8760，与方案一致）。 */
  public static barsPerYear(interval: string): number {
    return (365 * 86_400_000) / ChartInterval.milliseconds(interval);
  }

  /**
   * 预测下一根年化波动率（小数，如 0.8=80%）。
   * closes 只用最近 lookbackBars 根；样本 <30 根返回 null（不约束仓位）。
   */
  public static forecastAnnualizedVol(closes: number[], interval: string, lookbackBars: number): number | null {
    const window = closes.slice(-Math.max(lookbackBars, 2));
    const returns = Stats.logReturns(window);
    if (returns.length < 30) return null;
    const avg = Stats.mean(returns);
    const sampleVariance = returns.reduce((sum, r) => sum + (r - avg) ** 2, 0) / (returns.length - 1);
    if (!(sampleVariance > 0)) return null;
    const omega = (1 - GarchVolatility.ALPHA - GarchVolatility.BETA) * sampleVariance;
    // 初始条件方差取样本方差，逐根递推到最后一根，得到下一根预测。
    let variance = sampleVariance;
    for (const r of returns) {
      variance = omega + GarchVolatility.ALPHA * (r - avg) ** 2 + GarchVolatility.BETA * variance;
    }
    return Math.sqrt(variance * GarchVolatility.barsPerYear(interval));
  }

  /** 波动率缩放因子：只降不升，下限 GARCH_MIN_SCALE。 */
  public static scaleFactor(forecastVol: number, targetVolPct: number): number {
    if (!(forecastVol > 0) || !(targetVolPct > 0)) return 1;
    return Math.min(1, Math.max(GARCH_MIN_SCALE, (targetVolPct / 100) / forecastVol));
  }
}

/**
 * Kelly 仓位上限：按已平仓交易的胜率与盈亏分布算最优保证金比例。
 * 广义 Kelly（盈利 w、亏损 l 均为保证金收益率）：f* = p/l - (1-p)/w，
 * 其中 p=胜率、w=平均盈利（保证金收益）、l=平均亏损绝对值。
 * 实盘只用半 Kelly（f* 的一半）作上限，全 Kelly 回撤太深、估计误差太敏感。
 */
export class KellySizer {
  /**
   * @param tradeReturns 已平仓交易净盈亏/保证金（小数，如 0.24 表示赚保证金的 24%），
   * 按时间升序；只取最近 KELLY_MAX_SAMPLES 笔。
   */
  public static estimate(tradeReturns: number[]): KellyEstimate {
    const sample = tradeReturns.slice(-KELLY_MAX_SAMPLES).filter((r) => Number.isFinite(r));
    const samples = sample.length;
    const wins = sample.filter((r) => r > 0);
    const losses = sample.filter((r) => r < 0);
    const winRatePct = samples > 0 ? (wins.length / samples) * 100 : 0;
    if (samples < KELLY_MIN_SAMPLES) {
      return {
        samples, winRatePct, payoffRatio: null, fullKellyFraction: null, halfKellyCapFraction: null,
        note: `Kelly 样本不足（${samples}/${KELLY_MIN_SAMPLES} 笔），不约束仓位`,
      };
    }
    const avgWin = wins.length > 0 ? Stats.mean(wins) : 0;
    const avgLoss = losses.length > 0 ? Math.abs(Stats.mean(losses)) : 0;
    if (avgWin <= 0) {
      return {
        samples, winRatePct, payoffRatio: 0, fullKellyFraction: 0, halfKellyCapFraction: 0,
        note: `Kelly 上限为 0：近 ${samples} 笔无盈利交易（胜率 ${winRatePct.toFixed(1)}%），数学上不该下注`,
      };
    }
    if (avgLoss <= 0) {
      // 无亏损样本：赔率无穷大，Kelly 不给上限（但样本全胜本身不可持续，明示）。
      return {
        samples, winRatePct, payoffRatio: null, fullKellyFraction: null, halfKellyCapFraction: null,
        note: `Kelly 近 ${samples} 笔无亏损样本，不约束仓位（全胜样本不可持续，谨慎看待）`,
      };
    }
    const p = wins.length / samples;
    const payoffRatio = avgWin / avgLoss;
    const fullKelly = p / avgLoss - (1 - p) / avgWin;
    const halfCap = Math.max(0, fullKelly / 2);
    return {
      samples, winRatePct, payoffRatio, fullKellyFraction: fullKelly, halfKellyCapFraction: halfCap,
      note: fullKelly <= 0
        ? `Kelly 上限为 0：胜率 ${winRatePct.toFixed(1)}%、赔率 ${payoffRatio.toFixed(2)}，f*=${(fullKelly * 100).toFixed(1)}% ≤ 0，数学上不该下注`
        : `Kelly 半 Kelly 上限 ${(halfCap * 100).toFixed(1)}%（胜率 ${winRatePct.toFixed(1)}%、赔率 ${payoffRatio.toFixed(2)}、样本 ${samples} 笔）`,
    };
  }
}

/** VaR/CVaR 历史模拟法：用真实收益分布的尾部分位，不假设正态。 */
export class HistoricalVar {
  /** 置信水平固定 99%（方案口径）；样本 <50 根返回 null（不拦截）。 */
  public static estimate(closes: number[], lookbackBars: number): VarEstimate | null {
    const window = closes.slice(-Math.max(lookbackBars, 2));
    const returns = Stats.logReturns(window);
    if (returns.length < 50) return null;
    // 损失序列（正数=亏）：VaR 取 99% 分位，CVaR 取超过 VaR 的尾部均值。
    const losses = returns.map((r) => -r);
    const varRate = Stats.quantile(losses, 0.99);
    const tail = losses.filter((loss) => loss >= varRate);
    const cvarRate = tail.length > 0 ? Stats.mean(tail) : varRate;
    return {
      samples: returns.length,
      var99Pct: Math.max(0, varRate) * 100,
      cvar99Pct: Math.max(0, cvarRate) * 100,
    };
  }
}

/**
 * 开仓定仓：实例仓位依次经 GARCH 缩放、Kelly 上限、VaR 预检。
 * 实盘与回测共用：实盘传当前 K 线收盘价与策略历史成交收益，
 * 回测传信号根为止的收盘价与回测内已完成交易收益（滚动，防未来数据）。
 */
export class EntrySizer {
  public static plan(input: {
    settings: MathRiskSettings;
    /** 实例仓位比例（保证金/可用资金）。 */
    instanceFraction: number;
    leverage: number;
    interval: string;
    /** 截至信号根（含）的收盘价序列，升序。 */
    closes: number[];
    /** 已平仓交易保证金收益率（升序），Kelly 样本。 */
    tradeReturns: number[];
  }): EntrySizingPlan {
    const { settings } = input;
    const notes: string[] = [];
    let fraction = input.instanceFraction;
    let garchScale = 1;
    let garchForecastVolPct: number | null = null;
    let kellyCapFraction: number | null = null;
    let kellySamples = 0;
    let estimatedVarPctOfEquity: number | null = null;
    let cvarPct: number | null = null;

    // 1) GARCH 波动率缩放（只降不升）。
    if (settings.garchEnabled) {
      const forecast = GarchVolatility.forecastAnnualizedVol(input.closes, input.interval, settings.garchLookbackBars);
      if (forecast === null) {
        notes.push("GARCH 样本不足（<30 根收益），本次不降仓");
      } else {
        garchForecastVolPct = forecast * 100;
        garchScale = GarchVolatility.scaleFactor(forecast, settings.garchTargetVolPct);
        if (garchScale < 1) {
          notes.push(
            `GARCH 降仓：预测年化波动 ${garchForecastVolPct.toFixed(0)}% 高于目标 ${settings.garchTargetVolPct}%，`
            + `仓位 ${(fraction * 100).toFixed(1)}% → ${(fraction * garchScale * 100).toFixed(1)}%（缩放 ${garchScale.toFixed(2)}）`,
          );
          fraction *= garchScale;
        }
      }
    }

    // 2) Kelly 半 Kelly 上限（与当前仓位取小）。
    if (settings.kellyEnabled) {
      const kelly = KellySizer.estimate(input.tradeReturns);
      kellySamples = kelly.samples;
      kellyCapFraction = kelly.halfKellyCapFraction;
      if (kellyCapFraction === null) {
        notes.push(kelly.note);
      } else if (kellyCapFraction <= 0) {
        return {
          allowed: false, blockReason: `${kelly.note}，已拦截开仓（设置页可关闭 Kelly 上限）`,
          marginFraction: 0, garchScale, garchForecastVolPct, kellyCapFraction, kellySamples,
          estimatedVarPctOfEquity, cvarPct, notes,
        };
      } else if (fraction > kellyCapFraction) {
        notes.push(`${kelly.note}，仓位 ${(fraction * 100).toFixed(1)}% → ${(kellyCapFraction * 100).toFixed(1)}%`);
        fraction = kellyCapFraction;
      }
    }

    // 3) VaR 事前预检：预估单笔 VaR（占权益）超限额拦截，不缩量。
    if (settings.varEnabled) {
      const estimate = HistoricalVar.estimate(input.closes, settings.varLookbackBars);
      if (estimate === null) {
        notes.push("VaR 样本不足（<50 根收益），本次不拦截");
      } else {
        cvarPct = estimate.cvar99Pct;
        // 名义价值/权益 = 保证金比例 × 杠杆；单根 VaR 按名义价值放大到权益口径。
        estimatedVarPctOfEquity = fraction * input.leverage * estimate.var99Pct;
        if (estimatedVarPctOfEquity > settings.varLimitPct) {
          return {
            allowed: false,
            blockReason: `VaR 预检拦截：预估单笔 99% VaR ${estimatedVarPctOfEquity.toFixed(1)}% 权益`
              + `（标的单根 VaR ${estimate.var99Pct.toFixed(1)}%、CVaR ${estimate.cvar99Pct.toFixed(1)}%，`
              + `名义/权益 ${(fraction * input.leverage).toFixed(2)}x）超过限额 ${settings.varLimitPct}%`,
            marginFraction: fraction, garchScale, garchForecastVolPct, kellyCapFraction, kellySamples,
            estimatedVarPctOfEquity, cvarPct, notes,
          };
        }
      }
    }

    return {
      allowed: true, blockReason: null, marginFraction: fraction,
      garchScale, garchForecastVolPct, kellyCapFraction, kellySamples,
      estimatedVarPctOfEquity, cvarPct, notes,
    };
  }
}

/**
 * 回测评价指标计算：权益曲线按根采样，基准为同期买入持有。
 * 夏普/信息比率按根收益年化（无风险利率 0）；DSR 按 Bailey–López de Prado
 * 公式用尝试次数、偏度、峰度修正，给出「真实夏普 > 0」的可信概率。
 */
export class BacktestMetrics {
  public static calculate(input: {
    initialCapital: number;
    /** 每根收盘权益（与 candles 等长）。 */
    equity: number[];
    /** 每根收盘价（买入持有基准）。 */
    closes: number[];
    interval: string;
    /** 最大回撤（%，负数或 0），与回测汇总同一口径传入。 */
    maxDrawdownPct: number;
    /** 调参尝试次数（≥1）：试得越多 DSR 打折越狠。 */
    trialCount: number;
  }): BacktestRiskMetrics {
    const barsPerYear = GarchVolatility.barsPerYear(input.interval);
    const equityReturns: number[] = [];
    for (let i = 1; i < input.equity.length; i += 1) {
      const prev = input.equity[i - 1] ?? 0;
      const curr = input.equity[i] ?? 0;
      if (prev > 0) equityReturns.push(curr / prev - 1);
    }
    const benchmarkReturns: number[] = [];
    for (let i = 1; i < input.closes.length; i += 1) {
      const prev = input.closes[i - 1] ?? 0;
      const curr = input.closes[i] ?? 0;
      if (prev > 0 && curr > 0) benchmarkReturns.push(curr / prev - 1);
    }
    const activeReturns = equityReturns.map((r, i) => r - (benchmarkReturns[i] ?? 0));

    const sharpePerBar = BacktestMetrics.sharpePerBar(equityReturns);
    const sharpeRatio = sharpePerBar * Math.sqrt(barsPerYear);
    const activeStd = Stats.stdev(activeReturns);
    const informationRatio = activeStd > 0
      ? (Stats.mean(activeReturns) / activeStd) * Math.sqrt(barsPerYear)
      : 0;

    const finalEquity = input.equity.at(-1) ?? input.initialCapital;
    const years = Math.max(input.equity.length, 1) / barsPerYear;
    const annualizedReturnPct = finalEquity > 0 && input.initialCapital > 0
      ? ((finalEquity / input.initialCapital) ** (1 / years) - 1) * 100
      : -100;
    const calmarRatio = input.maxDrawdownPct < 0
      ? (annualizedReturnPct / 100) / (Math.abs(input.maxDrawdownPct) / 100)
      : 0;

    // 最长水下期：权益低于历史峰值的最长连续根数（回撤深且久都是成本）。
    let peak = -Infinity;
    let underwater = 0;
    let maxUnderwaterBars = 0;
    for (const value of input.equity) {
      if (value >= peak) {
        peak = value;
        underwater = 0;
      } else {
        underwater += 1;
        maxUnderwaterBars = Math.max(maxUnderwaterBars, underwater);
      }
    }

    const firstClose = input.closes[0] ?? 0;
    const lastClose = input.closes.at(-1) ?? 0;
    const benchmarkReturnPct = firstClose > 0 ? (lastClose / firstClose - 1) * 100 : 0;

    const trialCount = Math.max(1, Math.floor(input.trialCount) || 1);
    const deflatedSharpePct = BacktestMetrics.deflatedSharpe(equityReturns, sharpePerBar, trialCount) * 100;
    const deflatedSharpeVerdict = deflatedSharpePct > 95 ? "可信" : deflatedSharpePct >= 50 ? "存疑" : "疑似过拟合";

    return {
      sharpeRatio,
      informationRatio,
      calmarRatio,
      annualizedReturnPct,
      maxUnderwaterBars,
      maxUnderwaterDays: (maxUnderwaterBars * ChartInterval.milliseconds(input.interval)) / 86_400_000,
      benchmarkReturnPct,
      trialCount,
      deflatedSharpePct,
      deflatedSharpeVerdict,
    };
  }

  /** 单根夏普（未年化）：DSR 公式用单根口径。 */
  private static sharpePerBar(returns: number[]): number {
    const std = Stats.stdev(returns);
    return std > 0 ? Stats.mean(returns) / std : 0;
  }

  /**
   * Deflated Sharpe Ratio（概率 0~1）：
   * 先算尝试 N 次后「运气最好那次」的期望夏普门槛 SR0，
   * 再用收益偏度/峰度修正夏普估计方差，得到真实夏普超过门槛的概率。
   * N=1 时门槛为 0，退化为普通夏普显著性（Probabilistic Sharpe）。
   */
  private static deflatedSharpe(returns: number[], sharpePerBar: number, trialCount: number): number {
    const t = returns.length;
    if (t < 3) return 0.5;
    const avg = Stats.mean(returns);
    const std = Stats.stdev(returns);
    if (!(std > 0)) return 0.5;
    let m3 = 0;
    let m4 = 0;
    for (const r of returns) {
      const z = (r - avg) / std;
      m3 += z ** 3;
      m4 += z ** 4;
    }
    const skew = m3 / t;
    const kurtosis = m4 / t; // 非超额峰度（正态=3），DSR 公式口径。
    // 夏普估计方差（单根口径），偏度/峰度修正项。
    const varianceTerm = Math.max(1e-12, 1 - skew * sharpePerBar + ((kurtosis - 1) / 4) * sharpePerBar ** 2);
    let threshold = 0;
    if (trialCount > 1) {
      // 多次尝试下最大夏普的期望（Euler–Mascheroni 近似），方差取 1/(T-1) 量级。
      const eulerGamma = 0.5772156649;
      const srStd = Math.sqrt(varianceTerm / (t - 1));
      threshold = srStd * (
        (1 - eulerGamma) * Stats.normalQuantile(1 - 1 / trialCount)
        + eulerGamma * Stats.normalQuantile(1 - 1 / (trialCount * Math.E))
      );
    }
    const z = ((sharpePerBar - threshold) * Math.sqrt(t - 1)) / Math.sqrt(varianceTerm);
    return Stats.normalCdf(z);
  }
}
