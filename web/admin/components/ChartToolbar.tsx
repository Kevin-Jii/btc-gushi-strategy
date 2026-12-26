/**
 * ChartToolbar —— 图表上方工具栏（OKX/TradingView 式扁平小字）。
 * 职责：指标开关（MA/EMA/MACD/KDJ/RSI/VOL/成交点/信号点）、画线工具（水平线/趋势线/清除）、全屏按钮。
 * 只负责展示与回调，状态由 MarketChart 持有；图标为内联 SVG，灰色小尺寸、hover 变亮。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DrawingTool } from "./ChartDrawing.js";

export interface IndicatorToggles {
  ma: boolean;
  ema: boolean;
  /** 威廉分型标记（EMA+分型策略用，默认关）。 */
  fractal: boolean;
  macd: boolean;
  kdj: boolean;
  rsi: boolean;
  vol: boolean;
  /** 真实成交买卖点（开多/平多/开空/平空+价格）与回测交易点，默认开。 */
  trades: boolean;
  /** 当前策略形态信号点（圆点，与成交箭头区分，不等于下单），默认关。 */
  signals: boolean;
}

interface ChartToolbarProps {
  toggles: IndicatorToggles;
  tool: DrawingTool;
  hasDrawings: boolean;
  onToggle: (key: keyof IndicatorToggles) => void;
  onToolChange: (tool: DrawingTool) => void;
  onClearDrawings: () => void;
  onFullscreen: () => void;
}

const INDICATORS: Array<{ key: keyof IndicatorToggles; label: string }> = [
  { key: "ma", label: "MA" },
  { key: "ema", label: "EMA20/50/100" },
  { key: "fractal", label: "分型" },
  { key: "macd", label: "MACD" },
  { key: "kdj", label: "KDJ" },
  { key: "rsi", label: "RSI" },
  { key: "vol", label: "VOL" },
  { key: "trades", label: "成交点" },
  { key: "signals", label: "信号点" },
];

export class ChartToolbar extends Component<ChartToolbarProps> {
  public render(): ReactElement {
    const { toggles, tool, hasDrawings } = this.props;
    return (
      <div className="chart-toolbar">
        <div className="chart-tool-group" role="group" aria-label="指标开关">
          {INDICATORS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              className={`chart-tool-btn${toggles[key] ? " active" : ""}`}
              onClick={() => this.props.onToggle(key)}
              title={`${toggles[key] ? "隐藏" : "显示"} ${label}`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="chart-tool-sep" />
        <div className="chart-tool-group" role="group" aria-label="画线工具">
          <button
            type="button"
            className={`chart-tool-btn icon${tool === "horizontal" ? " active" : ""}`}
            onClick={() => this.props.onToolChange(tool === "horizontal" ? "none" : "horizontal")}
            title="水平线：点击图表放置，Esc/右键取消"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <line x1="1" y1="8" x2="15" y2="8" />
              <circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            type="button"
            className={`chart-tool-btn icon${tool === "trend" ? " active" : ""}`}
            onClick={() => this.props.onToolChange(tool === "trend" ? "none" : "trend")}
            title="趋势线：点击两点放置，Esc/右键取消"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <line x1="2" y1="13" x2="14" y2="3" />
              <circle cx="2" cy="13" r="1.6" fill="currentColor" stroke="none" />
              <circle cx="14" cy="3" r="1.6" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            type="button"
            className="chart-tool-btn icon"
            onClick={this.props.onClearDrawings}
            disabled={!hasDrawings}
            title="清除全部画线"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M3 4h10M6 4V2.5h4V4M5 4l.7 9h4.6L11 4" />
            </svg>
          </button>
        </div>
        <span className="chart-tool-sep" />
        <button
          type="button"
          className="chart-tool-btn icon"
          onClick={this.props.onFullscreen}
          title="图表全屏"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4" />
          </svg>
        </button>
        {tool !== "none" && (
          <span className="chart-tool-hint">
            {tool === "horizontal" ? "点击图表放置水平线" : "点击两点画趋势线"} · Esc/右键取消
          </span>
        )}
      </div>
    );
  }
}
