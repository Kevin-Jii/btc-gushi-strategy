/**
 * StrategyPage —— 策略信号页。
 * 职责：汇总当前葛氏信号（买卖规则、趋势过滤、入场信号、支撑阻力）、
 * 各策略信号与执行绩效，并提供自动执行开关（AutomationPanel）。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { AutomationPanel } from "../components/AutomationPanel.js";
import { StatCard } from "../components/StatCard.js";
import { StrategyList } from "../components/StrategyList.js";

interface StrategyPageProps {
  state: DashboardState;
  api: ApiClient;
}

export class StrategyPage extends Component<StrategyPageProps> {
  public render(): ReactElement {
    const { state, api } = this.props;
    return (
      <div className="grid">
        <div className="grid stats">
          <StatCard label="买入规则" value={state.strategy.buy ?? "无"} tone={state.strategy.buy ? "up" : "neutral"} />
          <StatCard label="卖出规则" value={state.strategy.sell ?? "无"} tone={state.strategy.sell ? "down" : "neutral"} />
          <StatCard label="趋势过滤" value={state.strategy.trendFilter === null ? "--" : state.strategy.trendFilter ? "通过" : "未通过"} />
          <StatCard label="入场信号" value={state.strategy.entrySignal === null ? "--" : state.strategy.entrySignal ? "成立" : "不成立"} sub={`支撑 ${FormatService.price(state.strategy.support)} · 阻力 ${FormatService.price(state.strategy.resistance)}`} />
        </div>
        <AutomationPanel state={state} api={api} />
        <StrategyList state={state} />
      </div>
    );
  }
}
