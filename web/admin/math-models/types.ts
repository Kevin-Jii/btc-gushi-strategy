/**
 * math-models/types —— 前端数学模型类型集中定义。
 * 职责：给数据模型 tab 与各数学展示组件提供同一份类型口径，
 * 直接复用后端 DashboardState 的状态推送结构，不另造字段、不编造数据。
 * 协作：MathModelsPanel 消费；设置页/回测面板的数学读数同源于此。
 */
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";

/** 数学模型实时读数（状态推送 settingsRuntime.mathRisk）。 */
export type MathModelsRuntime = DashboardState["settingsRuntime"]["mathRisk"];

/** 全局设置中的数学开关与参数（设置页同一份）。 */
export type MathModelsSettings = DashboardState["settings"];

/** 策略类型中文名（Kelly/绩效表行名，与后端 strategyNames 同口径）。 */
export const MATH_STRATEGY_NAMES: Record<string, string> = {
  "gushi-ma": "葛氏八法则",
  "macd-kdj-momentum": "MACD + KDJ",
  "ou-mean-reversion": "OU 均值回归",
  // 协整配对：新策略类型默认停用、只做回测研究，未接实盘。
  "cointegration-pair": "协整配对 · 双标的价差",
};
