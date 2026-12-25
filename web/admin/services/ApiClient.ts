/**
 * ApiClient —— 后端 HTTP 接口客户端（服务层）。
 * 职责：集中封装全部 /api/* 调用，组件只调语义化方法、不直接 fetch，
 * 后端路径或错误格式变化时只改这一个文件。
 * 协作：App 创建单例并分发给各页面/面板；实时状态推送不在这里，走 DashboardSocket。
 * 约定：非 2xx 一律抛 Error，消息优先取后端返回的 error 字段，调用方负责提示用户。
 */
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
export class ApiClient {
  /** 统一 POST JSON 并解析响应；失败抛错，成功返回解析后的数据。 */
  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `请求失败（${response.status}）`);
    return data;
  }

  /** 拉取状态快照（首屏用）；失败返回 null 而不是抛错，页面先以空状态渲染、等推送补齐。 */
  public async getState(): Promise<DashboardState | null> {
    const response = await fetch("/api/state");
    if (!response.ok) return null;
    return (await response.json()) as DashboardState;
  }

  /** 查询 OKX 可用交易对列表（后端带 10 分钟缓存）；失败抛带后端原因的 Error。 */
  public async getInstruments(): Promise<DashboardState["instruments"]> {
    const response = await fetch("/api/instruments");
    const data = (await response.json().catch(() => ({}))) as DashboardState["instruments"] & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `查询币种失败（${response.status}）`);
    return data;
  }

  /** 立即重试连接 OKX：后端取消等待中的自动重试并马上再试，防并发由后端保证；返回当前状态，恢复进度经推送回流。 */
  public retryConnection(): Promise<DashboardState> {
    return this.post<DashboardState>("/api/retry-connection", {});
  }

  public switchSymbol(symbol: string): Promise<DashboardState> {
    return this.post<DashboardState>("/api/symbol", { symbol });
  }

  /** 切换周期；后端返回切换后的完整状态，失败抛带后端原因的 Error。 */
  public switchInterval(interval: string): Promise<DashboardState> {
    return this.post<DashboardState>("/api/interval", { interval });
  }

  public tradeReview(payload: TradePayload): Promise<{ ai?: DashboardState["ai"] }> {
    return this.post("/api/trade-review", payload);
  }

  public trade(payload: TradePayload & { side: "BUY" | "SELL"; tradePassword: string }): Promise<unknown> {
    return this.post("/api/trade", payload);
  }

  public setAutomation(strategyIds: string[], password: string): Promise<unknown> {
    return this.post("/api/automation", { strategyIds, password });
  }

  public aiReview(analysisType: string): Promise<unknown> {
    return this.post("/api/ai-review", { analysisType });
  }

  public aiChat(message: string): Promise<{ answer?: string }> {
    return this.post("/api/ai-chat", { message });
  }
}

export interface TradePayload {
  strategyId: string;
  interval: string;
  leverage: number;
  marginAmount: number;
  contracts?: number;
}
