/**
 * ActivityPage —— 运行日志页。
 * 职责：展示连接健康（行情/账户流/推送）、最近动作与完整活动列表，
 * 出问题时先看这里定位是行情断、账户断还是策略没触发。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { SocketStatus } from "../services/DashboardSocket.js";
import { FormatService } from "../services/FormatService.js";
import { ActivityList } from "../components/ActivityList.js";
import { GlassCard } from "../components/GlassCard.js";
import { StatCard } from "../components/StatCard.js";

interface ActivityPageProps {
  state: DashboardState;
  socketStatus: SocketStatus;
}

export class ActivityPage extends Component<ActivityPageProps> {
  public render(): ReactElement {
    const { state, socketStatus } = this.props;
    return (
      <div className="grid">
        <div className="grid stats">
          <StatCard label="状态推送" value={socketStatus === "connected" ? "已连接" : socketStatus === "connecting" ? "连接中" : "已断开"} tone={socketStatus === "connected" ? "up" : "down"} />
          <StatCard label="行情流" value={state.connection.market ? "正常" : "断开"} tone={state.connection.market ? "up" : "down"} />
          <StatCard label="账户流" value={state.connection.userData ? "正常" : "断开"} tone={state.connection.userData ? "up" : "down"} sub={`最近账户更新 ${FormatService.time(state.connection.lastAccountUpdate)}`} />
          <StatCard label="K 线数量" value={String(state.market.candleCount)} sub={`最近一根 ${FormatService.time(state.market.lastCandleTimestamp)}`} />
        </div>
        {state.connection.error && (
          <GlassCard className="error-banner">连接错误：{state.connection.error}</GlassCard>
        )}
        {state.lastAction && (
          <GlassCard title="最近策略动作">
            <pre className="small" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{JSON.stringify(state.lastAction, null, 2)}</pre>
          </GlassCard>
        )}
        <ActivityList state={state} />
      </div>
    );
  }
}
