/**
 * App —— 后台应用根组件。
 * 职责：
 * 1. 持有全局 DashboardState：启动时先拉 /api/state 快照，再订阅 /ws 推送增量更新，
 *    保证首屏不空白、之后实时刷新（与旧终端同一契约）。
 * 2. 管理当前页面、深浅主题、交易对切换中的锁定状态。
 * 3. 把状态与 ApiClient 分发给各页面，页面本身不直接请求接口。
 * 协作：services/DashboardSocket 负责推送连接，services/ApiClient 负责 HTTP，
 * layout/AdminLayout 负责骨架，pages/* 负责各页面内容。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../src/dashboard/dashboard-types.js";
import { ApiClient } from "./services/ApiClient.js";
import { DashboardSocket } from "./services/DashboardSocket.js";
import type { SocketStatus } from "./services/DashboardSocket.js";
import { AdminLayout } from "./layout/AdminLayout.js";
import type { AdminPage } from "./components/Sidebar.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { PositionsPage } from "./pages/PositionsPage.js";
import { StrategyPage } from "./pages/StrategyPage.js";
import { AiPage } from "./pages/AiPage.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { ConnectionOverlay } from "./components/ConnectionOverlay.js";

/** 后端未连通时的空状态：字段与 DashboardState 一一对应，页面据此显示“--/暂无”。 */
const EMPTY_STATE: DashboardState = {
  updatedAt: 0, mode: "live", platform: "okx", symbol: "BTC-USDT-SWAP", interval: "1d", instruments: [],
  connection: { market: false, userData: false, lastAccountUpdate: 0, error: null, startupStatus: "starting", startupAttempt: 0, nextRetryAt: null, retryDelayMs: null },
  market: { latestPrice: 0, latestCandle: null, recentCandles: [], candleCount: 0, lastCandleTimestamp: 0 },
  strategy: { buy: null, sell: null, trendFilter: null, entrySignal: null, support: null, resistance: null },
  account: { balances: [], quoteAsset: "USDT", quoteFree: 0, quoteLocked: 0, baseAsset: "BTC", baseFree: 0, baseLocked: 0, estimatedEquity: 0 },
  position: null, exchangePositions: [], lastAction: null,
  ai: { enabled: false, decisionMode: "advisory", model: "gpt-4o-mini", latest: null, history: [], outcomeReviews: [] },
  activity: [], strategies: [], orders: [],
  automation: { enabled: false, strategyIds: [] }, executions: [],
};

interface AppState {
  dashboard: DashboardState;
  page: AdminPage;
  theme: "light" | "dark";
  socketStatus: SocketStatus;
  /** 是否已拿到过后端状态（快照或推送）：区分「首次加载」与「连接错误」覆盖层。 */
  hasSnapshot: boolean;
  /** 首屏快照拉取已失败：后端未响应时覆盖层从 loading 转错误态。 */
  snapshotFailed: boolean;
  /** 交易对切换进行中：锁定下拉，防止连点导致后端状态错乱。 */
  switching: boolean;
}

export class App extends Component<Record<string, never>, AppState> {
  private readonly api = new ApiClient();
  private socket: DashboardSocket | null = null;

  public state: AppState = {
    dashboard: EMPTY_STATE,
    page: "overview",
    // 主题偏好只存本地浏览器，不涉及任何交易数据。
    theme: window.localStorage.getItem("admin-theme") === "dark" ? "dark" : "light",
    socketStatus: "connecting",
    hasSnapshot: false,
    snapshotFailed: false,
    switching: false,
  };

  public componentDidMount(): void {
    // 先拉快照再开推送：推送可能要等下一次状态变化才发，快照保证首屏有数据。
    void this.api.getState()
      .then((snapshot) => {
        if (snapshot) this.setState({ dashboard: snapshot, hasSnapshot: true });
        else this.setState({ snapshotFailed: true });
      })
      .catch(() => this.setState({ snapshotFailed: true }));
    this.socket = new DashboardSocket(
      (dashboard) => this.setState({ dashboard, hasSnapshot: true, snapshotFailed: false }),
      (socketStatus) => this.setState({ socketStatus }),
    );
    this.socket.connect();
  }

  public componentWillUnmount(): void {
    this.socket?.disconnect();
  }

