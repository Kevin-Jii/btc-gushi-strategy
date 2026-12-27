/**
 * OverviewPage —— 总览页（首页），OKX 终端风布局。
 * 职责：图表占满左侧主体全高；右侧窄栏（约 340px）顶部页签
 * 持仓 / 订单 / 活动 / 数据模型 / 手动交易（手动交易在数据模型后面，最后），
 * 页签下内容区单滚动条。窄栏可收起成图标条，收起时图表吃满宽度。
 * 撤掉上一版悬浮按钮与底部浮层（用户反馈太丑）。
 * 窄栏开关与当前页签存 localStorage，刷新后恢复；首次进入默认展开持仓。
 * 面板常驻挂载只是隐藏，手动交易表单输入不因收起/切页签丢失。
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
import { LocalLoading } from "../components/LocalLoading.js";

/** 右侧窄栏页签：持仓 / 订单 / 活动 / 数据模型 / 手动交易（手动交易在数据模型后面）。 */
type RailTab = "positions" | "orders" | "activity" | "math-models" | "trade";

const RAIL_TABS: Array<[RailTab, string, string]> = [
  ["positions", "持仓", "仓"],
  ["orders", "订单", "单"],
  ["activity", "活动", "活"],
  ["math-models", "数据模型", "模"],
  ["trade", "手动交易", "交"],
];

// 与后端 ChartInterval 白名单一致（含 1m；OKX 无 1Y bar 故不提供 1y）。
const INTERVALS = ["1m", "5m", "15m", "1h", "1d", "1w", "1M"];

/** 窄栏偏好键：只存开关与页签，不涉及任何交易数据。 */
const RAIL_OPEN_KEY = "overview-rail-open";
const RAIL_TAB_KEY = "overview-rail-tab";

/** 初始开关：无偏好默认展开（终端风右侧栏常驻），读取失败同样展开。 */
function initialRailOpen(): boolean {
  try {
    return window.localStorage.getItem(RAIL_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

/** 初始页签：只接受白名单值，旧存档/脏值回落持仓。 */
function initialRailTab(): RailTab {
  try {
    const saved = window.localStorage.getItem(RAIL_TAB_KEY);
    return RAIL_TABS.some(([tab]) => tab === saved) ? (saved as RailTab) : "positions";
  } catch {
    return "positions";
  }
}

interface OverviewPageProps {
  state: DashboardState;
  api: ApiClient;
  theme: "light" | "dark";
  chartLoading: boolean;
  chartError: string | null;
  onChartErrorDismiss: () => void;
  onIntervalChange: (interval: string) => void;
}

interface OverviewPageState {
  railTab: RailTab;
  railOpen: boolean;
}

export class OverviewPage extends Component<OverviewPageProps, OverviewPageState> {
  public state: OverviewPageState = { railTab: initialRailTab(), railOpen: initialRailOpen() };

  /** 展开/收起右侧窄栏并记住偏好；收起成图标条，图表吃满宽度。 */
  private setRailOpen = (open: boolean): void => {
    this.setState({ railOpen: open });
    try {
      window.localStorage.setItem(RAIL_OPEN_KEY, open ? "1" : "0");
    } catch {
      // 隐私模式等场景写不进偏好不影响功能。
    }
  };

  /** 切换页签并记住偏好；收起态点图标同时展开到该页签。 */
  private selectRailTab = (tab: RailTab): void => {
    this.setState({ railTab: tab, railOpen: true });
    try {
      window.localStorage.setItem(RAIL_TAB_KEY, tab);
      window.localStorage.setItem(RAIL_OPEN_KEY, "1");
    } catch {
      // 同上，写不进偏好不影响本次切换。
    }
  };

  public render(): ReactElement {
    const { state, api, theme, chartLoading, chartError, onChartErrorDismiss, onIntervalChange } = this.props;
    const { railOpen, railTab } = this.state;
    return (
      <div className="overview-terminal">
        {/* 左侧图表主体：全高吃满，右侧窄栏收起时宽度也吃满。
            类名避开 UnoCSS 旧 shortcut chart-stage，用 chart-stage-wrap */}
        <div className="overview-chart-col">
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
            {/* 切周期/币种局部 loading：只盖图表卡片，旧图半透明透出，
                页面其他区域可操作；细线动画复用 LocalLoading 极简口径。 */}
            {chartLoading && (
              <div className="chart-loading">
                <LocalLoading label="正在切换图表…" />
              </div>
            )}
            {!chartLoading && chartError && (
              <div className="chart-error" role="alert">
                <span>切换失败，已保留原图表：{chartError}</span>
                <button type="button" aria-label="关闭提示" onClick={onChartErrorDismiss}>×</button>
              </div>
            )}
          </div>
        </div>

        {/* 右侧窄栏：OKX 终端风，1px 分隔线贴边；展开约 340px，
            收起成 44px 图标条。顶部页签手动交易最后，内容区单滚动条。 */}
        <aside
          className={`overview-rail${railOpen ? "" : " is-collapsed"}`}
          aria-label="持仓订单活动数据模型与手动交易"
        >
          {railOpen ? (
            <>
              <div className="overview-rail-head">
                <div className="overview-rail-tabs" role="tablist">
                  {RAIL_TABS.map(([tab, label]) => (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={railTab === tab}
                      className={`overview-rail-tab${railTab === tab ? " active" : ""}`}
                      onClick={() => this.selectRailTab(tab)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="overview-rail-collapse"
                  aria-label="收起右侧栏，图表全宽"
                  title="收起右侧栏，图表全宽"
                  onClick={() => this.setRailOpen(false)}
                >
                  ›
                </button>
              </div>
              <div className="overview-rail-body">
                {railTab === "positions" && <PositionsTable state={state} />}
                {railTab === "orders" && <OrdersTable state={state} limit={20} />}
                {railTab === "activity" && <ActivityList state={state} limit={30} />}
                {railTab === "math-models" && <MathModelsPanel state={state} api={api} />}
                {/* 手动交易常驻挂载：不在该页签时隐藏，表单与审核状态不丢；
                    collapsed 恒 false 展示完整表单，收起走窄栏收起按钮。 */}
                <div className={railTab === "trade" ? "overview-rail-trade" : "overview-rail-trade is-hidden"}>
                  <TradePanel state={state} api={api} collapsed={false} onToggleCollapsed={() => this.setRailOpen(false)} />
                </div>
              </div>
            </>
          ) : (
            <div className="overview-rail-icons" role="tablist" aria-label="展开右侧栏">
              {RAIL_TABS.map(([tab, label, glyph]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={railTab === tab}
                  aria-label={`展开${label}`}
                  title={label}
                  className={`overview-rail-icon${railTab === tab ? " active" : ""}`}
                  onClick={() => this.selectRailTab(tab)}
                >
                  {glyph}
                </button>
              ))}
            </div>
          )}
        </aside>
      </div>
    );
  }
}
