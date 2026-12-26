/**
 * PositionsTable —— 交易所持仓表。
 * 职责：以交易所回读的 exchangePositions 为准展示真实持仓
 * （方向、数量、开仓价、标记价、未实现盈亏、杠杆、强平价），
 * 不用本地策略持仓冒充，避免同步异常时误导操作。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

export class PositionsTable extends Component<{ state: DashboardState }> {
  public render(): ReactElement {
    const positions = this.props.state.exchangePositions;
    return (
      <GlassCard title="交易所持仓">
        {positions.length === 0 && <div className="empty">当前无持仓</div>}
        {positions.length > 0 && (
          /* table-wrap：窄屏横向滚动；colgroup 百分比列宽撑满容器 */
          <div className="table-wrap">
          <table>
            <colgroup>
              <col style={{ width: "16%" }} /><col style={{ width: "8%" }} />
              <col style={{ width: "12%" }} /><col style={{ width: "14%" }} />
              <col style={{ width: "14%" }} /><col style={{ width: "16%" }} />
              <col style={{ width: "8%" }} /><col style={{ width: "12%" }} />
            </colgroup>
            <thead>
              <tr><th>交易对</th><th className="align-left">方向</th><th>数量</th><th>开仓价</th><th>标记价</th><th>未实现盈亏</th><th>杠杆</th><th>强平价</th></tr>
            </thead>
            <tbody>
              {positions.map((item, index) => (
                <tr key={`${item.symbol}-${index}`}>
                  <td>{item.symbol}</td>
                  <td className="align-left"><span className={`badge ${item.side === "long" ? "up" : "down"}`}>{item.side === "long" ? "多头" : "空头"}</span></td>
                  <td>{FormatService.quantity(item.quantity)}</td>
                  <td>{FormatService.price(item.entryPrice)}</td>
                  <td>{FormatService.price(item.markPrice)}</td>
                  <td className={item.unrealizedProfit >= 0 ? "up" : "down"}>{FormatService.signed(item.unrealizedProfit)}</td>
                  <td>{item.leverage}x</td>
                  <td>{item.liquidationPrice ? FormatService.price(item.liquidationPrice) : "--"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </GlassCard>
    );
  }
}
