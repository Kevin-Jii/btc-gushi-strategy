/**
 * AiPage —— AI 审核页。
 * 职责：组合 AI 审核面板（状态/结论/历史/复盘）与 AI 对话框，
 * 把所有 AI 相关能力收拢到一个页面，避免旧终端抽屉式入口难找。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { AiPanel } from "../components/AiPanel.js";
import { PromptBar } from "../components/PromptBar.js";

interface AiPageProps {
  state: DashboardState;
  api: ApiClient;
}

export class AiPage extends Component<AiPageProps> {
  public render(): ReactElement {
    return (
      <div className="grid">
        <AiPanel state={this.props.state} api={this.props.api} />
        <PromptBar api={this.props.api} />
      </div>
    );
  }
}
