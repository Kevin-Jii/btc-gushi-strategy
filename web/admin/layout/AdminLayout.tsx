/**
 * AdminLayout —— 后台整体布局。
 * 职责：左侧边栏 + 右侧（顶栏 + 内容区）的经典后台骨架，
 * 背景渐变与玻璃质感由 styles/glass.css 的 .admin-shell 提供；
 * 侧边栏与顶栏贴边（无外边距），只有 .content 内容区保留内边距。
 * 协作：App 把当前页面作为 children 传入；导航与顶栏事件向上回调 App。
 */
import { Component } from "react";
import type { ReactElement, ReactNode } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { SocketStatus } from "../services/DashboardSocket.js";
import { Sidebar } from "../components/Sidebar.js";
import type { AdminPage } from "../components/Sidebar.js";
import { TopBar } from "../components/TopBar.js";

interface AdminLayoutProps {
  page: AdminPage;
  state: DashboardState;
  socketStatus: SocketStatus;
  theme: "light" | "dark";
  switching: boolean;
  onNavigate: (page: AdminPage) => void;
  onSymbolChange: (symbol: string) => void;
  onThemeToggle: () => void;
  children: ReactNode;
}

export class AdminLayout extends Component<AdminLayoutProps> {
  public render(): ReactElement {
    const { page, state, socketStatus, theme, switching, onNavigate, onSymbolChange, onThemeToggle, children } = this.props;
    return (
      <div className="admin-shell" data-theme={theme}>
        <Sidebar page={page} state={state} socketStatus={socketStatus} onNavigate={onNavigate} />
        <div className="main">
          <TopBar
            state={state} theme={theme} switching={switching}
            onSymbolChange={onSymbolChange} onThemeToggle={onThemeToggle}
          />
          <div className="content">{children}</div>
        </div>
      </div>
    );
  }
}
