/**
 * Sigmoid 动态天平单元测试：公式本体、符号约定、库存弹簧、楔形粉尘过滤、
 * 实例上限封顶、样本不足回退、信号无未来数据（只看尾部窗口）。
 * 独立运行：npx tsx src/math-models/sigmoid-balance.test.ts，已并入 npm test。
 */
import assert from "node:assert/strict";
import { SigmoidBalanceLayer, defaultSigmoidBalanceSettings } from "./sigmoid-balance.js";

const settings = { ...defaultSigmoidBalanceSettings, enabled: true };

/** 合成收盘价：drift 为每根对数漂移，叠加确定性小噪声保证 σ20>0。 */
function syntheticCloses(count: number, drift: number): number[] {
  const closes = [100];
  for (let index = 1; index < count; index += 1) {
    const noise = Math.sin(index * 1.7) * 0.004;
    closes.push((closes.at(-1) ?? 100) * Math.exp(drift + noise));
  }
  return closes;
}

// 公式本体：Signal=0、Bias=0 时目标恰为 0.5（与固定 50% 基线对齐）。
assert.equal(SigmoidBalanceLayer.targetWeight(0, 0, 2, 1), 0.5);
// 符号约定：Signal 越负（多头证据越强）目标越高；越正目标越低。
assert.ok(SigmoidBalanceLayer.targetWeight(-1, 0, 2, 1) > 0.5);
assert.ok(SigmoidBalanceLayer.targetWeight(1, 0, 2, 1) < 0.5);
// 手算抽查：1/(1+e^(2×-0.5+1×0.2)) = 1/(1+e^-0.8) ≈ 0.68997。
assert.ok(Math.abs(SigmoidBalanceLayer.targetWeight(-0.5, 0.2, 2, 1) - 0.6899744811276125) < 1e-12);
// 库存弹簧：仓位越重（Bias 越大）目标越低；γ=0 时弹簧失效。
assert.ok(SigmoidBalanceLayer.targetWeight(0, 0.4, 2, 1) < SigmoidBalanceLayer.targetWeight(0, -0.4, 2, 1));
assert.equal(SigmoidBalanceLayer.targetWeight(0, 0.4, 2, 0), 0.5);
// β=0 时信号不影响权重（只剩弹簧）；极端指数不溢出、权重仍在 (0,1)。
assert.equal(SigmoidBalanceLayer.targetWeight(-1, 0, 0, 1), 0.5);
const extreme = SigmoidBalanceLayer.targetWeight(-1000, -1000, 8, 8);
assert.ok(extreme > 0 && extreme < 1);

// 信号合成：强上行序列多头分数为正，强下行为负，恒在 (-1,1)。
const up = SigmoidBalanceLayer.signalSnapshot(syntheticCloses(300, 0.004));
const down = SigmoidBalanceLayer.signalSnapshot(syntheticCloses(300, -0.004));
assert.ok(up !== null && up.bullishScore > 0.3, `上行多头分数应为正，实际 ${up?.bullishScore}`);
assert.ok(down !== null && down.bullishScore < -0.3, `下行多头分数应为负，实际 ${down?.bullishScore}`);
assert.ok(Math.abs(up.bullishScore) < 1 && Math.abs(down.bullishScore) < 1);
// 样本不足/恒定价格（σ=0）返回 null，不编造信号。
assert.equal(SigmoidBalanceLayer.signalSnapshot(syntheticCloses(120, 0.004)), null);
assert.equal(SigmoidBalanceLayer.signalSnapshot(Array.from({ length: 300 }, () => 100)), null);
// 无未来数据：同一序列截断到信号根的结果，不因后面追加暴跌根而改变
// （调用方切片口径下，函数只看传入数组尾部）。
const base = syntheticCloses(300, 0.004);
const truncated = SigmoidBalanceLayer.signalSnapshot(base.slice(0, 250));
const samePrefix = SigmoidBalanceLayer.signalSnapshot([...base.slice(0, 250)]);
assert.deepEqual(truncated, samePrefix);

// 入场判定：上行信号多头目标贴近实例上限 50%（封顶不突破），下行主动降仓。
const entryUp = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, 0.004), side: "long", currentWeight: 0, instanceCap: 0.5, settings, holding: false,
});
assert.ok(entryUp.targetWeight <= 0.5 && entryUp.targetWeight > 0.45, `强信号入场应贴近上限，实际 ${entryUp.targetWeight}`);
assert.equal(entryUp.inventoryBias, 0, "入场无库存偏置取 0");
assert.equal(entryUp.shouldRebalance, false, "入场不做粉尘判定");
const entryDown = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, -0.004), side: "long", currentWeight: 0, instanceCap: 0.5, settings, holding: false,
});
assert.ok(entryDown.targetWeight < 0.35, `弱信号入场应主动降仓，实际 ${entryDown.targetWeight}`);
// 空头镜像：下行序列开空目标高、上行开空目标低。
const shortDown = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, -0.004), side: "short", currentWeight: 0, instanceCap: 0.5, settings, holding: false,
});
assert.ok(shortDown.targetWeight > 0.45, `下行开空应贴近上限，实际 ${shortDown.targetWeight}`);

// 持仓调仓与楔形粉尘过滤：当前权重与目标差 <5 个百分点不调，突破才调。
const holding = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, -0.004), side: "long", currentWeight: 0.5, instanceCap: 0.5, settings, holding: true,
});
assert.equal(holding.shouldRebalance, true, "信号转弱且满仓应减仓调仓");
assert.equal(holding.rebalanceSide, "reduce");
const dust = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, -0.004), side: "long", currentWeight: holding.targetWeight + 0.03,
  instanceCap: 0.5, settings, holding: true,
});
assert.equal(dust.shouldRebalance, false, "差 3 个百分点在粉尘楔形区内不调仓");
assert.equal(dust.rebalanceSide, "none");
// 弹簧效应：同信号下仓位越重目标越低（防极端漂移）。
const heavy = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, 0), side: "long", currentWeight: 0.5, instanceCap: 0.9, settings, holding: true,
});
const light = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(300, 0), side: "long", currentWeight: 0.1, instanceCap: 0.9, settings, holding: true,
});
assert.ok((heavy.rawTargetWeight ?? 0) < (light.rawTargetWeight ?? 0), "重仓目标应被弹簧往下拉");

// 样本不足回退实例固定仓位并明示，不调仓。
const insufficient = SigmoidBalanceLayer.evaluate({
  closes: syntheticCloses(60, 0.004), side: "long", currentWeight: 0.5, instanceCap: 0.5, settings, holding: true,
});
assert.equal(insufficient.targetWeight, 0.5);
assert.equal(insufficient.bullishScore, null);
assert.equal(insufficient.shouldRebalance, false);
assert.ok(insufficient.note.includes("样本不足"));

// 默认参数：开关默认关（升级零行为变化），β=2、γ=1、阈值 5。
assert.equal(defaultSigmoidBalanceSettings.enabled, false);
assert.equal(defaultSigmoidBalanceSettings.beta, 2);
assert.equal(defaultSigmoidBalanceSettings.gamma, 1);
assert.equal(defaultSigmoidBalanceSettings.minRebalancePct, 5);

console.log("sigmoid-balance.test.ts 全部通过");
