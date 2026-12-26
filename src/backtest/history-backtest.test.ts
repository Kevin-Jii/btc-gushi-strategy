/**
 * 历史回测回归测试：合成行情跑通葛氏/MACD+KDJ 两条路径、CSV 别名解析、
 * 下一根开盘成交与最后一根结论。独立运行：
 *   npx tsx src/backtest/history-backtest.test.ts
 * 已并入 npm test。断言只验口径与不变量，不锁死具体收益数字。
 */
import assert from "node:assert/strict";
import type { Candle } from "../data/types.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { CsvCandleParser, HistoryBacktestEngine } from "./history-backtest.js";

/** 确定性合成行情：趋势段 + 回调段，保证指标预热与信号路径被走过。 */
function syntheticCandles(count: number, startPrice = 100): Candle[] {
  const candles: Candle[] = [];
  let price = startPrice;
  for (let index = 0; index < count; index += 1) {
    const drift = index < count * 0.6 ? 0.004 : -0.002;
    const wave = Math.sin(index / 9) * 0.01;
    const open = price;
    const close = open * (1 + drift + wave);
    const high = Math.max(open, close) * 1.005;
    const low = Math.min(open, close) * 0.995;
    candles.push({
      timestamp: 1_700_000_000_000 + index * 86_400_000,
      open, high, low, close,
      volume: 1000 + (index % 17) * 120,
    });
    price = close;
  }
  return candles;
}

function instance(type: StrategyInstance["type"]): StrategyInstance {
  return {
    id: `test-${type}`,
    name: "回测测试",
    type,
    symbol: "BTC-USDT-SWAP",
    interval: type === "gushi-ma" ? "1d" : type === "ou-mean-reversion" ? "4h" : "15m",
    enabled: false,
    positionFraction: 0.5,
    leverage: 3,
    stopLossPct: 0.08,
    trailingStopPct: 0.08,
    takeProfitPct: 0,
    ouLookbackBars: 60, ouEntryZ: 2, ouExitZ: 0, ouMaxHalfLifeBars: 30,
    macdKdjVolumeMultiplier: 1.2, macdKdjKdjOversold: 35, macdKdjJOversold: 20,
    macdKdjRequireDifPositive: true, macdKdjRequireKdjOversold: true, kalmanSmoothing: false, direction: "long",
    gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120, gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
    builtin: false,
    createdAt: 0,
    updatedAt: 0,
  };
}

// 1) 葛氏路径：结果结构完整、权益逐根、交易时间单调、结论与 pending 一致。
{
  const candles = syntheticCandles(400);
  const result = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {
    initialCapital: 10_000, feeRate: 0.0005, slippageRate: 0.0005,
  });
  assert.equal(result.candleCount, 400);
  assert.equal(result.equity.length, 400);
  assert.equal(result.summary.initialCapital, 10_000);
  assert.ok(Number.isFinite(result.summary.finalEquity));
  for (const trade of result.trades) {
    assert.ok(trade.exitTimestamp >= trade.entryTimestamp, "出场不得早于入场");
    assert.ok(trade.entryPrice > 0 && trade.exitPrice >= 0);
    assert.ok(Number.isFinite(trade.netPnl));
  }
  // 入场成交价必须来自信号下一根开盘（含滑点），不得用信号根收盘价冒充。
  const queued = result.signals.filter((signal) => signal.action === "queued-entry");
  for (const trade of result.trades) {
    const signalIndex = candles.findIndex((candle) => candle.timestamp < trade.entryTimestamp
      && queued.some((signal) => signal.timestamp === candle.timestamp));
    if (signalIndex >= 0 && candles[signalIndex + 1]) {
      const expected = (candles[signalIndex + 1] as Candle).open * 1.0005;
      assert.ok(Math.abs(trade.entryPrice - expected) < 1e-9, "入场价应为下一根开盘加滑点");
    }
  }
  assert.equal(typeof result.latest.canOrder, "boolean");
  assert.ok(result.latest.reason.length > 0);
  assert.ok(result.methodology.some((line) => line.includes("下一根开盘")));
  // 形态信号与实际交易分开计数：被忽略的买入形态绝不能算入场。
  assert.equal(result.summary.buySignals, result.summary.queuedEntrySignals + result.summary.ignoredBuySignals);
  assert.equal(result.summary.sellSignals, result.summary.queuedExitSignals + result.summary.ignoredSellSignals);
  for (const signal of result.signals) {
    if (signal.action === "ignored") assert.equal(signal.executed, false, "未入场/未平仓信号不得标记已执行");
    if (signal.reason.includes("趋势过滤未通过")) {
      assert.equal(signal.side, "BUY");
      assert.equal(signal.action, "ignored", "趋势过滤未通过只能记录形态，不能排队买入");
      assert.equal(signal.executed, false);
    }
  }
  const executedEntries = result.signals.filter((signal) => signal.action === "queued-entry" && signal.executed).length;
  assert.equal(executedEntries, result.trades.length + (result.openPosition ? 1 : 0), "已入场信号数应与实际交易加未平仓一致");
}

