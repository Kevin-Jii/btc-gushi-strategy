/**
 * 进化实验室服务：管理进化任务生命周期与挑战者参数包。
 *
 * 纪律（评估报告定版）：
 * - 同一时刻只跑一个进化任务（CPU 密集，防拖垮实盘仪表盘）；
 * - 进化只产出挑战者，绝不自动上线、绝不改原实例、绝不下真单；
 * - 人工晋升 = 以来源实例为模板生成一条新实例（挑战者参数、默认停用），
 *   原实例原样保留，启用与否由用户在策略页手动决定；
 * - DSR 按总尝试次数（种群×代数）计，样本外留出段复核一并展示，
 *   过拟合警告随挑战者包保存，页面必须可见。
 */
import type { Candle } from "../data/types.js";
import type { PostgresRepository } from "../persistence/postgres-repository.js";
import type { StrategyInstance } from "../strategies/strategy-instance.js";
import { EvolutionEngine } from "./evolution-engine.js";
import { EvolutionStore } from "./evolution-store.js";
import type {
  EvolutionChallenger, EvolutionJobStatus, EvolutionRunOptions,
} from "./evolution-types.js";
import { GeneSpace } from "./gene-space.js";

export class EvolutionService {
  private readonly store: EvolutionStore;
  private challengers: EvolutionChallenger[] = [];
  private loaded = false;
  private status: EvolutionJobStatus = EvolutionService.idleStatus();

  public constructor(repository: PostgresRepository | null) {
    this.store = new EvolutionStore(repository);
  }

  private static idleStatus(): EvolutionJobStatus {
    return {
      running: false, runId: null, instanceId: null, instanceName: null,
      generation: 0, generations: 0, populationSize: 0, evaluatedIndividuals: 0,
      bestFitness: null, baselineFitness: null, generationStats: [],
      startedAt: null, finishedAt: null, error: null, lastChallengerId: null,
    };
  }

