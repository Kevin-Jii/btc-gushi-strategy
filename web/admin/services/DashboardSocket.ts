/**
 * DashboardSocket —— /ws 状态推送连接（服务层）。
 * 职责：维护与后端的 WebSocket 长连接，把 state 推送与连接状态回调给 App；
 * 断线后每 2.5 秒自动重连，直到 disconnect() 显式停止。
 * 为什么重连不设上限：后台是常开监控界面，后端重启/代理抖动后应自愈，
 * 连接状态在侧栏常驻展示，用户能看到当前是否断开。
 */
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";

export type SocketStatus = "connecting" | "connected" | "offline";


export class DashboardSocket {
  private socket: WebSocket | null = null;
  private retryTimer: number | undefined;
  private stopped = false;

  public constructor(
    private readonly onState: (state: DashboardState) => void,
    private readonly onStatus: (status: SocketStatus) => void,
  ) {}

  /** 开始连接（重复调用前应先 disconnect，避免双连接重复推送）。 */
  public connect(): void {
    this.stopped = false;
    this.open();
  }

  /** 停止连接并取消待执行的重连，组件卸载时调用，防止泄漏与卸载后 setState。 */
  public disconnect(): void {
    this.stopped = true;
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    this.socket?.close();
    this.socket = null;
  }

  /** 建立一条新连接并绑定事件；onclose 里安排重连，onerror 只关连接、统一走 onclose。 */
  private open(): void {
    if (this.stopped) return;
    this.onStatus("connecting");
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
    this.socket = socket;
    socket.onopen = () => this.onStatus("connected");
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data as string) as { type?: string; payload?: DashboardState };
        if (message.type === "state" && message.payload) this.onState(message.payload);
      } catch {
        // 非 JSON 消息忽略
      }
    };
    socket.onclose = () => {
      this.onStatus("offline");
      if (!this.stopped) this.retryTimer = window.setTimeout(() => this.open(), 2500);
    };
    socket.onerror = () => socket.close();
  }
}
