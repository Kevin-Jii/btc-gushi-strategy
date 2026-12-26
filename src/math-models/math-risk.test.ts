/**
 * 数学风控单元测试：评价指标抽查、GARCH 只降不升、Kelly 样本门槛、
 * VaR 预检拦截、DSR 随尝试次数打折。独立运行：
 *   npx tsx src/math-models/math-risk.test.ts
 * 已并入 npm test。断言验口径与不变量，指标抽查用可手算的合成序列。
 */
import assert from "node:assert/strict";
import {
  BacktestMetrics, EntrySizer, GarchVolatility, HistoricalVar, KellySizer, Stats, VarLimitAdvisor,
  type MathRiskSettings,
} from "./index.js";

const baseSettings: MathRiskSettings = {
  garchEnabled: false, garchTargetVolPct: 60, garchLookbackBars: 250,
  kellyEnabled: false, varEnabled: false, varLimitPct: 10, varLookbackBars: 250,
};

/** 确定性伪随机收益序列（种子固定，测试可复现）。 */
function seededReturns(count: number, vol: number, drift = 0): number[] {
  let seed = 42;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 - 0.5;
  };
  return Array.from({ length: count }, () => drift + next() * 2 * vol);
}

function closesFromReturns(start: number, returns: number[]): number[] {
  const closes = [start];
  for (const r of returns) closes.push((closes.at(-1) ?? start) * Math.exp(r));
  return closes;
}

// 夏普抽查：收益恒定为正时标准差为 0，夏普按口径为 0（不除零爆炸）。
{
  const equity = Array.from({ length: 366 }, (_, i) => 10000 * 1.001 ** i);
  const closes = Array.from({ length: 366 }, (_, i) => 100 * 1.001 ** i);
  const metrics = BacktestMetrics.calculate({
    initialCapital: 10000, equity, closes, interval: "1d", maxDrawdownPct: 0, trialCount: 1,
  });
  assert.ok(Math.abs(metrics.annualizedReturnPct - ((1.001 ** 365 - 1) * 100)) < 1, "年化收益抽查");
  assert.equal(metrics.maxUnderwaterBars, 0, "单调上涨无水下期");
  assert.ok(metrics.benchmarkReturnPct > 40, "买入持有基准为正");
}

// 水下期与 Calmar：先涨后跌再恢复，水下根数可手算。
{
  const equity = [100, 110, 120, 90, 95, 100, 121, 130];
  const closes = equity.map((v) => v);
  const metrics = BacktestMetrics.calculate({
    initialCapital: 100, equity, closes, interval: "1d", maxDrawdownPct: -25, trialCount: 1,
  });
  assert.equal(metrics.maxUnderwaterBars, 3, "120 峰值后 90/95/100 共 3 根水下");
  assert.ok(metrics.calmarRatio > 0, "年化为正且有回撤时 Calmar 为正");
}

// DSR：同一收益序列，尝试次数越多可信概率越低（防过拟合打折）。
{
  const returns = seededReturns(500, 0.02, 0.0008);
  const equity = closesFromReturns(10000, returns);
  const closes = closesFromReturns(100, seededReturns(500, 0.02));
  const once = BacktestMetrics.calculate({
    initialCapital: 10000, equity, closes, interval: "1d", maxDrawdownPct: -30, trialCount: 1,
  });
  const many = BacktestMetrics.calculate({
    initialCapital: 10000, equity, closes, interval: "1d", maxDrawdownPct: -30, trialCount: 500,
  });
  assert.ok(many.deflatedSharpePct < once.deflatedSharpePct, "DSR 随尝试次数打折");
  assert.ok(once.deflatedSharpePct >= 0 && once.deflatedSharpePct <= 100, "DSR 为概率百分数");
}

// GARCH：高波动序列预测波动高于低波动；缩放只降不升且有下限。
{
  const calm = closesFromReturns(100, seededReturns(300, 0.005));
  const wild = closesFromReturns(100, seededReturns(300, 0.06));
  const calmVol = GarchVolatility.forecastAnnualizedVol(calm, "1d", 250) ?? 0;
  const wildVol = GarchVolatility.forecastAnnualizedVol(wild, "1d", 250) ?? 0;
  assert.ok(wildVol > calmVol * 3, "高波动序列预测波动显著更高");
  assert.equal(GarchVolatility.scaleFactor(0.3, 60), 1, "预测低于目标不放大仓位");
  assert.ok(GarchVolatility.scaleFactor(2.4, 60) >= 0.1, "缩放有 0.1 下限");
  assert.equal(GarchVolatility.forecastAnnualizedVol([100, 101, 102], "1d", 250), null, "样本不足不预测");
}

// Kelly：样本不足不约束；胜率赔率差时上限为 0；好样本给出正上限且为半 Kelly。
{
  const few = KellySizer.estimate([0.5, -0.2, 0.3]);
  assert.equal(few.halfKellyCapFraction, null, "样本<30 不约束");
  // 葛氏 1h 量级：胜率约 29%、赔率约 1.08（保证金收益口径）=> f* 为负。
  const bad = KellySizer.estimate([
    ...Array.from({ length: 29 }, () => 0.2592),
    ...Array.from({ length: 71 }, () => -0.24),
  ]);
  assert.equal(bad.halfKellyCapFraction, 0, "负期望组合 Kelly 上限为 0");
  const good = KellySizer.estimate([
    ...Array.from({ length: 50 }, () => 0.6),
    ...Array.from({ length: 50 }, () => -0.24),
  ]);
  assert.ok((good.halfKellyCapFraction ?? 0) > 0, "正期望组合给出正上限");
  assert.ok(
    Math.abs((good.halfKellyCapFraction ?? 0) * 2 - (good.fullKellyFraction ?? 0)) < 1e-9,
    "上限为半 Kelly",
  );
}

