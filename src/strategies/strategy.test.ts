/**
 * 策略核心回归测试（已并入 npm test，也可独立运行：
 * npx tsx src/strategies/strategy.test.ts）。
 *
 * 守四条红线：
 * 1. 葛氏增量评估（process）与全量评估（calculateIndicators +
 *    evaluateStrategyAtIndex）逐根信号一致，优化不能改信号语义；
 * 2. MACD/KDJ/EMA/ATR 尾部递推版与全量版尾部逐位一致；
 * 3. G1-G8 规则级用例（命中 + 临界不命中）、插件委托与主路径
 *    同口径、坏数据评估返回 null、非法配置明确抛错；
 * 4. 回测路径与实盘路径（LiveStrategyEvaluator）同数据信号一致。
 * 数据为确定性合成 K 线，不依赖网络与交易所。
 */
import assert from "node:assert/strict";
import {
  createStrategyConfig,
  defaultStrategyConfig,
} from "../config/strategy.config.js";
import { calculateIndicators } from "../data/market-data.js";
import type { Candle, GushiBuySignal, GushiSellSignal, IndicatorData } from "../data/types.js";
import { LiveStrategyEvaluator } from "../live/live-strategy-evaluator.js";
import { calculateAtr, calculateAtrLast } from "../indicators/atr.js";
import { calculateBias } from "../indicators/moving-average.js";
import type { MacdKdjSnapshot } from "./macd-kdj/macd-kdj-types.js";
import { calculateKdj, calculateKdjLastTwo } from "../indicators/kdj.js";
import {
  calculateEma,
  calculateEmaLast,
  calculateMacd,
  calculateMacdLastTwo,
} from "../indicators/macd.js";
import { evaluateMacdKdj, shouldBuy, shouldSell } from "./macd-kdj/macd-kdj-rules.js";
import {
  createMacdKdjConfig,
  defaultMacdKdjConfig,
} from "./macd-kdj/macd-kdj-config.js";
import { GushiRules, type GushiContext } from "./gushi.js";
import {
  GushiConfigAdapter,
  createGushiConfig,
  defaultGushiConfig,
} from "./gushi/gushi-config.js";
import {
  checkG1 as pluginCheckG1,
  checkG2 as pluginCheckG2,
  checkG3 as pluginCheckG3,
  checkG4 as pluginCheckG4,
  checkG5 as pluginCheckG5,
  checkG6 as pluginCheckG6,
  checkG7 as pluginCheckG7,
  checkG8 as pluginCheckG8,
} from "./gushi/gushi-rules.js";
import { GushiStrategy } from "./gushi/gushi-strategy.js";
import type { StrategyContext } from "./core/strategy-types.js";
import { GUSHI_INTERVALS, StrategyInstanceModel } from "./strategy-instance.js";
import { STRATEGY_HISTORY_WARN_EVERY, StrategyEngine } from "./strategy.js";
import { StrategyContextBuilder } from "./core/strategy-context.js";
import type { IndicatorResult } from "../indicators/core/indicator-types.js";

