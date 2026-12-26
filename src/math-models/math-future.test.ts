/**
 * 数学远期批测试：蒙特卡洛重采样 / 最优停止 / 协整配对。
 * 运行：tsx src/math-models/math-future.test.ts（已挂 npm test）。
 * 断言口径：种子可复现、分位数单调、默认关不触发、合成协整可检出、
 * 独立随机游走不误判、配对回测成本与账目自洽。
 */
import assert from "node:assert/strict";
import { MonteCarloResampler } from "./monte-carlo.js";
import { OptimalStoppingExit, defaultOptimalStoppingConfig } from "./optimal-stopping.js";
import { CointegrationModel } from "./cointegration.js";
import { CointegrationPairStrategy, COINTEGRATION_PAIR_DESCRIPTOR } from "../strategies/cointegration/cointegration-pair-strategy.js";
import { CointegrationPairBacktest } from "../backtest/cointegration-pair-backtest.js";

/** 确定性伪随机（测试专用，种子固定结果可复现）。 */
class TestRng {
  private state: number;
  public constructor(seed: number) { this.state = seed >>> 0; }
  public next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** 近似标准正态（Box-Muller）。 */
  public gaussian(): number {
    const u = Math.max(this.next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }
}

// 1) 蒙特卡洛：同种子可复现、分位数单调、样本不足返回 null。
{
  const rng = new TestRng(42);
  const equity = [10_000];
  for (let i = 0; i < 500; i += 1) equity.push((equity.at(-1) ?? 10_000) * (1 + 0.001 + rng.gaussian() * 0.02));
  const first = MonteCarloResampler.fromEquity(equity, 10_000, { paths: 500 });
  const second = MonteCarloResampler.fromEquity(equity, 10_000, { paths: 500 });
  assert.ok(first && second, "蒙特卡洛应返回分布");
  assert.equal(first.returnQuantiles.p50, second.returnQuantiles.p50, "同种子中位收益可复现");
  assert.ok(first.returnQuantiles.p5 <= first.returnQuantiles.p25
    && first.returnQuantiles.p25 <= first.returnQuantiles.p50
    && first.returnQuantiles.p50 <= first.returnQuantiles.p75
    && first.returnQuantiles.p75 <= first.returnQuantiles.p95, "收益分位数单调");
  assert.ok(first.drawdownQuantiles.p5 <= first.drawdownQuantiles.p50
    && first.drawdownQuantiles.p50 <= 0, "回撤分位数为负且 p5 更差");
  assert.ok(first.probLossPct >= 0 && first.probLossPct <= 100, "亏损概率在 0~100");
  assert.equal(MonteCarloResampler.fromEquity([100, 101, 102], 100), null, "样本不足返回 null");
  console.log(`蒙特卡洛 OK：中位收益 ${first.returnQuantiles.p50.toFixed(1)}%，回撤 p5 ${first.drawdownQuantiles.p5.toFixed(1)}%，亏损概率 ${first.probLossPct.toFixed(1)}%`);
}

// 2) 最优停止：默认关不触发；开启后动量衰竭/越界弱漂移触发，强趋势不误杀。
{
  assert.equal(defaultOptimalStoppingConfig.enabled, false, "最优停止默认关");
  // 先涨后跌：入场 100，涨到 130 后近期漂移转负。
  const closes: number[] = [];
  for (let i = 0; i < 60; i += 1) closes.push(100 * Math.exp(0.004 * i));
  for (let i = 1; i <= 20; i += 1) closes.push((closes.at(-1) ?? 100) * Math.exp(-0.003));
  const off = OptimalStoppingExit.evaluate(closes, 100, 30);
  assert.ok(off && !off.shouldExit, "默认关不触发出场");
  const on = OptimalStoppingExit.evaluate(closes, 100, 30, { ...defaultOptimalStoppingConfig, enabled: true });
  assert.ok(on && on.shouldExit, "开启后动量衰竭应触发出场");
  // 强趋势持续上涨：漂移强，不应提前止盈误杀。
  const trending: number[] = [];
  for (let i = 0; i < 80; i += 1) trending.push(100 * Math.exp(0.006 * i + Math.sin(i) * 0.002));
  const hold = OptimalStoppingExit.evaluate(trending, 100, 30, { ...defaultOptimalStoppingConfig, enabled: true });
  assert.ok(hold && !hold.shouldExit, "强趋势不应触发最优停止");
  console.log(`最优停止 OK：衰竭触发「${on.reason.slice(0, 24)}…」，强趋势持有`);
}

// 3) 协整：合成协整序列检出 β≈1.2 且通过；独立随机游走不通过（大概率）。
{
  const rng = new TestRng(7);
  const closesB: number[] = [];
  const closesA: number[] = [];
  let logB = Math.log(50_000);
  let spread = 0;
  for (let i = 0; i < 600; i += 1) {
    logB += rng.gaussian() * 0.02;
    spread = spread * 0.92 + rng.gaussian() * 0.015;
    closesB.push(Math.exp(logB));
    closesA.push(Math.exp(0.5 + 1.2 * logB + spread));
  }
  const snapshot = CointegrationModel.analyze(closesA, closesB);
  assert.ok(snapshot, "协整分析应返回结果");
  assert.ok(Math.abs(snapshot.beta - 1.2) < 0.15, `β 应接近 1.2，实际 ${snapshot.beta.toFixed(3)}`);
  assert.ok(snapshot.cointegrated, `合成协整应通过，ADF t=${snapshot.adfTStat.toFixed(2)}`);
  assert.ok(snapshot.halfLifeBars !== null && snapshot.halfLifeBars < 30, "半衰期应较短");
  // 独立随机游走：价差非平稳，ADF 不应显著（固定种子下验证）。
  const rng2 = new TestRng(99);
  const walkA: number[] = [];
  const walkB: number[] = [];
  let a = Math.log(3_000);
  let b = Math.log(50_000);
  for (let i = 0; i < 600; i += 1) {
    a += rng2.gaussian() * 0.025;
    b += rng2.gaussian() * 0.02;
    walkA.push(Math.exp(a));
    walkB.push(Math.exp(b));
  }
  const independent = CointegrationModel.analyze(walkA, walkB);
  assert.ok(independent && !independent.cointegrated, `独立随机游走不应判协整，ADF t=${independent?.adfTStat.toFixed(2)}`);
  console.log(`协整 OK：合成 β=${snapshot.beta.toFixed(3)} ADF t=${snapshot.adfTStat.toFixed(2)} 半衰期 ${snapshot.halfLifeBars?.toFixed(1)} 根；独立游走 ADF t=${independent.adfTStat.toFixed(2)} 未通过`);
}

// 4) 配对策略与回测：默认停用、合成数据可交易且账目自洽。
{
  assert.equal(COINTEGRATION_PAIR_DESCRIPTOR.enabledByDefault, false, "协整配对默认停用");
  assert.equal(COINTEGRATION_PAIR_DESCRIPTOR.liveTrading, false, "协整配对不接实盘");
  const rng = new TestRng(123);
  const closesB: number[] = [];
  const closesA: number[] = [];
  let logB = Math.log(50_000);
  let spread = 0;
  for (let i = 0; i < 1500; i += 1) {
    logB += rng.gaussian() * 0.02;
    spread = spread * 0.90 + rng.gaussian() * 0.02;
    closesB.push(Math.exp(logB));
    closesA.push(Math.exp(0.5 + 1.1 * logB + spread));
  }
  const result = CointegrationPairBacktest.run(closesA, closesB);
  assert.ok(result.totalTrades > 0, "合成协整数据应产生配对交易");
  const tradesPnl = result.trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  // 期末权益 = 初始 + 已平仓净盈亏 + 未平仓盯市（无未平仓时严格相等，放宽到成本量级）。
  assert.ok(Math.abs(result.finalEquity - result.initialCapital - tradesPnl) < result.initialCapital * 0.05,
    "配对回测账目自洽（差额仅未平仓盯市）");
  const signal = CointegrationPairStrategy.evaluate(closesA, closesB, null);
  assert.ok(signal.snapshot, "配对信号应带协整快照");
  console.log(`配对回测 OK（合成）：${result.totalTrades} 笔，胜率 ${result.winRatePct.toFixed(1)}%，收益 ${result.returnPct.toFixed(2)}%，最大回撤 ${result.maxDrawdownPct.toFixed(2)}%`);
}

console.log("math-future 全部测试通过");
