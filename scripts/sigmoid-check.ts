/**
 * Sigmoid 动态天平离线验证脚本：读 CSV 历史 K 线，葛氏固定 50% 仓位基线
 * 与天平开启（β/γ/粉尘阈值可传）同口径对比收益/回撤/Calmar/调仓/手续费。
 * 只评估不下单、不写实例、不改设置（开关默认关是否开启由人看结果决定）。
 * 用法：npx tsx scripts/sigmoid-check.ts <csv路径> [周期=1d] [β=2] [γ=1] [粉尘阈值=5]
 */
import fs from "node:fs";
import { CsvCandleParser, HistoryBacktestEngine, type HistoryBacktestResult } from "../src/backtest/history-backtest.js";
import type { StrategyInstance } from "../src/strategies/strategy-instance.js";

const file = process.argv[2];
if (!file) throw new Error("用法：npx tsx scripts/sigmoid-check.ts <csv路径> [周期] [β] [γ] [粉尘阈值]");
const interval = process.argv[3] ?? "1d";
const beta = Number(process.argv[4] ?? 2);
const gamma = Number(process.argv[5] ?? 1);
const minRebalancePct = Number(process.argv[6] ?? 5);

const { candles } = CsvCandleParser.parse(fs.readFileSync(file, "utf8"));
/** 葛氏基线实例：仓位 50%、杠杆 3、止损/移动 8%，与默认实例同口径。 */
const instance: StrategyInstance = {
  id: "sigmoid-check", name: "葛氏天平验证", type: "gushi-ma",
  symbol: "ETH-USDT-SWAP", interval, enabled: false,
  positionFraction: 0.5, leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08, takeProfitPct: 0,
  ouLookbackBars: 60, ouEntryZ: 2, ouExitZ: 0, ouMaxHalfLifeBars: 30,
  macdKdjVolumeMultiplier: 1.2, macdKdjKdjOversold: 35, macdKdjJOversold: 20,
  macdKdjRequireDifPositive: true, macdKdjRequireKdjOversold: true,
  kalmanSmoothing: false, direction: "long",
  gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120, gushiVolumeMultiplier: 1.1,
  gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
  builtin: false, createdAt: 0, updatedAt: 0,
};

/** 汇总一行对比指标：收益/回撤/Calmar/交易数/总手续费/调仓统计。 */
function summarize(label: string, result: HistoryBacktestResult): Record<string, unknown> {
  const tradeFees = result.trades.reduce((sum, trade) => sum + trade.fees, 0);
  return {
    label,
    returnPct: Math.round(result.summary.returnPct * 100) / 100,
    maxDrawdownPct: Math.round(result.summary.maxDrawdownPct * 100) / 100,
    calmar: Math.round(result.summary.metrics.calmarRatio * 1000) / 1000,
    sharpe: Math.round(result.summary.metrics.sharpeRatio * 1000) / 1000,
    trades: result.summary.totalTrades,
    winRatePct: Math.round(result.summary.winRatePct * 10) / 10,
    tradeFeesUsdt: Math.round(tradeFees * 100) / 100,
    rebalances: result.summary.sigmoidBalance.rebalances,
    rebalanceFeesUsdt: Math.round(result.summary.sigmoidBalance.rebalanceFees * 100) / 100,
    rebalanceRealizedPnlUsdt: Math.round(result.summary.sigmoidBalance.rebalanceRealizedPnl * 100) / 100,
    finalEquity: Math.round(result.summary.finalEquity * 100) / 100,
  };
}

const startedAt = Date.now();
const baseline = HistoryBacktestEngine.run(instance, candles, "csv", { interval, lightweight: true });
const sigmoid = HistoryBacktestEngine.run(instance, candles, "csv", {
  interval, lightweight: true,
  sigmoidBalance: { enabled: true, beta, gamma, minRebalancePct },
});
// 零手续费对照：隔离手续费影响（天平调仓的成本代价单独看）。
const sigmoidNoFee = HistoryBacktestEngine.run(instance, candles, "csv", {
  interval, lightweight: true, feeRate: 0, slippageRate: 0,
  sigmoidBalance: { enabled: true, beta, gamma, minRebalancePct },
});
const baselineNoFee = HistoryBacktestEngine.run(instance, candles, "csv", {
  interval, lightweight: true, feeRate: 0, slippageRate: 0,
});

console.log(JSON.stringify({
  file, interval, beta, gamma, minRebalancePct,
  candles: candles.length,
  range: [new Date(candles[0]!.timestamp).toISOString(), new Date(candles[candles.length - 1]!.timestamp).toISOString()],
  elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
  baselineFixed50: summarize("固定50%基线", baseline),
  sigmoid: summarize("Sigmoid天平", sigmoid),
  baselineNoFeeNoSlippage: summarize("基线·零费零滑点", baselineNoFee),
  sigmoidNoFeeNoSlippage: summarize("天平·零费零滑点", sigmoidNoFee),
}, null, 2));
