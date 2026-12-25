/**
 * AdminLayout —— 后台整体布局。
 * 职责：顶部 navbar 通栏（横贯窗口、在侧边栏之上）+ 下方左侧边栏与内容区，
 * 背景渐变与玻璃质感由 styles/glass.css 的 .admin-shell 提供；
 * navbar 与侧边栏贴边（无外边距），只有 .content 内容区保留内边距。
 * 品牌图标/标题/副标题已按用户要求删除，navbar 只放功能项。
 * 协作：App 把当前页面作为 children 传入；导航与顶栏事件向上回调 App。
 */
import { Component } from "react";
import type { ReactElement, ReactNode } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { SocketStatus } from "../services/DashboardSocket.js";
import { Sidebar } from "../components/Sidebar.js";
import type { AdminPage } from "../components/Sidebar.js";
import { TopBar } from "../components/TopBar.js";
import type { ApiClient } from "../services/ApiClient.js";

interface AdminLayoutProps {
  page: AdminPage;
  state: DashboardState;
  socketStatus: SocketStatus;
  theme: "light" | "dark";
  switching: boolean;
  api: ApiClient;
  onNavigate: (page: AdminPage) => void;
  onSymbolChange: (symbol: string) => void;
  onThemeToggle: () => void;
  /** 全屏连接覆盖层（App 传入）：渲染在 shell 内以继承深浅主题变量，fixed 定位覆盖全屏。 */
  overlay?: ReactNode;
  /** 覆盖层正在显示：底下 navbar/侧栏/内容隐藏，只剩全屏一个 loading 动画。 */
  overlayActive?: boolean;
  children: ReactNode;
}

export class AdminLayout extends Component<AdminLayoutProps> {
  public render(): ReactElement {
    const { page, state, socketStatus, theme, switching, api, onNavigate, onSymbolChange, onThemeToggle, overlay, overlayActive, children } = this.props;
    return (
      <div className={`admin-shell${overlayActive ? " overlay-active" : ""}`} data-theme={theme}>
        {/* navbar 通栏在最上层，横贯整个窗口宽度 */}
        <TopBar
          page={page} state={state} socketStatus={socketStatus} theme={theme} switching={switching} api={api}
          onSymbolChange={onSymbolChange} onThemeToggle={onThemeToggle}
        />
        <div className="shell-body">
          <Sidebar page={page} state={state} socketStatus={socketStatus} onNavigate={onNavigate} />
          <div className="main">
            <div className="content">{children}</div>
          </div>
        </div>
        {overlay}
      </div>
    );
  }
}
