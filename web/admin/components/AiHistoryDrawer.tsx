/**
 * AiHistoryDrawer —— AI 历史记录右侧抽屉。
 * 职责：分页拉取后端 ai_history（审核/提问/数学分析/复盘统一落库），
 * 按时间新到旧展示类型/结论徽标/摘要，点击展开 AI 返回全文，
 * 支持删除单条与清空（均二次确认）、滚动到底自动加载下一页。
 * 协作：数据只走 ApiClient 历史接口；旧后端无此接口时明示错误不白屏。
 * loading 口径：分页/删除/清空都是局部态，只在抽屉内显示，不触发全屏。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { ApiClient, type AiHistoryRecord } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { LocalLoading } from "./LocalLoading.js";

interface AiHistoryDrawerProps {
  api: ApiClient;
  open: boolean;
  onClose: () => void;
}

interface AiHistoryDrawerState {
  items: AiHistoryRecord[];
  total: number;
  loading: boolean;
  /** 删除/清空进行中（抽屉内局部 loading，按钮禁用防重复）。 */
  busy: boolean;
  error: string;
  expandedId: string | null;
}

const KIND_LABEL: Record<AiHistoryRecord["kind"], string> = {
  review: "AI 审核", chat: "AI 提问", math: "数学分析", outcome: "交易复盘",
};
const PAGE_SIZE = 20;

/** 结论色标：买入/做多绿、卖出/做空红、观望灰，其余琥珀提示。 */
function conclusionClass(conclusion: string): string {
  const text = conclusion.toUpperCase();
  if (/BUY|LONG|做多|买入|开多/.test(text)) return "ai-history-conclusion is-up";
  if (/SELL|SHORT|做空|卖出|开空/.test(text)) return "ai-history-conclusion is-down";
  if (/HOLD|观望|持有|等待/.test(text)) return "ai-history-conclusion is-hold";
  return "ai-history-conclusion is-warn";
}

export class AiHistoryDrawer extends Component<AiHistoryDrawerProps, AiHistoryDrawerState> {
  public state: AiHistoryDrawerState = { items: [], total: 0, loading: false, busy: false, error: "", expandedId: null };

  public componentDidMount(): void { this.lockBodyScroll(this.props.open); }

  public componentWillUnmount(): void { this.lockBodyScroll(false); }

  public componentDidUpdate(prev: AiHistoryDrawerProps): void {
    // 抽屉打开时锁定页面滚动，只保留抽屉内容区一个滚动条，避免双滚动条。
    if (this.props.open !== prev.open) this.lockBodyScroll(this.props.open);
    // 每次打开重新拉第一页，保证刚审核/提问完立刻能在历史里看到。
    if (this.props.open && !prev.open) void this.load(true);
  }

  /** 锁定/恢复 body 滚动；关闭或卸载必须恢复，不能把页面锁死。 */
  private lockBodyScroll(lock: boolean): void {
    document.body.style.overflow = lock ? "hidden" : "";
  }

  /** 拉取一页历史；reset=true 从头加载，否则追加下一页。 */
  private load = async (reset: boolean): Promise<void> => {
    if (this.state.loading) return;
    this.setState({ loading: true, error: "" });
    try {
      const offset = reset ? 0 : this.state.items.length;
      const page = await this.props.api.getAiHistory(PAGE_SIZE, offset);
      this.setState((state) => ({
        items: reset ? page.items : [...state.items, ...page.items],
        total: page.total, loading: false,
      }));
    } catch (error) {
      this.setState({ loading: false, error: error instanceof Error ? error.message : "历史记录加载失败" });
    }
  };

