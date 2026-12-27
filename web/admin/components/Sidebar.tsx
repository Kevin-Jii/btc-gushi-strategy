/**
 * Sidebar —— 后台左侧导航栏（位于顶部通栏 navbar 之下）。
 * 职责：页面导航（总览/持仓与账户/策略信号/AI 审核/运行日志），
 * 不放 logo 头像与标题文字，顶部直接是导航项（用户明确要求）；
 * 底部常驻连接状态与运行环境（实盘警示），保证任何页面都能一眼看到风险状态。
 * 协作：由 layout/AdminLayout 渲染；页面切换通过 onNavigate 回调上报给 App 统一管理。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { Activity, Bot, Dna, Grid3x3, LayoutDashboard, Settings, Target, Wallet } from "lucide-react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { SocketStatus } from "../services/DashboardSocket.js";

/** 后台页面标识，App 用它决定内容区渲染哪个页面。 */
export type AdminPage = "overview" | "positions" | "strategy" | "evolution" | "markov" | "ai" | "activity" | "settings";

interface SidebarProps {
  page: AdminPage;
  state: DashboardState;
  socketStatus: SocketStatus;
  onNavigate: (page: AdminPage) => void;
}

export class Sidebar extends Component<SidebarProps> {
  /** 导航项定义：页面标识 + 图标 + 文案，新增页面时只改这里。 */
  private readonly items: Array<{ page: AdminPage; label: string; icon: ReactElement }> = [
    { page: "overview", label: "总览", icon: <LayoutDashboard size={18} /> },
    { page: "positions", label: "持仓与账户", icon: <Wallet size={18} /> },
    { page: "strategy", label: "策略信号", icon: <Target size={18} /> },
    { page: "evolution", label: "进化实验室", icon: <Dna size={18} /> },
    { page: "markov", label: "概率矩阵", icon: <Grid3x3 size={18} /> },
    { page: "ai", label: "AI 审核", icon: <Bot size={18} /> },
    { page: "activity", label: "运行日志", icon: <Activity size={18} /> },
    { page: "settings", label: "设置", icon: <Settings size={18} /> },
  ];

  public render(): ReactElement {
    const { page, state, socketStatus, onNavigate } = this.props;
    const socketLabel = socketStatus === "connected" ? "推送已连接" : socketStatus === "connecting" ? "推送连接中" : "推送已断开";
    // 初始化失败时常驻显示后台重试进度，用户换好代理节点后能看到自动恢复。
    const connection = state.connection;
    const retryTime = connection.nextRetryAt
      ? new Date(connection.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false })
      : null;
    const serviceLabel = connection.startupStatus === "retrying"
      ? `连接错误 · 重试中（${connection.startupAttempt} 次${retryTime ? ` · ${retryTime} 再试` : ""}）`
      : connection.startupStatus === "starting"
        ? connection.startupAttempt > 0 ? `连接错误 · 正在重试（第 ${connection.startupAttempt + 1} 次）` : "交易服务连接中"
        : connection.startupStatus === "stopped" ? "交易服务已停止" : "交易服务正常";
    return (
      <aside className="glass sidebar">
        {this.items.map((item) => (
          <button
            key={item.page}
            className={`nav-item ${page === item.page ? "active" : ""}`}
            onClick={() => onNavigate(item.page)}
          >
            {item.icon}
            <span className="label">{item.label}</span>
          </button>
        ))}
        <div className="foot">
          <span>
            <span className={`dot ${socketStatus === "connected" ? "on" : "off"}`} />
            {socketLabel}
          </span>
          <span title={connection.error ?? undefined}>
            <span className={`dot ${connection.startupStatus === "ready" ? "on" : "off"}`} />
            {serviceLabel}
          </span>
          <span>
            <span className={`dot ${state.connection.market ? "on" : "off"}`} />
            行情 {state.connection.market ? "正常" : "断开"}
          </span>
          <span>
            <span className={`dot ${state.connection.userData ? "on" : "off"}`} />
            账户流 {state.connection.userData ? "正常" : "断开"}
          </span>
          <span title="全局策略控制开关状态，设置页可改">
            <span className={`dot ${state.settings.masterTradingEnabled && state.settings.autoTradingEnabled ? "on" : "off"}`} />
            {!state.settings.masterTradingEnabled ? "总开关已关闭" : !state.settings.autoTradingEnabled ? "自动交易已关闭" : state.settings.blockStrategySellExisting ? "禁止策略卖出中" : "策略控制正常"}
          </span>
          <span className="badge live" style={{ textAlign: "center" }} title="真实资金交易">
            实盘环境 · 真实资金
          </span>
        </div>
      </aside>
    );
  }
}
