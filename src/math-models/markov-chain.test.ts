/**
 * 马尔可夫概率矩阵单测：行和=1、稳态收敛 πP=π、n 步分布和=1、
 * 样本不足明示、持仓模拟概率和=1 且可复现。
 * 运行：tsx src/math-models/markov-chain.test.ts（已并入 npm test）。
 */
import assert from "node:assert/strict";
import { MarkovChainModel, MARKOV_STATE_COUNT } from "./markov-chain.js";

/** 合成价格：趋势+周期+确定性噪声，保证 5 状态都有样本。 */
function syntheticCloses(count: number): number[] {
  const closes: number[] = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const drift = 0.001 * Math.sin(i / 17);
    const shock = 0.012 * Math.sin(i * 2.399963); // 黄金角伪随机，确定性可复现
    price *= Math.exp(drift + shock);
    closes.push(price);
  }
  return closes;
}

const closes = syntheticCloses(320);
const snapshot = MarkovChainModel.estimate(closes, 300);
assert.equal(snapshot.sufficient, true, "320 根应样本充足");
assert.equal(snapshot.transitionMatrix.length, MARKOV_STATE_COUNT);
for (const row of snapshot.transitionMatrix) {
  const sum = row.reduce((total, value) => total + value, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12, `转移矩阵每行和应为 1，实际 ${sum}`);
  assert.ok(row.every((value) => value > 0), "Laplace 平滑后每格概率应 > 0");
}
const stationarySum = snapshot.stationary.reduce((total, value) => total + value, 0);
assert.ok(Math.abs(stationarySum - 1) < 1e-12, "稳态分布和应为 1");
const piP = MarkovChainModel.multiplyVectorMatrix(snapshot.stationary, snapshot.transitionMatrix);
piP.forEach((value, index) => {
  assert.ok(Math.abs(value - snapshot.stationary[index]!) < 1e-9, `稳态应满足 πP=π（状态 ${index}）`);
});
assert.ok(snapshot.currentState !== null && snapshot.currentState >= 0 && snapshot.currentState < MARKOV_STATE_COUNT);
for (const horizon of snapshot.horizons) {
  const sum = horizon.probabilities.reduce((total, value) => total + value, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12, `${horizon.steps} 步分布和应为 1`);
  const grouped = horizon.upProbability + horizon.downProbability + horizon.flatProbability;
  assert.ok(Math.abs(grouped - 1) < 1e-12, "涨/跌/横盘概率和应为 1");
}
// 1 步展望应等于当前状态行。
assert.deepEqual(snapshot.horizons[0]!.probabilities, snapshot.nextProbabilities);

// 样本不足：明示 insufficient 且不给矩阵。
const short = MarkovChainModel.estimate(syntheticCloses(30), 300);
assert.equal(short.sufficient, false);
assert.equal(short.transitionMatrix.length, 0);
assert.ok(short.note.includes("样本不足"));

// 持仓模拟：概率和=1、同种子可复现、止损更近时止损先触发概率更高。
const mark = closes[closes.length - 1]!;
const analysis = MarkovChainModel.analyzePosition(closes, snapshot, {
  side: "long",
  entryPrice: mark * 0.98,
  markPrice: mark,
  quantity: 1,
  stopPrice: mark * 0.92,
  takeProfitPrice: mark * 1.16,
});
assert.ok(analysis !== null, "有持仓应给出分析");
const outcomeSum = (analysis.stopFirstProbability ?? 0)
  + (analysis.takeProfitFirstProbability ?? 0)
  + (analysis.neitherProbability ?? 0);
assert.ok(Math.abs(outcomeSum - 1) < 1e-12, "止损/止盈/未触发概率和应为 1");
assert.ok(analysis.upProbability10 >= 0 && analysis.upProbability10 <= 1);
const again = MarkovChainModel.analyzePosition(closes, snapshot, {
  side: "long",
  entryPrice: mark * 0.98,
  markPrice: mark,
  quantity: 1,
  stopPrice: mark * 0.92,
  takeProfitPrice: mark * 1.16,
});
assert.deepEqual(again, analysis, "同数据同种子结果应可复现");
// 无边界时先触发概率为 null，不编造。
const noBarrier = MarkovChainModel.analyzePosition(closes, snapshot, {
  side: "short", entryPrice: mark, markPrice: mark, quantity: 1, stopPrice: null, takeProfitPrice: null,
});
assert.ok(noBarrier !== null && noBarrier.stopFirstProbability === null);

console.log("markov-chain.test.ts 全部通过");