// 2) MACD+KDJ 路径：ATR 止损口径提示存在，不因无信号崩溃。
{
  const candles = syntheticCandles(400, 50);
  const result = HistoryBacktestEngine.run(instance("macd-kdj-momentum"), candles, "okx", {});
  assert.equal(result.instance.type, "macd-kdj-momentum");
  assert.ok(result.warnings.some((line) => line.includes("ATR")));
  assert.ok(Number.isFinite(result.summary.finalEquity));
}

// 3) 数据不足明确抛错，不出假结果。
assert.throws(
  () => HistoryBacktestEngine.run(instance("gushi-ma"), syntheticCandles(50), "csv", {}),
  /至少需要 130 根/,
);

// 4) CSV 别名 + 秒级时间戳 + 重复行警告。
{
  const rows = ["time,o,h,l,c,vol"];
  for (let index = 0; index < 140; index += 1) {
    const base = 100 + index * 0.1;
    rows.push(`${1_700_000_000 + index * 86_400},${base},${base + 1},${base - 1},${base + 0.5},${1000 + index}`);
  }
  rows.push(rows[rows.length - 1] as string);
  const parsed = CsvCandleParser.parse(rows.join("\n"));
  assert.equal(parsed.candles.length, 140);
  assert.equal(parsed.candles[0]?.timestamp, 1_700_000_000_000);
  assert.ok(parsed.warnings.some((line) => line.includes("重复时间戳")));
  const result = HistoryBacktestEngine.run(instance("gushi-ma"), parsed.candles, "csv", {}, parsed.warnings);
  assert.equal(result.candleCount, 140);
}

// 5) CSV 缺列/坏行明确报错带原因。
assert.throws(() => CsvCandleParser.parse("timestamp,open,high\n1,2,3"), /缺少必需列/);
assert.throws(
  () => CsvCandleParser.parse("timestamp,open,high,low,close,volume\n1700000000,100,90,110,100,10"),
  /最高\/最低价/,
);

// 6) 回测周期可与实例实盘周期不同：结果明示回测周期，实例周期不被改写。
{
  const result = HistoryBacktestEngine.run(instance("gushi-ma"), syntheticCandles(400), "okx", { interval: "4h" });
  assert.equal(result.interval, "4h", "结果应明示所选回测周期");
  assert.equal(result.instance.interval, "1d", "实例实盘周期不应被回测周期改写");
  assert.ok(result.methodology.some((line) => line.includes("回测周期 4h") && line.includes("实盘周期 1d")));
  const csvResult = HistoryBacktestEngine.run(instance("gushi-ma"), syntheticCandles(400), "csv", { interval: "1w" });
  assert.equal(csvResult.interval, "1w");
  assert.ok(csvResult.warnings.some((line) => line.includes("未做重采样")), "CSV 应明示按所选周期解读、不重采样");
}

console.log("history-backtest.test.ts 全部通过");


// 第二批：OU 路径可跑、EVT 展示字段、卡尔曼开关不崩且结果可复现。
{
  const candles = syntheticCandles(600);
  const ou = HistoryBacktestEngine.run(instance("ou-mean-reversion"), candles, "csv", { interval: "4h" });
  assert.equal(ou.instance.type, "ou-mean-reversion");
  assert.equal(ou.summary.kalmanFilter, false);
  assert.ok(ou.summary.evt === null || ou.summary.evt.var999Pct >= ou.summary.evt.var99Pct);
  const kalmanOff = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {});
  const kalmanOn = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", { kalmanFilter: true });
  const kalmanOnAgain = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", { kalmanFilter: true });
  assert.equal(kalmanOff.summary.kalmanFilter, false);
  assert.equal(kalmanOn.summary.kalmanFilter, true);
  assert.equal(kalmanOn.summary.finalEquity, kalmanOnAgain.summary.finalEquity);
  // 卡尔曼预处理层策略无关：MACD+KDJ/OU 开平滑同样可跑且可复现，不再只作用于葛氏。
  for (const type of ["macd-kdj-momentum", "ou-mean-reversion"] as const) {
    const on = HistoryBacktestEngine.run(instance(type), candles, "csv", { kalmanFilter: true });
    const onAgain = HistoryBacktestEngine.run(instance(type), candles, "csv", { kalmanFilter: true });
    assert.equal(on.summary.kalmanFilter, true);
    assert.equal(on.summary.finalEquity, onAgain.summary.finalEquity);
    assert.ok(!on.warnings.some((line) => line.includes("卡尔曼") && line.includes("不生效")), "平滑对任意策略都应生效");
  }
}

