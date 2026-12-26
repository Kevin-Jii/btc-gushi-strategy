/**
 * 进化实验室离线验证脚本：读 CSV 历史 K 线，对葛氏默认参数跑一轮 GA 进化，
 * 输出最优参数与基线对比、样本外复核与 DSR。只评估不下单、不写实例。
 * 用法：npx tsx scripts/evolution-check.ts <csv路径> [周期=1d] [种群=32] [代数=10] [种子=42]
 */
import fs from "node:fs";
import { CsvCandleParser } from "../src/backtest/history-backtest.js";
import { EvolutionEngine } from "../src/evolution/evolution-engine.js";
import { GeneSpace } from "../src/evolution/gene-space.js";
import type { StrategyInstance } from "../src/strategies/strategy-instance.js";

const file = process.argv[2];
if (!file) throw new Error("用法：npx tsx scripts/evolution-check.ts <csv路径> [周期] [种群] [代数] [种子]");
const interval = process.argv[3] ?? "1d";
const populationSize = Number(process.argv[4] ?? 32);
const generations = Number(process.argv[5] ?? 10);
const seed = Number(process.argv[6] ?? 42);

const { candles } = CsvCandleParser.parse(fs.readFileSync(file, "utf8"));
const instance: StrategyInstance = {
  id: "evolution-check", name: "葛氏进化验证", type: "gushi-ma",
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

console.log(`K线 ${candles.length} 根 ${new Date(candles[0]!.timestamp).toISOString()} .. ${new Date(candles[candles.length - 1]!.timestamp).toISOString()} · ${interval} · 种群 ${populationSize} × ${generations} 代 · 种子 ${seed}`);
const startedAt = Date.now();
const result = await new EvolutionEngine(instance, candles, interval, {
  populationSize, generations, fatalDrawdownPct: 60, seed,
}).run();
const space = new GeneSpace("gushi-ma");
const best = space.applyTo(instance, result.bestGene);
const oos = result.windows.oos.length >= 130
  ? result.evaluator.evaluateWindow(best, "oos", result.windows.oos) : null;
const baselineOos = result.windows.oos.length >= 130
  ? result.evaluator.evaluateWindow(instance, "oos", result.windows.oos) : null;
const dsr = result.evaluator.deflatedSharpe(best, result.windows, populationSize * generations);
console.log(JSON.stringify({
  elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
  generationsRun: result.generationsRun,
  evaluated: result.evaluatedIndividuals,
  cacheHits: result.cacheHits,
  baselineParams: space.decode(space.encode(instance)),
  bestParams: space.decode(result.bestGene),
  baselineFitness: result.baselineFitness.fitness,
  bestFitness: result.bestFitness.fitness,
  baselineWindows: result.baselineFitness.windows,
  bestWindows: result.bestFitness.windows,
  oos, baselineOos, dsr, trialCount: populationSize * generations,
  generationStats: result.generationStats,
}, null, 2));
