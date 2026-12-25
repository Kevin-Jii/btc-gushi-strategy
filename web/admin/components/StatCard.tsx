/**
 * StatCard —— 单个指标统计卡。
 * 职责：统一“标签 + 大数字 + 辅助说明”的展示格式，总览页与持仓页共用。
 * tone 只影响数字颜色（涨绿/跌红/默认），不承载业务判断，判断在页面层完成。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { GlassCard } from "./GlassCard.js";

interface StatCardProps {
  label: string;
  value: string;
  sub?: string;
  tone?: "up" | "down" | "neutral";
}

export class StatCard extends Component<StatCardProps> {
  public render(): ReactElement {
    const { label, value, sub, tone } = this.props;
    return (
      <GlassCard className="stat">
        <div className="label">{label}</div>
        <div className={`value ${tone === "up" ? "up" : tone === "down" ? "down" : ""}`}>{value}</div>
        {sub && <div className="sub">{sub}</div>}
      </GlassCard>
    );
  }
}
