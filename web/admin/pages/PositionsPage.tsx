/**
 * PositionsPage —— 持仓与账户页。
 * 职责：展示账户余额明细、交易所真实持仓与订单记录，
 * 钱与仓位以交易所回读为准，本地策略持仓仅作对照展示。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "../components/GlassCard.js";
import { OrdersTable } from "../components/OrdersTable.js";
import { PositionsTable } from "../components/PositionsTable.js";
import { StatCard } from "../components/StatCard.js";

export class PositionsPage extends Component<{ state: DashboardState }> {
  public render(): ReactElement {
    const { state } = this.props;
    return (
      <div className="grid">
        <div className="grid stats">
          <StatCard label="预估权益" value={`${FormatService.amount(state.account.estimatedEquity)} ${state.account.quoteAsset}`} />
          <StatCard label={`${state.account.quoteAsset} 可用`} value={FormatService.amount(state.account.quoteFree)} sub={`冻结 ${FormatService.amount(state.account.quoteLocked)}`} />
          <StatCard label={`${state.account.baseAsset} 可用`} value={FormatService.quantity(state.account.baseFree)} sub={`冻结 ${FormatService.quantity(state.account.baseLocked)}`} />
          <StatCard
            label="策略本地持仓"
            value={state.position ? `${FormatService.quantity(state.position.quantity)} @ ${FormatService.price(state.position.entryPrice)}` : "无"}
            sub={state.position ? `峰值价 ${FormatService.price(state.position.peakPrice)}` : "与交易所持仓对照核对"}
          />
        </div>
        <PositionsTable state={state} />
        <GlassCard title="账户余额">
          {state.account.balances.length === 0 && <div className="empty">暂无余额数据（账户流未连接）</div>}
          {state.account.balances.length > 0 && (
            /* table-wrap：窄屏横向滚动；3 列百分比列宽撑满容器 */
            <div className="table-wrap">
            <table className="table-compact">
              <colgroup>
                <col style={{ width: "40%" }} /><col style={{ width: "30%" }} />
                <col style={{ width: "30%" }} />
              </colgroup>
              <thead><tr><th>资产</th><th>可用</th><th>冻结</th></tr></thead>
              <tbody>
                {state.account.balances.map((item) => (
                  <tr key={item.asset}>
                    <td>{item.asset}</td>
                    <td>{FormatService.quantity(item.free)}</td>
                    <td>{FormatService.quantity(item.locked)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </GlassCard>
        <OrdersTable state={state} />
      </div>
    );
  }
}
