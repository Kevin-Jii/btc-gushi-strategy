/**
 * 进化实验室类型契约（第一阶段 GA 参数进化）：前后端共用同一份结构。
 *
 * 口径（评估报告定版）：
 * - 基因只含现有策略可调参数（葛氏均线/阈值、OU/MACD+KDJ 阈值、仓位/止损），
 *   EMA+分型止盈 15%/止损 10% 锁定不进基因；杠杆/方向/标的/周期不进化。
 * - 适应度为多窗口坩埚（长/中/短加权、Alpha 对买入持有、回撤惩罚、
 *   fatal 回撤硬否决、级联短路）；最近一段留出样本外，绝不参与适应度。
 * - 产出挑战者参数包，人工晋升才生成新实例且默认停用，绝不自动上线、
 *   绝不下真单；DSR 按总尝试次数（种群×代数）计。
 */
import type { StrategyType } from "../strategies/strategy-instance.js";

/** 一个基因维度：实例字段名、中文名、取值范围与是否整数。 */
export interface GeneDefinition {
  /** 策略实例字段名（解码后直接写回实例同名字段）。 */
  field: string;
  /** 页面展示中文名。 */
  label: string;
  min: number;
  max: number;
  integer: boolean;
  /** 展示格式：pct=比例转百分比，raw=原值。 */
  format: "pct" | "raw";
}

/** 单窗口坩埚评估结果。 */
export interface CrucibleWindowResult {
  /** 窗口名：short/medium/long/oos。 */
  name: "short" | "medium" | "long" | "oos";
  candleCount: number;
  startTime: number;
  endTime: number;
  /** 策略收益 %（回测口径，含手续费滑点）。 */
  returnPct: number;
  /** 同期买入持有收益 %（首根开盘到末根收盘，不含杠杆/费用）。 */
  buyHoldReturnPct: number;
  /** Alpha = 策略收益 − 买入持有收益（百分点，展示口径）。 */
  alphaPct: number;
  /** 对数 Alpha（百分点）：ln(1+策略收益)−ln(1+买入持有)，适应度口径，防长窗口基准涨幅数倍淹没信号。 */
  logAlphaPct: number;
  /** Calmar 比率（年化收益/最大回撤），适应度风险调整项。 */
  calmarRatio: number;
  maxDrawdownPct: number;
  buyHoldMaxDrawdownPct: number;
  totalTrades: number;
  winRatePct: number;
  /** 本窗口得分 = 对数Alpha − 1.5×超额回撤 + 10×Calmar（钳制后，百分点量级）。 */
  score: number;
  /** 是否触发 fatal 硬否决（回撤达到阈值）。 */
  fatal: boolean;
  /** 级联短路时未评估的窗口为 true，其余数值无意义。 */
  skipped: boolean;
}

/** 一次完整坩埚适应度评估。 */
export interface CrucibleFitness {
  /** 加权适应度（百分点量级，越大越好；fatal 时为大幅负分）。 */
  fitness: number;
  fatal: boolean;
  windows: CrucibleWindowResult[];
}

/** 一代进化统计（页面代际表与适应度曲线数据源）。 */
export interface EvolutionGenerationStat {
  generation: number;
  bestFitness: number;
  meanFitness: number;
  /** 本代实际新评估个体数（指纹缓存命中不计）。 */
  evaluated: number;
  cacheHits: number;
  fatalCount: number;
}

/** 挑战者状态：待人工决定 / 已晋升为新实例 / 已丢弃。 */
export type ChallengerStatus = "pending" | "promoted" | "discarded";

/** 挑战者参数包：进化产出，人工晋升才应用到实例。 */
export interface EvolutionChallenger {
  id: string;
  runId: string;
  status: ChallengerStatus;
  /** 来源实例（参数对比与晋升模板）。 */
  sourceInstanceId: string;
  sourceInstanceName: string;
  type: StrategyType;
  symbol: string;
  interval: string;
  /** 解码后的参数（实例字段名 -> 值），晋升时逐字段写入新实例。 */
  params: Record<string, number>;
  /** 来源实例当前同字段参数（对比基线，进化启动时快照）。 */
  baselineParams: Record<string, number>;
  geneDefinitions: GeneDefinition[];
  fitness: number;
  baselineFitness: number;
  windows: CrucibleWindowResult[];
  baselineWindows: CrucibleWindowResult[];
  /** 样本外复核（留出段，未参与适应度）：挑战者与基线各一份。 */
  oos: CrucibleWindowResult | null;
  baselineOos: CrucibleWindowResult | null;
  /** Deflated Sharpe %：按总尝试次数（种群×代数）打折，>95 可信、50~95 存疑、<50 疑似过拟合。 */
  deflatedSharpePct: number | null;
  deflatedSharpeVerdict: string | null;
  /** DSR 尝试次数 = 种群 × 代数（计划值，早停也按计划计，更保守）。 */
  trialCount: number;
  populationSize: number;
  generations: number;
  generationsRun: number;
  seed: number;
  candleCount: number;
  dataStartTime: number;
  dataEndTime: number;
  /** 过拟合警告（样本外弱于基线、DSR 存疑、交易过少等），页面必须展示。 */
  warnings: string[];
  createdAt: number;
  promotedInstanceId?: string;
}

/** 进化任务运行状态（启动/查进度接口返回）。 */
export interface EvolutionJobStatus {
  running: boolean;
  runId: string | null;
  instanceId: string | null;
  instanceName: string | null;
  /** 当前代（0 起）与总代数；未运行时为 0。 */
  generation: number;
  generations: number;
  populationSize: number;
  /** 已评估个体累计（含缓存命中）。 */
  evaluatedIndividuals: number;
  bestFitness: number | null;
  baselineFitness: number | null;
  generationStats: EvolutionGenerationStat[];
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  /** 最近一次完成产出的挑战者 id。 */
  lastChallengerId: string | null;
}

/** 进化启动参数（种群/代数可配，默认保守）。 */
export interface EvolutionRunOptions {
  populationSize: number;
  generations: number;
  /** fatal 回撤硬否决阈值 %，默认 60。 */
  fatalDrawdownPct: number;
  /** 随机种子：同种子+同数据结果可复现。 */
  seed: number;
}
