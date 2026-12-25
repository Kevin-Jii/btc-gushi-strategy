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
          <table>
            <thead>
              <tr><th>时间</th><th>策略</th><th>方向</th><th>数量</th><th>价格</th><th>原因</th><th>已实现盈亏</th></tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.id}>
                  <td className="small muted">{FormatService.time(order.timestamp)}</td>
                  <td>{order.strategyName}</td>
                  <td className={order.side === "BUY" ? "up" : "down"}>{order.side === "BUY" ? "买入" : "卖出"}</td>
                  <td>{FormatService.quantity(order.quantity)}</td>
                  <td>{FormatService.price(order.price)}</td>
                  <td className="small">{order.reason}</td>
                  <td className={order.realizedProfit === undefined ? "" : order.realizedProfit >= 0 ? "up" : "down"}>
                    {order.realizedProfit === undefined ? "--" : `${FormatService.signed(order.realizedProfit)}（${FormatService.percent(order.realizedProfitPercent)}）`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </GlassCard>
    );
  }
}