/** 断言回调抛错且错误信息包含指定字段名（配置校验用例共用）。 */
function expectConfigThrow(run: () => unknown, field: string): void {
  let message = "";
  try {
    run();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.ok(message.includes(field), `应抛包含 ${field} 的配置错误，实际：${message || "未抛错"}`);
}

/** 把主路径 K 线/指标包装成插件评估所需的 StrategyContext。 */
function makePluginContext(
  allCandles: Candle[],
  allIndicators: IndicatorData[],
  index: number,
  hasPosition: boolean,
): StrategyContext {
  const current = allCandles[index]!;
  return {
    candles: {
      current,
      history: allCandles.slice(0, index + 1),
      index,
      timeframe: "1d",
    },
    indicators: {
      current: allIndicators[index]!,
      history: allIndicators.slice(0, index + 1),
    },
    position: {
      current: hasPosition
        ? {
            side: "long",
            entryPrice: current.close,
            quantity: 1,
            entryTimestamp: current.timestamp,
            entryBarIndex: index,
            peakPrice: current.close,
          }
        : null,
      history: [],
    },
    market: { symbol: "BTC-USDT-SWAP", market: "futures", lastUpdateTime: current.timestamp },
    config: { ...defaultGushiConfig },
  };
}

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

// 4) G1-G8 规则级用例：每条规则构造命中上下文 + 临界不命中上下文，
//    插件委托版与主路径对同一上下文结果必须一致（单源化守卫）。
{
  const ruleConfig = { ...defaultStrategyConfig };
  // 中性基准上下文，各用例只改与该规则相关的字段。
  const base: GushiContext = {
    currentPrice: 100, prevClose: 99, prev2Close: 99,
    prevOpen: 98, prevLow: 98, prevHigh: 100,
    ma20: 100, ma60: 100, ma120: 90, prevMA120: 90, ma120_6: 89,
    prevMA60: 100, ma60_3: 100, ma60_4: 100, ma60_5: 100, ma60_6: 90,
    prevBias60: 0.01, bias60: 0.01,
    volumeConfirm: true, resistance: 110, support: 90,
  };
  const ctx = (overrides: Partial<GushiContext>): GushiContext => ({ ...base, ...overrides });
  const pluginChecks = [
    pluginCheckG1, pluginCheckG2, pluginCheckG3, pluginCheckG4,
    pluginCheckG5, pluginCheckG6, pluginCheckG7, pluginCheckG8,
  ];
  const mainChecks = [
    GushiRules.checkG1, GushiRules.checkG2, GushiRules.checkG3, GushiRules.checkG4,
    GushiRules.checkG5, GushiRules.checkG6, GushiRules.checkG7, GushiRules.checkG8,
  ];
  // [规则序号, 命中上下文, 不命中上下文...]
  const cases: Array<[number, GushiContext, ...GushiContext[]]> = [
    // G1：MA60 下行趋平后价格重新站上；价格未站上/均线未趋平则不命中。
    [0, ctx({ ma60_5: 102, ma60_3: 101, prevMA60: 100, ma60: 100, prevClose: 99, currentPrice: 101 }),
        ctx({ ma60_5: 102, ma60_3: 101, ma60: 100, prevClose: 99, currentPrice: 100 }),
        ctx({ ma60_5: 101, ma60_3: 101, ma60: 100, prevClose: 99, currentPrice: 101 })],
    // G2：趋势中回踩 MA60（容差 1% 内）后恢复；回踩过深/未恢复则不命中。
    [1, ctx({ prev2Close: 102, ma60_3: 100, prevLow: 100.5, prevClose: 100.5, currentPrice: 101, ma60: 100.2 }),
        ctx({ prev2Close: 102, ma60_3: 100, prevLow: 101.01, prevClose: 100.5, currentPrice: 101, ma60: 100.2 }),
        ctx({ prev2Close: 102, ma60_3: 100, prevLow: 100.5, prevClose: 100.5, currentPrice: 100.5, ma60: 100.2 })],
    // G3：以 0.5% 缓冲重新站上上行 MA60；缓冲不足/均线未上行则不命中。
    [2, ctx({ prevClose: 99, ma60: 100.2, currentPrice: 101 }),
        ctx({ prevClose: 99, ma60: 100.2, currentPrice: 100.7 }),
        ctx({ prevClose: 99, ma60: 100, currentPrice: 101 })],
    // G4：BIAS60 超卖（阈值 8%，含边界）反弹且 MA120 不低于 6 根前
    // 自身值（B 档 4 新口径）；未超卖/MA120 自身下行则不命中。
    // 命中例 ma60_6=99>ma120：旧跨线口径会误杀；不命中例 ma60_6=80：
    // 旧口径会误放，两例共同锁死新口径。
    [3, ctx({ bias60: -0.08, prevClose: 100, prevOpen: 99, currentPrice: 101, ma120: 95, ma120_6: 89, ma60_6: 99 }),
        ctx({ bias60: -0.079, prevClose: 100, prevOpen: 99, currentPrice: 101, ma120: 95, ma120_6: 89, ma60_6: 99 }),
        ctx({ bias60: -0.09, prevClose: 100, prevOpen: 99, currentPrice: 101, ma120: 88, ma120_6: 89, ma60_6: 80 })],
    // G5：BIAS60 超涨（阈值 12%）后回撤且乖离收窄；未超涨/乖离未收窄则不命中。
    [4, ctx({ bias60: 0.13, prevBias60: 0.14, prevClose: 100, currentPrice: 99, ma60: 101 }),
        ctx({ bias60: 0.119, prevBias60: 0.14, prevClose: 100, currentPrice: 99, ma60: 101 }),
        ctx({ bias60: 0.13, prevBias60: 0.13, prevClose: 100, currentPrice: 99, ma60: 101 })],
    // G6：MA60 上行走平（容差 0.2%）后转下且价格跌破；未转下/未走平则不命中。
    [5, ctx({ ma60_5: 99, ma60_4: 99.5, ma60_3: 99.9, prevMA60: 100, ma60: 99.8, prevClose: 100.5, currentPrice: 99.5 }),
        ctx({ ma60_5: 99, ma60_4: 99.5, ma60_3: 99.9, prevMA60: 100, ma60: 100, prevClose: 100.5, currentPrice: 99.5 }),
        ctx({ ma60_5: 99, ma60_4: 99.5, ma60_3: 99.9, prevMA60: 100.5, ma60: 100.4, prevClose: 101, currentPrice: 100 })],
    // G7：重新站上失败（前高未超缓冲）后转弱；前高已站上/未转弱则不命中。
    [6, ctx({ prevClose: 99, prevHigh: 100.4, currentPrice: 98 }),
        ctx({ prevClose: 99, prevHigh: 100.6, currentPrice: 98 }),
        ctx({ prevClose: 99, prevHigh: 100.4, currentPrice: 99.5 })],
    // G8：跌破正在下降的 MA60；前收未站上缓冲/均线未下降则不命中。
    [7, ctx({ prevClose: 101, ma60: 99.8, currentPrice: 99 }),
        ctx({ prevClose: 100.4, ma60: 99.8, currentPrice: 99 }),
        ctx({ prevClose: 101, ma60: 100.2, currentPrice: 99 })],
  ];
  for (const [ruleIndex, hit, ...misses] of cases) {
    const mainCheck = mainChecks[ruleIndex]!;
    const pluginCheck = pluginChecks[ruleIndex]!;
    assert.equal(mainCheck(hit, ruleConfig), true, `G${ruleIndex + 1} 命中用例应为 true`);
    assert.equal(pluginCheck(hit, defaultGushiConfig), true, `插件 G${ruleIndex + 1} 命中用例应为 true`);
    for (const miss of misses) {
      assert.equal(mainCheck(miss, ruleConfig), false, `G${ruleIndex + 1} 不命中用例应为 false`);
      assert.equal(pluginCheck(miss, defaultGushiConfig), false, `插件 G${ruleIndex + 1} 不命中用例应为 false`);
    }
  }
  // 规则优先级：G1 与 G4 同现取 G1，G5 与 G7 同现取 G5。
  const g1AndG4 = ctx({
    ma60_5: 102, ma60_3: 101, ma60: 100, prevClose: 99, prevOpen: 98,
    currentPrice: 101, bias60: -0.09, ma120: 95, ma60_6: 90,
  });
  assert.equal(GushiRules.selectBuyRule(g1AndG4, ruleConfig), "G1");
  const g5AndG7 = ctx({
    bias60: 0.13, prevBias60: 0.14, prevClose: 99, prevHigh: 100.4,
    currentPrice: 98, ma60: 101,
  });
  assert.equal(GushiRules.selectSellRule(g5AndG7, ruleConfig), "G5");
  // 配置适配层逐字段映射：五项阈值不多不少、数值原样传递。
  assert.deepStrictEqual(GushiConfigAdapter.toRuleConfig(defaultGushiConfig), {
    reclaimBuffer: defaultStrategyConfig.reclaimBuffer,
    pullbackTolerance: defaultStrategyConfig.pullbackTolerance,
    g4BiasThreshold: defaultStrategyConfig.g4BiasThreshold,
    g5BiasThreshold: defaultStrategyConfig.g5BiasThreshold,
    maFlatTolerance: defaultStrategyConfig.maFlatTolerance,
  });
}

// 5) 有限性检查补齐：prevMA120/ma120_6/resistance/support 任一为
//    NaN/Infinity 时主路径评估返回 null，插件评估返回 HOLD。
{
  const indicators = calculateIndicators(candles, config);
  const index = 300;
  assert.ok(StrategyEngine.evaluateStrategyAtIndex(candles, indicators, index, config));
  const corrupt = (mutate: (list: IndicatorData[]) => void): IndicatorData[] => {
    const list = indicators.map((item) => ({ ...item }));
    mutate(list);
    return list;
  };
  const badCases: Array<[string, IndicatorData[]]> = [
    ["prevMA120=NaN", corrupt((list) => { list[index - 1]!.ma120 = NaN; })],
    ["ma120_6=Infinity", corrupt((list) => { list[index - 6]!.ma120 = Infinity; })],
    ["resistance=NaN", corrupt((list) => { list[index]!.resistance = NaN; })],
    ["support=-Infinity", corrupt((list) => { list[index]!.support = -Infinity; })],
  ];
  const plugin = new GushiStrategy();
  for (const [label, bad] of badCases) {
    assert.equal(
      StrategyEngine.evaluateStrategyAtIndex(candles, bad, index, config),
      null,
      `${label} 时主路径评估应为 null`,
    );
    const signal = plugin.evaluate(makePluginContext(candles, bad, index, true));
    assert.equal(signal.action, "HOLD", `${label} 时插件评估应为 HOLD`);
    assert.equal(signal.reason, "Insufficient data for Gushi evaluation");
  }
}

// 6) 策略参数层配置校验：非法周期/阈值/倍数明确抛错；
//    实例层校验（仓位/杠杆）保持原样、不与参数层冲突。
{
  expectConfigThrow(() => createStrategyConfig({ fastMA: 130 }), "fastMA");
  expectConfigThrow(() => createStrategyConfig({ fastMA: 60 }), "fastMA");
  expectConfigThrow(() => createStrategyConfig({ volumeMA: 0 }), "volumeMA");
  expectConfigThrow(() => createStrategyConfig({ reclaimBuffer: -0.001 }), "reclaimBuffer");
  expectConfigThrow(() => createStrategyConfig({ g4BiasThreshold: 0 }), "g4BiasThreshold");
  expectConfigThrow(() => createStrategyConfig({ volumeMultiplier: 0 }), "volumeMultiplier");
  expectConfigThrow(() => createStrategyConfig({ cooldownBars: -1 }), "cooldownBars");
  expectConfigThrow(() => createStrategyConfig({ targetPercent: 0 }), "targetPercent");
  expectConfigThrow(() => createStrategyConfig({ stopLossPct: 1 }), "stopLossPct");
  expectConfigThrow(() => createGushiConfig({ pullbackTolerance: -0.01 }), "pullbackTolerance");
  expectConfigThrow(() => createGushiConfig({ fastMA: 90 }), "fastMA");
  expectConfigThrow(() => new GushiStrategy({ g5BiasThreshold: -0.12 }), "g5BiasThreshold");
  expectConfigThrow(() => createMacdKdjConfig({ volumePeriod: 0 }), "volumePeriod");
  expectConfigThrow(() => createMacdKdjConfig({ macdFast: 26 }), "macdFast");
  // B 档 5：scoreThreshold 已删除，配置对象不应再带该字段。
  assert.equal("scoreThreshold" in createMacdKdjConfig(), false);
  expectConfigThrow(() => createMacdKdjConfig({ atrStopMultiplier: 0 }), "atrStopMultiplier");
  // 绕过工厂直接评估同样抛错（配置对象被外部改坏的场景）。
  expectConfigThrow(
    () => evaluateMacdKdj(candles, { ...defaultMacdKdjConfig, volumePeriod: 0 }),
    "volumePeriod",
  );
  expectConfigThrow(
    () => new StrategyEngine({ ...defaultStrategyConfig, slowMA: 30 }),
    "fastMA",
  );
  expectConfigThrow(
    () => calculateIndicators(candles, { ...defaultStrategyConfig, supportLookback: 0 }),
    "supportLookback",
  );
  const indicators = calculateIndicators(candles, config);
  expectConfigThrow(
    () =>
      StrategyEngine.evaluateStrategyAtIndex(candles, indicators, 300, {
        ...defaultStrategyConfig,
        maFlatTolerance: -0.002,
      }),
    "maFlatTolerance",
  );
  // 插件非法更新抛错且保留旧配置。
  const plugin = new GushiStrategy();
  expectConfigThrow(() => plugin.updateConfig({ reclaimBuffer: -1 }), "reclaimBuffer");
  assert.equal(plugin.getConfig().reclaimBuffer, defaultGushiConfig.reclaimBuffer);
  // 运行中配置被改坏：process 抛错且不消费该根 K 线，修正后重喂恢复一致。
  const mutableConfig = { ...defaultStrategyConfig };
  const engine = new StrategyEngine(mutableConfig);
  for (let i = 0; i < 200; i += 1) engine.process(candles[i]!);
  mutableConfig.volumeMA = 0;
  expectConfigThrow(() => engine.process(candles[200]!), "volumeMA");
  mutableConfig.volumeMA = defaultStrategyConfig.volumeMA;
  assert.deepStrictEqual(
    engine.process(candles[200]!),
    StrategyEngine.evaluateStrategyAtIndex(candles, indicators, 200, config),
  );
  // 实例层校验不变：合法实例通过，杠杆非法仍由实例层报错。
  const instance = StrategyInstanceModel.validateInput({
    name: "测试实例", type: "gushi-ma", symbol: "BTC-USDT-SWAP", interval: "1d",
    positionFraction: 0.5, leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08,
  });
  assert.equal(instance.leverage, 3);
  expectConfigThrow(
    () =>
      StrategyInstanceModel.validateInput({
        name: "测试实例", type: "gushi-ma", symbol: "BTC-USDT-SWAP", interval: "1d",
        positionFraction: 0.5, leverage: 0, stopLossPct: 0.08, trailingStopPct: 0.08,
      }),
    "杠杆",
  );
}

// 7) 回测/实盘同数据信号一致：回测路径（全量指标 + 逐根评估）与
//    实盘路径（LiveStrategyEvaluator 增量 process）逐根深比较；
//    MACD-KDJ 同理比较信号与入场标记；插件信号与主路径同口径。
{
  const indicators = calculateIndicators(candles, config);
  const live = new LiveStrategyEvaluator({ ...config });
  const plugin = new GushiStrategy();
  let entryCount = 0;
  let sellCount = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const backtestEval = StrategyEngine.evaluateStrategyAtIndex(candles, indicators, i, config);
    const liveEval = live.process("gushi-ma", candles[i]!, candles.slice(0, i + 1));
    assert.deepStrictEqual(liveEval, backtestEval, `第 ${i} 根回测/实盘葛氏评估不一致`);
    if (backtestEval?.entrySignal) entryCount += 1;
    if (backtestEval?.signal.sell) sellCount += 1;

    // 插件（无持仓/有持仓）与主路径信号映射一致：
    // 有持仓卖优先，无持仓买需趋势+量能过滤，余者 HOLD。
    if (backtestEval) {
      for (const hasPosition of [false, true]) {
        const signal = plugin.evaluate(makePluginContext(candles, indicators, i, hasPosition));
        const { buy, sell }: { buy: GushiBuySignal; sell: GushiSellSignal } = backtestEval.signal;
        const expectedAction: "BUY" | "SELL" | "HOLD" =
          sell && (hasPosition || !buy)
            ? "SELL"
            : buy && backtestEval.entrySignal
              ? "BUY"
              : "HOLD";
        assert.equal(signal.action, expectedAction, `第 ${i} 根插件动作不一致 hasPosition=${hasPosition}`);
        if (expectedAction !== "HOLD") {
          assert.equal(signal.rule, expectedAction === "SELL" ? sell : buy);
        }
      }
    }

    // MACD-KDJ：实盘评估器输出与直接评估同一前缀数据一致。
    const prefix = candles.slice(0, i + 1);
    const snapshot = evaluateMacdKdj(prefix, defaultMacdKdjConfig);
    const liveMacd = live.process("macd-kdj-momentum", candles[i]!, prefix);
    if (!snapshot) {
      assert.equal(liveMacd, null, `第 ${i} 根 MACD-KDJ 预热期应为 null`);
    } else {
      assert.ok(liveMacd);
      assert.equal(liveMacd.entrySignal, shouldBuy(snapshot, defaultMacdKdjConfig));
      assert.equal(
        liveMacd.signal.sell,
        shouldSell(snapshot) ? ("MACD_KDJ_EXIT" as never) : null,
      );
      assert.equal(liveMacd.trendFilter, snapshot.hardConditions.emaTrend);
    }
  }
  // 合成数据须真正产生信号，避免只有 HOLD 的空对比。
  assert.ok(sellCount > 0, "合成数据应产生卖出信号");
  assert.ok(entryCount + sellCount > 0, "合成数据应产生入场或卖出信号");
}


