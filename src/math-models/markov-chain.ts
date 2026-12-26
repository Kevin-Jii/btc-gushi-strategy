/**
 * 马尔可夫概率矩阵模型（线性代数强绑定矩阵概率模型）。
 *
 * 思路：把每根已收盘 K 线的对数收益率离散化成 5 个状态
 * （大跌/小跌/横盘/小涨/大涨，阈值按收益标准差 σ 的倍数切分），
 * 统计历史状态转移计数，行归一化得到转移概率矩阵 P（每行和为 1）。
 * 在此之上做纯线性代数运算：
 * - 稳态分布 π：满足 πP = π 的左特征向量，幂迭代求解（长期各状态占比）；
 * - n 步转移：当前状态向量乘 P^n（向量迭代等价矩阵幂），得未来第 n 根各状态概率；
 * - 期望收益：各状态历史平均收益与 n 步概率向量做内积并逐根累加；
 * - 持仓分析：以转移矩阵为状态机、历史同状态收益为抽样池做蒙特卡洛路径，
 *   估计止损/止盈谁先触发（吸收边界近似，口径在结果 note 里明示）。
 *
 * 定位：只分析展示、喂 AI 上下文，绝不自动下单、不改策略信号。
 * 样本不足（收益样本 < 60）时 sufficient=false 并明示，不编造矩阵。
 * 平滑：转移计数加 Laplace 平滑 α=1，避免零概率行让稳态/幂迭代退化，
 * 页面与 AI 引用时须知这是平滑后概率而非原始频率。
 */

/** 状态数固定 5：大跌/小跌/横盘/小涨/大涨。 */
export const MARKOV_STATE_COUNT = 5;
/** 状态中文标签（下标 0..4 与矩阵行列一一对应）。 */
export const MARKOV_STATE_LABELS = ["大跌", "小跌", "横盘", "小涨", "大涨"] as const;
/** 离散化阈值（σ 倍数）：收益 < -1σ 大跌，-1σ~-0.25σ 小跌，±0.25σ 横盘，0.25σ~1σ 小涨，>1σ 大涨。 */
export const MARKOV_SIGMA_CUTS = [-1, -0.25, 0.25, 1] as const;
/** 最少收益样本：低于此数矩阵每行平均转移太少，只明示样本不足不给结论。 */
export const MARKOV_MIN_RETURNS = 60;
/** Laplace 平滑 α：每格计数 +α 后再行归一化。 */
export const MARKOV_LAPLACE_ALPHA = 1;

/** n 步展望：未来第 steps 根的状态分布与涨跌汇总。 */
export interface MarkovHorizon {
  steps: number;
  /** 第 steps 根落在各状态的概率（和为 1）。 */
  probabilities: number[];
  /** 涨（小涨+大涨）/ 跌（大跌+小跌）/ 横盘概率。 */
  upProbability: number;
  downProbability: number;
  flatProbability: number;
  /** 未来 steps 根累计期望收益（%，逐根期望内积累加的近似）。 */
  expectedReturnPct: number;
}

/** 马尔可夫快照：矩阵、稳态、当前状态与多步展望（状态推送与 AI 共用口径）。 */
export interface MarkovSnapshot {
  /** 样本是否足够（收益样本 >= MARKOV_MIN_RETURNS）。 */
  sufficient: boolean;
  /** 参与计算的已收盘 K 线根数 / 收益样本数。 */
  bars: number;
  returns: number;
  /** 收益标准差（单根 %），离散化阈值的基准；样本不足为 null。 */
  sigmaPct: number | null;
  /** 4 个状态切分阈值（单根收益 %，升序）；样本不足为空数组。 */
  thresholdsPct: number[];
  stateLabels: string[];
  /** 各状态历史平均单根收益（%）；无样本状态为 0。 */
  stateMeanReturnPct: number[];
  /** 各状态历史出现次数。 */
  stateCounts: number[];
  /** 转移计数矩阵（原始计数，未平滑）。 */
  countMatrix: number[][];
  /** 转移概率矩阵 P（Laplace 平滑后行归一化，每行和为 1）。 */
  transitionMatrix: number[][];
  /** 稳态分布 π（长期各状态占比，和为 1）；样本不足为空数组。 */
  stationary: number[];
  /** 当前状态下标 0..4（最近一根已收盘收益所属状态）；样本不足为 null。 */
  currentState: number | null;
  currentStateLabel: string | null;
  /** 最近一根已收盘单根收益（%）。 */
  currentReturnPct: number | null;
  /** 下一根各状态概率（当前状态行）；样本不足为空数组。 */
  nextProbabilities: number[];
  /** 多步展望（1/3/5/10 根）。 */
  horizons: MarkovHorizon[];
  /** 口径说明（平滑、阈值、样本），页面与 AI 直接展示不猜。 */
  note: string;
}

