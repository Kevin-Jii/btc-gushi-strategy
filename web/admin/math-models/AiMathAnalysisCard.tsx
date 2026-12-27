/**
 * math-models/AiMathAnalysisCard —— AI 数学分析卡（数据模型 tab 与 AI 面板共用）。
 * 职责：一键触发后端 /api/ai-math-analysis（数学模型上下文 -> AI 结构化五段分析），
 * 展示最近结果与历史，并提供定时自动开关 + 间隔设置（默认关，只分析不下单）。
 * 协作：结果经状态推送回流（state.ai.mathAnalysis），本组件不本地伪造结论；
 * 定时开关走全局设置接口持久化，后端按间隔自动分析并写活动日志。
 * loading 口径：AI 分析是 scope=local，只在本卡片内局部细线动画、
 * 不触发全屏；定时设置保存是 scope=global 仍走全屏。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { DashboardStateDefaults } from "../services/DashboardStateDefaults.js";
import { LocalLoading } from "../components/LocalLoading.js";

interface AiMathAnalysisCardProps {
  state: DashboardState;
  api: ApiClient;
}

interface AiMathAnalysisCardState {
  running: boolean;
  saving: boolean;
  intervalMinutes: string;
}

export class AiMathAnalysisCard extends Component<AiMathAnalysisCardProps, AiMathAnalysisCardState> {
  public state: AiMathAnalysisCardState = { running: false, saving: false, intervalMinutes: "" };

  /** 一键分析；运行期间禁用按钮防重复消耗 AI 配额，失败把后端原因提示给用户。 */
  private runAnalysis = async (): Promise<void> => {
    this.setState({ running: true });
    try {
      await this.props.api.aiMathAnalysis();
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "AI 数学分析失败");
    } finally {
      this.setState({ running: false });
    }
  };

  /** 定时开关/间隔保存：走全局设置接口，后端持久化并重排定时器。 */
  private saveSchedule = async (patch: { aiMathAutoAnalysisEnabled?: boolean; aiMathAutoAnalysisIntervalMinutes?: number }): Promise<void> => {
    this.setState({ saving: true });
    try {
      await this.props.api.updateSettings(patch);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "保存定时设置失败");
    } finally {
      this.setState({ saving: false, intervalMinutes: "" });
    }
  };

  public render(): ReactElement {
    const { state } = this.props;
    const settings = DashboardStateDefaults.settings(state.settings);
    const analysis = state.ai?.mathAnalysis ?? null;
    const history = Array.isArray(state.ai?.mathAnalysisHistory) ? state.ai.mathAnalysisHistory : [];
    const intervalValue = this.state.intervalMinutes !== ""
      ? this.state.intervalMinutes
      : String(settings.aiMathAutoAnalysisIntervalMinutes);
    return (
      <section className="mm-card mm-wide">
        <header className="mm-card-head">
          <h3>AI 数学分析</h3>
          <span className={`badge ${settings.aiMathAutoAnalysisEnabled ? "strategy-running" : ""}`}>
            {settings.aiMathAutoAnalysisEnabled ? `定时开 · 每 ${settings.aiMathAutoAnalysisIntervalMinutes} 分钟` : "定时关"}
          </span>
        </header>
        <p className="mm-note">
          把 GARCH/Kelly/VaR/EVT/卡尔曼/OU/绩效与回测指标交给 AI 做结构化分析，只分析建议、不下单；
          AI 未启用时按钮会明确报错。定时自动默认关，开启后结果进活动日志。
        </p>
        <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <button className="btn" disabled={this.state.running} onClick={() => void this.runAnalysis()}>
            {this.state.running ? "分析中…" : "AI 数学分析"}
          </button>
          <label className="small row" style={{ gap: 6, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={settings.aiMathAutoAnalysisEnabled}
              disabled={this.state.saving}
              onChange={(event) => void this.saveSchedule({ aiMathAutoAnalysisEnabled: event.target.checked })}
            />
            定时自动分析
          </label>
          <label className="small row" style={{ gap: 6, alignItems: "center" }}>
            间隔（分钟）
            <input
              type="number"
              min={5}
              max={1440}
              value={intervalValue}
              disabled={this.state.saving}
              onChange={(event) => this.setState({ intervalMinutes: event.target.value })}
              onBlur={() => {
                const minutes = Number(intervalValue);
                if (Number.isFinite(minutes) && minutes !== settings.aiMathAutoAnalysisIntervalMinutes) {
                  void this.saveSchedule({ aiMathAutoAnalysisIntervalMinutes: minutes });
                } else {
                  this.setState({ intervalMinutes: "" });
                }
              }}
              style={{ width: 72 }}
            />
          </label>
          {!state.ai?.enabled && <span className="small muted">AI 未启用（后端配置后可用）</span>}
        </div>

        {/* 局部 loading：分析期间只在本卡片内显示，不盖全屏；旧结果保留可见。 */}
        {this.state.running && <LocalLoading label="正在 AI 数学分析…" />}
        {!analysis && !this.state.running && <div className="empty">暂无 AI 数学分析，点上方按钮生成</div>}
        {analysis && (
          <div className="grid" style={{ gap: 8, marginTop: 12 }}>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className="badge">{analysis.trigger === "scheduled" ? "定时" : "手动"}</span>
              <span className="small muted">{analysis.symbol} · {analysis.interval}</span>
              <span className="small muted">置信度 {(analysis.confidence * 100).toFixed(0)}%</span>
              <span className="small muted">{FormatService.time(analysis.generatedAt)}</span>
            </div>
            <p style={{ margin: 0 }}><strong>{analysis.summary}</strong></p>
            <div className="small"><span className="muted">当前状态：</span>{analysis.currentState}</div>
            <div className="small"><span className="muted">风险：</span>{analysis.risk}</div>
            <div className="small"><span className="muted">仓位建议：</span>{analysis.positionAdvice}</div>
            <div className="small"><span className="muted">信号一致性：</span>{analysis.signalConsistency}</div>
            {analysis.cautions.length > 0 && (
              <div>
                <div className="small muted">注意事项</div>
                <ul className="small">{analysis.cautions.map((item, index) => <li key={index}>{item}</li>)}</ul>
              </div>
            )}
          </div>
        )}

        {history.length > 1 && (
          <div className="list" style={{ marginTop: 12 }}>
            {history.slice(1, 6).map((item, index) => (
              <div key={`${item.generatedAt}-${index}`} className="list-item row" style={{ gap: 8 }}>
                <span className="badge">{item.trigger === "scheduled" ? "定时" : "手动"}</span>
                <span className="small">{item.summary}</span>
                <span className="small muted" style={{ marginLeft: "auto" }}>{FormatService.time(item.generatedAt)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }
}
