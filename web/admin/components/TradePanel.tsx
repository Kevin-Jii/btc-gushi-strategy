/**
 * TradePanel —— 手动交易面板（OKX 专业终端式右侧下单栏 + 毛玻璃）。
 * 职责：收集策略、周期、杠杆、保证金与张数，
 * 先走 /api/trade-review 做 AI 仓位审核，审核通过后才允许 /api/trade 开多/开空；
 * 平仓按持仓方向平多/平空。开仓与平仓都必须二次确认（真实资金防误触）。
 * 布局：由 OverviewPage 放在图表右侧；默认收起为窄条不遮挡图表，
 * 展开时占固定宽度、图表让位（不做浮层覆盖）。收起/展开只切渲染形态，
 * 组件不卸载，已填参数保留，但审核结论在参数变更时照常作废。
 * 协作：接口调用全部经 services/ApiClient；下单结果由后端状态推送（WS）回流展示，
 * 本组件不乐观更新持仓，避免与交易所真实状态不一致。
 *
 * 安全口径（与旧终端一致，不可放宽）：
 * - AI 审核改动了推荐参数时，必须让用户确认新参数后重新审核，不能直接下单；
 * - 任何参数变更都作废已通过的审核，防止「审 A 单、下 B 单」；
 * - 开多、平仓下单前都弹二次确认，确认文案带标的/保证金/杠杆；
 * - 本面板支持市价开多/开空与平仓，不提供限价；开空方向进 AI 审核指纹。
 * loading 口径：AI 仓位审核 scope=local，只在本面板内局部细线动画；
 * 真下单/平仓 scope=global 仍全屏防重复提交（真实资金）。
 * 紧凑口径（用户要求）：不显示说明/辅助小字，只保留标签、金额、按钮与风险确认；
 * 审核状态条只在参数无效、已有审核结果或已通过时出现，默认不占位。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import type { TradePayload } from "../services/ApiClient.js";
import { LocalLoading } from "./LocalLoading.js";

interface TradePanelProps {
  state: DashboardState;
  api: ApiClient;
  /** 是否收起为右侧窄条；状态由 OverviewPage 持有并持久化偏好。 */
  collapsed: boolean;
  onToggleCollapsed: () => void;
}

interface TradePanelState {
  /** 开仓方向：long=开多，short=开空；切换作废已通过审核。 */
  direction: "long" | "short";
  strategyId: string;
  interval: string;
  leverage: string;
  marginAmount: string;
  contracts: string;
  /** AI 审核是否已通过且参数未被改动；参数一改就作废，必须重新审核。 */
  reviewed: boolean;
  reviewText: string;
  /** AI 仓位审核进行中（局部 loading）；与下单 submitting 分开，避免审核也全屏。 */
  reviewing: boolean;
  /** 下单/平仓提交中（全局全屏 loading，真实资金防重复）。 */
  submitting: boolean;
  /** 最近点选的保证金快捷比例；手改保证金后清空，选中态不冒充当前金额来源。 */
  selectedPercent: number | null;
}

// 手动交易走葛氏策略，只支持 1h 以上周期；图表可切 1m/5m/15m 看盘，不影响此处选项。
const INTERVALS = ["1h", "1d", "1w", "1M"];
const LEVERAGES = [1, 2, 3, 5, 10, 20, 50, 100];
// 保证金快捷比例（OKX 式）：按可用余额的百分比一键填入，仍走参数变更作废审核。
const MARGIN_PERCENTS = [10, 25, 50, 100];

export class TradePanel extends Component<TradePanelProps, TradePanelState> {
  public constructor(props: TradePanelProps) {
    super(props);
    this.state = {
      direction: "long",
      strategyId: props.state.strategies[0]?.id ?? "gushi-ma",
      // 图表在 1m 等小周期时，手动交易默认回落 1d，避免下拉框无匹配值。
      interval: INTERVALS.includes(props.state.interval) ? props.state.interval : "1d",
      leverage: "3",
      marginAmount: "10",
      contracts: "",
      reviewed: false,
      reviewText: "",
      reviewing: false,
      submitting: false,
      selectedPercent: null,
    };
  }

