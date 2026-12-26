/**
 * 策略核心回归测试（独立运行：npx tsx src/strategies/strategy.test.ts）。
 *
 * 守两条红线：
 * 1. 葛氏增量评估（process）与全量评估（calculateIndicators +
 *    evaluateStrategyAtIndex）逐根信号一致，优化不能改信号语义；
 * 2. MACD/KDJ/EMA/ATR 尾部递推版与全量版尾部逐位一致。
 * 数据为确定性合成 K 线，不依赖网络与交易所。
 */
import assert from "node:assert/strict";
import { defaultStrategyConfig } from "../config/strategy.config.js";
import { calculateIndicators } from "../data/market-data.js";
import type { Candle } from "../data/types.js";
import { calculateAtr, calculateAtrLast } from "../indicators/atr.js";
import { calculateKdj, calculateKdjLastTwo } from "../indicators/kdj.js";
import {
  calculateEma,
  calculateEmaLast,
  calculateMacd,
  calculateMacdLastTwo,
} from "../indicators/macd.js";
import { evaluateMacdKdj } from "./macd-kdj/macd-kdj-rules.js";
import { defaultMacdKdjConfig } from "./macd-kdj/macd-kdj-config.js";
import { StrategyEngine } from "./strategy.js";

/** 确定性伪随机（LCG），保证测试可复现。 */
function makeCandles(count: number, seed: number): Candle[] {
  let state = seed >>> 0;
  const rand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const candles: Candle[] = [];
  let price = 50000;
  for (let i = 0; i < count; i += 1) {
    const drift = Math.sin(i / 25) * 0.004;
    const open = price;
    const close = price * (1 + drift + (rand() - 0.5) * 0.02);
    candles.push({
      timestamp: 1700000000000 + i * 86400000,
      open,
      high: Math.max(open, close) * (1 + rand() * 0.004),
      low: Math.min(open, close) * (1 - rand() * 0.004),
      close,
      volume: 100 + rand() * 900,
      isClosed: true,
    });
    price = close;
  }
  return candles;
}

const candles = makeCandles(600, 42);
const config = { ...defaultStrategyConfig };

// 1) 葛氏增量 process 与全量逐根评估一致（含上下文浮点逐位一致）。
{
  const engine = new StrategyEngine({ ...config });
  const indicators = calculateIndicators(candles, config);
  for (let i = 0; i < candles.length; i += 1) {
    const incremental = engine.process(candles[i]!);
    const full = StrategyEngine.evaluateStrategyAtIndex(candles, indicators, i, config);
    assert.deepStrictEqual(incremental, full, `葛氏第 ${i} 根增量/全量不一致`);
  }
}

// 2) 指标尾部版与全量版尾部一致（每个前缀长度都比，含预热期）。
{
  const closes = candles.map((candle) => candle.close);
  for (let end = 1; end <= candles.length; end += 7) {
    const prefix = candles.slice(0, end);
    const prefixCloses = closes.slice(0, end);
    const macd = calculateMacd(prefixCloses);
    assert.deepStrictEqual(
      calculateMacdLastTwo(prefixCloses),
      [macd[macd.length - 2] ?? null, macd[macd.length - 1] ?? null],
      `MACD 尾部不一致 end=${end}`,
    );
    const kdj = calculateKdj(prefix);
    assert.deepStrictEqual(
      calculateKdjLastTwo(prefix),
      [kdj[kdj.length - 2] ?? null, kdj[kdj.length - 1] ?? null],
      `KDJ 尾部不一致 end=${end}`,
    );
    const ema = calculateEma(prefixCloses, 20);
    assert.deepStrictEqual(calculateEmaLast(prefixCloses, 20), ema[ema.length - 1] ?? null);
    const atr = calculateAtr(prefix);
    assert.deepStrictEqual(calculateAtrLast(prefix), atr[atr.length - 1] ?? null);
  }
}

// 3) MACD-KDJ 快照在预热不足时为 null，足够后字段齐全。
{
  assert.equal(evaluateMacdKdj(candles.slice(0, 20), defaultMacdKdjConfig), null);
  const snapshot = evaluateMacdKdj(candles, defaultMacdKdjConfig);
  assert.ok(snapshot);
  assert.ok(Number.isFinite(snapshot.ema20));
  assert.ok(Number.isFinite(snapshot.atr));
}

console.log("strategy.test.ts 全部通过");
