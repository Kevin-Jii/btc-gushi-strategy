/**
 * OverviewPage —— 总览页。
 * 职责：一屏看清账户权益、可用资金、持仓盈亏、当前策略信号与 K 线图表，
 * 右侧放手动交易面板。周期切换经 /api/interval 通知后端重新订阅行情。
 * 协作：由 App 按导航状态渲染；数据全部来自 DashboardState，不自行请求。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "../components/GlassCard.js";
import { MarketChart } from "../components/MarketChart.js";
import { StatCard } from "../components/StatCard.js";
import { TradePanel } from "../components/TradePanel.js";

// 与后端 ChartInterval 白名单一致（含 1m；OKX 无 1Y bar 故不提供 1y）。
const INTERVALS = ["1m", "5m", "15m", "1h", "1d", "1w", "1M"];

interface OverviewPageProps {
  state: DashboardState;
  theme: "light" | "dark";
  api: ApiClient;
  onIntervalChange: (interval: string) => void;
}

export class OverviewPage extends Component<OverviewPageProps> {
  public render(): ReactElement {
    const { state, theme, api, onIntervalChange } = this.props;
    const unrealized = state.exchangePositions.reduce((sum, item) => sum + item.unrealizedProfit, 0);
    const signalText = state.strategy.entrySignal
      ? `入场信号 ${state.strategy.buy ?? ""}`
      : state.strategy.sell
        ? `卖出信号 ${state.strategy.sell}`
        : "无信号";
    return (
      <div className="grid overview">
        <div className="grid stats">
          <StatCard label="预估权益" value={`${FormatService.amount(state.account.estimatedEquity)} ${state.account.quoteAsset}`} sub={`可用 ${FormatService.amount(state.account.quoteFree)} · 冻结 ${FormatService.amount(state.account.quoteLocked)}`} />
          <StatCard label="未实现盈亏" value={FormatService.signed(unrealized)} tone={unrealized >= 0 ? "up" : "down"} sub={`${state.exchangePositions.length} 个持仓`} />
          <StatCard label="当前信号" value={signalText} sub={`趋势过滤 ${state.strategy.trendFilter === null ? "--" : state.strategy.trendFilter ? "通过" : "未通过"}`} />
          <StatCard label="连接状态" value={state.connection.market && state.connection.userData ? "正常" : "异常"} tone={state.connection.market && state.connection.userData ? "up" : "down"} sub={state.connection.error ?? `账户更新 ${FormatService.time(state.connection.lastAccountUpdate)}`} />
        </div>
        <div className="grid cols-chart">
          <GlassCard
            title={`${state.symbol} · ${state.interval}`}
            actions={
              <div className="seg">
                {INTERVALS.map((interval) => (
                  <button key={interval} className={state.interval === interval ? "active" : ""} onClick={() => onIntervalChange(interval)}>
                    {interval}
                  </button>
                ))}
              </div>
            }
          >
            <MarketChart state={state} theme={theme} />
          </GlassCard>
          <TradePanel state={state} api={api} />
        </div>
      </div>
    );
  }
}
