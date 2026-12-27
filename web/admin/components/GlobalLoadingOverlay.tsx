/**
 * GlobalLoadingOverlay —— 用户主动接口调用的全屏加载层。
 * 职责：订阅 services/GlobalLoading 状态，慢请求（>180ms）时全屏实色底
 * 覆盖（极简终端风）+ 中央细线描绘场景（MarketLoadingScene）+
 * 小字「正在加载中」+ 具体操作文案（无蜡烛阵列、无大方块），拦截点击
 * 防重复操作；请求结束自动消失。慢请求失败留顶部错误提示可手动关闭。
 * 边界：首屏/连接 OKX 失败走 ConnectionOverlay（z-index 更高），本层
 * 只管日常接口；状态推送与轮询不触发，页面不会无故全屏闪。
 * 等待超过 8 秒补一句「仍在处理，请勿重复操作」，超时由 ApiClient
 * 的请求超时统一报错并走失败提示，不会无限转圈。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { GlobalLoading } from "../services/GlobalLoading.js";
import type { GlobalLoadingSnapshot } from "../services/GlobalLoading.js";
import { MarketLoadingScene } from "./MarketLoadingScene.js";

interface GlobalLoadingOverlayState {
  snapshot: GlobalLoadingSnapshot;
  /** 等待秒数刷新用的当前时间，仅 loading 可见时每 500ms 更新。 */
  now: number;
}

export class GlobalLoadingOverlay extends Component<Record<string, never>, GlobalLoadingOverlayState> {
  private unsubscribe: (() => void) | null = null;
  private tickTimer: number | undefined;

  public state: GlobalLoadingOverlayState = {
    snapshot: GlobalLoading.shared().snapshot(),
    now: Date.now(),
  };

  public componentDidMount(): void {
    this.unsubscribe = GlobalLoading.shared().subscribe((snapshot) => {
      this.setState({ snapshot, now: Date.now() }, () => this.syncTick());
    });
  }

  public componentWillUnmount(): void {
    this.unsubscribe?.();
    if (this.tickTimer) window.clearInterval(this.tickTimer);
  }

  /** 秒数定时器只在 loading 可见时运行，平时停掉不空转。 */
  private syncTick(): void {
    const needTick = this.state.snapshot.visible;
    if (needTick && !this.tickTimer) {
      this.tickTimer = window.setInterval(() => this.setState({ now: Date.now() }), 500);
    } else if (!needTick && this.tickTimer) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  public render(): ReactElement | null {
    const { snapshot, now } = this.state;
    const { visible, label, startedAt, error } = snapshot;
    if (!visible && !error) return null;
    const waitedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
    return (
      <>
        {visible && (
          <div className="global-loading" role="status" aria-live="polite" aria-label="正在加载中">
            <MarketLoadingScene />
            <div className="global-loading-content">
              <p className="global-loading-title">正在加载中</p>
              <p className="global-loading-label">
                {label}{waitedSeconds >= 2 ? ` · 已等待 ${waitedSeconds} 秒` : ""}
              </p>
              {waitedSeconds >= 8 && (
                <p className="global-loading-hint">仍在处理，请勿重复操作；超时会自动提示</p>
              )}
              <span className="global-loading-bar" aria-hidden="true"><i /></span>
            </div>
          </div>
        )}
        {error && !visible && (
          <div className="global-loading-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => GlobalLoading.shared().dismissError()}
            >
              ×
            </button>
          </div>
        )}
      </>
    );
  }
}
