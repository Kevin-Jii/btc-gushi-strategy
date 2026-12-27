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
import { DashboardStateDefaults } from "./services/DashboardStateDefaults.js";
import { DashboardSocket } from "./services/DashboardSocket.js";
import type { SocketStatus } from "./services/DashboardSocket.js";
import { AdminLayout } from "./layout/AdminLayout.js";
import type { AdminPage } from "./components/Sidebar.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { PositionsPage } from "./pages/PositionsPage.js";
import { StrategyPage } from "./pages/StrategyPage.js";
import { EvolutionPage } from "./pages/EvolutionPage.js";
import { AiPage } from "./pages/AiPage.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { MarkovPage } from "./math-models/MarkovPage.js";
import { ConnectionOverlay } from "./components/ConnectionOverlay.js";
import { GlobalLoadingOverlay } from "./components/GlobalLoadingOverlay.js";

/** 后端未连通时的空状态：字段与 DashboardState 一一对应，页面据此显示“--/暂无”。 */
const EMPTY_STATE: DashboardState = {
  updatedAt: 0, mode: "live", platform: "okx", symbol: "BTC-USDT-SWAP", interval: "1d", instruments: [],
  connection: { market: false, userData: false, lastAccountUpdate: 0, error: null, startupStatus: "starting", startupAttempt: 0, nextRetryAt: null, retryDelayMs: null },
  market: { latestPrice: 0, latestCandle: null, recentCandles: [], candleCount: 0, lastCandleTimestamp: 0 },
  strategy: { buy: null, sell: null, trendFilter: null, entrySignal: null, support: null, resistance: null },
  account: { balances: [], quoteAsset: "USDT", quoteFree: 0, quoteLocked: 0, baseAsset: "BTC", baseFree: 0, baseLocked: 0, estimatedEquity: 0 },
  position: null, exchangePositions: [], lastAction: null,
  ai: { enabled: false, decisionMode: "advisory", model: "gpt-4o-mini", latest: null, history: [], outcomeReviews: [], mathAnalysis: null, mathAnalysisHistory: [] },
  activity: [], strategies: [], strategyInstances: [], orders: [],
  automation: { enabled: false, strategyIds: [] }, executions: [],
  // 设置与数学读数必须补齐全部字段：刷新恢复到设置页时首屏先渲染空状态，
  // 缺 mathRisk 会让 SettingsPage 解构 undefined 整页崩溃（ErrorBoundary 兜底）。
  settings: DashboardStateDefaults.settings(),
  settingsRuntime: DashboardStateDefaults.settingsRuntime(null, "1d"),
};

/** 当前页面持久化键：只存页面标识，不涉及任何交易数据。 */
const PAGE_STORAGE_KEY = "admin-page";
/** 合法页面标识集合：hash / localStorage 里的值先过这道校验，非法一律回退默认总览。 */
const ADMIN_PAGES: ReadonlySet<string> = new Set(["overview", "positions", "strategy", "evolution", "markov", "ai", "activity", "settings"]);

/** 把任意来源的字符串解析成合法页面标识，非法返回 null（调用方决定回退顺序）。 */
function parseAdminPage(value: string | null | undefined): AdminPage | null {
  return value && ADMIN_PAGES.has(value) ? (value as AdminPage) : null;
}

/** 从 URL hash 解析页面：格式 #/positions，也兼容手写 #positions。 */
function pageFromHash(): AdminPage | null {
  const raw = window.location.hash.replace(/^#\/?/, "").trim();
  return parseAdminPage(raw);
}

/**
 * 初始页面：优先 URL hash（可分享/前进后退），其次 localStorage（刷新恢复上次页面），
 * 都没有或非法则默认总览。localStorage 在隐私模式可能抛错，兜底不影响启动。
 */
function initialAdminPage(): AdminPage {
  const fromHash = pageFromHash();
  if (fromHash) return fromHash;
  try {
    return parseAdminPage(window.localStorage.getItem(PAGE_STORAGE_KEY)) ?? "overview";
  } catch {
    return "overview";
  }
}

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
  /** 周期/币种切换中：图表区域局部 loading（不全屏、不遮挡其他区域）。 */
  chartLoading: boolean;
  /** 周期/币种切换失败原因：图表区域局部提示，旧图保留不清空。 */
  chartError: string | null;
}

