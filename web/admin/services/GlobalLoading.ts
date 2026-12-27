/**
 * GlobalLoading —— 全局接口 loading 状态中心（服务层单例）。
 * 职责：统一管理「用户主动触发的接口请求」全屏加载态，ApiClient 在请求
 * 开始/结束时上报，GlobalLoadingOverlay 订阅渲染；组件不各自写 loading。
 * 触发口径：只统计 scope=global 的用户主动操作（切币种周期、策略增删改、
 * 回测、设置保存、下单等，登记在 ApiClient 的 LOADING_SCOPES）；
 * AI 类 scope=local 不上报，只在对应卡片内局部 loading；状态推送
 * （WebSocket）与轮询（进化进度、首屏快照）不上报，避免全屏闪。
 * 首屏/连接失败仍走 ConnectionOverlay。
 * 防闪烁：请求开始后延迟 180ms 才显示，快请求（本地后端常见）根本不露面；
 * 一旦显示至少停留 450ms，避免刚出现就消失的闪断感。
 * 失败明示：已显示过 loading 的请求失败时留一条可关闭的错误提示（4 秒
 * 自动消失）；快失败不重复提示，仍由调用方原有错误处理负责。
 */
export interface GlobalLoadingSnapshot {
  /** 全屏 loading 是否可见。 */
  visible: boolean;
  /** 当前最晚开始的请求文案，如「正在回测」。 */
  label: string;
  /** 进行中的用户请求数（并发时只显示一层，全部结束才消失）。 */
  pending: number;
  /** 本轮 loading 开始时间（Unix 毫秒），覆盖层据此显示已等待秒数。 */
  startedAt: number;
  /** 慢请求失败提示；null 表示无提示。 */
  error: string | null;
}

/** 延迟出现阈值（毫秒）：短于此的请求不显示全屏 loading。 */
const SHOW_DELAY_MS = 180;
/** 最短显示时长（毫秒）：显示后至少停留这么久再消失。 */
const MIN_VISIBLE_MS = 450;
/** 失败提示自动消失时长（毫秒）。 */
const ERROR_NOTICE_MS = 4000;

type Listener = (snapshot: GlobalLoadingSnapshot) => void;

export class GlobalLoading {
  private static instance: GlobalLoading | null = null;

  /** 全局单例：ApiClient 上报与覆盖层订阅必须指向同一实例。 */
  public static shared(): GlobalLoading {
    if (!GlobalLoading.instance) GlobalLoading.instance = new GlobalLoading();
    return GlobalLoading.instance;
  }

  private readonly listeners = new Set<Listener>();
  private readonly pendingLabels = new Map<number, string>();
  private nextToken = 1;
  private visible = false;
  private shownAt = 0;
  private startedAt = 0;
  private label = "正在加载中";
  private error: string | null = null;
  private showTimer: number | undefined;
  private hideTimer: number | undefined;
  private errorTimer: number | undefined;

  /** 订阅状态变化；返回取消订阅函数，组件卸载时必须调用。 */
  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  public snapshot(): GlobalLoadingSnapshot {
    return {
      visible: this.visible,
      label: this.label,
      pending: this.pendingLabels.size,
      startedAt: this.startedAt,
      error: this.error,
    };
  }

  /**
   * 登记一个用户主动请求，返回令牌；请求结束（成功或失败）必须调 end。
   * 并发请求共用一层覆盖，文案跟随最晚开始的请求。
   */
  public begin(label: string): number {
    const token = this.nextToken++;
    const first = this.pendingLabels.size === 0;
    this.pendingLabels.set(token, label);
    this.label = label;
    if (first) {
      this.startedAt = Date.now();
      this.clearError();
      if (this.hideTimer) {
        // 上一轮还在最短显示期内：直接延续显示，不闪断。
        window.clearTimeout(this.hideTimer);
        this.hideTimer = undefined;
      }
      if (!this.visible && !this.showTimer) {
        this.showTimer = window.setTimeout(() => {
          this.showTimer = undefined;
          if (this.pendingLabels.size === 0) return;
          this.visible = true;
          this.shownAt = Date.now();
          this.emit();
        }, SHOW_DELAY_MS);
      }
    }
    this.emit();
    return token;
  }

  /**
   * 请求结束上报。errorMessage 非空表示失败：只有已经显示过全屏
   * loading 的慢请求才留提示，快失败交给调用方原有提示不重复刷。
   */
  public end(token: number, errorMessage?: string): void {
    if (!this.pendingLabels.delete(token)) return;
    if (this.pendingLabels.size > 0) {
      // 还有并发请求：文案回退到仍在进行的最后一个。
      this.label = [...this.pendingLabels.values()].at(-1) ?? this.label;
      this.emit();
      return;
    }
    if (this.showTimer) {
      window.clearTimeout(this.showTimer);
      this.showTimer = undefined;
    }
    const wasVisible = this.visible;
    if (errorMessage && wasVisible) this.showError(errorMessage);
    if (!wasVisible) {
      this.emit();
      return;
    }
    const remainMs = MIN_VISIBLE_MS - (Date.now() - this.shownAt);
    if (remainMs <= 0) {
      this.visible = false;
      this.emit();
      return;
    }
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = undefined;
      if (this.pendingLabels.size > 0) return;
      this.visible = false;
      this.emit();
    }, remainMs);
    this.emit();
  }

  /** 手动关闭失败提示（覆盖层关闭按钮）。 */
  public dismissError(): void {
    this.clearError();
    this.emit();
  }

  private showError(message: string): void {
    this.error = message;
    if (this.errorTimer) window.clearTimeout(this.errorTimer);
    this.errorTimer = window.setTimeout(() => {
      this.errorTimer = undefined;
      this.error = null;
      this.emit();
    }, ERROR_NOTICE_MS);
  }

  private clearError(): void {
    this.error = null;
    if (this.errorTimer) {
      window.clearTimeout(this.errorTimer);
      this.errorTimer = undefined;
    }
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}