  /** 懒加载挑战者列表（首次访问时读存储，重启后待处理挑战者不丢）。 */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.challengers = await this.store.loadAll();
    this.loaded = true;
  }

  /** 当前任务状态 + 挑战者列表（查进度接口）。 */
  public async snapshot(): Promise<{ status: EvolutionJobStatus; challengers: EvolutionChallenger[] }> {
    await this.ensureLoaded();
    return { status: this.status, challengers: this.challengers };
  }

  /**
   * 启动进化（异步后台运行，立即返回任务状态；页面轮询查进度）。
   * candles 由调用方按实例标的/所选周期拉好（OKX 历史或 CSV），
   * 本服务不碰交易所、不下单。
   */
  public async start(
    instance: StrategyInstance,
    candles: Candle[],
    interval: string,
    rawOptions: Partial<EvolutionRunOptions>,
  ): Promise<EvolutionJobStatus> {
    await this.ensureLoaded();
    if (this.status.running) {
      throw new Error(`已有进化任务在跑（${this.status.instanceName ?? ""} 第 ${this.status.generation + 1}/${this.status.generations} 代），请等它结束再启动`);
    }
    const options = EvolutionEngine.validateOptions(rawOptions);
    if (candles.length < 390) {
      throw new Error(`进化数据只有 ${candles.length} 根 K 线，至少需要 390 根（训练段 260 + 样本外预热），请拉更长历史或换更小周期`);
    }
    const runId = `evo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.status = {
      ...EvolutionService.idleStatus(),
      running: true, runId, instanceId: instance.id, instanceName: instance.name,
      generations: options.generations, populationSize: options.populationSize,
      startedAt: Date.now(),
    };
    // 后台运行：错误落到状态里给页面展示，不抛给已返回的 HTTP 请求。
    void this.runInBackground(runId, instance, candles, interval, options).catch((error: unknown) => {
      this.status = {
        ...this.status, running: false, finishedAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      };
    });
    return this.status;
  }

  /** 后台进化主体：跑引擎 → 样本外复核 + DSR → 组装挑战者包落库。 */
  private async runInBackground(
    runId: string,
    instance: StrategyInstance,
    candles: Candle[],
    interval: string,
    options: EvolutionRunOptions,
  ): Promise<void> {
    const engine = new EvolutionEngine(instance, candles, interval, options);
    const result = await engine.run((progress) => {
      this.status = {
        ...this.status,
        generation: progress.generation,
        evaluatedIndividuals: progress.evaluatedIndividuals,
        bestFitness: progress.bestFitness,
        generationStats: progress.generationStats,
      };
    });
    const geneSpace = new GeneSpace(instance.type);
    const challengerInstance = geneSpace.applyTo(instance, result.bestGene);
    const trialCount = options.populationSize * options.generations;

    // 样本外复核：留出段未参与适应度，挑战者与基线同口径各跑一次。
    const oos = result.windows.oos.length >= 130
      ? result.evaluator.evaluateWindow(challengerInstance, "oos", result.windows.oos)
      : null;
    const baselineOos = result.windows.oos.length >= 130
      ? result.evaluator.evaluateWindow(instance, "oos", result.windows.oos)
      : null;
    // DSR：长训练窗口按总尝试次数（种群×代数）打折。
    const dsr = result.evaluator.deflatedSharpe(challengerInstance, result.windows, trialCount);

    const warnings = EvolutionService.overfitWarnings({
      fitness: result.bestFitness.fitness,
      baselineFitness: result.baselineFitness.fitness,
      oosAlpha: oos?.alphaPct ?? null,
      baselineOosAlpha: baselineOos?.alphaPct ?? null,
      dsrPct: dsr.pct,
      longTrades: result.bestFitness.windows.find((item) => item.name === "long")?.totalTrades ?? 0,
      fatal: result.bestFitness.fatal,
      type: instance.type,
    });

    const challenger: EvolutionChallenger = {
      id: `chal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      runId,
      status: "pending",
      sourceInstanceId: instance.id,
      sourceInstanceName: instance.name,
      type: instance.type,
      symbol: instance.symbol,
      interval,
      params: geneSpace.decode(result.bestGene),
      baselineParams: geneSpace.decode(geneSpace.encode(instance)),
      geneDefinitions: geneSpace.definitions(),
      fitness: result.bestFitness.fitness,
      baselineFitness: result.baselineFitness.fitness,
      windows: result.bestFitness.windows,
      baselineWindows: result.baselineFitness.windows,
      oos,
      baselineOos,
      deflatedSharpePct: dsr.pct,
      deflatedSharpeVerdict: dsr.verdict,
      trialCount,
      populationSize: options.populationSize,
      generations: options.generations,
      generationsRun: result.generationsRun,
      seed: options.seed,
      candleCount: candles.length,
      dataStartTime: candles[0]?.timestamp ?? 0,
      dataEndTime: candles[candles.length - 1]?.timestamp ?? 0,
      warnings,
      createdAt: Date.now(),
    };
    this.challengers = [challenger, ...this.challengers];
    await this.store.saveAll(this.challengers);
    this.status = {
      ...this.status,
      running: false,
      generation: result.generationsRun - 1,
      evaluatedIndividuals: result.evaluatedIndividuals + result.cacheHits,
      bestFitness: result.bestFitness.fitness,
      baselineFitness: result.baselineFitness.fitness,
      generationStats: result.generationStats,
      finishedAt: Date.now(),
      lastChallengerId: challenger.id,
    };
  }

  /** 过拟合警告清单：宁可多报不可漏报，晋升前页面强制展示。 */
  private static overfitWarnings(input: {
    fitness: number; baselineFitness: number;
    oosAlpha: number | null; baselineOosAlpha: number | null;
    dsrPct: number; longTrades: number; fatal: boolean; type: string;
  }): string[] {
    const warnings: string[] = [];
    if (input.fatal) warnings.push("最优个体仍触发 fatal 回撤硬否决，说明该参数空间/数据段整体危险，不建议晋升");
    if (input.fitness <= input.baselineFitness) {
      warnings.push("挑战者适应度未超过当前实例基线，进化没有找到更好参数，不建议晋升");
    }
    if (input.oosAlpha === null) {
      warnings.push("数据不足以留出样本外段，本次无样本外复核，结论可信度低");
    } else if (input.baselineOosAlpha !== null && input.oosAlpha < input.baselineOosAlpha) {
      warnings.push(`样本外 Alpha（${input.oosAlpha.toFixed(1)} 个百分点）弱于基线（${input.baselineOosAlpha.toFixed(1)}），疑似训练段过拟合`);
    } else if (input.oosAlpha < 0) {
      warnings.push(`样本外 Alpha 为负（${input.oosAlpha.toFixed(1)} 个百分点），跑输买入持有，谨慎晋升`);
    }
    if (input.dsrPct < 50) {
      warnings.push(`DSR 仅 ${input.dsrPct.toFixed(0)}%（疑似过拟合）：按种群×代数尝试次数打折后，夏普不显著`);
    } else if (input.dsrPct < 95) {
      warnings.push(`DSR ${input.dsrPct.toFixed(0)}%（存疑）：未达到 95% 可信线，晋升后先小仓位观察`);
    }
    if (input.longTrades < 10) {
      warnings.push(`长窗口仅 ${input.longTrades} 笔交易，样本太少，参数结论不稳定`);
    }
    if (input.type === "ema-fractal") {
      warnings.push("EMA+分型止盈15%/止损10%锁定，只进化了仓位比例，结论仅反映仓位大小而非信号质量");
    }
    warnings.push("单标的单段历史进化天然有过拟合风险；晋升后实例默认停用，请先回测复核再手动启用");
    return warnings;
  }

  /** 按 id 取挑战者，找不到抛明确错误。 */
  public async findChallenger(id: unknown): Promise<EvolutionChallenger> {
    await this.ensureLoaded();
    const challenger = typeof id === "string" ? this.challengers.find((item) => item.id === id) : undefined;
    if (!challenger) throw new Error("挑战者参数包不存在，可能已被清理，请刷新页面");
    if (challenger.status !== "pending") {
      throw new Error(`该挑战者已${challenger.status === "promoted" ? "晋升" : "丢弃"}，不能重复处理`);
    }
    return challenger;
  }

  /** 标记晋升完成（新实例由运行时创建后回填 id）。 */
  public async markPromoted(id: string, promotedInstanceId: string): Promise<void> {
    await this.ensureLoaded();
    const challenger = this.challengers.find((item) => item.id === id);
    if (challenger) {
      challenger.status = "promoted";
      challenger.promotedInstanceId = promotedInstanceId;
      await this.store.saveAll(this.challengers);
    }
  }

  /** 丢弃挑战者（保留记录可追溯，不删除）。 */
  public async discard(id: unknown): Promise<EvolutionChallenger> {
    const challenger = await this.findChallenger(id);
    challenger.status = "discarded";
    await this.store.saveAll(this.challengers);
    return challenger;
  }
}