/** 持仓分析输入：方向/入场/现价/止损价/假设止盈价。 */
export interface MarkovPositionInput {
  side: "long" | "short";
  entryPrice: number;
  markPrice: number;
  quantity: number;
  /** 止损价（策略固定/移动止损近似）；无止损口径传 null 则不算先触发。 */
  stopPrice: number | null;
  /** 假设止盈价（系统无固定止盈时由调用方按约定倍数给并明示）；null 不算。 */
  takeProfitPrice: number | null;
}

/** 持仓马尔可夫分析：未来涨跌概率、期望收益、止损/止盈先触发概率。 */
export interface MarkovPositionAnalysis {
  side: "long" | "short";
  entryPrice: number;
  markPrice: number;
  quantity: number;
  /** 当前浮动收益（%）：多头 (现价/入场-1)，空头取反。 */
  unrealizedPct: number;
  /** 未来 10 根价格上涨/下跌概率（蒙特卡洛路径终点口径）。 */
  upProbability10: number;
  downProbability10: number;
  /** 未来 10 根持仓方向期望收益（%，路径终点均值）。 */
  expectedReturnPct10: number;
  stopPrice: number | null;
  takeProfitPrice: number | null;
  /** 50 根内止损先触发 / 止盈先触发 / 两者都未触发概率（和为 1）；无边界为 null。 */
  stopFirstProbability: number | null;
  takeProfitFirstProbability: number | null;
  neitherProbability: number | null;
  /** 蒙特卡洛路径数与步数（口径明示）。 */
  paths: number;
  horizonBars: number;
  note: string;
}

/** 确定性伪随机（mulberry32）：同数据同结果，页面刷新不跳数、单测可复现。 */
class SeededRandom {
  private state: number;
  public constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** 返回 [0,1) 均匀随机数。 */
  public next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

/**
 * 马尔可夫链模型（纯逻辑无 IO，可单测）。
 * estimate() 从收盘价序列建矩阵；analyzePosition() 在快照之上做持仓路径模拟。
 */
export class MarkovChainModel {
  /**
   * 从已收盘收盘价序列估计转移矩阵。
   * closes 只取最近 lookbackBars 根；收益用对数收益 ln(close_t/close_{t-1})。
   */
  public static estimate(closes: readonly number[], lookbackBars = 300): MarkovSnapshot {
    const clean = closes.filter((value) => Number.isFinite(value) && value > 0).slice(-Math.max(2, lookbackBars));
    const returns: number[] = [];
    for (let i = 1; i < clean.length; i += 1) {
      returns.push(Math.log(clean[i]! / clean[i - 1]!));
    }
    const base: MarkovSnapshot = {
      sufficient: false,
      bars: clean.length,
      returns: returns.length,
      sigmaPct: null,
      thresholdsPct: [],
      stateLabels: [...MARKOV_STATE_LABELS],
      stateMeanReturnPct: [],
      stateCounts: [],
      countMatrix: [],
      transitionMatrix: [],
      stationary: [],
      currentState: null,
      currentStateLabel: null,
      currentReturnPct: returns.length > 0 ? returns[returns.length - 1]! * 100 : null,
      nextProbabilities: [],
      horizons: [],
      note: `样本不足：马尔可夫矩阵需要至少 ${MARKOV_MIN_RETURNS} 个收益样本，当前 ${returns.length} 个`,
    };
    if (returns.length < MARKOV_MIN_RETURNS) return base;

    const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length;
    const sigma = Math.sqrt(variance);
    if (!(sigma > 0)) {
      return { ...base, note: "样本波动为零（价格无变化），无法离散化状态" };
    }
    const thresholds = MARKOV_SIGMA_CUTS.map((cut) => cut * sigma);
    const states = returns.map((value) => MarkovChainModel.stateOf(value, thresholds));

    const countMatrix = Array.from({ length: MARKOV_STATE_COUNT }, () => new Array<number>(MARKOV_STATE_COUNT).fill(0));
    const stateCounts = new Array<number>(MARKOV_STATE_COUNT).fill(0);
    const stateReturnSums = new Array<number>(MARKOV_STATE_COUNT).fill(0);
    for (let i = 0; i < states.length; i += 1) {
      stateCounts[states[i]!]! += 1;
      stateReturnSums[states[i]!]! += returns[i]!;
      if (i > 0) countMatrix[states[i - 1]!]![states[i]!]! += 1;
    }
    // Laplace 平滑后行归一化：每行和严格为 1（浮点误差在 1e-15 量级）。
    const transitionMatrix = countMatrix.map((row) => {
      const smoothed = row.map((count) => count + MARKOV_LAPLACE_ALPHA);
      const total = smoothed.reduce((sum, value) => sum + value, 0);
      return smoothed.map((value) => value / total);
    });
    const stateMeanReturnPct = stateCounts.map((count, index) =>
      count > 0 ? (stateReturnSums[index]! / count) * 100 : 0,
    );
    const stationary = MarkovChainModel.stationaryDistribution(transitionMatrix);
    const currentState = states[states.length - 1]!;
    const horizons = [1, 3, 5, 10].map((steps) =>
      MarkovChainModel.horizon(transitionMatrix, currentState, steps, stateMeanReturnPct),
    );
    return {
      sufficient: true,
      bars: clean.length,
      returns: returns.length,
      sigmaPct: sigma * 100,
      thresholdsPct: thresholds.map((value) => value * 100),
      stateLabels: [...MARKOV_STATE_LABELS],
      stateMeanReturnPct,
      stateCounts,
      countMatrix,
      transitionMatrix,
      stationary,
      currentState,
      currentStateLabel: MARKOV_STATE_LABELS[currentState]!,
      currentReturnPct: returns[returns.length - 1]! * 100,
      nextProbabilities: [...transitionMatrix[currentState]!],
      horizons,
      note: `近 ${clean.length} 根已收盘 K 线、${returns.length} 个对数收益样本；阈值按 σ=${(sigma * 100).toFixed(2)}% 的倍数切分；转移概率含 Laplace 平滑 α=${MARKOV_LAPLACE_ALPHA}；只分析展示，不自动下单`,
    };
  }

