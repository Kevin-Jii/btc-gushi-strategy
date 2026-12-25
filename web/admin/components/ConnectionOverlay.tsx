/**
 * ConnectionOverlay —— 全屏连接状态覆盖层。
 * 职责：后端状态未就绪（首次加载、交易服务初始化中、连接 OKX 失败后台重试中）
 * 时全屏覆盖后台，展示 loading 动画、具体错误、失败次数与下次重试倒计时，
 * 并提供「立即重试」入口；连接恢复后自动淡出消失，不遮挡正常使用。
 * 协作：App 根据 DashboardState.connection 与推送状态决定是否显示及文案口径，
 * 本组件只负责呈现、倒计时刷新与淡出过渡；样式在 styles/glass.css 的
 * .connection-overlay 一节，深浅主题共用同一套 CSS 变量。
 * 为什么淡出要内部维护 mounted：visible 变 false 时直接卸载会生硬闪断，
 * 先加 leaving 类播 450ms 淡出再卸载，恢复瞬间更接近 iOS 的过渡质感。
 */
import { Component } from "react";
import type { ReactElement } from "react";

export interface ConnectionOverlayProps {
  /** 是否应显示；false 时若正在显示则先淡出再卸载。 */
  visible: boolean;
  /** loading=首次加载/首次连接中；error=已确认连接失败（显示错误与重试入口）。 */
  mode: "loading" | "error";
  /** 主标题，如「正在连接 OKX」「无法连接 OKX」「正在加载」。 */
  title: string;
  /** 后端返回的具体错误原因（已脱敏）；loading 且无错误时为 null。 */
  error: string | null;
  /** 已连续失败次数；0 表示尚未失败过，不展示次数。 */
  attempt: number;
  /** 下一次后台自动重试的 Unix 毫秒时间；null 表示不在等待重试。 */
  nextRetryAt: number | null;
  /** 一次重试正在执行中（后端 startupStatus=starting 且已失败过）：按钮禁用防连点。 */
  retryInProgress: boolean;
  /** 点击「立即重试」时调用；由 App 决定走后端重试接口还是重新拉状态。 */
  onRetry: () => Promise<void>;
}

interface ConnectionOverlayState {
  /** 是否挂载在 DOM：visible 或淡出动画期间为 true。 */
  mounted: boolean;
  /** 淡出中：加 leaving 类触发 CSS 过渡，结束后卸载。 */
  leaving: boolean;
  /** 倒计时刷新用的当前时间戳，每 500ms 更新一次。 */
  now: number;
  /** 「立即重试」请求进行中，防重复点击。 */
  retryPending: boolean;
  /** 手动重试本身的失败原因（如后端未响应），与后端连接错误分开显示。 */
  retryError: string | null;
}

/** 淡出时长（毫秒），与 glass.css 中 .connection-overlay 的 transition 保持一致。 */
const LEAVE_MS = 450;

export class ConnectionOverlay extends Component<ConnectionOverlayProps, ConnectionOverlayState> {
  private leaveTimer: number | undefined;
  private tickTimer: number | undefined;

  public state: ConnectionOverlayState = {
    mounted: this.props.visible,
    leaving: false,
    now: Date.now(),
    retryPending: false,
    retryError: null,
  };

  public componentDidMount(): void {
    this.syncTimers();
  }

  public componentDidUpdate(prevProps: ConnectionOverlayProps): void {
    if (prevProps.visible === this.props.visible) {
      this.syncTimers();
      return;
    }
    if (this.props.visible) {
      // 重新显示：取消未完成的淡出，立即回到不透明状态。
      if (this.leaveTimer) window.clearTimeout(this.leaveTimer);
      this.setState({ mounted: true, leaving: false, now: Date.now(), retryError: null });
    } else if (this.state.mounted) {
      // 连接恢复：先淡出，动画结束再卸载，避免界面生硬跳变。
      this.setState({ leaving: true });
      this.leaveTimer = window.setTimeout(() => this.setState({ mounted: false, leaving: false }), LEAVE_MS);
    }
    this.syncTimers();
  }

  public componentWillUnmount(): void {
    if (this.leaveTimer) window.clearTimeout(this.leaveTimer);
    if (this.tickTimer) window.clearInterval(this.tickTimer);
  }