  /** 组装下单/审核共用参数；张数为空时不传，交给后端按保证金×杠杆换算。 */
  private payload(): TradePayload {
    const { direction, strategyId, interval, leverage, marginAmount, contracts } = this.state;
    return {
      direction,
      strategyId,
      interval,
      leverage: Number(leverage),
      marginAmount: Number(marginAmount),
      ...(contracts ? { contracts: Number(contracts) } : {}),
    };
  }

  /** 参数变更统一入口：任何参数变化都作废已通过的审核，防止“审 A 单、下 B 单”。 */
  private updateField(field: keyof TradePanelState, value: string): void {
    // 手改保证金后快捷比例选中态作废；fillMarginPercent 走专用入口保留选中。
    const patch = { [field]: value, reviewed: false } as Partial<TradePanelState>;
    if (field === "marginAmount") patch.selectedPercent = null;
    this.setState(patch as Pick<TradePanelState, keyof TradePanelState>);
  }

  /** 前端可判定的参数问题；后端仍是最终校验方，这里只拦明显无效输入。 */
  private validationError(): string | null {
    const margin = Number(this.state.marginAmount);
    if (!Number.isFinite(margin) || margin <= 0) return "保证金须为大于 0 的数字";
    const free = this.props.state.account.quoteFree;
    if (free > 0 && margin > free) return `保证金超过可用余额 ${free.toFixed(2)} ${this.props.state.account.quoteAsset}`;
    if (this.state.contracts) {
      const contracts = Number(this.state.contracts);
      if (!Number.isFinite(contracts) || contracts <= 0) return "张数须为大于 0 的数字，或留空按保证金换算";
    }
    return null;
  }

  /** 快捷比例填保证金：保留 2 位小数；可用为 0（未连通）时不填，避免填出 0。 */
  private fillMarginPercent(percent: number): void {
    const free = this.props.state.account.quoteFree;
    if (!(free > 0)) return;
    this.setState({ marginAmount: ((free * percent) / 100).toFixed(2), reviewed: false, selectedPercent: percent });
  }

  /**
   * AI 仓位审核：把当前参数发给后端，AI 可能回填推荐保证金/杠杆/张数。
   * 若推荐值与当前输入不同，自动填入并要求再次审核；相同且批准才置 reviewed。
   */
  private review = async (): Promise<void> => {
    const invalid = this.validationError();
    if (invalid) {
      this.setState({ reviewed: false, reviewText: invalid });
      return;
    }
    this.setState({ reviewing: true, reviewText: "" });
    try {
      const body = await this.props.api.tradeReview(this.payload());
      const recommendation = body.ai?.latest ?? null;
      const changed = Boolean(recommendation) && (
        (recommendation!.recommendedMargin !== undefined && recommendation!.recommendedMargin !== Number(this.state.marginAmount)) ||
        (recommendation!.recommendedLeverage !== undefined && recommendation!.recommendedLeverage !== Number(this.state.leverage)) ||
        (recommendation!.recommendedContracts !== undefined && recommendation!.recommendedContracts !== Number(this.state.contracts))
      );
      // 显式组装 Partial 再 setState：条件展开会让类型推断出可选字段，
      // 严格模式下与 TradePanelState 不兼容（Mac build 曾因此类问题报错）。
      const patch: Partial<TradePanelState> = {
        reviewed: !changed && recommendation?.positionSizingApproved === true,
        reviewText: changed
          ? "AI 已自动填入推荐参数，请确认参数后再次点击审核"
          : recommendation?.summary ?? "AI 审核完成，可以确认下单",
      };
      if (recommendation?.recommendedMargin !== undefined) patch.marginAmount = String(recommendation.recommendedMargin);
      if (recommendation?.recommendedLeverage !== undefined) patch.leverage = String(recommendation.recommendedLeverage);
      if (recommendation?.recommendedContracts !== undefined) patch.contracts = String(recommendation.recommendedContracts);
      this.setState(patch as Pick<TradePanelState, keyof TradePanelState>);
    } catch (error) {
      this.setState({ reviewed: false, reviewText: error instanceof Error ? error.message : "AI 仓位审核失败" });
    } finally {
      this.setState({ reviewing: false });
    }
  };