  /** 收益落入哪个状态：与 4 个阈值逐个比较（< 阈值归低状态）。 */
  public static stateOf(logReturn: number, thresholds: readonly number[]): number {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (logReturn < thresholds[i]!) return i;
    }
    return MARKOV_STATE_COUNT - 1;
  }

  /**
   * 稳态分布 π：幂迭代 π_{k+1} = π_k P，直到 L1 变化 < 1e-12 或 1000 次。
   * 平滑保证 P 每格 > 0，链不可约非周期，幂迭代必收敛到唯一稳态。
   */
  public static stationaryDistribution(matrix: readonly (readonly number[])[]): number[] {
    const size = matrix.length;
    let vector = new Array<number>(size).fill(1 / size);
    for (let iteration = 0; iteration < 1000; iteration += 1) {
      const next = MarkovChainModel.multiplyVectorMatrix(vector, matrix);
      const delta = next.reduce((sum, value, index) => sum + Math.abs(value - vector[index]!), 0);
      vector = next;
      if (delta < 1e-12) break;
    }
    const total = vector.reduce((sum, value) => sum + value, 0);
    return vector.map((value) => value / total);
  }

  /** 行向量 × 矩阵（分布推进一步）。 */
  public static multiplyVectorMatrix(
    vector: readonly number[],
    matrix: readonly (readonly number[])[],
  ): number[] {
    const size = matrix.length;
    const out = new Array<number>(size).fill(0);
    for (let i = 0; i < size; i += 1) {
      if (vector[i] === 0) continue;
      for (let j = 0; j < size; j += 1) out[j]! += vector[i]! * matrix[i]![j]!;
    }
    return out;
  }

  /**
   * n 步展望：从当前状态的单位向量出发迭代乘 P 共 steps 次（等价 P^steps 的行），
   * 期望收益逐根用「该根分布 · 各状态平均收益」内积累加。
   */
  public static horizon(
    matrix: readonly (readonly number[])[],
    currentState: number,
    steps: number,
    stateMeanReturnPct: readonly number[],
  ): MarkovHorizon {
    let distribution = new Array<number>(MARKOV_STATE_COUNT).fill(0);
    distribution[currentState] = 1;
    let expectedReturnPct = 0;
    for (let step = 0; step < steps; step += 1) {
      distribution = MarkovChainModel.multiplyVectorMatrix(distribution, matrix);
      expectedReturnPct += distribution.reduce(
        (sum, probability, index) => sum + probability * (stateMeanReturnPct[index] ?? 0),
        0,
      );
    }
    return {
      steps,
      probabilities: distribution,
      upProbability: distribution[3]! + distribution[4]!,
      downProbability: distribution[0]! + distribution[1]!,
      flatProbability: distribution[2]!,
      expectedReturnPct,
    };
  }

