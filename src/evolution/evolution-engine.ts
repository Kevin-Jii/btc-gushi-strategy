/**
 * GA 进化引擎：种群初始化（含基线个体）→ 坩埚评估 → 锦标赛选择 /
 * 均匀交叉 / 高斯变异（斜坡）/ 精英保留 → 早停，产出最优挑战者基因。
 *
 * 纪律：
 * - 只评估不下单、不改实例；产出挑战者后由人工晋升（见 EvolutionService）。
 * - 指纹缓存去重：同组真实参数只评估一次，缓存命中计入进度。
 * - 每评估一个个体让出事件循环（setImmediate），进化期间仪表盘不卡死；
 *   单线程顺序评估（回测 CPU 密集，worker 并发留待后续阶段）。
 * - 早停：连续 patience 代最优适应度无实质改善则停，省算力防过拟合深挖。
 */
import type { Candle } from "../data/types.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { CrucibleFitnessEvaluator, type CrucibleWindows } from "./crucible-fitness.js";
import type {
  CrucibleFitness, EvolutionGenerationStat, EvolutionRunOptions,
} from "./evolution-types.js";
import { GeneSpace } from "./gene-space.js";
import { GeneticOperators, type Individual } from "./genetic-operators.js";
import { SeededRandom } from "./seeded-random.js";

/** 进度回调：每代结束与每个个体评估后调用，服务层据此更新任务状态。 */
export type EvolutionProgress = (progress: {
  generation: number;
  evaluatedIndividuals: number;
  bestFitness: number | null;
  generationStats: EvolutionGenerationStat[];
}) => void;

/** 进化运行结果：最优基因与全过程统计（挑战者组装在服务层）。 */
export interface EvolutionRunResult {
  bestGene: number[];
  bestFitness: CrucibleFitness;
  baselineFitness: CrucibleFitness;
  generationStats: EvolutionGenerationStat[];
  generationsRun: number;
  evaluatedIndividuals: number;
  cacheHits: number;
  windows: CrucibleWindows;
  evaluator: CrucibleFitnessEvaluator;
}

export class EvolutionEngine {
  /** 精英保留数：每代最优个体原样进入下一代，防最优基因被变异毁掉。 */
  private static readonly ELITE_COUNT = 4;
  /** 交叉概率：其余直接复制父本再变异。 */
  private static readonly CROSSOVER_RATE = 0.8;
  /** 每维变异概率。 */
  private static readonly MUTATION_RATE = 0.3;
  /** 早停耐心：连续这么多代无实质改善则停。 */
  private static readonly EARLY_STOP_PATIENCE = 4;
  /** 实质改善阈值（百分点）。 */
  private static readonly IMPROVEMENT_EPSILON = 0.01;

  public constructor(
    private readonly instance: StrategyInstance,
    private readonly candles: Candle[],
    private readonly interval: string,
    private readonly options: EvolutionRunOptions,
  ) {}

  /** 校验进化参数，非法直接抛中文错误，不静默修正。 */
  public static validateOptions(raw: Partial<EvolutionRunOptions>): EvolutionRunOptions {
    const populationSize = raw.populationSize ?? 32;
    const generations = raw.generations ?? 10;
    const fatalDrawdownPct = raw.fatalDrawdownPct ?? 60;
    const seed = raw.seed ?? 42;
    if (!Number.isInteger(populationSize) || populationSize < 8 || populationSize > 200) {
      throw new Error("种群大小必须是 8 到 200 之间的整数（默认 32）");
    }
    if (!Number.isInteger(generations) || generations < 2 || generations > 50) {
      throw new Error("代数必须是 2 到 50 之间的整数（默认 10）");
    }
    if (!Number.isFinite(fatalDrawdownPct) || fatalDrawdownPct < 10 || fatalDrawdownPct > 95) {
      throw new Error("fatal 回撤硬否决阈值必须在 10% 到 95% 之间（默认 60%）");
    }
    if (!Number.isInteger(seed)) throw new Error("随机种子必须是整数");
    return { populationSize, generations, fatalDrawdownPct, seed };
  }

