/**
 * 进化实验室回归测试：基因编解码/约束修复、遗传算子、坩埚适应度
 * （级联短路/fatal/样本外切分）、引擎小规模跑通与可复现、EMA 锁定。
 * 独立运行：npx tsx src/evolution/evolution.test.ts（已并入 npm test）。
 * 断言只验口径与不变量，不锁死具体收益数字。
 */
import assert from "node:assert/strict";
import type { Candle } from "../data/types.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { CrucibleFitnessEvaluator } from "./crucible-fitness.js";
import { EvolutionEngine } from "./evolution-engine.js";
import { GeneSpace } from "./gene-space.js";
import { GeneticOperators } from "./genetic-operators.js";
import { SeededRandom } from "./seeded-random.js";

/** 确定性合成行情：先涨后跌再涨，保证窗口切分与信号路径被走过。 */
function syntheticCandles(count: number): Candle[] {
  const candles: Candle[] = [];
  let price = 100;
  for (let index = 0; index < count; index += 1) {
    const drift = index < count * 0.4 ? 0.003 : index < count * 0.7 ? -0.002 : 0.0025;
    const wave = Math.sin(index / 11) * 0.012;
    const open = price;
    const close = open * (1 + drift + wave);
    candles.push({
      timestamp: 1_700_000_000_000 + index * 86_400_000,
      open, high: Math.max(open, close) * 1.006, low: Math.min(open, close) * 0.994, close,
      volume: 1000 + (index % 13) * 150,
    });
    price = close;
  }
  return candles;
}

function instance(type: StrategyInstance["type"]): StrategyInstance {
  return {
    id: `test-${type}`, name: "进化测试", type, symbol: "ETH-USDT-SWAP",
    interval: type === "gushi-ma" ? "1d" : type === "ou-mean-reversion" ? "4h" : "15m",
    enabled: false, positionFraction: 0.5, leverage: 3,
    stopLossPct: type === "ema-fractal" ? 0.1 : 0.08,
    trailingStopPct: type === "ema-fractal" ? 0.1 : 0.08,
    takeProfitPct: type === "ema-fractal" ? 0.15 : 0,
    ouLookbackBars: 60, ouEntryZ: 2, ouExitZ: 0, ouMaxHalfLifeBars: 30,
    macdKdjVolumeMultiplier: 1.2, macdKdjKdjOversold: 35, macdKdjJOversold: 20,
    macdKdjRequireDifPositive: true, macdKdjRequireKdjOversold: true,
    kalmanSmoothing: false, direction: "long",
    gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120,
    gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
    builtin: false, createdAt: 0, updatedAt: 0,
  };
}

// 1) 基因空间：维度 ≤8、EMA 锁定止盈止损不进基因、杠杆不进基因。
for (const type of ["gushi-ma", "macd-kdj-momentum", "ou-mean-reversion", "ema-fractal"] as const) {
  const space = new GeneSpace(type);
  assert.ok(space.dimension <= 8, `${type} 基因维度应 ≤8`);
  const fields = space.definitions().map((item) => item.field);
  assert.ok(!fields.includes("leverage"), "杠杆不进基因");
  assert.ok(!fields.includes("takeProfitPct"), "止盈不进基因");
  if (type === "ema-fractal") {
    assert.deepEqual(fields, ["positionFraction"], "EMA 只进化仓位，止盈15%/止损10%锁定");
  }
}

// 2) 编解码往返 + 结构约束修复：极端基因也解码成合法参数。
{
  const space = new GeneSpace("gushi-ma");
  const encoded = space.encode(instance("gushi-ma"));
  const decoded = space.decode(encoded);
  assert.equal(decoded.gushiFastMA, 20);
  assert.equal(decoded.gushiMidMA, 60);
  assert.equal(decoded.gushiSlowMA, 120);
  // 快线拉满、中慢线拉到最低：修复后仍快<中<慢。
  const extreme = space.decode([1, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.5]);
  assert.ok(extreme.gushiFastMA! < extreme.gushiMidMA! && extreme.gushiMidMA! < extreme.gushiSlowMA!);
  const ou = new GeneSpace("ou-mean-reversion").decode([0.5, 0, 1, 0.5, 0.5, 0.5, 0.5]);
  assert.ok(ou.ouExitZ! < ou.ouEntryZ!, "OU 出场 z 必须小于入场 z");
  // 指纹：同组真实参数同指纹（整数维度微小差异取整后相同）。
  assert.equal(space.fingerprint(encoded), space.fingerprint([...encoded]));
}

