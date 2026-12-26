/**
 * GA 遗传算子：采样、锦标赛选择、均匀交叉、加性高斯变异（变异斜坡）。
 * 全部作用于归一化 [0,1] 基因向量，与参数量纲无关；
 * 随机源注入 SeededRandom，保证同种子可复现。
 */
import { SeededRandom } from "./seeded-random.js";

/** 一个个体：基因 + 适应度（未评估为 null）。 */
export interface Individual {
  gene: number[];
  fitness: number | null;
  fatal: boolean;
}

export class GeneticOperators {
  public constructor(private readonly random: SeededRandom) {}

  /** 均匀采样一个随机个体。 */
  public sample(dimension: number): Individual {
    return { gene: Array.from({ length: dimension }, () => this.random.next()), fitness: null, fatal: false };
  }

  /**
   * 锦标赛选择：随机抽 size 个个体取适应度最高者。
   * 选择压力适中，不像轮盘赌被单个超级个体瞬间统治（防早熟）。
   */
  public tournament(population: Individual[], size = 3): Individual {
    let best: Individual | null = null;
    for (let index = 0; index < size; index += 1) {
      const candidate = population[this.random.intBelow(population.length)]!;
      if (!best || (candidate.fitness ?? -Infinity) > (best.fitness ?? -Infinity)) best = candidate;
    }
    return best!;
  }

  /** 均匀交叉：每维以 50% 概率取父本 A 或 B，适合维度间弱耦合的参数空间。 */
  public uniformCrossover(a: number[], b: number[]): number[] {
    return a.map((value, index) => (this.random.next() < 0.5 ? value : b[index]!));
  }

  /**
   * 加性高斯变异：每维以 mutationRate 概率加 N(0, sigma) 扰动并钳到 [0,1]。
   * sigma 由变异斜坡控制（前期大探索、后期小精修）。
   */
  public gaussianMutate(gene: number[], mutationRate: number, sigma: number): number[] {
    return gene.map((value) => {
      if (this.random.next() >= mutationRate) return value;
      return Math.min(1, Math.max(0, value + this.random.gaussian() * sigma));
    });
  }

  /**
   * 变异斜坡：sigma 随代数从 startSigma 线性衰减到 endSigma。
   * 前期大步探索防早熟收敛，后期小步精修最优邻域。
   */
  public static mutationSigma(generation: number, generations: number, startSigma = 0.25, endSigma = 0.05): number {
    if (generations <= 1) return endSigma;
    const progress = Math.min(1, Math.max(0, generation / (generations - 1)));
    return startSigma + (endSigma - startSigma) * progress;
  }
}