  /** 滚动接近底部自动加载下一页（还有未拉完的记录时）。 */
  private onScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    const el = event.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80 && this.state.items.length < this.state.total) {
      void this.load(false);
    }
  };

  /** 删除单条：二次确认后调后端，成功从列表移除。 */
  private remove = async (item: AiHistoryRecord): Promise<void> => {
    if (!window.confirm(`删除这条${KIND_LABEL[item.kind]}记录？删除后不可恢复。`)) return;
    this.setState({ busy: true });
    try {
      await this.props.api.deleteAiHistory(item.id);
      this.setState((state) => ({
        items: state.items.filter((row) => row.id !== item.id),
        total: Math.max(0, state.total - 1),
      }));
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "删除失败");
    } finally {
      this.setState({ busy: false });
    }
  };

  /** 清空全部：二次确认后调后端。 */
  private clearAll = async (): Promise<void> => {
    if (!window.confirm(`清空全部 ${this.state.total} 条 AI 历史？删除后不可恢复。`)) return;
    this.setState({ busy: true });
    try {
      await this.props.api.clearAiHistory();
      this.setState({ items: [], total: 0, expandedId: null });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "清空失败");
    } finally {
      this.setState({ busy: false });
    }
  };

  /** 把 AI 返回全文渲染成可读文本：聊天显示问答，结构化结果逐字段展示。 */
  private fullText(item: AiHistoryRecord): string {
    const payload = (item.payload ?? {}) as Record<string, unknown>;
    if (item.kind === "chat") return `问：${String(payload.question ?? item.prompt)}\n\n答：${String(payload.answer ?? "")}`;
    const lines: string[] = [];
    const fields: Array<[string, unknown]> = [
      ["结论", payload.summary], ["当前状态", payload.currentState], ["风险", payload.risk],
      ["仓位建议", payload.positionAdvice], ["信号一致性", payload.signalConsistency],
      ["失效条件", payload.invalidation],
    ];
    for (const [label, value] of fields) if (typeof value === "string" && value) lines.push(`${label}：${value}`);
    for (const [label, value] of [["证据", payload.evidence], ["风险项", payload.risks], ["注意事项", payload.cautions], ["做对的", payload.whatWorked], ["做错的", payload.whatFailed], ["教训", payload.lessons]] as Array<[string, unknown]>) {
      if (Array.isArray(value) && value.length > 0) lines.push(`${label}：\n${value.map((row) => `- ${String(row)}`).join("\n")}`);
    }
    return lines.length > 0 ? lines.join("\n\n") : JSON.stringify(payload, null, 2);
  }

  public render(): ReactElement | null {
    if (!this.props.open) return null;
    const { items, total, loading, busy, error, expandedId } = this.state;
    return (
      <div className="ai-history-mask" onClick={this.props.onClose}>
        <aside className="ai-history-drawer" onClick={(event) => event.stopPropagation()}>
          <div className="ai-history-head">
            <strong>历史记录</strong>
            <span className="muted small">共 {total} 条 · 审核/提问/数学分析/复盘</span>
            <span style={{ marginLeft: "auto" }} />
            {total > 0 && <button className="btn" disabled={busy} onClick={() => void this.clearAll()}>清空</button>}
            <button className="btn" onClick={this.props.onClose}>关闭</button>
          </div>
          <div className="ai-history-body" onScroll={this.onScroll}>
            {/* 局部 loading：删除/清空只在抽屉内显示，不盖全屏。 */}
            {busy && <LocalLoading label="正在处理历史记录…" />}
            {error && <div className="empty">加载失败：{error}（后端需重启到最新版）</div>}
            {!error && items.length === 0 && !loading && (
              <div className="empty">暂无 AI 历史记录。做一次 AI 审核、数学分析或提问后会自动存到这里，重启不丢。</div>
            )}
            {items.map((item) => {
              const expanded = expandedId === item.id;
              return (
              <div key={item.id} className={`ai-history-item${expanded ? " is-expanded" : ""}`}>
                <button
                  className="ai-history-row"
                  aria-expanded={expanded}
                  onClick={() => this.setState({ expandedId: expanded ? null : item.id })}
                >
                  <span className="ai-history-top">
                    <span className="ai-history-badges">
                      <span className="ai-history-kind">{KIND_LABEL[item.kind]}</span>
                      {item.conclusion && <span className={conclusionClass(item.conclusion)}>{item.conclusion}</span>}
                      {item.confidence !== null && (
                        <span className="ai-history-confidence">{Math.round(item.confidence * 100)}%</span>
                      )}
                    </span>
                    <span className="ai-history-meta">
                      {item.symbol} {item.interval} · {FormatService.time(item.createdAt)}
                    </span>
                    <span className="ai-history-chevron" aria-hidden="true">›</span>
                  </span>
                  <span className="ai-history-title">{item.prompt || item.title}</span>
                  {item.summary && item.summary !== item.prompt && (
                    <span className="ai-history-summary">{item.summary}</span>
                  )}
                </button>
                {expanded && (
                  <div className="ai-history-full">
                    <pre>{this.fullText(item)}</pre>
                    <div className="ai-history-full-foot">
                      {item.model && <span className="small muted">模型 {item.model}</span>}
                      <button className="btn danger-text ai-history-delete" disabled={busy} onClick={() => void this.remove(item)}>删除这条</button>
                    </div>
                  </div>
                )}
              </div>
              );
            })}
            {loading && <div className="empty">正在加载…</div>}
            {!loading && items.length > 0 && items.length >= total && (
              <div className="empty">已显示全部 {total} 条</div>
            )}
          </div>
        </aside>
      </div>
    );
  }
}
