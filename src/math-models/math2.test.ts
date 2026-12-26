/**
 * 数学方法第二批单元测试：OU 均值回归 / 卡尔曼信号层 / EVT 尾部风险。
 * 运行：npx tsx src/math-models/math2.test.ts（已并入 npm test）。
 * 口径：合成确定性序列验证信号语义与数值量级，不调参凑结果。
 */
import assert from "node:assert/strict";
import type { Candle } from "../data/types.js";
import { OuMeanReversion, defaultOuConfig } from "./ou-mean-reversion.js";
import { KalmanTrendFilter } from "./kalman-filter.js";
import { EvtTailRisk } from "./evt.js";
import { StrategyInstanceModel } from "../strategies/strategy-instance.js";
import { GlobalTradingSettingsModel } from "../control/global-trading-settings.js";

/** 由收盘价数组造 K 线（OHLC 同价，量固定）。 */
function candlesFromCloses(closes: number[]): Candle[] {
  return closes.map((close, index) => ({
    timestamp: index * 3_600_000, open: close, high: close, low: close, close, volume: 1000,
  }));
}

// OU：震荡序列末尾深跌穿越 -2σ 应入场；数据不足返回 null。
{
  const closes: number[] = [];
  for (let index = 0; index < 120; index += 1) closes.push(100 + Math.sin(index / 5) * 3);
  closes.push(88); // 深跌一根，z 大幅为负
  const snapshot = OuMeanReversion.evaluate(candlesFromCloses(closes), defaultOuConfig);
  assert.ok(snapshot, "OU 数据足够应有快照");
  assert.ok(snapshot.zScore < -2, `深跌 z 应小于 -2，实际 ${snapshot.zScore}`);
  assert.equal(OuMeanReversion.evaluate(candlesFromCloses(closes.slice(0, 30)), defaultOuConfig), null);
  // 半衰期上限压到极小：过滤不通过则不入场（防接飞刀闸门）。
  const blocked = OuMeanReversion.evaluate(candlesFromCloses(closes), { ...defaultOuConfig, maxHalfLifeBars: 0.01 });
  assert.equal(blocked?.buy, false);
}

// OU 实例校验：类型/周期/参数范围，旧存储缺 OU 字段回退默认。
{
  const input = StrategyInstanceModel.validateInput({
    name: "OU 测试", type: "ou-mean-reversion", symbol: "ETH-USDT-SWAP", interval: "4h",
    positionFraction: 0.5, leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08,
  });
  assert.equal(input.ouLookbackBars, 60);
  assert.equal(input.ouEntryZ, 2);
  assert.throws(() => StrategyInstanceModel.validateInput({ ...input, interval: "5m" }), /OU 均值回归只支持/);
  assert.throws(() => StrategyInstanceModel.validateInput({ ...input, ouExitZ: 3 }), /出场 z/);
  const defaults = StrategyInstanceModel.defaults({
    symbol: "BTC-USDT-SWAP", interval: "1d", positionFraction: 0.5,
    leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08,
  });
  assert.equal(defaults.length, 4); // 葛氏/MACD+KDJ/OU/EMA+分型
  assert.ok(defaults.every((item) => !item.enabled), "默认实例全部停用");
}

// 卡尔曼：平滑价比原始价更贴趋势、单根尖刺被抑制；reset 后重新初始化。
{
  const filter = new KalmanTrendFilter();
  let smoothed = 0;
  for (let index = 0; index < 60; index += 1) smoothed = filter.update(100 + index * 0.1);
  assert.ok(Math.abs(smoothed - 105.9) < 1.5, `趋势末端平滑价应接近真实价，实际 ${smoothed}`);
  const spike = filter.update(130); // 单根尖刺
  assert.ok(spike < 112, `尖刺应被抑制，实际平滑价 ${spike}`);
  filter.reset();
  assert.equal(filter.update(50), 50);
}

// EVT：肥尾序列 99.9% 外推大于 99%、覆盖量级合理；样本不足返回 null。
{
  const closes: number[] = [100];
  let seed = 42;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let index = 0; index < 2000; index += 1) {
    const shock = (random() - 0.5) * 0.04 + (random() > 0.995 ? -0.18 : 0);
    closes.push((closes.at(-1) ?? 100) * Math.exp(shock));
  }
  const evt = EvtTailRisk.estimate(closes, 5000);
  assert.ok(evt, "EVT 样本足够应有估计");
  assert.ok(evt.var999Pct > evt.var99Pct, "99.9% VaR 应大于 99% VaR");
  assert.ok(evt.cvar999Pct >= evt.var999Pct, "CVaR 应不小于同置信 VaR");
  assert.ok(evt.maxObservedLossPct > 10, "历史最大单根损失应捕捉到注入的极端跌幅");
  assert.equal(EvtTailRisk.estimate(closes.slice(0, 50), 5000), null);
}

// 卡尔曼平滑是实例级开关（策略无关预处理层）：默认关、旧存储缺字段回退关、
// 全局设置不再有此开关（旧 kalmanEnabled 字段被忽略，不误开）。
{
  const base = {
    name: "测试", type: "macd-kdj-momentum", symbol: "BTC-USDT-SWAP", interval: "15m",
    positionFraction: 0.5, leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08,
  };
  assert.equal(StrategyInstanceModel.validateInput(base).kalmanSmoothing, false);
  assert.equal(StrategyInstanceModel.validateInput({ ...base, kalmanSmoothing: true }).kalmanSmoothing, true);
  assert.throws(() => StrategyInstanceModel.validateInput({ ...base, kalmanSmoothing: "yes" }));
  const defaults = StrategyInstanceModel.defaults({
    symbol: "BTC-USDT-SWAP", interval: "1d", positionFraction: 0.5, leverage: 3,
    stopLossPct: 0.08, trailingStopPct: 0.08,
  });
  assert.ok(defaults.every((item) => item.kalmanSmoothing === false), "默认实例平滑全关");
  // MACD+KDJ 入场条件旧存储缺字段回退原硬条件，默认实例同样不变。
  const macdInput = StrategyInstanceModel.validateInput(base);
  assert.equal(macdInput.macdKdjVolumeMultiplier, 1.2);
  assert.equal(macdInput.macdKdjRequireDifPositive, true);
  assert.equal(macdInput.macdKdjRequireKdjOversold, true);
  assert.ok(defaults.every((item) => item.macdKdjRequireDifPositive && item.macdKdjRequireKdjOversold), "默认实例 MACD 硬条件不变");
  assert.throws(() => StrategyInstanceModel.validateInput({ ...base, macdKdjVolumeMultiplier: 0 }));
  const settings = GlobalTradingSettingsModel.fromStored({ kalmanEnabled: true }) as unknown as Record<string, unknown>;
  assert.equal(settings.kalmanEnabled, undefined, "全局设置已无卡尔曼开关");
}

console.log("math2.test.ts 全部通过");
