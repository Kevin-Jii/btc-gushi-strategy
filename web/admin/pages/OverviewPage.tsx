/**
 * OverviewPage —— 总览页。
 * 职责：以 K 线图表为主展示（顶部数据统计条已撤下，StatCard 组件保留）；
 * 连接状态在 navbar 已有，不在此重复。
 * 图表全宽展示；手动交易面板暂不展示（TradePanel 组件保留，待下单模块重新设计）。
 * 周期/币种切换期间图表卡片局部 loading，失败局部提示并保留旧图。
 * 协作：由 App 按导航状态渲染；数据全部来自 DashboardState，不自行请求。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { GlassCard } from "../components/GlassCard.js";
import { MarketChart } from "../components/MarketChart.js";
import { PositionsTable } from "../components/PositionsTable.js";
import { OrdersTable } from "../components/OrdersTable.js";
import { ActivityList } from "../components/ActivityList.js";
import { MathModelsPanel } from "../math-models/MathModelsPanel.js";

/** 底部页签标识：持仓 / 订单 / 活动 / 数据模型（OKX 式页签区）。 */
type BottomTab = "positions" | "orders" | "activity" | "math-models";

// 与后端 ChartInterval 白名单一致（含 1m；OKX 无 1Y bar 故不提供 1y）。
const INTERVALS = ["1m", "5m", "15m", "1h", "1d", "1w", "1M"];

interface OverviewPageProps {
  state: DashboardState;
  theme: "light" | "dark";
  /** 周期/币种切换中：图表卡片局部 loading。 */
  chartLoading: boolean;
  /** 切换失败原因：图表卡片局部提示，旧图保留。 */
  chartError: string | null;
  onChartErrorDismiss: () => void;
  onIntervalChange: (interval: string) => void;
}

export class OverviewPage extends Component<OverviewPageProps, { bottomTab: BottomTab }> {
  public state: { bottomTab: BottomTab } = { bottomTab: "positions" };
  public render(): ReactElement {
    const { state, theme, chartLoading, chartError, onChartErrorDismiss, onIntervalChange } = this.props;
    return (
      <div className="grid overview">
        {/* 顶部统计条（预估权益/未实现盈亏/当前信号/连接状态）已撤下，
            本页以图表为主，释放的高度由图表行吃掉撑满 */}
        {/* 图表全宽（手动交易面板暂不展示）；切换时局部 loading 只盖图表卡片 */}
        {/* 类名避开 UnoCSS 旧 shortcut chart-stage（深色底+pr-12+最小高度，
            会造成右侧/底部黑块并截断图表右轴），用 chart-stage-wrap */}
        <div className="chart-stage-wrap">
          <GlassCard
            title={`${state.symbol} · ${state.interval}`}
            actions={
              <div className="seg">
                {INTERVALS.map((interval) => (
                  <button
                    key={interval}
                    className={state.interval === interval ? "active" : ""}
                    disabled={chartLoading}
                    onClick={() => onIntervalChange(interval)}
                  >
                    {interval}
                  </button>
                ))}
              </div>
            }
          >
            <MarketChart state={state} theme={theme} />
          </GlassCard>
          {chartLoading && (
            <div className="chart-loading" role="status" aria-label="图表加载中">
              <div className="chart-loading-inner">
                <div className="chart-loading-ring" />
                <span>加载中</span>
              </div>
            </div>
          )}
          {!chartLoading && chartError && (
            <div className="chart-error" role="alert">
              <span>切换失败，已保留原图表：{chartError}</span>
              <button type="button" aria-label="关闭提示" onClick={onChartErrorDismiss}>×</button>
            </div>
          )}
        </div>
        {/* 底部页签区：持仓/订单/活动/数据模型同屏切换，不必跳页 */}
        <GlassCard className="bottom-tabs">
          <div className="tabs">
            {([["positions", "持仓"], ["orders", "订单"], ["activity", "活动"], ["math-models", "数据模型"]] as Array<[BottomTab, string]>).map(([tab, label]) => (
              <button
                key={tab}
                className={`tab ${this.state.bottomTab === tab ? "active" : ""}`}
                onClick={() => this.setState({ bottomTab: tab })}
              >
                {label}
              </button>
            ))}
          </div>
          {this.state.bottomTab === "positions" && <PositionsTable state={state} />}
          {this.state.bottomTab === "orders" && <OrdersTable state={state} limit={20} />}
          {this.state.bottomTab === "activity" && <ActivityList state={state} limit={30} />}
          {this.state.bottomTab === "math-models" && <MathModelsPanel state={state} />}
        </GlassCard>
      </div>
    );
  }
}
