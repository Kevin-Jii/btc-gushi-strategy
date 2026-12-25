/**
 * SymbolSelector —— navbar 币种选择器（可搜索下拉）。
 * 职责：数据源为后端 GET /api/instruments（OKX 公开 instruments 查询，任意上线币种，
 * 后端带 10 分钟缓存）；输入关键字按币种/交易对过滤，点选后走 App 的 /api/symbol
 * 切换链路（切换中锁定、失败由 App 弹后端具体原因）。默认显示当前 symbol，
 * 后端配置默认 BTC-USDT-SWAP，不写死可选范围。
 * 协作：TopBar 渲染本组件；api 由 App 单例经 AdminLayout/TopBar 传入；
 * state.instruments（状态快照里的列表）作首屏兜底，展开时再向接口刷新。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient } from "../services/ApiClient.js";

type Instrument = DashboardState["instruments"][number];

interface SymbolSelectorProps {
  /** 当前交易对，如 BTC-USDT-SWAP。 */
  symbol: string;
  /** 状态快照里的交易对列表（兜底，接口刷新后覆盖）。 */
  instruments: Instrument[];
  /** 切换进行中：锁定输入防连点。 */
  switching: boolean;
  api: ApiClient;
  onSymbolChange: (symbol: string) => void;
}

interface SymbolSelectorState {
  /** 下拉是否展开。 */
  open: boolean;
  /** 搜索关键字；展开时清空，关闭后恢复显示当前 symbol。 */
  query: string;
  /** 接口刷新到的最新列表；null 表示还没刷到，先用 props 兜底。 */
  fetched: Instrument[] | null;
  loading: boolean;
  /** 查询失败原因，显示在下拉里而不是静默空白。 */
  error: string | null;
}

export class SymbolSelector extends Component<SymbolSelectorProps, SymbolSelectorState> {
  public state: SymbolSelectorState = { open: false, query: "", fetched: null, loading: false, error: null };
  /** 失焦关闭延迟：给选项点击留出触发时间。 */
  private blurTimer: number | null = null;

  public componentWillUnmount(): void {
    if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
  }

  /** 展开下拉并刷新列表；已有列表先展示，刷新在后台进行不阻塞搜索。 */
  private handleFocus = (): void => {
    if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
    this.setState({ open: true, query: "" });
    void this.refresh();
  };

  private handleBlur = (): void => {
    this.blurTimer = window.setTimeout(() => this.setState({ open: false, query: "" }), 150);
  };

  /** 向后端查询 OKX 交易对；失败保留旧列表并把原因显示在下拉底部。 */
  private async refresh(): Promise<void> {
    if (this.state.loading) return;
    this.setState({ loading: true });
    try {
      const fetched = await this.props.api.getInstruments();
      this.setState({ fetched, error: null });
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "查询币种失败" });
    } finally {
      this.setState({ loading: false });
    }
  }

  /** 当前可用列表：接口结果优先，其次状态快照；都没有时至少含当前 symbol 不空白。 */
  private instruments(): Instrument[] {
    const list = this.state.fetched ?? this.props.instruments;
    if (list.length > 0) return list;
    return [{ symbol: this.props.symbol, baseAsset: this.props.symbol.split("-")[0] ?? "", quoteAsset: this.props.symbol.split("-")[1] ?? "", state: "live", tickSize: 0, quantityStep: 0, minQuantity: 0, minNotional: 0 }];
  }

  /** 按关键字过滤（币种或完整交易对，大小写不敏感），最多渲染 80 条防长列表卡顿。 */
  private filtered(): Instrument[] {
    const query = this.state.query.trim().toUpperCase();
    const list = this.instruments();
    const matched = query
      ? list.filter((item) => item.symbol.includes(query) || item.baseAsset.toUpperCase().includes(query))
      : list;
    return matched.slice(0, 80);
  }

  private handlePick = (symbol: string): void => {
    this.setState({ open: false, query: "" });
    if (symbol !== this.props.symbol) this.props.onSymbolChange(symbol);
  };

  public render(): ReactElement {
    const { symbol, switching } = this.props;
    const { open, query, loading, error } = this.state;
    const options = this.filtered();
    return (
      <div className="symbol-selector">
        <input
          className="input symbol-input"
          value={open ? query : symbol}
          placeholder={symbol}
          disabled={switching}
          onFocus={this.handleFocus}
          onBlur={this.handleBlur}
          onChange={(event) => this.setState({ query: event.target.value, open: true })}
          aria-label="搜索并切换币种"
        />
        {open && (
          <div className="symbol-dropdown glass">
            {loading && <div className="symbol-empty">正在查询 OKX 币种…</div>}
            {options.map((item) => (
              <button
                key={item.symbol}
                type="button"
                className={`symbol-option${item.symbol === symbol ? " active" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => this.handlePick(item.symbol)}
              >
                <span className="symbol-base">{item.baseAsset}</span>
                <span className="muted small">{item.symbol}</span>
              </button>
            ))}
            {options.length === 0 && !loading && <div className="symbol-empty">没有匹配的币种</div>}
            {error && <div className="symbol-empty">查询失败：{error}</div>}
          </div>
        )}
      </div>
    );
  }
}
