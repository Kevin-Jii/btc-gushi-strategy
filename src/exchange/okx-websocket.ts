/**
 * OKX WebSocket 连接器：行情/账户流的建连、心跳、断线指数退避重连与消息解析。
 * 口径：首次连接失败抛错给调用方（启动期可见），之后断线自动重连并回调连接状态，
 * 避免状态假装 connected；代理 Agent 与 REST 共用同一配置。
 */
import WebSocket from "ws";
import type { OkxConfig } from "./okx-config.js";
import { logger } from "../utils/logger.js";
import { createProxyAgent, describeProxy } from "../utils/proxy.js";

/** OKX 原始 JSON 记录。 */
export type OkxJsonRecord = Record<string, unknown>;

/** WebSocket 连接器：一个实例对应一份 OKX 实盘配置，固定连接实盘域名。 */
export class OkxWebSocketConnector {
  public constructor(private readonly config: OkxConfig) {}

  /**
   * 建立带心跳与指数退避重连的 WS；首次连接失败抛错，之后断线自动重连并回调状态。
   * kind 对应 OKX 三个网关：public=行情（tickers/books 等）、private=账户/订单、
   * business=K线 candle 等频道（2023-06 起 candle 只在 business 上提供，
   * 订到 public 会被拒且不推送——这是 K 线不实时跳动的根因）。
   */
  public async connectWithReconnect(
    kind: "public" | "private" | "business",
    setup: (socket: WebSocket) => Promise<void>,
    onMessage: (raw: WebSocket.RawData) => void,
    onConnectionChange?: (connected: boolean) => void,
  ): Promise<() => Promise<void>> {
    let stopped = false;
    let socket: WebSocket | null = null;
    let wake: (() => void) | null = null;

    const runOnce = async (onReady: () => void): Promise<void> => {
      const current = this.openSocket(kind);
      socket = current;
      let lastSeenAt = Date.now();
      current.on("message", (raw: WebSocket.RawData) => {
        lastSeenAt = Date.now();
        if (raw.toString() === "pong") return;
        onMessage(raw);
      });
      const closed = new Promise<void>((resolve) => current.once("close", () => resolve()));
      try {
        await this.waitForOpen(current);
        await setup(current);
      } catch (error) {
        current.terminate();
        throw error;
      }
      onConnectionChange?.(true);
      onReady();
      const heartbeat = setInterval(() => {
        if (current.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastSeenAt > 35_000) {
          logger.warn(`OKX ${kind} WebSocket 心跳超时，主动断开重连`);
          current.terminate();
          return;
        }
        current.send("ping");
      }, 20_000);
      await closed;
      clearInterval(heartbeat);
      onConnectionChange?.(false);
    };

    // 首次连接就绪后即返回；断线后在后台指数退避重连，直到 stop。
    await new Promise<void>((resolveReady, rejectReady) => {
      let firstSettled = false;
      void (async () => {
        let attempt = 0;
        while (!stopped) {
          try {
            await runOnce(() => {
              attempt = 0;
              if (!firstSettled) { firstSettled = true; resolveReady(); }
            });
          } catch (error) {
            // 首次连接也给几次退避重试（启动瞬间代理未就绪很常见），全失败才抛给调用方。
            if (!firstSettled && attempt >= 4) { firstSettled = true; rejectReady(error); return; }
            logger.warn(`OKX ${kind} WebSocket ${firstSettled ? "重连" : "首次连接"}失败（链路=${describeProxy()}）：${error instanceof Error ? error.message : String(error)}`);
          }
          if (stopped) break;
          attempt += 1;
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
          logger.warn(`OKX ${kind} WebSocket 已断开，${delay}ms 后第 ${attempt} 次重连`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            wake = () => { clearTimeout(timer); resolve(); };
          });
        }
      })();
    });

    return async () => {
      stopped = true;
      wake?.();
      if (socket && socket.readyState === WebSocket.OPEN) socket.close();
      socket = null;
    };
  }


  private openSocket(kind: "public" | "private" | "business"): WebSocket {
    // 只跑实盘：固定实盘 WS 域名，不带模拟盘标记头。
    const agent = createProxyAgent();
    const socket = new WebSocket(`wss://ws.okx.com:8443/ws/v5/${kind}`, {
      ...(agent ? { agent } : {}),
    });
    socket.on("error", () => undefined);
    return socket;
  }

  private waitForOpen(socket: WebSocket): Promise<void> {
    if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onOpen = (): void => { cleanup(); resolve(); };
      const onError = (error: Error): void => { cleanup(); reject(error); };
      const cleanup = (): void => { socket.off("open", onOpen); socket.off("error", onError); };
      socket.once("open", onOpen);
      socket.once("error", onError);
    });
  }

  public waitForMessage(socket: WebSocket, predicate: (message: OkxJsonRecord) => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const onMessage = (raw: WebSocket.RawData): void => {
        const message = this.parse(raw);
        if (message && predicate(message)) { cleanup(); resolve(); }
        else if (message?.event === "error") { cleanup(); reject(new Error(`OKX WebSocket login failed: ${String(message.msg ?? "unknown error")}`)); }
      };
      const onError = (error: Error): void => { cleanup(); reject(error); };
      const cleanup = (): void => { socket.off("message", onMessage); socket.off("error", onError); };
      socket.on("message", onMessage);
      socket.once("error", onError);
    });
  }

  public parse(raw: WebSocket.RawData): OkxJsonRecord | null {
    try {
      const parsed: unknown = JSON.parse(raw.toString());
      return typeof parsed === "object" && parsed !== null ? parsed as OkxJsonRecord : null;
    } catch {
      return null;
    }
  }

}