export class App extends Component<Record<string, never>, AppState> {
  private readonly api = new ApiClient();
  private socket: DashboardSocket | null = null;

  public state: AppState = {
    dashboard: EMPTY_STATE,
    // 刷新恢复上次页面：hash 优先，其次 localStorage，非法/缺失回退总览。
    page: initialAdminPage(),
    // 主题偏好只存本地浏览器，不涉及任何交易数据。
    theme: window.localStorage.getItem("admin-theme") === "dark" ? "dark" : "light",
    socketStatus: "connecting",
    hasSnapshot: false,
    snapshotFailed: false,
    switching: false,
    chartLoading: false,
    chartError: null,
  };

  public componentDidMount(): void {
    // 主题同步到 <html>：glass.css 的根底色与令牌按 html[data-theme] 取值，
    // 只写在 shell 上时 shell 外（滚动露底/ overscroll）会露错色块。
    document.documentElement.dataset.theme = this.state.theme;
    // 页面持久化：监听 hash 变化（浏览器前进/后退、手改地址），并把当前页面
    // 以 replace 方式同步进 hash（不新增历史记录、不触发 hashchange），
    // 这样刷新后 hash 与 localStorage 双保险都能恢复到同一页。
    window.addEventListener("hashchange", this.handleHashChange);
    this.syncPageHash(this.state.page, true);
    this.persistPage(this.state.page);
    // 先拉快照再开推送：推送可能要等下一次状态变化才发，快照保证首屏有数据。
    void this.api.getState()
      .then((snapshot) => {
        if (snapshot) this.setState({ dashboard: DashboardStateDefaults.normalize(snapshot), hasSnapshot: true });
        else this.setState({ snapshotFailed: true });
      })
      .catch(() => this.setState({ snapshotFailed: true }));
    this.socket = new DashboardSocket(
      (dashboard) => this.setState({ dashboard: DashboardStateDefaults.normalize(dashboard), hasSnapshot: true, snapshotFailed: false }),
      (socketStatus) => this.setState({ socketStatus }),
    );
    this.socket.connect();
  }

  public componentWillUnmount(): void {
    window.removeEventListener("hashchange", this.handleHashChange);
    this.socket?.disconnect();
  }

  /** 把当前页面写入 localStorage：刷新时 hash 被清掉也能恢复。 */
  private persistPage(page: AdminPage): void {
    try {
      window.localStorage.setItem(PAGE_STORAGE_KEY, page);
    } catch {
      // 隐私模式等场景写不进去就只靠 hash，不影响使用。
    }
  }

  /**
   * 把页面同步到 URL hash（#/positions）。
   * replace=true 用 history.replaceState：初始化/纠正非法 hash 时不新增历史记录；
   * 用户主动切换时走 location.hash 新增一条，前进/后退才能逐页恢复。
   */
  private syncPageHash(page: AdminPage, replace: boolean): void {
    const target = `#/${page}`;
    if (window.location.hash === target) return;
    if (replace) window.history.replaceState(null, "", target);
    else window.location.hash = target;
  }

  /** 左侧菜单切换：更新状态 + 持久化 localStorage + 同步 hash（三者一致）。 */
  private handleNavigate = (next: AdminPage): void => {
    this.persistPage(next);
    this.syncPageHash(next, false);
    if (next !== this.state.page) this.setState({ page: next });
  };

  /**
   * hash 变化（前进/后退/手改地址）：合法值切到对应页面并同步持久化；
   * 非法值回退默认总览并纠正 hash。主动切换触发的 hashchange 因页面相同直接忽略，防循环。
   */
  private handleHashChange = (): void => {
    const fromHash = pageFromHash();
    const next = fromHash ?? "overview";
    if (!fromHash) this.syncPageHash(next, true);
    this.persistPage(next);
    if (next !== this.state.page) this.setState({ page: next });
  };

