/**
 * Sigmoid 动态天平仓位层（第二阶段，借 QuantSaaS Plan 的微观引擎机制，
 * 语义按本项目永续多空与固定仓位基线重新定义，不搬 A 股 ETF 资产三态）。
 *
 * 定位：独立仓位层，不是新策略——不产生入场/出场信号，只回答
 * 「已有入场信号时用多少保证金权重、持仓中要不要调仓」。
 * 开关默认关（设置页 sigmoidEnabled）；关时实盘与回测与加本层前完全一致，
 * 四个现有策略的信号规则零改动。
 *
 * 公式（任务定版，逐字实现）：
 *   TargetWeight = 1 / (1 + e^(β·Signal + γ·InventoryBias))
 * - TargetWeight ∈ (0,1)：目标保证金权重（保证金/权益口径，与实例
 *   positionFraction 同口径）。Signal=0 且无库存偏置时恰为 0.5，
 *   与现有固定 50% 仓位基线对齐——天平是围绕基线的平滑偏离，不是另起炉灶。
 * - Signal 为无量纲标量，符号约定（公式带 + 号，必须明示）：
 *   Signal = -BullishScore，多头证据越强 Signal 越负、TargetWeight 越高；
 *   空头持仓/入场时方向镜像（Signal = +BullishScore），同一公式对称适用。
 * - InventoryBias = CurrentWeight - 0.5（持仓中当前保证金权重偏离中枢的量，
 *   ∈[-0.5, 0.5]）：γ>0 时形成弹簧恢复力——仓位越重目标越被往下拉、
 *   越轻越被往上推，防权重在极端区长期漂移；γ=0 关闭弹簧。
 *   入场时无库存，InventoryBias 取 0（不因空仓把目标顶到上限，
 *   入场权重只由信号决定、围绕 50% 基线对称偏离）。
 * - β 激进系数：β 越大权重对信号越敏感（0=恒定 50% 中枢附近）；
 *   γ 库存偏置系数。两者与粉尘阈值都在设置页可调。
 *
 * Signal 归一化口径（只用截至信号根含的已收盘收盘价，无未来数据；
 * 实盘与回测同一函数、同一输入）：
 * - 波动尺 σ20 = 最近 20 根对数收益标准差（无量纲），所有特征先除以
 *   σ20·√窗口 做波动率归一化，跨币种/跨周期可迁移（无量纲计算）；
 * - 趋势偏离 trendBias = tanh( ln(close/MA120) / (σ20·√120) / 2 )：
 *   价格相对长期均线的位置，站上 MA120 越多越偏多；
 * - 动量 momentum = tanh( ln(close/close[-20]) / (σ20·√20) / 2 )；
 * - 均线结构 structure = tanh( ln(MA20/MA60) / (σ20·√20) / 2 )；
 * - BullishScore = 0.4·trendBias + 0.35·momentum + 0.25·structure ∈ (-1, 1)。
 *   tanh 压缩保证单特征极端值不主导合成信号。样本 <121 根或 σ20=0 时
 *   返回 null，调用方回退实例固定仓位并明示，不编造信号。
 *
 * 与 GARCH/Kelly/VaR 的组合口径（叠加顺序定版，入场与调仓一致）：
 *   ① 天平定目标：baseWeight = min(实例仓位上限, TargetWeight)
 *      ——实例 positionFraction 是用户给的仓位天花板，天平只能在其内
 *      平滑调制、绝不突破；强信号时贴近上限，弱信号时主动降仓。
 *   ② GARCH 波动缩放（只降不升，乘 baseWeight）；
 *   ③ Kelly 半 Kelly 上限取小（min）；
 *   ④ VaR 事前预检拦截（不缩量）。
 * ②③④ 即现有 EntrySizer 原顺序，本层只替换它的输入基数；
 * 任一层关闭时其余层口径不变。
 *
 * 粉尘过滤（楔形突破）：|TargetWeight - CurrentWeight| < 最小调仓阈值
 * （默认 5 个百分点）时不调仓——目标落在以当前权重为中心、半宽=阈值的
 * 楔形区内视为粉尘差异，突破楔形才下调仓单，省手续费与滑点。
 * 入场不受粉尘过滤影响（无仓位时权重差即入场权重本身）。
 */

/** Sigmoid 天平参数（设置页可调；enabled 默认关）。 */
export interface SigmoidBalanceSettings {
  /** 总开关：关=本层完全不参与定仓/调仓，行为与现状一致。 */
  enabled: boolean;
  /** β 激进系数（0~8）：信号→权重的敏感度，默认 2。 */
  beta: number;
  /** γ 库存偏置系数（0~8）：弹簧恢复力强度，默认 1。 */
  gamma: number;
  /** 最小调仓阈值（保证金权重百分点，0.5~30）：楔形半宽，默认 5。 */
  minRebalancePct: number;
}

