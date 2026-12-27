/**
 * MarketLoadingScene —— 全屏 loading 的极简终端风线条动画（唯一封装处）。
 * 职责：中央一条细线趋势线循环描绘（SVG stroke-dashoffset）+ 三条
 * 极淡水平刻度线 + 末端小圆点，纯装饰层（aria-hidden、不拦截点击），
 * 文案由调用方叠加在本组件下方。全局接口 loading、连接覆盖层共用，
 * index.html 首屏占位是同一线条的内联静态版（React 未挂载时用）。
 * 设计口径（用户点选极简终端风）：全屏实色底（深色主题深底、浅色
 * 主题浅底深线），无蜡烛阵列、无大方块、无渐变光晕、无 logo 头像；
 * 样式在 glass.css 的 .market-loading-scene 一节，
 * prefers-reduced-motion 时停动画只留完整静态线条。
 */
import { Component } from "react";
import type { ReactElement } from "react";

interface MarketLoadingSceneProps {
  /** 错误态压暗线条（连接失败时不抢错误文案的注意力）。 */
  dimmed?: boolean;
}

/**
 * 趋势线折点（360×96 画布）：整体上行带两次回调，形态固定，
 * 每次渲染一致不跳动；pathLength 归一为 100 供 CSS 描绘动画。
 */
const TREND_POINTS = "4,78 44,70 78,74 112,58 146,62 180,44 214,50 248,32 282,38 316,20 356,14";

export class MarketLoadingScene extends Component<MarketLoadingSceneProps> {
  public render(): ReactElement {
    return (
      <div className={`market-loading-scene${this.props.dimmed ? " dimmed" : ""}`} aria-hidden="true">
        <svg viewBox="0 0 360 96" preserveAspectRatio="xMidYMid meet">
          {/* 极淡水平刻度线：终端价格刻度感，不抢趋势线 */}
          {[24, 48, 72].map((y) => (
            <line key={y} className="scene-grid" x1="0" y1={y} x2="360" y2={y} />
          ))}
          {/* 单条细趋势线：循环描绘，末端小圆点同步亮起 */}
          <polyline className="scene-trend" points={TREND_POINTS} pathLength={100} />
          <circle className="scene-trend-dot" cx="356" cy="14" r="2.5" />
        </svg>
      </div>
    );
  }
}
