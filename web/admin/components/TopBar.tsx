/**
 * TopBar —— 后台顶部状态栏。
 * 职责：常驻展示交易对切换、最新价与本根 K 线涨跌、环境标识（模拟/实盘）、
 * 深浅主题切换和最后更新时间。交易对切换走后端 /api/symbol，由 App 执行后回填状态。
 * 协作：由 layout/AdminLayout 渲染；数据来自 App 持有的 DashboardState。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import { Moon, Sun } from "lucide-react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";

interface TopBarProps {
  state: DashboardState;
  theme: "light" | "dark";
  switching: boolean;
  onSymbolChange: (symbol: string) => void;
  onThemeToggle: () => void;
}

export class TopBar extends Component<TopBarProps> {
  public render(): ReactElement {
    const { state, theme, switching, onSymbolChange, onThemeToggle } = this.props;
    const candle = state.market.latestCandle;
    // 涨跌以当前 K 线开盘价为基准，与旧终端口径一致，避免切换周期后口径漂移。
    const change = candle?.open ? ((state.market.latestPrice - candle.open) / candle.open) * 100 : 0;
    return (
      <header className="glass topbar">
        <select
          className="input"
          style={{ width: 190 }}
          value={state.symbol}
          disabled={switching}
          onChange={(event) => onSymbolChange(event.target.value)}
          aria-label="切换交易对"
        >
          {/* instruments 为空（后端未连通）时至少保留当前交易对，避免下拉空白误导。 */}
          {state.instruments.length === 0 && <option value={state.symbol}>{state.symbol}</option>}
          {state.instruments.map((item) => (
            <option key={item.symbol} value={item.symbol}>{item.symbol}</option>
          ))}
        </select>
        <div>
          <span className="price">{FormatService.price(state.market.latestPrice)}</span>
          <span className="muted small"> {state.account.quoteAsset}</span>
          <span className={change >= 0 ? "up" : "down"}> {change >= 0 ? "▲" : "▼"} {FormatService.percent(change)}</span>
        </div>
        {candle && (
          <span className="muted small">
            高 {FormatService.price(candle.high)} · 低 {FormatService.price(candle.low)} · 量 {FormatService.amount(candle.volume)}
          </span>
        )}
        <span className={`badge ${state.mode === "live" ? "live" : "demo"}`}>
          {state.mode === "live" ? "实盘" : "模拟"}
        </span>
        <span className="muted small" style={{ marginLeft: "auto" }}>
          更新 {FormatService.time(state.updatedAt)}
        </span>
        <button className="btn" onClick={onThemeToggle} aria-label="切换深浅主题" style={{ padding: "8px 12px" }}>
          {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
        </button>
      </header>
    );
  }
}