/** 天平默认参数：开关关、β=2、γ=1、粉尘阈值 5 个百分点。 */
export const defaultSigmoidBalanceSettings: SigmoidBalanceSettings = {
  enabled: false,
  beta: 2,
  gamma: 1,
  minRebalancePct: 5,
};

/** 信号合成结果：三特征与合成分数，展示层与日志共用同一口径。 */
export interface SigmoidSignalSnapshot {
  /** 趋势偏离特征 ∈(-1,1)：ln(close/MA120) 波动归一化后 tanh 压缩。 */
  trendBias: number;
  /** 动量特征 ∈(-1,1)：20 根对数收益波动归一化后 tanh 压缩。 */
  momentum: number;
  /** 均线结构特征 ∈(-1,1)：ln(MA20/MA60) 波动归一化后 tanh 压缩。 */
  structure: number;
  /** 合成多头分数 ∈(-1,1)：0.4/0.35/0.25 加权，正=偏多。 */
  bullishScore: number;
  /** 参与计算的已收盘 K 线根数。 */
  bars: number;
}

/** 天平判定结果：目标权重、当前权重、是否调仓与中文说明。 */
export interface SigmoidBalanceDecision {
  /** 合成多头分数 ∈(-1,1)；样本不足为 null（回退固定仓位）。 */
  bullishScore: number | null;
  /** 公式里的 Signal（多头=-BullishScore，空头镜像）；样本不足为 null。 */
  signal: number | null;
  /** InventoryBias：持仓中 = 当前权重 - 0.5；入场无库存取 0。 */
  inventoryBias: number;
  /** 公式原始目标权重 ∈(0,1)（未封顶）；样本不足为 null。 */
  rawTargetWeight: number | null;
  /** 生效目标权重 = min(实例上限, 原始目标)；样本不足回退实例上限。 */
  targetWeight: number;
  /** 当前保证金权重（保证金/权益）；无仓位为 0。 */
  currentWeight: number;
  /** 目标-当前权重差（正=需加仓，负=需减仓）。 */
  weightDiff: number;
  /** 是否突破楔形粉尘区需要调仓（持仓中判定；入场恒为 false）。 */
  shouldRebalance: boolean;
  /** 调仓方向：add=加仓、reduce=减仓、none=不调。 */
  rebalanceSide: "add" | "reduce" | "none";
  /** 给日志/页面看的中文说明（口径明示，不静默）。 */
  note: string;
}

/**
 * Sigmoid 动态天平：纯函数无 IO、无状态。
 * 实盘（LiveTrader 入场定仓/持仓调仓）与回测（HistoryBacktestEngine）
 * 共用 evaluate/planEntry，输入都只含信号根及之前的已收盘收盘价。
 */
export class SigmoidBalanceLayer {
  /** 信号合成所需最少收盘价根数：MA120 预热 + 1。 */
  public static readonly MIN_BARS = 121;
  /** 波动尺窗口（根）：σ20 与动量窗口共用。 */
  private static readonly VOL_WINDOW = 20;

  /**
   * 合成归一化信号：三特征波动归一化 + tanh 压缩 + 加权。
   * @param closes 截至信号根（含）的已收盘收盘价，升序；只取尾部所需窗口，
   *   调用方传全历史也不会读到信号根之后的数据（防未来数据靠调用方切片，
   *   本函数只看数组尾部）。
   * @returns 样本不足（<121 根、含非正价格或 σ20=0）返回 null。
   */
  public static signalSnapshot(closes: number[]): SigmoidSignalSnapshot | null {
    const window = closes.filter((value) => Number.isFinite(value) && value > 0);
    if (window.length < SigmoidBalanceLayer.MIN_BARS) return null;
    const last = window[window.length - 1] as number;
    const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
    const ma20 = mean(window.slice(-20));
    const ma60 = mean(window.slice(-60));
    const ma120 = mean(window.slice(-120));
    // σ20：最近 20 根对数收益的标准差（无量纲波动尺）。
    const returns: number[] = [];
    for (let index = window.length - SigmoidBalanceLayer.VOL_WINDOW; index < window.length; index += 1) {
      const prev = window[index - 1] as number;
      const current = window[index] as number;
      returns.push(Math.log(current / prev));
    }
    const avgReturn = mean(returns);
    const sigma = Math.sqrt(returns.reduce((sum, value) => sum + (value - avgReturn) ** 2, 0) / returns.length);
    if (!(sigma > 0) || !(ma20 > 0) || !(ma60 > 0) || !(ma120 > 0)) return null;
    const close20Ago = window[window.length - 1 - SigmoidBalanceLayer.VOL_WINDOW] as number;
    // 三特征统一口径：对数偏离 / (σ·√窗口) 得到 z 分数，再 /2 后 tanh 压缩到 (-1,1)。
    const trendBias = Math.tanh(Math.log(last / ma120) / (sigma * Math.sqrt(120)) / 2);
    const momentum = Math.tanh(Math.log(last / close20Ago) / (sigma * Math.sqrt(20)) / 2);
    const structure = Math.tanh(Math.log(ma20 / ma60) / (sigma * Math.sqrt(20)) / 2);
    const bullishScore = 0.4 * trendBias + 0.35 * momentum + 0.25 * structure;
    return { trendBias, momentum, structure, bullishScore, bars: window.length };
  }

