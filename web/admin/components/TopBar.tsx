/**
 * TopBar —— 后台顶部通栏 navbar（横贯窗口、在侧边栏之上，贴边粘性置顶）。
 * 职责：只放功能项——左：当前页面标题 + 交易对切换；中：最新价/涨跌/高低量；
 * 右：连接状态、环境标识（实盘警示）、更新时间、深浅主题切换。
 * 品牌图标/标题/副标题已按用户要求删除。交易对切换走后端 /api/symbol，由 App 执行后回填。
 * 协作：由 layout/AdminLayout 渲染；数据来自 App 持有的 DashboardState。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { Moon, Sun } from "lucide-react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import type { SocketStatus } from "../services/DashboardSocket.js";
import type { AdminPage } from "./Sidebar.js";
import { SymbolSelector } from "./SymbolSelector.js";
import type { ApiClient } from "../services/ApiClient.js";

/** 页面标题文案，与 Sidebar 导航文案保持一致。 */
const PAGE_TITLES: Record<AdminPage, string> = {
  overview: "总览", positions: "持仓与账户", strategy: "策略信号", ai: "AI 审核", activity: "运行日志",
};

interface TopBarProps {
  page: AdminPage;
  state: DashboardState;
  socketStatus: SocketStatus;
  theme: "light" | "dark";
  switching: boolean;
  api: ApiClient;
  onSymbolChange: (symbol: string) => void;
  onThemeToggle: () => void;
}

export class TopBar extends Component<TopBarProps> {
  public render(): ReactElement {
    const { page, state, socketStatus, theme, switching, api, onSymbolChange, onThemeToggle } = this.props;
    const candle = state.market.latestCandle;
    // 涨跌以当前 K 线开盘价为基准，与旧终端口径一致，避免切换周期后口径漂移。
    const change = candle?.open ? ((state.market.latestPrice - candle.open) / candle.open) * 100 : 0;
    // 交易服务初始化失败时优先展示后台重试状态；推送 socket 已连接不等于 OKX 已恢复。
    const connection = state.connection;
    const retryTime = connection.nextRetryAt
      ? new Date(connection.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false })
      : null;
    const serviceLabel = connection.startupStatus === "retrying"
      ? `连接错误 · 重试中（已失败 ${connection.startupAttempt} 次${retryTime ? ` · ${retryTime} 再试` : ""}）`
      : connection.startupStatus === "starting"
        ? connection.startupAttempt > 0
          ? `连接错误 · 正在重试（第 ${connection.startupAttempt + 1} 次）`
          : "交易服务连接中"
        : connection.startupStatus === "stopped"
          ? "交易服务已停止"
          : socketStatus === "connected" ? "已连接" : socketStatus === "connecting" ? "连接中" : "已断开";
    return (
      <header className="glass topbar">
        <span className="page-title">{PAGE_TITLES[page]}</span>
        {/* 币种选择器：数据源为 OKX instruments 查询（任意币种），默认当前 symbol（配置默认 BTC）。 */}
        <SymbolSelector
          symbol={state.symbol} instruments={state.instruments} switching={switching} api={api}
          onSymbolChange={onSymbolChange}
        />
        <div>
          <span className="price">{FormatService.price(state.market.latestPrice)}</span>
          <span className="muted small"> {state.account.quoteAsset}</span>
          <span className={change >= 0 ? "up" : "down"}> {change >= 0 ? "▲" : "▼"} {FormatService.percent(change)}</span>
        </div>
        {candle && (
          <span className="muted small topbar-ohlc">
            高 {FormatService.price(candle.high)} · 低 {FormatService.price(candle.low)} · 量 {FormatService.amount(candle.volume)}
          </span>
        )}
        <span className="muted small topbar-conn" style={{ marginLeft: "auto" }} title={connection.error ?? undefined}>
          <span className={`dot ${connection.startupStatus === "ready" && socketStatus === "connected" ? "on" : "off"}`} />
          {serviceLabel}
        </span>
        <span className="badge live" title="真实资金交易">
          实盘 · 真实资金
        </span>
        <span className="muted small topbar-updated">
          更新 {FormatService.time(state.updatedAt)}
        </span>
        <button className="btn" onClick={onThemeToggle} aria-label="切换深浅主题" style={{ padding: "8px 12px" }}>
          {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
        </button>
      </header>
    );
  }
}
