/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
import { GarchVolatility } from "./garch.js";
import { KellySizer } from "./kelly.js";
import { HistoricalVar } from "./var.js";
import { KELLY_FLOOR_FRACTION, type EntrySizingPlan, type MathRiskSettings } from "./types.js";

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
        // 自愈下限（防锁死）：原始上限为 0 不再拦截一切开仓，否则无新交易、
        // 滚动样本永不更新。按 min(当前仓位, 5%) 小仓探仓，新成交进入最近
        // 100 笔样本；胜率/赔率恢复后上限自动转正、本下限自动解除。
        // 探仓仍要过后面的 VaR 预检，说明写进 notes 由调用方记日志。
        fraction = Math.min(fraction, KELLY_FLOOR_FRACTION);
        kellyCapFraction = fraction;
        notes.push(
          `${kelly.note}；本次按自愈下限探仓，保证金比例 ${(fraction * 100).toFixed(1)}%`
          + `（下限 ${(KELLY_FLOOR_FRACTION * 100).toFixed(0)}%，样本恢复后自动解除，设置页可关闭 Kelly 上限）`,
        );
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