  /**
   * 公式本体：TargetWeight = 1 / (1 + e^(β·Signal + γ·InventoryBias))。
   * 指数钳制在 [-30, 30] 防 e^x 溢出且保证权重严格落在 (0,1)（差 < 1e-13，可忽略）。
   */
  public static targetWeight(signal: number, inventoryBias: number, beta: number, gamma: number): number {
    const exponent = Math.max(-30, Math.min(30, beta * signal + gamma * inventoryBias));
    return 1 / (1 + Math.exp(exponent));
  }

  /**
   * 天平判定：给定收盘价序列、当前权重与实例上限，算目标权重与调仓决定。
   * @param side 仓位/入场方向：long 用 Signal=-BullishScore，short 镜像。
   * @param currentWeight 当前保证金权重（保证金/权益）；无仓位传 0。
   * @param instanceCap 实例仓位上限（positionFraction）：生效目标不突破它。
   * @param holding 是否持仓中：true 才做楔形粉尘判定，入场传 false。
   */
  public static evaluate(input: {
    closes: number[];
    side: "long" | "short";
    currentWeight: number;
    instanceCap: number;
    settings: SigmoidBalanceSettings;
    holding: boolean;
  }): SigmoidBalanceDecision {
    const { settings } = input;
    const cap = Math.max(0, Math.min(1, input.instanceCap));
    const currentWeight = Math.max(0, Math.min(1, Number.isFinite(input.currentWeight) ? input.currentWeight : 0));
    const inventoryBias = input.holding ? currentWeight - 0.5 : 0;
    const snapshot = SigmoidBalanceLayer.signalSnapshot(input.closes);
    if (!snapshot) {
      return {
        bullishScore: null, signal: null, inventoryBias,
        rawTargetWeight: null, targetWeight: cap, currentWeight,
        weightDiff: cap - currentWeight, shouldRebalance: false, rebalanceSide: "none",
        note: `Sigmoid 天平样本不足（需 ≥${SigmoidBalanceLayer.MIN_BARS} 根已收盘 K 线），回退实例固定仓位 ${(cap * 100).toFixed(1)}%`,
      };
    }
    // 符号约定：公式带 + 号，多头证据越强 Signal 必须越负目标才越高；空头镜像。
    const signal = input.side === "long" ? -snapshot.bullishScore : snapshot.bullishScore;
    const rawTargetWeight = SigmoidBalanceLayer.targetWeight(signal, inventoryBias, settings.beta, settings.gamma);
    const targetWeight = Math.min(cap, rawTargetWeight);
    const weightDiff = targetWeight - currentWeight;
    const threshold = Math.max(0, settings.minRebalancePct) / 100;
    // 楔形粉尘过滤：差异落在 ±阈值楔形区内不调仓，突破才调。
    const shouldRebalance = input.holding && Math.abs(weightDiff) > 0 && Math.abs(weightDiff) >= threshold;
    const rebalanceSide = !shouldRebalance ? "none" : weightDiff > 0 ? "add" : "reduce";
    const note = `Sigmoid 天平：多头分数 ${snapshot.bullishScore.toFixed(2)}`
      + `（趋势偏离 ${snapshot.trendBias.toFixed(2)}/动量 ${snapshot.momentum.toFixed(2)}/均线结构 ${snapshot.structure.toFixed(2)}）`
      + `，Signal ${signal.toFixed(2)}、库存偏置 ${inventoryBias.toFixed(2)}`
      + `，目标权重 ${(targetWeight * 100).toFixed(1)}%（原始 ${(rawTargetWeight * 100).toFixed(1)}%`
      + `${rawTargetWeight > cap ? `，已封顶实例上限 ${(cap * 100).toFixed(1)}%` : ""}）`
      + `，当前权重 ${(currentWeight * 100).toFixed(1)}%`
      + (input.holding
        ? shouldRebalance
          ? `，差 ${(weightDiff * 100).toFixed(1)} 个百分点突破粉尘阈值 ${settings.minRebalancePct}，${rebalanceSide === "add" ? "加仓" : "减仓"}调仓`
          : `，差 ${(weightDiff * 100).toFixed(1)} 个百分点在粉尘楔形区（±${settings.minRebalancePct}）内，不调仓`
        : "");
    return {
      bullishScore: snapshot.bullishScore, signal, inventoryBias,
      rawTargetWeight, targetWeight, currentWeight, weightDiff,
      shouldRebalance, rebalanceSide, note,
    };
  }
}