  /** 运行进化。onProgress 可选，服务层用来刷新页面进度。 */
  public async run(onProgress?: EvolutionProgress): Promise<EvolutionRunResult> {
    const { populationSize, generations, fatalDrawdownPct, seed } = this.options;
    const geneSpace = new GeneSpace(this.instance.type);
    const random = new SeededRandom(seed);
    const operators = new GeneticOperators(random);
    const evaluator = new CrucibleFitnessEvaluator(this.candles, this.interval, fatalDrawdownPct);
    const windows = evaluator.splitWindows();

    // 指纹缓存：指纹 -> 适应度结果，跨代复用。
    const cache = new Map<string, CrucibleFitness>();
    let evaluatedIndividuals = 0;
    let cacheHits = 0;
    const evaluate = async (individual: Individual): Promise<CrucibleFitness> => {
      const fingerprint = geneSpace.fingerprint(individual.gene);
      const cached = cache.get(fingerprint);
      if (cached) {
        cacheHits += 1;
        individual.fitness = cached.fitness;
        individual.fatal = cached.fatal;
        return cached;
      }
      const candidate = geneSpace.applyTo(this.instance, individual.gene);
      const result = evaluator.evaluate(candidate, windows);
      cache.set(fingerprint, result);
      individual.fitness = result.fitness;
      individual.fatal = result.fatal;
      evaluatedIndividuals += 1;
      // 让出事件循环：回测是 CPU 密集同步计算，不让步会卡死仪表盘接口。
      await new Promise<void>((resolve) => setImmediate(resolve));
      return result;
    };

    // 基线个体：当前实例参数先评估，种群里塞一份保证最优不差于现状太多，
    // 同时基线适应度是挑战者对比的锚。
    const baselineIndividual: Individual = { gene: geneSpace.encode(this.instance), fitness: null, fatal: false };
    const baselineFitness = await evaluate(baselineIndividual);

    let population: Individual[] = [baselineIndividual];
    while (population.length < populationSize) population.push(operators.sample(geneSpace.dimension));

    const generationStats: EvolutionGenerationStat[] = [];
    let bestEver: Individual = baselineIndividual;
    let bestEverFitness: CrucibleFitness = baselineFitness;
    let generationsWithoutImprovement = 0;
    let generationsRun = 0;

    for (let generation = 0; generation < generations; generation += 1) {
      generationsRun = generation + 1;
      const evaluatedBefore = evaluatedIndividuals;
      const cacheHitsBefore = cacheHits;
      for (const individual of population) {
        if (individual.fitness === null) await evaluate(individual);
        onProgress?.({
          generation,
          evaluatedIndividuals: evaluatedIndividuals + cacheHits,
          bestFitness: bestEver.fitness,
          generationStats,
        });
      }
      const sorted = [...population].sort((a, b) => (b.fitness ?? -Infinity) - (a.fitness ?? -Infinity));
      const generationBest = sorted[0]!;
      const meanFitness = population.reduce((sum, item) => sum + (item.fitness ?? 0), 0) / population.length;
      generationStats.push({
        generation,
        bestFitness: generationBest.fitness ?? 0,
        meanFitness,
        evaluated: evaluatedIndividuals - evaluatedBefore,
        cacheHits: cacheHits - cacheHitsBefore,
        fatalCount: population.filter((item) => item.fatal).length,
      });

      if ((generationBest.fitness ?? -Infinity) > (bestEver.fitness ?? -Infinity) + EvolutionEngine.IMPROVEMENT_EPSILON) {
        bestEver = generationBest;
        bestEverFitness = cache.get(geneSpace.fingerprint(generationBest.gene))!;
        generationsWithoutImprovement = 0;
      } else {
        if ((generationBest.fitness ?? -Infinity) > (bestEver.fitness ?? -Infinity)) {
          bestEver = generationBest;
          bestEverFitness = cache.get(geneSpace.fingerprint(generationBest.gene))!;
        }
        generationsWithoutImprovement += 1;
      }
      onProgress?.({
        generation,
        evaluatedIndividuals: evaluatedIndividuals + cacheHits,
        bestFitness: bestEver.fitness,
        generationStats,
      });

      // 早停：连续多代无实质改善，继续进化只是在训练段深挖过拟合。
      if (generationsWithoutImprovement >= EvolutionEngine.EARLY_STOP_PATIENCE && generation < generations - 1) {
        break;
      }
      if (generation === generations - 1) break;

      // 下一代：精英原样保留，其余锦标赛选父本 + 均匀交叉 + 高斯变异（斜坡）。
      const sigma = GeneticOperators.mutationSigma(generation, generations);
      const next: Individual[] = sorted
        .slice(0, Math.min(EvolutionEngine.ELITE_COUNT, populationSize))
        .map((elite) => ({ gene: [...elite.gene], fitness: elite.fitness, fatal: elite.fatal }));
      while (next.length < populationSize) {
        const parentA = operators.tournament(population);
        const parentB = operators.tournament(population);
        const childGene = random.next() < EvolutionEngine.CROSSOVER_RATE
          ? operators.uniformCrossover(parentA.gene, parentB.gene)
          : [...parentA.gene];
        next.push({
          gene: operators.gaussianMutate(childGene, EvolutionEngine.MUTATION_RATE, sigma),
          fitness: null,
          fatal: false,
        });
      }
      population = next;
    }

    return {
      bestGene: bestEver.gene,
      bestFitness: bestEverFitness,
      baselineFitness,
      generationStats,
      generationsRun,
      evaluatedIndividuals,
      cacheHits,
      windows,
      evaluator,
    };
  }
}