  /**
   * 倒计时定时器只在「显示中且有下次重试时间」时运行，
   * 其余时候停掉，避免常驻后台界面空转 setState。
   */
  private syncTimers(): void {
    const needTick = this.props.visible && this.props.nextRetryAt !== null;
    if (needTick && !this.tickTimer) {
      this.tickTimer = window.setInterval(() => this.setState({ now: Date.now() }), 500);
    } else if (!needTick && this.tickTimer) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  /** 点击立即重试：pending 期间禁用；失败原因单独提示，不覆盖后端连接错误。 */
  private handleRetry = async (): Promise<void> => {
    if (this.state.retryPending || this.props.retryInProgress) return;
    this.setState({ retryPending: true, retryError: null });
    try {
      await this.props.onRetry();
    } catch (error) {
      this.setState({ retryError: error instanceof Error ? error.message : "重试请求失败" });
    } finally {
      this.setState({ retryPending: false });
    }
  };

  /**
   * 错误文案二次脱敏：后端已只回脱敏原因，这里再兜底遮掉
   * 形如 key/secret/passphrase/token=xxx 的片段，绝不把凭据显示到页面上。
   */
  private sanitize(error: string): string {
    return error.replace(/(api[-_ ]?key|secret|passphrase|token)\s*[:=]\s*\S+/gi, "$1=***");
  }

  /** 下次重试倒计时文案；到点未更新时显示「正在重试」。 */
  private countdownText(): string | null {
    const { nextRetryAt } = this.props;
    if (!nextRetryAt) return null;
    const remainMs = nextRetryAt - this.state.now;
    if (remainMs <= 0) return "正在重试…";
    const seconds = Math.ceil(remainMs / 1000);
    const at = new Date(nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false });
    return `${seconds} 秒后自动重试（${at}）`;
  }

  public render(): ReactElement | null {
    if (!this.state.mounted) return null;
    const { mode, title, error, attempt, retryInProgress } = this.props;
    const { leaving, retryPending, retryError } = this.state;
    const countdown = this.countdownText();
    const isError = mode === "error";
    return (
      <div
        className={`connection-overlay${leaving ? " leaving" : ""}${isError ? " is-error" : ""}`}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="connection-card glass">
          {/* 全站唯一的 loading 动画：单环旋转 + 静态中心标识，纯 CSS keyframes。
              不再叠加内环/轨道点/脉冲，避免看起来像两个加载动画。 */}
          <div className="connection-orbit" aria-hidden="true">
            <span className="orbit-ring" />
            <span className="orbit-core">{isError ? "!" : "OKX"}</span>
          </div>
          <h2 className="connection-title">{title}</h2>
          {!isError && <p className="connection-subtitle">正在建立行情与账户连接，请稍候…</p>}
          {isError && error && <p className="connection-error">{this.sanitize(error)}</p>}
          {isError && attempt > 0 && (
            <p className="connection-meta">
              已失败 {attempt} 次{countdown ? ` · ${countdown}` : retryInProgress ? " · 正在重试…" : ""}
            </p>
          )}
          {isError && attempt === 0 && countdown && <p className="connection-meta">{countdown}</p>}
          {isError && (
            <>
              <ul className="connection-hints">
                <li>检查代理：Clash 是否运行、节点能否连通 OKX、.env 的 HTTPS_PROXY 端口是否与混合端口一致</li>
                <li>检查实盘 Key：OKX_API_KEY / SECRET / PASSPHRASE 是否为实盘 Key</li>
                <li>检查确认行：.env 是否有 OKX_LIVE_CONFIRM=I_UNDERSTAND_LIVE_TRADING</li>
              </ul>
              <button
                type="button"
                className="btn primary connection-retry"
                disabled={retryPending || retryInProgress}
                onClick={() => void this.handleRetry()}
              >
                {retryInProgress ? "正在重试…" : retryPending ? "正在发起重试…" : "立即重试"}
              </button>
              {retryError && <p className="connection-retry-error">{this.sanitize(retryError)}</p>}
            </>
          )}
        </div>
      </div>
    );
  }
}
