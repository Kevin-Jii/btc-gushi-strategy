/**
 * AutomationPanel —— 策略自动执行开关面板。
 * 职责：勾选要启用自动执行的策略，输入密码后经 /api/automation 提交；
 * 不支持自动执行的策略（executionSupported=false）禁止勾选并注明原因。
 * 协作：当前启用状态来自 DashboardState.automation，提交后等 WS 推送回流，
 * 本地勾选只是待提交草稿，不代表已生效。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { GlassCard } from "./GlassCard.js";

interface AutomationPanelProps {
  state: DashboardState;
  api: ApiClient;
}

interface AutomationPanelState {
  selected: string[];
  password: string;
  loading: boolean;
  /** 是否已用后端状态初始化过勾选；只初始化一次，避免推送覆盖用户正在编辑的草稿。 */
  initialized: boolean;
}

export class AutomationPanel extends Component<AutomationPanelProps, AutomationPanelState> {
  public state: AutomationPanelState = { selected: [], password: "", loading: false, initialized: false };

  public componentDidUpdate(): void {
    // 后端状态首次到达（策略列表非空）时同步一次勾选，之后以用户草稿为准。
    if (!this.state.initialized && this.props.state.strategies.length > 0) {
      this.setState({ selected: this.props.state.automation.strategyIds, initialized: true });
    }
  }

  private toggle(id: string, supported: boolean): void {
    if (!supported) return;
    this.setState((prev) => ({
      selected: prev.selected.includes(id) ? prev.selected.filter((item) => item !== id) : [...prev.selected, id],
    }));
  }

  private submit = async (): Promise<void> => {
    this.setState({ loading: true });
    try {
      await this.props.api.setAutomation(this.state.selected, this.state.password);
      this.setState({ password: "" });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "策略状态切换失败");
    } finally {
      this.setState({ loading: false });
    }
  };

  public render(): ReactElement {
    const { state } = this.props;
    return (
      <GlassCard title="自动执行">
        <div className="list">
          {state.strategies.length === 0 && <div className="empty">暂无策略数据</div>}
          {state.strategies.map((item) => (
            <label key={item.id} className="list-item row" style={{ cursor: item.executionSupported ? "pointer" : "not-allowed" }}>
              <input
                type="checkbox"
                checked={this.state.selected.includes(item.id)}
                disabled={!item.executionSupported}
                onChange={() => this.toggle(item.id, item.executionSupported)}
              />
              <span>{item.name}</span>
              <span className="badge">{item.status}</span>
              {!item.executionSupported && <span className="small muted">不支持自动执行</span>}
              <span className="small muted" style={{ marginLeft: "auto" }}>
                {state.automation.strategyIds.includes(item.id) ? "已启用" : "未启用"}
              </span>
            </label>
          ))}
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <input
            className="input" type="password" placeholder="确认密码" autoComplete="off"
            style={{ maxWidth: 220 }} value={this.state.password}
            onChange={(e) => this.setState({ password: e.target.value })}
          />
          <button className="btn primary" disabled={this.state.loading || !this.state.password} onClick={() => void this.submit()}>
            {this.state.loading ? "提交中…" : "应用自动执行设置"}
          </button>
        </div>
      </GlassCard>
    );
  }
}