  /** 切换交易对：成功后后端返回完整新状态，直接替换，避免新旧交易对数据混杂。 */
  private handleSymbolChange = async (symbol: string): Promise<void> => {
    if (symbol === this.state.dashboard.symbol || this.state.switching) return;
    this.setState({ switching: true });
    try {
      const dashboard = await this.api.switchSymbol(symbol);
      this.setState({ dashboard });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "切换交易对失败");
    } finally {
      this.setState({ switching: false });
    }
  };

  /** 切换 K 线周期：后端重新订阅行情后会经推送回流新状态，这里只发请求。 */
  private handleIntervalChange = async (interval: string): Promise<void> => {
    // 切换中锁定并忽略连点，避免并发切换互相打架；成功用返回状态立即刷新，不等推送。
    if (this.state.switching || interval === this.state.dashboard.interval) return;
    this.setState({ switching: true });
    try {
      const dashboard = await this.api.switchInterval(interval);
      this.setState({ dashboard });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "时间周期切换失败");
    } finally {
      this.setState({ switching: false });
    }
  };

  private handleThemeToggle = (): void => {
    this.setState((prev) => {
      const theme = prev.theme === "light" ? "dark" : "light";
      window.localStorage.setItem("admin-theme", theme);
      return { theme };
    });
  };

  /**
   * 全屏覆盖层「立即重试」：还没拿到过后端状态时先重拉快照（后端可能刚起来），
   * 已有状态则调后端重试接口马上再连 OKX；失败抛错由覆盖层单独提示。
   */
  private handleRetryConnection = async (): Promise<void> => {
    if (!this.state.hasSnapshot) {
      const snapshot = await this.api.getState();
      if (!snapshot) throw new Error("后端状态接口未响应，请确认后端已启动（npm run dev）");
      this.setState({ dashboard: snapshot, hasSnapshot: true, snapshotFailed: false });
      return;
    }
    const dashboard = await this.api.retryConnection();
    this.setState({ dashboard, hasSnapshot: true });
  };

  /**
   * 全屏连接覆盖层口径：
   * - 未拿到后端状态：loading「正在加载」；快照失败或推送已断开转错误态。
   * - startupStatus=starting 且未失败过：loading「正在连接 OKX」。
   * - retrying / starting 且已失败过 / stopped：错误态，显示原因、次数、倒计时。
   * - ready：不显示；之后推送短暂断开也不全屏遮挡（已有可用状态，顶栏有状态点）。
   */
  /** 覆盖层状态只算一次：同一份结果既决定覆盖层显隐，也决定底下内容是否隐藏。 */
  private connectionOverlayState(): {
    visible: boolean; mode: "loading" | "error"; title: string; error: string | null;
  } {
    const { dashboard, hasSnapshot, snapshotFailed, socketStatus } = this.state;
    const connection = dashboard.connection;
    let visible = false;
    let mode: "loading" | "error" = "loading";
    let title = "正在加载";
    let error: string | null = null;
    if (!hasSnapshot) {
      visible = true;
      if (snapshotFailed || socketStatus === "offline") {
        mode = "error";
        title = "无法连接后端服务";
        error = "后端状态接口未响应，请确认后端已启动（npm run dev 会先启动后端再启动前端）";
      }
    } else if (connection.startupStatus === "retrying" || connection.startupStatus === "stopped") {
      visible = true;
      mode = "error";
      title = connection.startupStatus === "stopped" ? "交易服务已停止" : "无法连接 OKX";
      error = connection.error ?? "交易服务连接失败，正在后台自动重试";
    } else if (connection.startupStatus === "starting") {
      visible = true;
      if (connection.startupAttempt > 0) {
        mode = "error";
        title = "无法连接 OKX";
        error = connection.error ?? "交易服务连接失败，正在重试";
      } else {
        title = "正在连接 OKX";
      }
    }
    return { visible, mode, title, error };
  }

  private renderConnectionOverlay(overlay: {
    visible: boolean; mode: "loading" | "error"; title: string; error: string | null;
  }): ReactElement {
    const { dashboard, hasSnapshot } = this.state;
    const connection = dashboard.connection;
    return (
      <ConnectionOverlay
        visible={overlay.visible}
        mode={overlay.mode}
        title={overlay.title}
        error={overlay.error}
        attempt={hasSnapshot ? connection.startupAttempt : 0}
        nextRetryAt={hasSnapshot ? connection.nextRetryAt : null}
        retryInProgress={hasSnapshot && connection.startupStatus === "starting" && connection.startupAttempt > 0}
        onRetry={this.handleRetryConnection}
      />
    );
  }

  /** 按当前导航渲染页面；所有页面共享同一份 dashboard 状态，切换不丢数据。 */
  private renderPage(): ReactElement {
    const { dashboard, page, theme, socketStatus } = this.state;
    switch (page) {
      case "positions":
        return <PositionsPage state={dashboard} />;
      case "strategy":
        return <StrategyPage state={dashboard} api={this.api} />;
      case "ai":
        return <AiPage state={dashboard} api={this.api} />;
      case "activity":
        return <ActivityPage state={dashboard} socketStatus={socketStatus} />;
      default:
        return (
          <OverviewPage
            state={dashboard} theme={theme} api={this.api}
            onIntervalChange={(interval) => void this.handleIntervalChange(interval)}
          />
        );
    }
  }

  public render(): ReactElement {
    const { dashboard, page, theme, socketStatus, switching } = this.state;
    const overlay = this.connectionOverlayState();
    return (
      <AdminLayout
        page={page} state={dashboard} socketStatus={socketStatus} theme={theme} switching={switching}
        onNavigate={(next) => this.setState({ page: next })}
        api={this.api}
        onSymbolChange={(symbol) => void this.handleSymbolChange(symbol)}
        onThemeToggle={this.handleThemeToggle}
        overlay={this.renderConnectionOverlay(overlay)}
        overlayActive={overlay.visible}
      >
        {this.renderPage()}
      </AdminLayout>
    );
  }
}

export default App;
