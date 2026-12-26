/**
 * AI 数学上下文组装器单元测试：读数透传、缺失标注、脏数字清洗与提示词口径。
 * 运行：npm test（已并入）或 npx tsx src/ai/math-context.test.ts。
 */
import assert from "node:assert/strict";
import { AiMathContextBuilder } from "./math-context.js";

// 完整读数：数字原样透传，missingData 为空。
const full = AiMathContextBuilder.build({
  symbol: "ETH-USDT-SWAP",
  interval: "4h",
  latestPrice: 3000,
  position: null,
  settings: {
    masterTradingEnabled: true,
    autoTradingEnabled: false,
    directionMode: "both",
    garchEnabled: true,
    garchTargetVolPct: 60,
    garchLookbackBars: 250,
    kellyEnabled: false,
    varEnabled: true,
    varLimitPct: 12,
    varLookbackBars: 250,
    aiMathAutoAnalysisEnabled: false,
    aiMathAutoAnalysisIntervalMinutes: 60,
  },
  mathRisk: {
    interval: "4h",
    garchForecastVolPct: 90,
    garchScale: 0.67,
    var99Pct: 4.2,
    cvar99Pct: 6.1,
    evt: { samples: 300, exceedances: 15, thresholdPct: 2, shapeXi: 0.2, var99Pct: 4.5, var999Pct: 9, cvar999Pct: 12, maxObservedLossPct: 8 },
    kalman: { bars: 300, filteredClose: 2950, latestClose: 3000, deviationPct: 1.69, slopePctPerBar: 0.05 },
    ou: {
      instanceName: "OU 默认", lookbackBars: 60, entryZ: 2, exitZ: 0, maxHalfLifeBars: 30,
      zScore: -2.3, prevZScore: -1.8, halfLifeBars: 12, meanReverting: true, buy: true, sell: false, reason: "z 穿越入场线",
    },
    markov: {
      sufficient: true, bars: 300, returns: 299, sigmaPct: 1.2, thresholdsPct: [-1.2, -0.3, 0.3, 1.2],
      stateLabels: ["大跌", "小跌", "横盘", "小涨", "大涨"], stateMeanReturnPct: [-2, -0.6, 0, 0.6, 2],
      transitionMatrix: [[0.2, 0.2, 0.2, 0.2, 0.2]], stationary: [0.2, 0.2, 0.2, 0.2, 0.2],
      currentStateLabel: "小涨", currentReturnPct: 0.5, nextProbabilities: [0.1, 0.2, 0.3, 0.25, 0.15],
      horizons: [{ steps: 1, upProbability: 0.4, downProbability: 0.3, flatProbability: 0.3, expectedReturnPct: 0.1 }],
      positionAnalysis: null, positionSummary: null, note: "样本充足",
    },
    emaFractal: {
      ema20: 3100, ema50: 3000, ema100: 2900, alignment: "long",
      latestUpFractalPrice: 3150, latestDownFractalPrice: 2800,
      longEntry: false, shortSignal: false, reason: "等待突破上分型",
      note: "引擎只做多，做空信号仅展示；止盈+15%/止损-10%锁定",
    },
    kelly: [{ strategyId: "gushi-ma", samples: 40, winRatePct: 40, payoffRatio: 1.8, halfKellyCapPct: 18.5, note: "样本充足" }],
  },
  executions: [{ strategyId: "gushi-ma", completedTrades: 40, winRatePct: 40 }],
  lastBacktest: { metrics: { sharpeRatio: 0.8, calmarRatio: 0.3, deflatedSharpePct: 97 } },
});
const models = full.models as Record<string, Record<string, unknown>>;
assert.ok(models.garch && models.varCvar && models.markov);
assert.equal(models.garch.forecastAnnualizedVolPct, 90);
assert.equal(models.garch.scaleFactor, 0.67);
assert.equal(models.varCvar.var99Pct, 4.2);
assert.deepEqual(full.missingData, []);
assert.equal((full.switches as Record<string, unknown>).garchEnabled, true);

// 缺失读数：null 保留并逐项标注，不编造。
const empty = AiMathContextBuilder.build({
  symbol: "BTC-USDT-SWAP",
  interval: "1d",
  latestPrice: Number.NaN,
  position: null,
  settings: null,
  mathRisk: null,
});
assert.equal((empty.market as Record<string, unknown>).latestPrice, null);
assert.ok((empty.missingData as string[]).length >= 6);
assert.equal((empty.models as Record<string, unknown>).evt, null);
assert.equal(empty.lastBacktest, null);

// 脏数字清洗：NaN/Infinity 变 null，正常数字保留。
const dirty = AiMathContextBuilder.build({
  symbol: "BTC-USDT-SWAP",
  interval: "1h",
  latestPrice: 100000,
  position: { quantity: Number.POSITIVE_INFINITY, entryPrice: 90000 },
  settings: {},
  mathRisk: { garchForecastVolPct: Number.NaN, garchScale: Number.POSITIVE_INFINITY, kelly: [] },
});
assert.equal((dirty.position as Record<string, unknown>).quantity, null);
assert.equal((dirty.position as Record<string, unknown>).entryPrice, 90000);
assert.equal(((dirty.models as Record<string, Record<string, unknown>>).garch)?.scaleFactor, 1);

// 提示词口径：防编造与只分析不下单必须在片段里。
const text = AiMathContextBuilder.promptText(full);
assert.ok(text.includes("禁止编造"));
assert.ok(text.includes("不能下单"));
assert.ok(text.includes("ETH-USDT-SWAP"));

console.log("math-context tests passed");
