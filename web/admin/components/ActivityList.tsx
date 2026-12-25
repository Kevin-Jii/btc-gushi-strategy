/**
 * ActivityList —— 运行活动/日志列表。
 * 职责：按时间倒序展示后端 activity（订单、余额、系统、AI 四类事件），
 * 用于排查“刚才发生了什么”；只读展示，数据来自 DashboardState.activity。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

/** 事件类型到中文标签的映射，后端新增类型时在此补齐。 */
const TYPE_LABELS: Record<string, string> = {
  order: "订单", balance: "余额", system: "系统", ai: "AI",
};

export class ActivityList extends Component<{ state: DashboardState; limit?: number }> {
  public render(): ReactElement {
    const items = this.props.state.activity.slice(0, this.props.limit ?? 100);
    return (
      <GlassCard title="运行活动">
        {items.length === 0 && <div className="empty">暂无活动记录</div>}
        <div className="list">
          {items.map((item) => (
            <div key={item.id} className="list-item">
              <div className="row">
                <span className="badge">{TYPE_LABELS[item.type] ?? item.type}</span>
                <strong className="small">{item.title}</strong>
                {item.side && <span className={item.side === "BUY" ? "up small" : "down small"}>{item.side}</span>}
                <span className="small muted" style={{ marginLeft: "auto" }}>{FormatService.time(item.at)}</span>
              </div>
              {item.detail && <div className="small muted" style={{ marginTop: 4 }}>{item.detail}</div>}
            </div>
          ))}
        </div>
      </GlassCard>
    );
  }
}