// 7) CSV 上限放宽：78569 行（ETH 1h 全历史量级）分片解析整段可导，超 200000 行仍拦截。
{
  const rows = ["timestamp,open,high,low,close,volume"];
  for (let index = 0; index < 78_569; index += 1) {
    const base = 100 + (index % 500) * 0.1;
    rows.push(`${1_700_000_000_000 + index * 3_600_000},${base},${base + 1},${base - 1},${base + 0.5},${1000 + (index % 97)}`);
  }
  const parsed = CsvCandleParser.parse(rows.join("\n"));
  assert.equal(parsed.candles.length, 78_569, "1h 全历史量级整段可导");
  assert.equal(CsvCandleParser.maxDataRows, 200_000);
}

// 8) MACD+KDJ 放宽开关默认不变、实例可调：默认硬条件与放宽后结果可区分且可复现。
{
  const candles = syntheticCandles(600, 50);
  const strict = HistoryBacktestEngine.run(instance("macd-kdj-momentum"), candles, "csv", {});
  assert.equal(strict.instance.macdKdjRequireDifPositive, true, "默认要求 DIF>0 不变");
  assert.equal(strict.instance.macdKdjRequireKdjOversold, true, "默认要求 KDJ 超卖不变");
  const relaxedInstance = {
    ...instance("macd-kdj-momentum"),
    macdKdjRequireDifPositive: false,
    macdKdjRequireKdjOversold: false,
    macdKdjVolumeMultiplier: 1,
  };
  const relaxed = HistoryBacktestEngine.run(relaxedInstance, candles, "csv", {});
  const relaxedAgain = HistoryBacktestEngine.run(relaxedInstance, candles, "csv", {});
  assert.equal(relaxed.instance.macdKdjRequireKdjOversold, false);
  assert.equal(relaxed.summary.finalEquity, relaxedAgain.summary.finalEquity, "放宽参数回测可复现");
  assert.ok(relaxed.summary.buySignals >= strict.summary.buySignals, "放宽后买入形态不少于默认");
}

// 9) Sigmoid 天平（第二阶段）：默认关与基线逐位一致，开时可复现且统计调仓。
{
  const candles = syntheticCandles(600);
  const off = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {});
  const offExplicit = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {
    sigmoidBalance: { enabled: false, beta: 2, gamma: 1, minRebalancePct: 5 },
  });
  assert.equal(off.summary.sigmoidBalance.enabled, false, "天平默认关");
  assert.equal(off.summary.sigmoidBalance.rebalances, 0);
  assert.equal(off.summary.finalEquity, offExplicit.summary.finalEquity, "天平关时与基线逐位一致");
  const on = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {
    sigmoidBalance: { enabled: true, beta: 2, gamma: 1, minRebalancePct: 5 },
  });
  const onAgain = HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", {
    sigmoidBalance: { enabled: true, beta: 2, gamma: 1, minRebalancePct: 5 },
  });
  assert.equal(on.summary.sigmoidBalance.enabled, true);
  assert.equal(on.summary.finalEquity, onAgain.summary.finalEquity, "天平回测可复现（无随机/未来数据）");
  assert.ok(on.summary.sigmoidBalance.rebalanceFees >= 0);
  assert.ok(on.methodology.some((line) => line.includes("Sigmoid 动态天平已开启")), "方法论明示天平口径");
  assert.throws(
    () => HistoryBacktestEngine.run(instance("gushi-ma"), candles, "csv", { sigmoidBalance: { enabled: true, beta: 99 } }),
    /β/, "非法 β 明确报错不静默修正",
  );
  console.log("sigmoid backtest ok");
}