// 8) B 档第二批（4/5/7）口径守卫：评分阈值已删、shouldSell 无恒真项、
//    MACD 柱×2 与 DEA 种子不含预热、ATR 首值取 TR 均值、BIAS 坏数据 NaN。
{
  const snapshot = (overrides: Partial<MacdKdjSnapshot>): MacdKdjSnapshot => ({
    ema20: 100,
    macd: { dif: 2, dea: 1, histogram: 2 },
    previousMacd: { dif: 1.5, dea: 1, histogram: 1 },
    kdj: { k: 30, d: 25, j: 40 },
    previousKdj: { k: 20, d: 22, j: 16 },
    volumeAverage: 100,
    volumeConfirmed: true,
    atr: 10,
    score: 0,
    hardConditions: { macdTrend: true, emaTrend: true, kdjTiming: true, volume: true },
    ...overrides,
  });
  // 硬条件全过、评分 0 也入场（阈值已删）；任一硬条件不过、满分也不入场。
  assert.equal(shouldBuy(snapshot({ score: 0 }), defaultMacdKdjConfig), true);
  assert.equal(
    shouldBuy(
      snapshot({ score: 10, hardConditions: { macdTrend: true, emaTrend: true, kdjTiming: true, volume: false } }),
      defaultMacdKdjConfig,
    ),
    false,
  );
  // shouldSell：死叉且柱收缩即出场，ema20 取值不再影响（恒真项已删）；
  // 柱扩张或未死叉不出场。
  const deadCross = {
    macd: { dif: 0.5, dea: 1, histogram: -1 },
    previousMacd: { dif: 0.8, dea: 1, histogram: -0.4 },
  };
  assert.equal(shouldSell(snapshot({ ...deadCross, ema20: 0 })), true);
  assert.equal(shouldSell(snapshot({ ...deadCross, ema20: 100 })), true);
  assert.equal(
    shouldSell(snapshot({ macd: { dif: 0.5, dea: 1, histogram: -0.2 }, previousMacd: deadCross.previousMacd })),
    false,
  );
  assert.equal(shouldSell(snapshot({})), false);

  // MACD：首个有效点在 slow+signal-2=33，柱恒为 2×(DIF-DEA)，
  // DEA 种子为有效 DIF 段（25..33）前 9 个的 SMA。
  const closes = candles.map((candle) => candle.close);
  const macd = calculateMacd(closes);
  assert.equal(macd[32], null);
  assert.ok(macd[33]);
  for (const point of macd) {
    if (point) assert.equal(point.histogram, 2 * (point.dif - point.dea));
  }
  // 手工递推快慢 EMA 得 DIF 段，核对 DEA 种子 = DIF[25..33] 的 SMA。
  const emaOf = (period: number): number[] => {
    const alpha = 2 / (period + 1);
    const out = [closes[0]!];
    for (let i = 1; i < closes.length; i += 1) out.push(closes[i]! * alpha + out[i - 1]! * (1 - alpha));
    return out;
  };
  const fastEma = emaOf(12);
  const slowEma = emaOf(26);
  let difSeedSum = 0;
  for (let i = 25; i <= 33; i += 1) difSeedSum += fastEma[i]! - slowEma[i]!;
  assert.equal(macd[33]!.dea, difSeedSum / 9);
  assert.equal(macd[33]!.dif, fastEma[33]! - slowEma[33]!);

  // ATR 首值 = 前 14 个 TR 均值（Wilder），不是第 14 根单个 TR。
  const atr = calculateAtr(candles);
  let trSum = 0;
  for (let i = 0; i < 14; i += 1) {
    const candle = candles[i]!;
    trSum += i === 0
      ? candle.high - candle.low
      : Math.max(
          candle.high - candle.low,
          Math.abs(candle.high - candles[i - 1]!.close),
          Math.abs(candle.low - candles[i - 1]!.close),
        );
  }
  assert.equal(atr[12], null);
  assert.equal(atr[13], trSum / 14);

  // BIAS：MA≤0/NaN 返回 NaN 暴露坏数据，不再用 0 掩盖。
  assert.ok(Math.abs(calculateBias(110, 100) - 0.1) < 1e-12);
  assert.ok(Number.isNaN(calculateBias(100, 0)));
  assert.ok(Number.isNaN(calculateBias(100, -5)));
  assert.ok(Number.isNaN(calculateBias(100, NaN)));
}

