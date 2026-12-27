/**
 * AiPage —— AI 审核页。
 * 职责：组合 AI 审核面板（状态/结论/历史/复盘）与 AI 对话框，
 * 「AI 审核状态」卡片标题行右侧的「历史记录」按钮打开右侧抽屉，查看全部落库的 AI 审核/提问/
 * 数学分析/复盘（重启不丢），避免审核完找不到 AI 返回数据。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { AiPanel } from "../components/AiPanel.js";
import { PromptBar } from "../components/PromptBar.js";
import { AiHistoryDrawer } from "../components/AiHistoryDrawer.js";

interface AiPageProps {
  state: DashboardState;
  api: ApiClient;
}

interface AiPageState {
  historyOpen: boolean;
}

export class AiPage extends Component<AiPageProps, AiPageState> {
  public state: AiPageState = { historyOpen: false };

  public render(): ReactElement {
    return (
      <div className="grid">
        {/* 「历史记录」按钮不在页面外悬浮，由 AiPanel 放进「AI 审核状态」卡片标题行右侧。 */}
        <AiPanel
          state={this.props.state}
          api={this.props.api}
          onOpenHistory={() => this.setState({ historyOpen: true })}
        />
        <PromptBar api={this.props.api} />
        <AiHistoryDrawer
          api={this.props.api}
          open={this.state.historyOpen}
          onClose={() => this.setState({ historyOpen: false })}
        />
      </div>
    );
  }
}
