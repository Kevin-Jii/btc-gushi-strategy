/**
 * 基因空间：每种策略类型可进化参数的定义、编解码与结构约束修复。
 *
 * 设计口径：
 * - 基因内部用归一化 [0,1] 向量，采样/交叉/变异与量纲无关；
 *   解码时按维度范围映射回实例字段真实值（整数维度取整）。
 * - 维度压到 ≤8（评估报告防过拟合建议）；杠杆、方向、标的、周期不进化，
 *   杠杆是风险放大器不是 Alpha 来源，进化它只会选出高杠杆幸运参数。
 * - EMA+分型止盈 15%/止损 10% 定版锁定，绝不进基因；该类型只进化仓位比例。
 * - 结构约束在解码后修复：葛氏快<中<慢、OU 出场 z<入场 z，
 *   保证任何基因都解码成合法实例参数，不产生评估期报错个体。
 */
import type { StrategyInstance, StrategyType } from "../strategies/strategy-instance.js";
import type { GeneDefinition } from "./evolution-types.js";

/** 各策略类型的基因定义（字段名与 StrategyInstance 同名，解码直写）。 */
const GENE_DEFINITIONS: Record<StrategyType, GeneDefinition[]> = {
  "gushi-ma": [
    { field: "gushiFastMA", label: "快线周期", min: 5, max: 40, integer: true, format: "raw" },
    { field: "gushiMidMA", label: "中线周期", min: 30, max: 90, integer: true, format: "raw" },
    { field: "gushiSlowMA", label: "慢线周期", min: 80, max: 200, integer: true, format: "raw" },
    { field: "gushiVolumeMultiplier", label: "量能确认倍数", min: 0.8, max: 2, integer: false, format: "raw" },
    { field: "gushiG4BiasThreshold", label: "G4 乖离阈值", min: 0.03, max: 0.2, integer: false, format: "pct" },
    { field: "positionFraction", label: "仓位比例", min: 0.1, max: 1, integer: false, format: "pct" },
    { field: "stopLossPct", label: "固定止损", min: 0.03, max: 0.2, integer: false, format: "pct" },
    { field: "trailingStopPct", label: "移动止损回撤", min: 0.03, max: 0.2, integer: false, format: "pct" },
  ],
  "macd-kdj-momentum": [
    { field: "macdKdjVolumeMultiplier", label: "量能确认倍数", min: 0.8, max: 2.5, integer: false, format: "raw" },
    { field: "macdKdjKdjOversold", label: "K 超卖阈值", min: 10, max: 60, integer: false, format: "raw" },
    { field: "macdKdjJOversold", label: "J 超卖阈值", min: 0, max: 50, integer: false, format: "raw" },
    { field: "positionFraction", label: "仓位比例", min: 0.1, max: 1, integer: false, format: "pct" },
  ],
  "ou-mean-reversion": [
    { field: "ouLookbackBars", label: "OU 回望窗口", min: 30, max: 150, integer: true, format: "raw" },
    { field: "ouEntryZ", label: "OU 入场 z", min: 1, max: 3.5, integer: false, format: "raw" },
    { field: "ouExitZ", label: "OU 出场 z", min: -0.5, max: 1, integer: false, format: "raw" },
    { field: "ouMaxHalfLifeBars", label: "OU 半衰期上限", min: 10, max: 80, integer: false, format: "raw" },
    { field: "positionFraction", label: "仓位比例", min: 0.1, max: 1, integer: false, format: "pct" },
    { field: "stopLossPct", label: "固定止损", min: 0.03, max: 0.2, integer: false, format: "pct" },
    { field: "trailingStopPct", label: "移动止损回撤", min: 0.03, max: 0.2, integer: false, format: "pct" },
  ],
  "ema-fractal": [
    // 止盈 15%/止损 10% 锁定不进基因；EMA 周期与分型规则定版不进化，
    // 只进化仓位比例（单维度，页面明示该类型进化空间有限）。
    { field: "positionFraction", label: "仓位比例", min: 0.1, max: 1, integer: false, format: "pct" },
  ],
};

export class GeneSpace {
  public constructor(public readonly type: StrategyType) {}

  /** 本类型基因定义（副本，调用方改动不污染定义表）。 */
  public definitions(): GeneDefinition[] {
    return GENE_DEFINITIONS[this.type].map((item) => ({ ...item }));
  }

  /** 基因维度数。 */
  public get dimension(): number {
    return GENE_DEFINITIONS[this.type].length;
  }

  /** 把实例当前参数编码成归一化基因（基线个体/对比用），越界值钳到 [0,1]。 */
  public encode(instance: StrategyInstance): number[] {
    const record = instance as unknown as Record<string, unknown>;
    return GENE_DEFINITIONS[this.type].map((def) => {
      const value = Number(record[def.field]);
      if (!Number.isFinite(value)) return 0.5;
      return Math.min(1, Math.max(0, (value - def.min) / (def.max - def.min)));
    });
  }

  /**
   * 归一化基因解码为实例参数包（字段名 -> 真实值），含结构约束修复：
   * 葛氏均线强制快<中<慢（逐级抬升）、OU 出场 z 强制小于入场 z。
   */
  public decode(gene: number[]): Record<string, number> {
    const params: Record<string, number> = {};
    GENE_DEFINITIONS[this.type].forEach((def, index) => {
      const unit = Math.min(1, Math.max(0, gene[index] ?? 0.5));
      let value = def.min + unit * (def.max - def.min);
      if (def.integer) value = Math.round(value);
      // 浮点参数保留 6 位小数，避免指纹与展示被长尾小数污染。
      else value = Math.round(value * 1e6) / 1e6;
      params[def.field] = value;
    });
    if (this.type === "gushi-ma") {
      // 均线顺序修复：中线至少快线+5，慢线至少中线+10（仍在校验上限 500 内）。
      params.gushiMidMA = Math.max(params.gushiMidMA!, params.gushiFastMA! + 5);
      params.gushiSlowMA = Math.max(params.gushiSlowMA!, params.gushiMidMA! + 10);
    }
    if (this.type === "ou-mean-reversion" && params.ouExitZ! >= params.ouEntryZ!) {
      params.ouExitZ = Math.round((params.ouEntryZ! - 0.1) * 1e6) / 1e6;
    }
    return params;
  }

  /** 把解码参数应用到实例副本（评估/晋升用），原实例不被改动。 */
  public applyTo(instance: StrategyInstance, gene: number[]): StrategyInstance {
    return { ...instance, ...this.decode(gene) } as StrategyInstance;
  }

  /**
   * 基因指纹：解码参数的稳定字符串，指纹缓存去重用。
   * 用解码后真实值（整数取整后）而非归一化原值，两个基因映射到
   * 同一组真实参数时只评估一次。
   */
  public fingerprint(gene: number[]): string {
    const params = this.decode(gene);
    return GENE_DEFINITIONS[this.type]
      .map((def) => `${def.field}=${params[def.field]}`)
      .join("|");
  }
}