// 3) 遗传算子：同种子可复现、变异斜坡单调衰减、交叉基因来自父本。
{
  const a = new GeneticOperators(new SeededRandom(7));
  const b = new GeneticOperators(new SeededRandom(7));
  assert.deepEqual(a.sample(5).gene, b.sample(5).gene, "同种子采样可复现");
  assert.ok(
    GeneticOperators.mutationSigma(0, 10) > GeneticOperators.mutationSigma(9, 10),
    "变异斜坡前期大于后期",
  );
  const ops = new GeneticOperators(new SeededRandom(1));
  const child = ops.uniformCrossover([0, 0, 0], [1, 1, 1]);
  assert.ok(child.every((value) => value === 0 || value === 1));
  const mutated = ops.gaussianMutate([0.5, 0.5], 1, 0.25);
  assert.ok(mutated.every((value) => value >= 0 && value <= 1), "变异后钳在 [0,1]");
}

// 4) 坩埚切分：样本外留最近 20% 且不与训练段重叠；买入持有口径。
{
  const candles = syntheticCandles(1000);
  const evaluator = new CrucibleFitnessEvaluator(candles, "1d", 60);
  const windows = evaluator.splitWindows();
  assert.equal(windows.long.length, 800);
  assert.equal(windows.oos.length, 200);
  assert.ok(windows.long[windows.long.length - 1]!.timestamp < windows.oos[0]!.timestamp, "样本外在训练段之后");
  assert.equal(windows.short.length, 200);
  assert.equal(windows.medium.length, 400);
  const hold = CrucibleFitnessEvaluator.buyAndHold(candles.slice(0, 10));
  assert.ok(Number.isFinite(hold.returnPct) && hold.maxDrawdownPct >= 0);
  assert.throws(() => new CrucibleFitnessEvaluator(syntheticCandles(300), "1d").splitWindows(), /训练段不足/);
}

// 5) fatal 硬否决 + 级联短路：阈值压到极低必然 fatal，短窗先评其余跳过。
{
  const candles = syntheticCandles(1000);
  const evaluator = new CrucibleFitnessEvaluator(candles, "1d", 0);
  const windows = evaluator.splitWindows();
  const fitness = evaluator.evaluate(instance("gushi-ma"), windows);
  assert.equal(fitness.fatal, true);
  assert.ok(fitness.fitness <= -1000, "fatal 适应度大幅负分");
  assert.equal(fitness.windows[0]!.name, "short", "级联短路短窗先评");
  assert.ok(fitness.windows.some((item) => item.skipped), "fatal 后其余窗口跳过");
}

// 6) 引擎小规模跑通 + 同种子可复现 + 基线不被改动。
{
  const candles = syntheticCandles(900);
  const base = instance("gushi-ma");
  const options = { populationSize: 12, generations: 4, fatalDrawdownPct: 60, seed: 42 };
  const first = await new EvolutionEngine(base, candles, "1d", options).run();
  const second = await new EvolutionEngine(base, candles, "1d", options).run();
  assert.deepEqual(first.bestGene, second.bestGene, "同种子同数据结果可复现");
  assert.equal(first.generationStats.length, first.generationsRun);
  assert.ok(first.evaluatedIndividuals > 0);
  assert.equal(base.gushiFastMA, 20, "进化不改原实例");
  assert.ok(Number.isFinite(first.bestFitness.fitness));
  assert.ok(Number.isFinite(first.baselineFitness.fitness));
  // 参数校验：非法种群/代数明确报错。
  assert.throws(() => EvolutionEngine.validateOptions({ populationSize: 4 }), /种群/);
  assert.throws(() => EvolutionEngine.validateOptions({ generations: 100 }), /代数/);
}

console.log("evolution.test.ts 全部通过");
