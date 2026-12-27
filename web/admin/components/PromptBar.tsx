/**
 * PromptBar —— AI 对话输入框。
 * 职责：向 /api/ai-chat 发送自然语言问题并展示回答（旧终端底部 PromptBar 的等价功能，
 * 移入 AI 审核页）。AI 只给分析建议，没有下单能力，界面文案须明示这一点。
 * loading 口径：AI 聊天是 scope=local，只在本卡片内局部细线动画、
 * 不触发全屏，发送按钮与回车在等待期间禁用防重复提问。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { ApiClient } from "../services/ApiClient.js";
import { GlassCard } from "./GlassCard.js";
import { LocalLoading } from "./LocalLoading.js";

interface PromptBarProps {
  api: ApiClient;
}

interface PromptBarState {
  message: string;
  answer: string;
  loading: boolean;
}

export class PromptBar extends Component<PromptBarProps, PromptBarState> {
  public state: PromptBarState = { message: "", answer: "", loading: false };

  private submit = async (): Promise<void> => {
    const message = this.state.message.trim();
    if (!message || this.state.loading) return;
    this.setState({ loading: true });
    try {
      const body = await this.props.api.aiChat(message);
      this.setState({ answer: body.answer ?? "AI 没有返回内容", message: "" });
    } catch (error) {
      this.setState({ answer: error instanceof Error ? error.message : "AI 对话失败" });
    } finally {
      this.setState({ loading: false });
    }
  };

  public render(): ReactElement {
    return (
      <GlassCard title="向 AI 提问（仅分析建议，不下单）">
        <div className="row">
          <input
            className="input" style={{ flex: 1 }} placeholder="例如：当前趋势下适合加仓吗？"
            value={this.state.message}
            onChange={(e) => this.setState({ message: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter") void this.submit(); }}
          />
          <button className="btn primary" disabled={this.state.loading || !this.state.message.trim()} onClick={() => void this.submit()}>
            {this.state.loading ? "思考中…" : "发送"}
          </button>
        </div>
        {/* 局部 loading：等待回复期间只在本卡片内显示，不盖全屏；旧回答保留。 */}
        {this.state.loading && <LocalLoading label="正在 AI 回复…" />}
        {this.state.answer && <p className="small" style={{ marginBottom: 0, whiteSpace: "pre-wrap" }}>{this.state.answer}</p>}
      </GlassCard>
    );
  }
}
