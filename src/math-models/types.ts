/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；ou-mean-reversion.ts OU 均值回归；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */

/** 数学风控参数（设置页开关的计算口径；百分比字段均为百分数，如 60 表示 60%）。 */
export interface MathRiskSettings {
  /** GARCH 波动率动态仓位开关：开=高波动自动降仓（只降不升）。 */
  garchEnabled: boolean;
  /** GARCH 目标年化波动率（%）：预测波动高于它就按比例降仓。 */
  garchTargetVolPct: number;
  /** GARCH 回看根数：用最近这么多根收盘价算收益序列拟合。 */
  garchLookbackBars: number;
  /** Kelly 半 Kelly 仓位上限开关：开=仓位不超过半 Kelly 上限。 */
  kellyEnabled: boolean;
  /** VaR/CVaR 事前限额开关：开=开仓预检超限拦截。 */
  varEnabled: boolean;
  /** 单笔预估 VaR 限额（占权益 %）：预估超过就拦截本次开仓。 */
  varLimitPct: number;
  /** VaR 历史模拟回看根数：用最近这么多根收益算尾部分位。 */
  varLookbackBars: number;
}

/** 开仓定仓计划：三项风控依次作用后的最终仓位比例与说明。 */
export interface EntrySizingPlan {
  /** 是否允许开仓；false 时 blockReason 为拦截原因。 */
  allowed: boolean;
  blockReason: string | null;
  /** 最终保证金比例（占可用资金/权益），已含 GARCH 缩放与 Kelly 上限。 */
  marginFraction: number;
  /** GARCH 缩放因子（≤1）；未启用或样本不足为 1。 */
  garchScale: number;
  /** GARCH 预测年化波动率（%）；未启用/样本不足为 null。 */
  garchForecastVolPct: number | null;
  /** Kelly 生效上限（保证金比例）；样本不足/未启用为 null（不约束），原始上限为 0 时为自愈下限探仓比例。 */
  kellyCapFraction: number | null;
  /** Kelly 样本笔数（已平仓交易数）。 */
  kellySamples: number;
  /** 预估单笔 VaR（占权益 %）；未启用/样本不足为 null。 */
  estimatedVarPctOfEquity: number | null;
  /** 99% CVaR（标的单根尾部平均损失 %）；未启用/样本不足为 null。 */
  cvarPct: number | null;
  /** 给日志/回测信号原因看的中文说明（降仓、样本不足等），无说明为空数组。 */
  notes: string[];
}

/** Kelly 估计结果：胜率/赔率/上限与样本依据。 */
export interface KellyEstimate {
  samples: number;
  winRatePct: number;
  /** 赔率 b = 平均盈利（保证金收益）/ 平均亏损绝对值；无亏损样本时为 null。 */
  payoffRatio: number | null;
  /** 全 Kelly f*（保证金比例口径）；样本不足为 null。 */
  fullKellyFraction: number | null;
  /** 半 Kelly 上限（保证金比例）；样本不足为 null，f*≤0 时为 0。 */
  halfKellyCapFraction: number | null;
  note: string;
}

/** VaR/CVaR 历史模拟结果（标的单根收益口径，百分数）。 */
export interface VarEstimate {
  samples: number;
  /** 99% VaR：单根损失的 99% 分位（正数表示损失幅度 %）。 */
  var99Pct: number;
  /** 99% CVaR：超过 VaR 的尾部平均损失 %。 */
  cvar99Pct: number;
}

/** 回测评价指标：风险调整收益与防过拟合判定。 */
export interface BacktestRiskMetrics {
  /** 年化夏普（无风险利率 0，按周期根数年化）。 */
  sharpeRatio: number;
  /** 信息比率（基准=同期买入持有）。 */
  informationRatio: number;
  /** Calmar = 年化收益 / 最大回撤绝对值。 */
  calmarRatio: number;
  /** 年化收益率（%）。 */
  annualizedReturnPct: number;
  /** 最长水下期（根数）：权益低于历史峰值的最长连续根数。 */
  maxUnderwaterBars: number;
  /** 最长水下期折合天数（按回测周期换算）。 */
  maxUnderwaterDays: number;
  /** 同期买入持有收益率（%），信息比率的基准。 */
  benchmarkReturnPct: number;
  /** 调参尝试次数（DSR 输入，默认 1）。 */
  trialCount: number;
  /** Deflated Sharpe 可信概率（%）：真实夏普 > 0 的置信度。 */
  deflatedSharpePct: number;
  /** DSR 判定：>95 可信 / 50~95 存疑 / <50 疑似过拟合。 */
  deflatedSharpeVerdict: "可信" | "存疑" | "疑似过拟合";
}

/** Kelly 启用所需的最少已平仓样本；不足不约束，避免小样本乱给上限。 */
export const KELLY_MIN_SAMPLES = 30;
/** Kelly 只看最近这么多笔已平仓交易，太久远的胜率不代表当前策略状态。 */
export const KELLY_MAX_SAMPLES = 100;
/**
 * Kelly 上限为 0 时的自愈下限（保证金比例 5%）：旧口径直接拦截一切新开仓，
 * 无新交易就没有新样本，滚动样本永远不更新、锁死只能人工关开关。
 * 改为按 min(实例仓位, 5%) 小仓探仓：新成交持续进入最近 100 笔滚动样本，
 * 胜率/赔率恢复后半 Kelly 上限自动转正并解除下限；仍为负期望时也只暴露
 * 5% 保证金（名义 = 5%×杠杆），且每次探仓都在定仓说明里明示、写日志。
 * Kelly 开关默认关，关时本下限不参与、行为与现状一致。
 */
export const KELLY_FLOOR_FRACTION = 0.05;
/** GARCH 缩放下限：再高波动也至少保留实例仓位的 10%，防保证金过小被拒单。 */
export const GARCH_MIN_SCALE = 0.1;

/** EVT 尾部风险估计（标的单根损失口径，百分数；只展示不拦截）。 */
export interface EvtEstimate {
  /** 参与估计的收益样本数。 */
  samples: number;
  /** 超阈值样本数（损失超过 95% 分位的根数）。 */
  exceedances: number;
  /** 阈值（95% 分位单根损失 %）。 */
  thresholdPct: number;
  /** 广义帕累托形状参数 ξ：>0 肥尾，越大尾部越重。 */
  shapeXi: number;
  /** EVT 外推 99% VaR（单根损失 %），与历史模拟法对照。 */
  var99Pct: number;
  /** EVT 外推 99.9% VaR（单根损失 %）：样本外极端量级参考。 */
  var999Pct: number;
  /** EVT 外推 99.9% CVaR（尾部平均损失 %）。 */
  cvar999Pct: number;
  /** 样本内历史最大单根损失（%），EVT 量级合理性对照。 */
  maxObservedLossPct: number;
}

/**
 * 极值理论 EVT（数学方法第二批）：广义帕累托分布拟合损失尾部。
 * 定位：VaR 历史模拟法的补充展示——历史分位看不见样本外极端行情，
 * EVT 用超阈值样本外推 99.9% 尾部量级，用于压力参考与保证金安全垫校准。
 * 只展示、绝不拦截下单（尾部样本少、估计方差大，不作精确承诺）。
 * 拟合：损失超过 95% 分位阈值的超出量做概率加权矩（PWM）估计 ξ/β，
 * ξ 钳制在 [-0.5, 0.9] 防小样本爆出离谱外推。
 */
