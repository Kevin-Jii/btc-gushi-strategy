/**
 * StrategyList —— 策略信号与执行状态列表。
 * 职责：展示每个策略的运行状态、当前买卖信号、盈亏与订单数，
 * 以及执行实例（executions）的胜率/盈亏比等绩效；数据来自
 * DashboardState.strategies 与 executions，只读展示，开关在 AutomationPanel。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

export class StrategyList extends Component<{ state: DashboardState }> {
  public render(): ReactElement {
    const { strategies, executions } = this.props.state;
    return (
      <div className="grid">
        <GlassCard title="策略信号">
          {strategies.length === 0 && <div className="empty">暂无策略数据</div>}
          <div className="list">
            {strategies.map((item) => (
              <div key={item.id} className="list-item">
                <div className="row">
                  <strong>{item.name}</strong>
                  <span className="badge">{item.status}</span>
                  <span className="small muted">{item.category} · v{item.version}</span>
                  <span style={{ marginLeft: "auto" }} className={item.profit >= 0 ? "up" : "down"}>
                    {FormatService.signed(item.profit)}（{FormatService.percent(item.profitPercent)}）
                  </span>
                </div>
                <div className="row small muted" style={{ marginTop: 6 }}>
                  <span>买入信号 {item.buySignal ?? "无"}</span>
                  <span>卖出信号 {item.sellSignal ?? "无"}</span>
                  <span>订单 {item.orderCount} 笔</span>
                  <span>{item.executionSupported ? "支持自动执行" : "不支持自动执行"}</span>
                </div>
              </div>
            ))}
          </div>
        </GlassCard>
        <GlassCard title="执行绩效">
          {executions.length === 0 && <div className="empty">暂无执行实例</div>}
          {executions.length > 0 && (
            <table>
              <thead>
                <tr><th>策略</th><th>交易对/周期</th><th>状态</th><th>最近信号</th><th>已实现</th><th>未实现</th><th>胜率</th><th>盈亏比</th></tr>
              </thead>
              <tbody>
                {executions.map((item, index) => (
                  <tr key={`${item.strategyId}-${index}`}>
                    <td>{item.strategyName}</td>
                    <td className="small">{item.symbol} · {item.interval}</td>
                    <td>{item.status}</td>
                    <td>{item.lastSignal ?? "--"}</td>
                    <td className={item.realizedProfit >= 0 ? "up" : "down"}>{FormatService.signed(item.realizedProfit)}</td>
                    <td className={item.unrealizedProfit >= 0 ? "up" : "down"}>{FormatService.signed(item.unrealizedProfit)}</td>
                    <td>{item.winRatePct.toFixed(1)}%</td>
                    <td>{item.profitFactor.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </GlassCard>
      </div>
    );
  }
}