  /**
   * 持仓路径模拟：状态按转移矩阵抽样、每步收益从该状态历史收益池有放回抽样，
   * 价格路径逐根推进并检查止损/止盈边界谁先触发（吸收边界近似）。
   * 口径：只在收盘价上判触发（不含盘中插针）、不计手续费/资金费率/滑点；
   * 种子固定，同数据同结果。样本不足或价格非法返回 null。
   */
  public static analyzePosition(
    closes: readonly number[],
    snapshot: MarkovSnapshot,
    position: MarkovPositionInput,
    options?: { paths?: number; horizonBars?: number; seed?: number },
  ): MarkovPositionAnalysis | null {
    if (!snapshot.sufficient || snapshot.currentState === null) return null;
    if (!(position.entryPrice > 0) || !(position.markPrice > 0)) return null;
    const paths = Math.max(100, Math.min(20000, Math.floor(options?.paths ?? 4000)));
    const horizonBars = Math.max(1, Math.min(500, Math.floor(options?.horizonBars ?? 50)));
    const random = new SeededRandom(options?.seed ?? 20261226);

    // 重建各状态历史收益池（与 estimate 同口径：近 bars 根、σ 阈值）。
    const clean = closes.filter((value) => Number.isFinite(value) && value > 0).slice(-snapshot.bars);
    const thresholds = snapshot.thresholdsPct.map((value) => value / 100);
    const pools: number[][] = Array.from({ length: MARKOV_STATE_COUNT }, () => []);
    for (let i = 1; i < clean.length; i += 1) {
      const logReturn = Math.log(clean[i]! / clean[i - 1]!);
      pools[MarkovChainModel.stateOf(logReturn, thresholds)]!.push(logReturn);
    }
    if (pools.some((pool) => pool.length === 0)) return null;

    const direction = position.side === "long" ? 1 : -1;
    const stop = position.stopPrice !== null && position.stopPrice > 0 ? position.stopPrice : null;
    const takeProfit = position.takeProfitPrice !== null && position.takeProfitPrice > 0 ? position.takeProfitPrice : null;
    let up10 = 0;
    let down10 = 0;
    let returnSum10 = 0;
    let stopFirst = 0;
    let takeProfitFirst = 0;
    let neither = 0;
    for (let path = 0; path < paths; path += 1) {
      let state = snapshot.currentState;
      let price = position.markPrice;
      let priceAt10 = position.markPrice;
      let outcome: "stop" | "takeProfit" | null = null;
      for (let step = 1; step <= horizonBars; step += 1) {
        state = MarkovChainModel.sampleState(snapshot.transitionMatrix[state]!, random.next());
        const pool = pools[state]!;
        const logReturn = pool[Math.min(pool.length - 1, Math.floor(random.next() * pool.length))]!;
        price *= Math.exp(logReturn);
        if (step === Math.min(10, horizonBars)) priceAt10 = price;
        if (outcome === null && (stop !== null || takeProfit !== null)) {
          const hitStop = stop !== null && (direction > 0 ? price <= stop : price >= stop);
          const hitTakeProfit = takeProfit !== null && (direction > 0 ? price >= takeProfit : price <= takeProfit);
          // 同一根同时越界按止损优先（保守口径）。
          if (hitStop) outcome = "stop";
          else if (hitTakeProfit) outcome = "takeProfit";
        }
      }
      const return10 = (priceAt10 / position.markPrice - 1) * direction;
      returnSum10 += return10;
      if (priceAt10 > position.markPrice) up10 += 1;
      else if (priceAt10 < position.markPrice) down10 += 1;
      if (outcome === "stop") stopFirst += 1;
      else if (outcome === "takeProfit") takeProfitFirst += 1;
      else neither += 1;
    }
    const hasBarriers = stop !== null || takeProfit !== null;
    return {
      side: position.side,
      entryPrice: position.entryPrice,
      markPrice: position.markPrice,
      quantity: position.quantity,
      unrealizedPct: (position.markPrice / position.entryPrice - 1) * direction * 100,
      upProbability10: up10 / paths,
      downProbability10: down10 / paths,
      expectedReturnPct10: (returnSum10 / paths) * 100,
      stopPrice: stop,
      takeProfitPrice: takeProfit,
      stopFirstProbability: hasBarriers ? stopFirst / paths : null,
      takeProfitFirstProbability: hasBarriers ? takeProfitFirst / paths : null,
      neitherProbability: hasBarriers ? neither / paths : null,
      paths,
      horizonBars,
      note: `蒙特卡洛 ${paths} 条路径 × ${horizonBars} 根：状态按转移矩阵抽样、收益从同状态历史池抽样；只在收盘价判止损/止盈触发，不计手续费/资金费率/滑点；只分析不下单`,
    };
  }

  /** 按概率行抽样下一个状态（轮盘赌）。 */
  private static sampleState(probabilities: readonly number[], uniform: number): number {
    let cumulative = 0;
    for (let i = 0; i < probabilities.length; i += 1) {
      cumulative += probabilities[i]!;
      if (uniform < cumulative) return i;
    }
    return probabilities.length - 1;
  }
}
