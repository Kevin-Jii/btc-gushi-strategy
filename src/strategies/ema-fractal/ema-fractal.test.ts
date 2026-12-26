/**
 * EMA+威廉分型单测：完美排列/缠绕/跌破 EMA100/分型确认防未来/做空镜像/
 * 锁定止盈止损/实例校验强制锁定/默认实例停用。纯逻辑无 IO。
 */
import assert from "node:assert/strict";
import type { Candle } from "../../data/types.js";
import { EmaFractalRules } from "./ema-fractal-rules.js";
import { StrategyInstanceModel } from "../strategy-instance.js";

let passed = 0;
const check = (name: string, fn: () => void): void => { fn(); passed += 1; console.log(`ok - ${name}`); };

/** 造 K 线：close 序列驱动，high/low 默认 close±0.5，可逐根覆盖极值。 */
function candles(closes: number[], highs?: number[], lows?: number[]): Candle[] {
  return closes.map((close, i) => ({
    timestamp: 1_700_000_000_000 + i * 300_000,
    open: close, close,
    high: highs?.[i] ?? close + 0.5,
    low: lows?.[i] ?? close - 0.5,
    volume: 1,
  }));
}
/** 上升趋势 160 根：EMA 必然完美多头。 */
const upCloses = Array.from({ length: 160 }, (_, i) => 100 + i * 0.5);
/** 下降趋势 160 根：完美空头。 */
const downCloses = Array.from({ length: 160 }, (_, i) => 300 - i * 0.5);

check("数据不足 102 根不评估", () => {
  assert.equal(EmaFractalRules.evaluate(candles(upCloses.slice(0, 101))), null);
});

check("分型左右各2根严格极值，未确认不算（防未来数据）", () => {
  const closes = new Array(10).fill(100);
  const highs = [100, 100, 110, 100, 100, 100, 100, 120, 100, 100];
  // 中心 2 的上分型已确认（右侧 3,4 存在）；中心 7 需右侧 8,9 已存在也确认；
  // 把序列截到 9 根时中心 7 右侧只剩 1 根，未确认不得出现。
  assert.deepEqual(EmaFractalRules.fractals(candles(closes, highs)).up.map((f) => f.index), [2, 7]);
  assert.deepEqual(EmaFractalRules.fractals(candles(closes.slice(0, 9), highs.slice(0, 9))).up.map((f) => f.index), [2]);
});

check("完美多头+突破最近上分型做多入场", () => {
  const closes = [...upCloses];
  const highs = closes.map((c) => c + 0.5);
  // 在倒数第 6 根造上分型高点 = 前收盘上方，最后一根收盘穿越它。
  const center = closes.length - 6;
  highs[center] = closes[closes.length - 2]! + 0.2;
  closes[closes.length - 1] = highs[center]! + 1;
  highs[closes.length - 1] = closes[closes.length - 1]! + 0.5;
  const snap = EmaFractalRules.evaluate(candles(closes, highs));
  assert.ok(snap);
  assert.equal(snap.alignment, "long");
  assert.equal(snap.longEntry, true, snap.reason);
  assert.equal(snap.shortSignal, false);
});

check("缠绕不下单", () => {
  const flat = candles(new Array(160).fill(100));
  const snap = EmaFractalRules.evaluate(flat);
  assert.ok(snap);
  assert.equal(snap.alignment, "tangled");
  assert.equal(snap.longEntry, false);
  assert.equal(snap.shortSignal, false);
});

check("完美空头+跌破下分型产做空入场信号", () => {
  const closes = [...downCloses];
  const lows = closes.map((c) => c - 0.5);
  const center = closes.length - 6;
  lows[center] = closes[closes.length - 2]! - 0.2;
  closes[closes.length - 1] = lows[center]! - 1;
  lows[closes.length - 1] = closes[closes.length - 1]! - 0.5;
  const snap = EmaFractalRules.evaluate(candles(closes, undefined, lows));
  assert.ok(snap);
  assert.equal(snap.alignment, "short");
  assert.equal(snap.shortSignal, true, snap.reason);
  assert.equal(snap.longEntry, false);
  assert.match(snap.reason, /做空入场/);
});

check("锁定出场：止盈+15%/止损-10%/同根双触先止损/跳空按开盘", () => {
  const bar = (open: number, high: number, low: number): Candle =>
    ({ timestamp: 0, open, high, low, close: open, volume: 1 });
  assert.ok(Math.abs(EmaFractalRules.checkExit(bar(110, 116, 109), 100)!.price - 115) < 1e-9);
  assert.ok(Math.abs(EmaFractalRules.checkExit(bar(95, 96, 89), 100)!.price - 90) < 1e-9);
  assert.match(EmaFractalRules.checkExit(bar(100, 120, 80), 100)!.reason, /止损/);
  assert.equal(EmaFractalRules.checkExit(bar(85, 86, 84), 100)?.price, 85);
  assert.equal(EmaFractalRules.checkExit(bar(105, 110, 95), 100), null);
});

check("实例校验：EMA类型强制锁定止盈15/止损10，周期默认集含5m", () => {
  const input = StrategyInstanceModel.validateInput({
    name: "测试", type: "ema-fractal", symbol: "ETH-USDT-SWAP", interval: "5m",
    positionFraction: 0.5, leverage: 3, stopLossPct: 0.5, trailingStopPct: 0.5, takeProfitPct: 0.99,
  });
  assert.equal(input.stopLossPct, 0.1);
  assert.equal(input.takeProfitPct, 0.15);
  assert.throws(() => StrategyInstanceModel.validateInput({
    name: "测试", type: "ema-fractal", symbol: "ETH-USDT-SWAP", interval: "1d",
    positionFraction: 0.5, leverage: 3, stopLossPct: 0.1, trailingStopPct: 0.1,
  }), /5m/);
});

check("默认实例：EMA+分型 5m 默认停用且锁定参数", () => {
  const defaults = StrategyInstanceModel.defaults({
    symbol: "BTC-USDT-SWAP", interval: "1d", positionFraction: 0.5,
    leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08,
  });
  const ema = defaults.find((item) => item.type === "ema-fractal");
  assert.ok(ema);
  assert.equal(ema.interval, "5m");
  assert.equal(ema.enabled, false);
  assert.equal(ema.stopLossPct, 0.1);
  assert.equal(ema.takeProfitPct, 0.15);
});

console.log(`ema-fractal: ${passed} passed`);
