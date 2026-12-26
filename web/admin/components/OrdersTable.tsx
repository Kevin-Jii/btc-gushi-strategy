/**
 * OrdersTable —— 订单记录表。
 * 职责：展示后端记录的订单（方向、数量、成交价、原因、已实现盈亏），
 * 让每笔订单结果可追溯；数据来自 DashboardState.orders，只读展示。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

export class OrdersTable extends Component<{ state: DashboardState; limit?: number }> {
  public render(): ReactElement {
    const orders = this.props.state.orders.slice(0, this.props.limit ?? 50);
    return (
      <GlassCard title="订单记录">
        {orders.length === 0 && <div className="empty">暂无订单记录</div>}
        {orders.length > 0 && (
          /* table-wrap：窄屏横向滚动；colgroup 百分比列宽撑满容器，原因列最宽 */
          <div className="table-wrap">
          <table>
            <colgroup>
              <col style={{ width: "15%" }} /><col style={{ width: "14%" }} />
              <col style={{ width: "8%" }} /><col style={{ width: "12%" }} />
              <col style={{ width: "14%" }} /><col style={{ width: "23%" }} />
              <col style={{ width: "14%" }} />
            </colgroup>
            <thead>
              <tr><th>时间</th><th className="align-left">策略</th><th className="align-left">方向</th><th>数量</th><th>价格</th><th className="align-left">原因</th><th>已实现盈亏</th></tr>
            </thead>
            <tbody>
              {orders.map((order) => {
                // 仓位方向：新订单带 positionSide，旧订单按 reason 编码推断。
                const positionSide = order.positionSide ?? (/开空|平空|SHORT/.test(order.reason) ? "short" : "long");
                const actionLabel = order.realizedProfit !== undefined
                  ? (positionSide === "short" ? "平空" : "平多")
                  : (positionSide === "short" ? "开空" : "开多");
                return (
                <tr key={order.id}>
                  <td className="small muted">{FormatService.time(order.timestamp)}</td>
                  <td className="align-left">{order.strategyName}</td>
                  <td className="align-left"><span className={`badge ${positionSide === "long" ? "up" : "down"}`}>{actionLabel}</span></td>
                  <td>{FormatService.quantity(order.quantity)}</td>
                  <td>{FormatService.price(order.price)}</td>
                  <td className="small align-left wrap-cell">{order.reason}</td>
                  <td className={order.realizedProfit === undefined ? "" : order.realizedProfit >= 0 ? "up" : "down"}>
                    {order.realizedProfit === undefined ? "--" : `${FormatService.signed(order.realizedProfit)}（${FormatService.percent(order.realizedProfitPercent)}）`}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        )}
      </GlassCard>
    );
  }
}
