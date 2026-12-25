/**
 * StrategyPage —— 策略信号页。
 * 职责：各策略信号与执行绩效，并提供自动执行开关（AutomationPanel）。
 * 顶部四格统计条已撤下（StatCard 组件保留）。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { AutomationPanel } from "../components/AutomationPanel.js";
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
        {/* 顶部四格统计条（买入/卖出规则、趋势过滤、入场信号）已撤下 */}
        <AutomationPanel state={state} api={api} />
        <StrategyList state={state} />
      </div>
    );
  }
}
