/**
 * GlassCard —— 毛玻璃卡片容器组件。
 * 职责：统一所有内容卡片的玻璃质感外观（半透明、模糊、圆角、细边框），
 * 页面与面板只负责往里面填内容，不再各自写卡片样式。
 * 协作：被 pages/* 与 components/* 各面板引用；样式定义在 styles/glass.css 的 .glass/.card。
 */
import { Component } from "react";
import type { ReactElement, ReactNode } from "react";

interface GlassCardProps {
  /** 卡片标题；不传则不渲染标题行。 */
  title?: string;
  /** 标题右侧的附加操作区（如周期切换按钮组）。 */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

export class GlassCard extends Component<GlassCardProps> {
  public render(): ReactElement {
    const { title, actions, children, className } = this.props;
    return (
      <section className={`glass card ${className ?? ""}`}>
        {(title || actions) && (
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
            {title ? <h2 style={{ margin: 0 }}>{title}</h2> : <span />}
            {actions}
          </div>
        )}
        {children}
      </section>
    );
  }
}