  /**
   * 周期/币种切换统一通道：切换期间图表区域局部 loading（只盖图表卡片），
   * 成功用返回状态立即刷新；失败只在图表区域提示原因，旧状态不替换、旧图保留。
   * loading 最短显示 300ms，避免后端秒回时动画一闪而过。
   */
  private runChartSwitch = async (
    request: () => Promise<DashboardState>,
    failMessage: string,
  ): Promise<void> => {
    const startedAt = Date.now();
    this.setState({ switching: true, chartLoading: true, chartError: null });
    try {
      const dashboard = await request();
      this.setState({ dashboard: DashboardStateDefaults.normalize(dashboard) });
    } catch (error) {
      const message = error instanceof Error ? error.message : failMessage;
      this.setState({ chartError: message });
      // 不在总览页时图表局部提示看不到，弹窗兜底，避免失败无感知。
      if (this.state.page !== "overview") window.alert(message);
    } finally {
      const remainMs = 300 - (Date.now() - startedAt);
      if (remainMs > 0) await new Promise((resolve) => window.setTimeout(resolve, remainMs));
      this.setState({ switching: false, chartLoading: false });
    }
  };

  /** 切换交易对：成功后后端返回完整新状态，直接替换，避免新旧交易对数据混杂。 */
  private handleSymbolChange = async (symbol: string): Promise<void> => {
    if (symbol === this.state.dashboard.symbol || this.state.switching) return;
    await this.runChartSwitch(() => this.api.switchSymbol(symbol), "切换交易对失败");
  };

  /** 切换 K 线周期：后端重新订阅行情后返回新状态，成功立即刷新，不等推送。 */
  private handleIntervalChange = async (interval: string): Promise<void> => {
    // 切换中锁定并忽略连点，避免并发切换互相打架。
    if (this.state.switching || interval === this.state.dashboard.interval) return;
    await this.runChartSwitch(() => this.api.switchInterval(interval), "时间周期切换失败");
  };

  private handleThemeToggle = (): void => {
    this.setState((prev) => {
      const theme = prev.theme === "light" ? "dark" : "light";
      window.localStorage.setItem("admin-theme", theme);
      // 同步 <html> 主题，根底色随切换走，不留旧主题色块。
      document.documentElement.dataset.theme = theme;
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
      this.setState({ dashboard: DashboardStateDefaults.normalize(snapshot), hasSnapshot: true, snapshotFailed: false });
      return;
    }
    const dashboard = await this.api.retryConnection();
    this.setState({ dashboard: DashboardStateDefaults.normalize(dashboard), hasSnapshot: true });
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
      case "evolution":
        return <EvolutionPage state={dashboard} api={this.api} />;
      case "markov":
        return <MarkovPage state={dashboard} api={this.api} />;
      case "ai":
        return <AiPage state={dashboard} api={this.api} />;
      case "activity":
        return <ActivityPage state={dashboard} socketStatus={socketStatus} />;
      case "settings":
        return <SettingsPage state={dashboard} api={this.api} />;
      default:
        return (
          <OverviewPage
            state={dashboard} api={this.api} theme={theme}
            chartLoading={this.state.chartLoading}
            chartError={this.state.chartError}
            onChartErrorDismiss={() => this.setState({ chartError: null })}
            onIntervalChange={(interval) => void this.handleIntervalChange(interval)}
          />
        );
    }
  }

  public render(): ReactElement {
    const { dashboard, page, theme, socketStatus, switching } = this.state;
    const overlay = this.connectionOverlayState();
    return (
      <>
      <AdminLayout
        page={page} state={dashboard} socketStatus={socketStatus} theme={theme} switching={switching}
        onNavigate={this.handleNavigate}
        api={this.api}
        onSymbolChange={(symbol) => void this.handleSymbolChange(symbol)}
        onThemeToggle={this.handleThemeToggle}
        overlay={this.renderConnectionOverlay(overlay)}
        overlayActive={overlay.visible}
      >
        {this.renderPage()}
      </AdminLayout>
      {/* 日常接口全屏 loading：与连接覆盖层分工，连接层 z-index 更高优先 */}
      <GlobalLoadingOverlay />
      </>
    );
  }
}

export default App;