// 9) B 档第三批（2/6/9）守卫：kdjSmooth 接线、ATR 倍数保留、
//    葛氏元信息对齐实例口径、buildWithEngine 量能确认真实计算
//    且插件 BUY 可达、历史窗口不截断只阈值告警。
{
  // kdjSmooth：默认 3 与显式 3 逐位一致；1 表示不平滑（K=RSV、D=K）；
  // 5 与 3 结果不同且尾部版/全量版一致；规则层确实读配置值。
  assert.deepStrictEqual(calculateKdj(candles, 9), calculateKdj(candles, 9, 3));
  const lastNine = candles.slice(-9);
  const rsv =
    ((candles[candles.length - 1]!.close - Math.min(...lastNine.map((c) => c.low))) /
      (Math.max(...lastNine.map((c) => c.high)) - Math.min(...lastNine.map((c) => c.low)))) *
    100;
  const unsmoothed = calculateKdj(candles, 9, 1)[candles.length - 1]!;
  assert.equal(unsmoothed.k, rsv);
  assert.equal(unsmoothed.d, unsmoothed.k);
  assert.notDeepStrictEqual(calculateKdj(candles, 9, 5), calculateKdj(candles, 9, 3));
  const smooth5 = calculateKdj(candles, 9, 5);
  assert.deepStrictEqual(calculateKdjLastTwo(candles, 9, 5), [
    smooth5[smooth5.length - 2] ?? null,
    smooth5[smooth5.length - 1] ?? null,
  ]);
  const snapshotSmooth5 = evaluateMacdKdj(candles, createMacdKdjConfig({ kdjSmooth: 5 }))!;
  assert.deepStrictEqual(snapshotSmooth5.kdj, calculateKdjLastTwo(candles, 9, 5)[1]);
  const snapshotDefault = evaluateMacdKdj(candles, defaultMacdKdjConfig)!;
  assert.deepStrictEqual(snapshotDefault.kdj, calculateKdjLastTwo(candles, 9, 3)[1]);
  expectConfigThrow(() => createMacdKdjConfig({ kdjSmooth: 0 }), "kdjSmooth");

  // ATR 倍数是执行层止损的生效配置（LiveTrader 读默认值），
  // 保留且默认值不许漂移；非法取值照常抛错。
  assert.equal(defaultMacdKdjConfig.atrStopMultiplier, 1.5);
  assert.equal(defaultMacdKdjConfig.atrTrailingMultiplier, 1.8);
  expectConfigThrow(
    () => createMacdKdjConfig({ atrTrailingMultiplier: 0 }),
    "atrTrailingMultiplier",
  );

  // 葛氏插件元信息与实例层同口径：永续 futures + GUSHI_INTERVALS。
  const metadata = new GushiStrategy().getMetadata();
  assert.equal(metadata.market, "futures");
  assert.deepStrictEqual(metadata.supportedTimeframes, [...GUSHI_INTERVALS]);

  // buildWithEngine 量能确认与主路径 calculateIndicators 逐根一致
  // （默认配置与非默认 volumeMA/倍数两组），不再恒 false。
  const builder = new StrategyContextBuilder({
    symbol: "BTC-USDT-SWAP",
    timeframe: "1d",
    market: "futures",
  });
  const dummyResults = new Map<string, IndicatorResult>([
    [
      "MA_20",
      {
        name: "MA",
        type: "ma",
        params: { period: 20 },
        values: candles.map(() => ({ main: 100 })),
      },
    ],
  ]);
  for (const cfg of [
    { ...defaultStrategyConfig },
    { ...defaultStrategyConfig, volumeMA: 10, volumeMultiplier: 1.5 },
  ]) {
    const context = builder.buildWithEngine(
      candles,
      dummyResults,
      candles.length - 1,
      null,
      cfg,
    )!;
    const mainIndicators = calculateIndicators(candles, cfg);
    assert.equal(context.indicators.history.length, candles.length);
    for (let i = 0; i < candles.length; i += 1) {
      assert.equal(
        context.indicators.history[i]!.volumeConfirm,
        mainIndicators[i]!.volumeConfirm,
        `第 ${i} 根量能确认与主路径不一致`,
      );
    }
    assert.ok(
      context.indicators.history.some((item) => item.volumeConfirm),
      "量能确认不应恒为 false",
    );
  }
  // 非法量能配置经 buildWithEngine 明确抛错，不静默恒 false。
  expectConfigThrow(
    () =>
      builder.buildWithEngine(candles, dummyResults, 100, null, {
        ...defaultStrategyConfig,
        volumeMA: 0,
      }),
    "volumeMA",
  );

  // 经 buildWithEngine 构造的上下文，葛氏插件 BUY 可达（旧版恒被
  // 量能拦下）：G3 命中 + 趋势过滤通过，前 20 根均量 100、
  // 倍数 1.1，当前量 200 确认、恰好 110 不确认（严格大于）、111 确认。
  const crafted = (currentVolume: number) => {
    const list: Candle[] = [];
    for (let i = 0; i < 30; i += 1) {
      const close = i === 28 ? 99 : i === 29 ? 101 : 100;
      list.push({
        timestamp: 1700000000000 + i * 86400000,
        open: close,
        high: close + 0.5,
        low: close - 0.5,
        close,
        volume: i === 29 ? currentVolume : 100,
        isClosed: true,
      });
    }
    const series = (main: (i: number) => number): IndicatorResult => ({
      name: "X",
      type: "ma",
      params: {},
      values: list.map((_, i) => ({ main: main(i) })),
    });
    const results = new Map<string, IndicatorResult>([
      ["MA_20", series(() => 100)],
      ["MA_60", series((i) => (i === 29 ? 100.2 : 100))],
      ["MA_120", series(() => 90)],
      ["BIAS_60", series(() => 0.01)],
      ["VolumeMA_20", series(() => 100)],
      ["Support", series(() => 90)],
      ["Resistance", series(() => 110)],
    ]);
    return builder.buildWithEngine(list, results, 29, null, { ...defaultStrategyConfig })!;
  };
  const plugin = new GushiStrategy();
  const buyContext = crafted(200);
  assert.equal(buyContext.indicators.current.volumeConfirm, true);
  const buySignal = plugin.evaluate(buyContext);
  assert.equal(buySignal.action, "BUY", "buildWithEngine 路径 BUY 应可达");
  assert.equal(buySignal.rule, "G3");
  const edgeContext = crafted(110);
  assert.equal(edgeContext.indicators.current.volumeConfirm, false);
  const edgeSignal = plugin.evaluate(edgeContext);
  assert.equal(edgeSignal.action, "HOLD");
  assert.equal(edgeSignal.reason, "Volume not confirmed");
  assert.equal(plugin.evaluate(crafted(111)).action, "BUY");

  // 历史窗口不截断、只监控：跨过阈值间隔各告警一条，不逐根刷屏；
  // historyLength 如实反映保留根数。
  const warnings: string[] = [];
  const fakeLogger = {
    info: () => undefined,
    warn: (message: string) => warnings.push(message),
    error: () => undefined,
  };
  const longCandles = makeCandles(STRATEGY_HISTORY_WARN_EVERY * 2, 123);
  const monitored = new StrategyEngine({ ...config }, fakeLogger);
  for (let i = 0; i < STRATEGY_HISTORY_WARN_EVERY + 1; i += 1) {
    monitored.process(longCandles[i]!);
  }
  assert.equal(monitored.historyLength, STRATEGY_HISTORY_WARN_EVERY + 1);
  assert.equal(warnings.length, 1, "跨过首个阈值只告警一条");
  assert.ok(warnings[0]!.includes(String(STRATEGY_HISTORY_WARN_EVERY)));
  for (let i = STRATEGY_HISTORY_WARN_EVERY + 1; i < longCandles.length; i += 1) {
    monitored.process(longCandles[i]!);
  }
  assert.equal(monitored.historyLength, STRATEGY_HISTORY_WARN_EVERY * 2);
  assert.equal(warnings.length, 2, "跨过第二个阈值再告警一条");
}

console.log("strategy.test.ts 全部通过");