// VaR 历史模拟：含极端跌幅的序列 VaR/CVaR 为正且 CVaR ≥ VaR。
{
  const returns = seededReturns(300, 0.02);
  returns[10] = -0.25;
  returns[20] = -0.2;
  const closes = closesFromReturns(100, returns);
  const estimate = HistoricalVar.estimate(closes, 250);
  assert.ok(estimate !== null && estimate.var99Pct > 0, "VaR 为正");
  assert.ok((estimate?.cvar99Pct ?? 0) >= (estimate?.var99Pct ?? 0), "CVaR 不小于 VaR");
  assert.equal(HistoricalVar.estimate([100, 99, 98], 250), null, "样本不足不估 VaR");
}

// EntrySizer：全关时仓位不变；VaR 限额极低时拦截；Kelly 上限为 0 时下限探仓自愈。
{
  const closes = closesFromReturns(100, seededReturns(300, 0.04));
  const off = EntrySizer.plan({
    settings: baseSettings, instanceFraction: 0.5, leverage: 3, interval: "1d", closes, tradeReturns: [],
  });
  assert.equal(off.allowed, true);
  assert.equal(off.marginFraction, 0.5, "全关仓位与实例一致");

  const varBlocked = EntrySizer.plan({
    settings: { ...baseSettings, varEnabled: true, varLimitPct: 0.5 },
    instanceFraction: 0.5, leverage: 3, interval: "1d", closes, tradeReturns: [],
  });
  assert.equal(varBlocked.allowed, false, "VaR 超限拦截");
  assert.ok(varBlocked.blockReason?.includes("VaR"), "拦截原因明示 VaR");

  const kellyFloor = EntrySizer.plan({
    settings: { ...baseSettings, kellyEnabled: true },
    instanceFraction: 0.5, leverage: 3, interval: "1d", closes,
    tradeReturns: [...Array.from({ length: 29 }, () => 0.2592), ...Array.from({ length: 71 }, () => -0.24)],
  });
  assert.equal(kellyFloor.allowed, true, "Kelly 上限为 0 不再锁死拦截");
  assert.equal(kellyFloor.marginFraction, 0.05, "Kelly 上限为 0 按 5% 下限探仓");
  assert.ok(kellyFloor.notes.some((note) => note.includes("自愈下限探仓")), "探仓有日志说明");
  // 样本恢复自动解除：探仓新成交以盈利进入滚动样本后，上限转正、下限解除。
  const recoveredReturns = [
    ...Array.from({ length: 29 }, () => 0.2592),
    ...Array.from({ length: 41 }, () => -0.24),
    ...Array.from({ length: 30 }, () => 0.6),
  ];
  const recovered = EntrySizer.plan({
    settings: { ...baseSettings, kellyEnabled: true },
    instanceFraction: 0.5, leverage: 3, interval: "1d", closes,
    tradeReturns: recoveredReturns,
  });
  assert.equal(recovered.allowed, true);
  assert.ok(recovered.marginFraction > 0.05, "样本恢复后上限转正、下限自动解除");
  assert.ok(!recovered.notes.some((note) => note.includes("自愈下限探仓")), "恢复后不再探仓");

  const garchScaled = EntrySizer.plan({
    settings: { ...baseSettings, garchEnabled: true, garchTargetVolPct: 30 },
    instanceFraction: 0.5, leverage: 3, interval: "1d", closes, tradeReturns: [],
  });
  assert.ok(garchScaled.marginFraction < 0.5, "高波动 GARCH 降仓");
  assert.ok(garchScaled.notes.some((note) => note.includes("GARCH 降仓")), "降仓有说明");
}

// 正态分位抽查：Φ^-1(0.975) ≈ 1.96。
assert.ok(Math.abs(Stats.normalQuantile(0.975) - 1.96) < 0.01, "正态分位抽查");
assert.ok(Math.abs(Stats.normalCdf(1.96) - 0.975) < 0.001, "正态 CDF 抽查");

// VaR 限额周期分档：长周期建议值显著大于短周期，名义倍数等比缩放，钳制在校验范围。
{
  assert.equal(VarLimitAdvisor.suggestedLimitPct("1h"), 6);
  assert.equal(VarLimitAdvisor.suggestedLimitPct("4h"), 12);
  assert.equal(VarLimitAdvisor.suggestedLimitPct("1d"), 26);
  assert.ok(VarLimitAdvisor.suggestedLimitPct("15m") < VarLimitAdvisor.suggestedLimitPct("1h"));
  assert.equal(VarLimitAdvisor.suggestedLimitPct("1h", 3), 12, "名义倍数翻倍建议值翻倍");
  assert.equal(VarLimitAdvisor.suggestedLimitPct("1w"), 50, "周线钳制在上限");
  assert.ok(VarLimitAdvisor.hint("1d").includes("26%"), "提示含建议值");
}

console.log("math-risk tests passed");
