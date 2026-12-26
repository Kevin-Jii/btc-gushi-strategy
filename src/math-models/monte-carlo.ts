/**
 * 蒙特卡洛路径重采样（数学远期批）：回测稳健性检验，只展示不下单。
 *
 * 方法：对回测权益曲线的逐根收益做循环区块自助（circular block bootstrap）——
 * 每次随机抽取连续 blockLength 根收益拼成一条等长新路径，保留短期自相关
 * （波动聚集/连亏段），比逐根独立打乱更接近真实路径风险。
 * 重复 paths 条路径后报告最终收益与最大回撤的分布分位数：
 * 回答「这条回测曲线换个行情顺序，大概率落在哪、尾部有多差」，
 * 而不是把单条历史路径当确定性结论。
 * 固定种子（mulberry32）保证同一回测结果可复现、可对比。
 */
import { Stats } from "./stats.js";

/** 分位数集合（百分数口径，如 -12.3 表示 -12.3%）。 */
export interface MonteCarloQuantiles {
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

/** 蒙特卡洛稳健性结果：重采样收益/回撤分布，全部为百分数。 */
export interface MonteCarloRobustness {
  /** 重采样路径条数。 */
  paths: number;
  /** 区块长度（根）：保留的短期自相关尺度。 */
  blockLength: number;
  /** 随机种子：同一种子结果可复现。 */
  seed: number;
  /** 参与重采样的逐根权益收益样本数。 */
  samples: number;
  /** 最终收益分布分位数（%）。 */
  returnQuantiles: MonteCarloQuantiles;
  /** 最大回撤分布分位数（%，负数；p5 为尾部最差一侧）。 */
  drawdownQuantiles: MonteCarloQuantiles;
  /** 重采样路径最终亏损的概率（%）。 */
  probLossPct: number;
  /** 重采样路径最大回撤超过 20% 的概率（%）。 */
  probDrawdownOver20Pct: number;
  /** 重采样路径最大回撤超过 30% 的概率（%）。 */
  probDrawdownOver30Pct: number;
  /** 中位路径最终权益（与初始资金同币种）。 */
  medianFinalEquity: number;
}

/** 蒙特卡洛参数：默认 1000 条路径、区块 10 根、固定种子。 */
export interface MonteCarloOptions {
  paths?: number;
  blockLength?: number;
  seed?: number;
}

/** 默认路径数：1000 条分位数已稳定，回测弹窗等待可接受。 */
export const MONTE_CARLO_DEFAULT_PATHS = 1000;
/** 默认区块长度（根）：约两周日线/数日 4h，保留波动聚集尺度。 */
export const MONTE_CARLO_DEFAULT_BLOCK = 10;
/** 默认种子：固定值保证报告可复现，改种子只换抽样不换口径。 */
export const MONTE_CARLO_DEFAULT_SEED = 20261226;

/**
 * 蒙特卡洛重采样器：纯计算无状态，输入权益曲线输出分布；
 * 样本不足（<30 根收益）返回 null，不编造分布。
 */
export class MonteCarloResampler {
  /** mulberry32 伪随机：小而快、种子可复现，足够自助抽样。 */
  private static rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  private static quantiles(values: number[]): MonteCarloQuantiles {
    return {
      p5: Stats.quantile(values, 0.05) * 100,
      p25: Stats.quantile(values, 0.25) * 100,
      p50: Stats.quantile(values, 0.5) * 100,
      p75: Stats.quantile(values, 0.75) * 100,
      p95: Stats.quantile(values, 0.95) * 100,
    };
  }

  /**
   * 对权益曲线逐根收益做区块自助重采样。
   * @param equity 逐根权益（升序，含初始点）；收益 = equity[i]/equity[i-1]-1。
   * @param initialCapital 初始资金（中位最终权益换算用）。
   */
  public static fromEquity(
    equity: number[],
    initialCapital: number,
    options: MonteCarloOptions = {},
  ): MonteCarloRobustness | null {
    const paths = Math.floor(options.paths ?? MONTE_CARLO_DEFAULT_PATHS);
    const blockLength = Math.floor(options.blockLength ?? MONTE_CARLO_DEFAULT_BLOCK);
    const seed = Math.floor(options.seed ?? MONTE_CARLO_DEFAULT_SEED);
    if (!(paths >= 10 && paths <= 20000)) throw new Error("蒙特卡洛路径数必须是 10 到 20000 之间的整数");
    if (!(blockLength >= 1 && blockLength <= 250)) throw new Error("蒙特卡洛区块长度必须是 1 到 250 之间的整数（根）");
    const returns: number[] = [];
    for (let i = 1; i < equity.length; i += 1) {
      const prev = equity[i - 1] ?? 0;
      const curr = equity[i] ?? 0;
      if (prev > 0 && curr >= 0) returns.push(curr / prev - 1);
    }
    if (returns.length < 30 || !(initialCapital > 0)) return null;
    const random = MonteCarloResampler.rng(seed);
    const finalReturns: number[] = [];
    const maxDrawdowns: number[] = [];
    const n = returns.length;
    for (let path = 0; path < paths; path += 1) {
      // 循环区块拼接：随机起点取连续 blockLength 根（越界绕回），拼满 n 根。
      let value = 1;
      let peak = 1;
      let worstDrawdown = 0;
      let filled = 0;
      while (filled < n) {
        const start = Math.floor(random() * n);
        for (let offset = 0; offset < blockLength && filled < n; offset += 1) {
          const r = returns[(start + offset) % n] ?? 0;
          value *= 1 + r;
          if (value > peak) peak = value;
          const drawdown = peak > 0 ? value / peak - 1 : 0;
          if (drawdown < worstDrawdown) worstDrawdown = drawdown;
          filled += 1;
        }
      }
      finalReturns.push(value - 1);
      maxDrawdowns.push(worstDrawdown);
    }
    const returnQuantiles = MonteCarloResampler.quantiles(finalReturns);
    return {
      paths,
      blockLength,
      seed,
      samples: n,
      returnQuantiles,
      drawdownQuantiles: MonteCarloResampler.quantiles(maxDrawdowns),
      probLossPct: (finalReturns.filter((value) => value < 0).length / paths) * 100,
      probDrawdownOver20Pct: (maxDrawdowns.filter((value) => value < -0.2).length / paths) * 100,
      probDrawdownOver30Pct: (maxDrawdowns.filter((value) => value < -0.3).length / paths) * 100,
      medianFinalEquity: initialCapital * (1 + returnQuantiles.p50 / 100),
    };
  }
}
