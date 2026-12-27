/**
 * LocalLoading —— 卡片内局部加载态（AI 类请求专用，唯一封装处）。
 * 职责：在对应卡片/区域内显示细线描绘动画（复用 MarketLoadingScene
 * 缩小版）+ 小字文案 + 细进度线，不盖全屏、不拦截页面其他操作。
 * 协作：ApiClient 对 scope=local 的接口（AI 数学分析/AI 聊天/AI 审核/
 * AI 仓位审核/AI 历史删改）不触发全局全屏 loading，由发起请求的卡片
 * 在自身区域渲染本组件并禁用自身按钮防重复；切币种/周期 scope=local-chart
 * 同样复用本组件盖图表卡片；回测、下单、策略增删等 scope=global
 * 仍走全屏 GlobalLoadingOverlay。
 * 样式在 glass.css 的 .local-loading 一节，深浅主题走同一套变量，
 * prefers-reduced-motion 时停动画只留静态线条。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { MarketLoadingScene } from "./MarketLoadingScene.js";

interface LocalLoadingProps {
  /** 局部文案，如「正在 AI 数学分析…」，明示在等什么。 */
  label: string;
}

export class LocalLoading extends Component<LocalLoadingProps> {
  public render(): ReactElement {
    return (
      <div className="local-loading" role="status" aria-live="polite" aria-label={this.props.label}>
        <MarketLoadingScene />
        <p className="local-loading-label">{this.props.label}</p>
        <span className="local-loading-bar" aria-hidden="true"><i /></span>
      </div>
    );
  }
}