  /** 确认开多/开空：仅审核通过后可点；二次确认带方向与关键参数，结果等 WS 推送确认。 */
  private buy = async (): Promise<void> => {
    const { state } = this.props;
    const s = this.state;
    const isShort = s.direction === "short";
    const notional = Number(s.marginAmount) * Number(s.leverage);
    const confirmed = window.confirm(
      `确认市价${isShort ? "开空（做空，价格上涨亏损）" : "开多"}？（实盘，真实资金）\n标的 ${state.symbol} · 周期 ${s.interval} · 杠杆 ${s.leverage}x\n保证金 ${s.marginAmount} ${state.account.quoteAsset} · 名义价值约 ${notional.toFixed(2)} ${state.account.quoteAsset}${s.contracts ? ` · 张数 ${s.contracts}` : ""}`,
    );
    if (!confirmed) return;
    this.setState({ submitting: true });
    try {
      await this.props.api.trade({ side: isShort ? "SHORT" : "BUY", ...this.payload() });
      this.setState({ reviewed: false, reviewText: "下单请求已提交，等待交易所确认（见持仓与活动）" });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "下单失败");
    } finally {
      this.setState({ submitting: false });
    }
  };

  /** 平仓（平多/平空按持仓方向）：二次确认防误触；不走 AI 审核，退出永远优先。 */
  private sell = async (): Promise<void> => {
    const positionSide = this.props.state.position?.side ?? this.props.state.exchangePositions[0]?.side;
    if (!window.confirm(`确认${positionSide === "short" ? "平空" : "平仓"}当前持仓？（实盘，真实资金）\n标的 ${this.props.state.symbol}`)) return;
    this.setState({ submitting: true });
    try {
      await this.props.api.trade({ side: "SELL", ...this.payload() });
      this.setState({ reviewed: false, reviewText: "平仓请求已提交，等待交易所确认（见持仓与活动）" });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "平仓失败");
    } finally {
      this.setState({ submitting: false });
    }
  };

  public render(): ReactElement {
    const { state, collapsed, onToggleCollapsed } = this.props;
    const s = this.state;
    // 收起态：右侧窄条，只留展开入口，图表吃满剩余宽度、不被遮挡。
    if (collapsed) {
      return (
        <aside className="trade-panel is-collapsed" aria-label="手动交易（已收起）">
          <button type="button" className="trade-rail-btn" onClick={onToggleCollapsed} aria-expanded={false} title="展开手动交易面板">
            <span className="trade-rail-arrow" aria-hidden="true">‹</span>
            <span className="trade-rail-label">手动交易</span>
            <span className="badge live">实盘</span>
          </button>
        </aside>
      );
    }
    const invalid = this.validationError();
    const notional = Number(s.marginAmount) * Number(s.leverage);
    const price = state.market.latestPrice;
    return (
      <aside className="trade-panel" aria-label="手动交易">
        {/* 头部：标题 + 实盘标识 + 收起按钮，与 navbar/侧栏同一玻璃层级 */}
        <div className="trade-head">
          <span className="trade-title">手动交易</span>
          <span className="badge live">实盘</span>
          <button type="button" className="trade-collapse-btn" onClick={onToggleCollapsed} aria-expanded={true} title="收起面板，图表全宽" aria-label="收起手动交易面板">›</button>
        </div>
        {/* 标的行：当前标的与最新价，数字等宽右对齐（OKX 式） */}
        <div className="trade-symbol-row">
          <span className="trade-symbol">{state.symbol}</span>
          <span className="trade-price">{price > 0 ? price.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "--"}</span>
        </div>
        <div className="trade-account-row">
          <span>可用</span>
          <span>{state.account.quoteFree.toFixed(2)} {state.account.quoteAsset}</span>
        </div>
        <div className="trade-account-row">
          <span>预估权益</span>
          <span>{state.account.estimatedEquity.toFixed(2)} {state.account.quoteAsset}</span>
        </div>

        <div className="trade-form">
          <div className="field">
            <label>开仓方向</label>
            {/* 方向选中态强对比：开多绿底白字、开空红底白字，未选灰底灰字，一眼分清防误单 */}
            <div className="segmented trade-direction" role="group" aria-label="开仓方向">
              <button type="button" aria-pressed={s.direction === "long"} className={`is-long${s.direction === "long" ? " active" : ""}`} onClick={() => this.updateField("direction", "long")}>开多</button>
              <button type="button" aria-pressed={s.direction === "short"} className={`is-short${s.direction === "short" ? " active" : ""}`} onClick={() => this.updateField("direction", "short")}>开空</button>
            </div>
          </div>
          <div className="field">
            <label>策略</label>
            <select className="input" value={s.strategyId} onChange={(e) => this.updateField("strategyId", e.target.value)}>
              {state.strategies.length === 0 && <option value={s.strategyId}>{s.strategyId}</option>}
              {state.strategies.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </div>
          <div className="trade-grid-2">
            <div className="field">
              <label>周期</label>
              <select className="input" value={s.interval} onChange={(e) => this.updateField("interval", e.target.value)}>
                {INTERVALS.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </div>
            <div className="field">
              <label>杠杆</label>
              <select className="input" value={s.leverage} onChange={(e) => this.updateField("leverage", e.target.value)}>
                {LEVERAGES.map((item) => <option key={item} value={item}>{item}x</option>)}
              </select>
            </div>
          </div>
          <div className="field">
            <label>保证金（{state.account.quoteAsset}）</label>
            <input className="input trade-num-input" inputMode="decimal" value={s.marginAmount} onChange={(e) => this.updateField("marginAmount", e.target.value)} />
            <div className="trade-percent-row" role="group" aria-label="保证金快捷比例">
              {MARGIN_PERCENTS.map((percent) => (
                <button key={percent} type="button" aria-pressed={s.selectedPercent === percent} className={s.selectedPercent === percent ? "active" : ""} disabled={s.submitting || s.reviewing || !(state.account.quoteFree > 0)} onClick={() => this.fillMarginPercent(percent)}>
                  {percent}%
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label>张数（可选）</label>
            <input className="input trade-num-input" inputMode="decimal" value={s.contracts} onChange={(e) => this.updateField("contracts", e.target.value)} />
          </div>
          {/* 名义价值预览：保证金×杠杆，只做展示，实际成交以交易所为准 */}
          <div className="trade-account-row">
            <span>名义价值约</span>
            <span>{Number.isFinite(notional) && notional > 0 ? `${notional.toFixed(2)} ${state.account.quoteAsset}` : "--"}</span>
          </div>
          {/* 审核状态条：只在参数无效/已有结果/已通过时显示，默认不占位、不写辅助说明 */}
          {(invalid || s.reviewText || s.reviewed) && (
            <div className={`trade-review-strip${s.reviewed ? " is-approved" : ""}${invalid ? " is-invalid" : ""}`} role="status">
              {invalid ?? (s.reviewText || `AI 审核已通过，可确认${s.direction === "short" ? "开空" : "开多"}`)}
            </div>
          )}
          {/* 局部 loading：AI 审核只在本面板内显示，不盖全屏挡图表。 */}
          {s.reviewing && <LocalLoading label="正在 AI 仓位审核…" />}
          <button type="button" className="btn trade-action" disabled={s.submitting || s.reviewing || Boolean(invalid)} onClick={() => void this.review()}>
            {s.reviewing ? "审核中…" : s.submitting ? "处理中…" : "AI 仓位审核"}
          </button>
          <button type="button" className={`btn ${s.direction === "short" ? "danger" : "success"} trade-action`} disabled={s.submitting || s.reviewing || !s.reviewed || Boolean(invalid)} onClick={() => void this.buy()}>
            确认{s.direction === "short" ? "开空" : "开多"}（真实资金）
          </button>
          <button type="button" className="btn danger trade-action trade-action-outline" disabled={s.submitting || s.reviewing} onClick={() => void this.sell()}>
            平仓（平多/平空）
          </button>
        </div>
      </aside>
    );
  }
}
