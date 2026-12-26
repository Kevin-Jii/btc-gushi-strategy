/**
 * OverviewPage —— 总览页（首页）。
 * 职责：以 K 线图表为主展示（顶部数据统计条已撤下，StatCard 组件保留）；
 * 连接状态在 navbar 已有，不在此重复。
 * 手动交易面板接回图表右侧（OKX 式下单栏）：默认收起为窄条不遮挡图表，
 * 展开时占固定宽度、图表让位，不做浮层覆盖；展开偏好存 localStorage，
 * 首次进入（无偏好）默认收起。
 * 周期/币种切换期间图表卡片局部 loading，失败局部提示并保留旧图。
 * 协作：由 App 按导航状态渲染并传入 ApiClient；数据全部来自 DashboardState，
 * 本页不自行请求（下单请求由 TradePanel 经 ApiClient 发出）。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient } from "../services/ApiClient.js";
import { GlassCard } from "../components/GlassCard.js";
import { MarketChart } from "../components/MarketChart.js";
import { TradePanel } from "../components/TradePanel.js";
import { PositionsTable } from "../components/PositionsTable.js";
import { OrdersTable } from "../components/OrdersTable.js";
import { ActivityList } from "../components/ActivityList.js";
import { MathModelsPanel } from "../math-models/MathModelsPanel.js";

/** 底部页签标识：持仓 / 订单 / 活动 / 数据模型（OKX 式页签区）。 */
type BottomTab = "positions" | "orders" | "activity" | "math-models";

// 与后端 ChartInterval 白名单一致（含 1m；OKX 无 1Y bar 故不提供 1y）。
const INTERVALS = ["1m", "5m", "15m", "1h", "1d", "1w", "1M"];

/** 交易面板展开偏好键：只存展开/收起，不涉及任何交易数据。 */
const TRADE_PANEL_STORAGE_KEY = "overview-trade-panel-open";

/** 初始展开状态：无偏好或读取失败一律默认收起，保证首屏图表不被遮挡。 */
function initialTradePanelOpen(): boolean {
  try {
    return window.localStorage.getItem(TRADE_PANEL_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

interface OverviewPageProps {
  state: DashboardState;
  api: ApiClient;
  theme: "light" | "dark";
  /** 周期/币种切换中：图表卡片局部 loading。 */
  chartLoading: boolean;
  /** 切换失败原因：图表卡片局部提示，旧图保留。 */
  chartError: string | null;
  onChartErrorDismiss: () => void;
  onIntervalChange: (interval: string) => void;
}

interface OverviewPageState {
  bottomTab: BottomTab;
  /** 手动交易面板是否展开；默认收起，切换时持久化偏好。 */
  tradePanelOpen: boolean;
}

export class OverviewPage extends Component<OverviewPageProps, OverviewPageState> {
  public state: OverviewPageState = { bottomTab: "positions", tradePanelOpen: initialTradePanelOpen() };

  /** 展开/收起交易面板并记住偏好；localStorage 不可用时只影响本次会话。 */
  private toggleTradePanel = (): void => {
    const next = !this.state.tradePanelOpen;
    this.setState({ tradePanelOpen: next });
    try {
      window.localStorage.setItem(TRADE_PANEL_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 隐私模式等场景写不进偏好不影响功能，下次进入仍默认收起。
    }
  };

  public render(): ReactElement {
    const { state, api, theme, chartLoading, chartError, onChartErrorDismiss, onIntervalChange } = this.props;
    return (
      <div className="grid overview">
        {/* 顶部统计条（预估权益/未实现盈亏/当前信号/连接状态）已撤下，
            本页以图表为主，释放的高度由图表行吃掉撑满 */}
        {/* 图表 + 右侧手动交易栏：面板收起时图表近全宽，展开时图表让位不被覆盖。
            类名避开 UnoCSS 旧 shortcut chart-stage（深色底+pr-12+最小高度，
            会造成右侧/底部黑块并截断图表右轴），用 chart-stage-wrap */}
        <div className="overview-main">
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
          <TradePanel
            state={state}
            api={api}
            collapsed={!this.state.tradePanelOpen}
            onToggleCollapsed={this.toggleTradePanel}
          />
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
          {this.state.bottomTab === "math-models" && <MathModelsPanel state={state} api={api} />}
        </GlassCard>
      </div>
    );
  }
}
