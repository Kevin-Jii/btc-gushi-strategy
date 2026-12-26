/**
 * StrategyList —— 执行绩效表（策略页下方）。
 * 职责：按策略类型展示已实现/未实现盈亏、胜率与盈亏比；
 * 实例的启停/编辑/删除在 StrategyInstanceTable，本表只读。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

export class StrategyList extends Component<{ state: DashboardState }> {
  public render(): ReactElement {
    const { executions } = this.props.state;
    return (
      <div className="grid">
        <GlassCard title="执行绩效">
          {executions.length === 0 && <div className="empty">暂无执行实例</div>}
          {executions.length > 0 && (
            /* table-wrap：窄屏横向滚动；colgroup 百分比列宽撑满容器 */
            <div className="table-wrap">
            <table>
              <colgroup>
                <col style={{ width: "17%" }} /><col style={{ width: "17%" }} />
                <col style={{ width: "10%" }} /><col style={{ width: "14%" }} />
                <col style={{ width: "12%" }} /><col style={{ width: "12%" }} />
                <col style={{ width: "9%" }} /><col style={{ width: "9%" }} />
              </colgroup>
              <thead>
                <tr><th>策略</th><th className="align-left">交易对/周期</th><th className="align-left">状态</th><th className="align-left">最近信号</th><th>已实现</th><th>未实现</th><th>胜率</th><th>盈亏比</th></tr>
              </thead>
              <tbody>
                {executions.map((item, index) => (
                  <tr key={`${item.strategyId}-${index}`}>
                    <td>{item.strategyName}</td>
                    <td className="small align-left">{item.symbol} · {item.interval}</td>
                    <td className="align-left">{item.status}</td>
                    <td className="align-left">{item.lastSignal ?? "--"}</td>
                    <td className={item.realizedProfit >= 0 ? "up" : "down"}>{FormatService.signed(item.realizedProfit)}</td>
                    <td className={item.unrealizedProfit >= 0 ? "up" : "down"}>{FormatService.signed(item.unrealizedProfit)}</td>
                    <td>{item.winRatePct.toFixed(1)}%</td>
                    <td>{item.profitFactor.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </GlassCard>
      </div>
    );
  }
}
