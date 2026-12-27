/**
 * AiPanel —— AI 审核面板。
 * 职责：展示 AI 是否启用、决策模式与模型，最新审核结论（建议/规则状态/置信度/
 * 摘要/证据/风险/失效条件）、历史审核与交易复盘，并可发起四类主动分析（/api/ai-review）。
 * 协作：数据来自 DashboardState.ai；发起分析后结果同样经 WS 推送回流，
 * 本组件只负责触发与展示，不本地伪造结论。
 * loading 口径：AI 审核是 scope=local，只在「AI 审核状态」卡片内
 * 局部细线动画、不触发全屏，按钮禁用防重复消耗配额。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";
import { AiMathAnalysisCard } from "../math-models/AiMathAnalysisCard.js";
import { LocalLoading } from "./LocalLoading.js";

/** 主动分析类型，与后端 /api/ai-review 的 analysisType 取值一一对应。 */
const ANALYSIS_OPTIONS = [
  { id: "market-trend", label: "市场趋势分析" },
  { id: "strategy-signal", label: "策略信号评估" },
  { id: "risk-assessment", label: "风险评估" },
  { id: "position-review", label: "持仓复盘" },
] as const;

interface AiPanelProps {
  state: DashboardState;
  api: ApiClient;
  /** 打开 AI 历史记录抽屉；按钮放在「AI 审核状态」卡片标题行右侧。 */
  onOpenHistory?: () => void;
}

interface AiPanelState {
  runningType: string | null;
}

export class AiPanel extends Component<AiPanelProps, AiPanelState> {
  public state: AiPanelState = { runningType: null };

  /** 发起主动分析；运行期间禁用按钮，防止重复消耗 AI 配额。 */
  private runAnalysis = async (analysisType: string): Promise<void> => {
    this.setState({ runningType: analysisType });
    try {
      await this.props.api.aiReview(analysisType);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "AI 分析失败");
    } finally {
      this.setState({ runningType: null });
    }
  };

  public render(): ReactElement {
    const { ai } = this.props.state;
    const latest = ai.latest;
    return (
      <div className="grid">
        <GlassCard
          title="AI 审核状态"
          actions={
            this.props.onOpenHistory ? (
              <button className="btn" onClick={this.props.onOpenHistory}>
                历史记录
              </button>
            ) : undefined
          }
        >
          <div className="row">
            <span className="badge">{ai.enabled ? "已启用" : "未启用"}</span>
            <span className="badge">{ai.decisionMode === "veto" ? "否决模式" : "顾问模式"}</span>
            <span className="muted small">模型 {ai.model}</span>
          </div>
          <div className="row" style={{ marginTop: 14 }}>
            {ANALYSIS_OPTIONS.map((option) => (
              <button
                key={option.id} className="btn"
                disabled={this.state.runningType !== null}
                onClick={() => void this.runAnalysis(option.id)}
              >
                {this.state.runningType === option.id ? "分析中…" : option.label}
              </button>
            ))}
          </div>
          {/* 局部 loading：审核期间只在本卡片内显示，不盖全屏。 */}
          {this.state.runningType !== null && <LocalLoading label="正在 AI 审核…" />}
        </GlassCard>

        <AiMathAnalysisCard state={this.props.state} api={this.props.api} />

        <GlassCard title="最新审核结论">
          {!latest && <div className="empty">暂无 AI 审核记录</div>}
          {latest && (
            <div className="grid" style={{ gap: 10 }}>
              <div className="row">
                <span className="badge">{latest.recommendation}</span>
                <span className="badge">{latest.ruleStatus === "PASS" ? "规则通过" : latest.ruleStatus === "FAIL" ? "规则不通过" : "规则不确定"}</span>
                <span className="muted small">置信度 {(latest.confidence * 100).toFixed(0)}%</span>
                <span className="muted small">{FormatService.time(latest.generatedAt)}</span>
              </div>
              <p style={{ margin: 0 }}>{latest.summary}</p>
              {latest.evidence?.length > 0 && (
                <div><div className="small muted">证据</div><ul>{latest.evidence.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
              )}
              {latest.risks?.length > 0 && (
                <div><div className="small muted">风险</div><ul>{latest.risks.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
              )}
              {latest.invalidation && <div className="small"><span className="muted">失效条件：</span>{latest.invalidation}</div>}
            </div>
          )}
        </GlassCard>

        <GlassCard title="历史审核">
          {ai.history.length === 0 && <div className="empty">暂无历史记录</div>}
          <div className="list">
            {ai.history.slice(0, 20).map((item, index) => (
              <div key={index} className="list-item row">
                <span className="badge">{item.recommendation}</span>
                <span className="small muted">{item.ruleStatus}</span>
                <span className="small">置信度 {(item.confidence * 100).toFixed(0)}%</span>
                <span className="small muted" style={{ marginLeft: "auto" }}>{FormatService.time(item.generatedAt)}</span>
              </div>
            ))}
          </div>
        </GlassCard>

        <GlassCard title="交易复盘">
          {ai.outcomeReviews.length === 0 && <div className="empty">暂无复盘记录</div>}
          <div className="list">
            {ai.outcomeReviews.map((item, index) => (
              <div key={index} className="list-item">
                <div className="row">
                  <strong>{item.symbol}</strong>
                  <span className={item.realizedProfit >= 0 ? "up" : "down"}>
                    {FormatService.signed(item.realizedProfit)}（{FormatService.percent(item.realizedProfitPercent)}）
                  </span>
                </div>
                <p className="small" style={{ margin: "6px 0 0" }}>{item.review.summary}</p>
                {item.review.lessons?.length > 0 && (
                  <ul className="small">{item.review.lessons.map((lesson, i) => <li key={i}>{lesson}</li>)}</ul>
                )}
              </div>
            ))}
          </div>
        </GlassCard>
      </div>
    );
  }
}
