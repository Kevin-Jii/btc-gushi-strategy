/**
 * 数学模型集中目录（src/math-models/）：全部数学模型一模型一文件。
 * - stats.ts 基础统计；garch.ts 波动率；kelly.ts 仓位上限；var.ts 历史模拟 VaR/CVaR；
 * - evt.ts 极值尾部；entry-sizer.ts 开仓定仓（实盘/回测共用）；backtest-metrics.ts 评价指标；
 * - kalman-filter.ts 卡尔曼信号层；markov-chain.ts 马尔可夫概率矩阵；ou-mean-reversion.ts OU 均值回归；
 * - sigmoid-balance.ts Sigmoid 动态天平仓位层（默认关）；types.ts 共享类型与常量。
 * 口径与原 src/risk/math-risk.ts、src/strategies/{kalman,ou}/ 逐字一致，仅搬家拆分，信号语义零变化。
 */
export * from "./types.js";
export * from "./stats.js";
export * from "./garch.js";
export * from "./kelly.js";
export * from "./var.js";
export * from "./evt.js";
export * from "./entry-sizer.js";
export * from "./backtest-metrics.js";
export * from "./kalman-filter.js";
export * from "./ou-mean-reversion.js";
export * from "./monte-carlo.js";
export * from "./optimal-stopping.js";
export * from "./cointegration.js";
export * from "./markov-chain.js";
export * from "./sigmoid-balance.js";
