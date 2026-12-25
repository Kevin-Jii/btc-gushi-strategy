/**
 * TradePanel —— 手动交易面板（开多 / 平仓）。
 * 职责：收集策略、周期、杠杆、保证金、张数与交易密码，
 * 先走 /api/trade-review 做 AI 仓位审核，审核通过后才允许 /api/trade 下单；
 * 平仓单独走卖出流程并要求输入确认密码。
 * 协作：接口调用全部经 services/ApiClient；下单结果由后端状态推送（WS）回流展示，
 * 本组件不乐观更新持仓，避免与交易所真实状态不一致。
 *
 * 安全口径（与旧终端一致，不可放宽）：
 * - AI 审核改动了推荐参数时，必须让用户确认新参数后重新审核，不能直接下单；
 * - 交易密码只存在组件内存，提交后立即清空，不落 localStorage。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import type { TradePayload } from "../services/ApiClient.js";
import { GlassCard } from "./GlassCard.js";

interface TradePanelProps {
  state: DashboardState;
  api: ApiClient;
}

interface TradePanelState {
  strategyId: string;
  interval: string;
  leverage: string;
  marginAmount: string;
  contracts: string;
  tradePassword: string;
  /** AI 审核是否已通过且参数未被改动；参数一改就作废，必须重新审核。 */
  reviewed: boolean;
  reviewText: string;
  submitting: boolean;
}

// 手动交易走葛氏策略，只支持 1h 以上周期；图表可切 1m/5m/15m 看盘，不影响此处选项。
const INTERVALS = ["1h", "1d", "1w", "1M"];
const LEVERAGES = [1, 2, 3, 5, 10, 20, 50, 100];

export class TradePanel extends Component<TradePanelProps, TradePanelState> {
  public constructor(props: TradePanelProps) {
    super(props);
    this.state = {
      strategyId: props.state.strategies[0]?.id ?? "gushi-ma",
      // 图表在 1m 等小周期时，手动交易默认回落 1d，避免下拉框无匹配值。
      interval: INTERVALS.includes(props.state.interval) ? props.state.interval : "1d",
      leverage: "3",
      marginAmount: "10",
      contracts: "",
      tradePassword: "",
      reviewed: false,
      reviewText: "",
      submitting: false,
    };
  }

  /** 组装下单/审核共用参数；张数为空时不传，交给后端按保证金×杠杆换算。 */
  private payload(): TradePayload {
    const { strategyId, interval, leverage, marginAmount, contracts } = this.state;
    return {
      strategyId,
      interval,
      leverage: Number(leverage),
      marginAmount: Number(marginAmount),
      ...(contracts ? { contracts: Number(contracts) } : {}),
    };
  }

  /** 参数变更统一入口：任何参数变化都作废已通过的审核，防止“审 A 单、下 B 单”。 */
  private updateField(field: keyof TradePanelState, value: string): void {
    this.setState({ [field]: value, reviewed: false } as Pick<TradePanelState, keyof TradePanelState>);
  }

  /**
   * AI 仓位审核：把当前参数发给后端，AI 可能回填推荐保证金/杠杆/张数。
   * 若推荐值与当前输入不同，自动填入并要求再次审核；相同且批准才置 reviewed。
   */
  private review = async (): Promise<void> => {
    this.setState({ submitting: true, reviewText: "" });
    try {
      const body = await this.props.api.tradeReview(this.payload());
      const recommendation = body.ai?.latest ?? null;
      const changed = Boolean(recommendation) && (
        (recommendation!.recommendedMargin !== undefined && recommendation!.recommendedMargin !== Number(this.state.marginAmount)) ||
        (recommendation!.recommendedLeverage !== undefined && recommendation!.recommendedLeverage !== Number(this.state.leverage)) ||
        (recommendation!.recommendedContracts !== undefined && recommendation!.recommendedContracts !== Number(this.state.contracts))
      );
      this.setState({
        ...(recommendation?.recommendedMargin !== undefined ? { marginAmount: String(recommendation.recommendedMargin) } : {}),
        ...(recommendation?.recommendedLeverage !== undefined ? { leverage: String(recommendation.recommendedLeverage) } : {}),
        ...(recommendation?.recommendedContracts !== undefined ? { contracts: String(recommendation.recommendedContracts) } : {}),
        reviewed: !changed && recommendation?.positionSizingApproved === true,
        reviewText: changed
          ? "AI 已自动填入推荐参数，请确认参数后再次点击审核"
          : recommendation?.summary ?? "AI 审核完成，可以确认下单",
      });
    } catch (error) {
      this.setState({ reviewed: false, reviewText: error instanceof Error ? error.message : "AI 仓位审核失败" });
    } finally {
      this.setState({ submitting: false });
    }
  };

  /** 确认开多：仅审核通过后可点；成功后清空密码与审核状态，结果等 WS 推送确认。 */
  private buy = async (): Promise<void> => {
    this.setState({ submitting: true });
    try {
      await this.props.api.trade({ side: "BUY", tradePassword: this.state.tradePassword, ...this.payload() });
      this.setState({ reviewed: false, tradePassword: "", reviewText: "下单请求已提交，等待交易所确认（见持仓与活动）" });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "下单失败");
    } finally {
      this.setState({ submitting: false });
    }
  };

  /** 平仓卖出：二次密码确认，防止误触；不走 AI 审核，退出永远优先。 */
  private sell = async (): Promise<void> => {
    const password = window.prompt("请输入平仓确认密码");
    if (!password) return;
    try {
      await this.props.api.trade({ side: "SELL", tradePassword: password, ...this.payload() });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "卖出失败");
    }
  };

  public render(): ReactElement {
    const { state } = this.props;
    const s = this.state;
    return (
      <GlassCard title="手动交易">
        <div className="grid" style={{ gap: 12 }}>
          <div className="field">
            <label>策略</label>
            <select className="input" value={s.strategyId} onChange={(e) => this.updateField("strategyId", e.target.value)}>
              {state.strategies.length === 0 && <option value={s.strategyId}>{s.strategyId}</option>}
              {state.strategies.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </div>
          <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 12 }}>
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
            <div className="field">
              <label>保证金（{state.account.quoteAsset}）</label>
              <input className="input" inputMode="decimal" value={s.marginAmount} onChange={(e) => this.updateField("marginAmount", e.target.value)} />
            </div>
            <div className="field">
              <label>张数（可选）</label>
              <input className="input" inputMode="decimal" value={s.contracts} onChange={(e) => this.updateField("contracts", e.target.value)} placeholder="留空按保证金换算" />
            </div>
          </div>
          <div className="field">
            <label>交易密码</label>
            <input className="input" type="password" value={s.tradePassword} onChange={(e) => this.setState({ tradePassword: e.target.value })} autoComplete="off" />
          </div>
          {s.reviewText && <div className="small muted">{s.reviewText}</div>}
          <div className="row">
            <button className="btn" disabled={s.submitting} onClick={() => void this.review()}>AI 仓位审核</button>
            <button className="btn success" disabled={s.submitting || !s.reviewed || !s.tradePassword} onClick={() => void this.buy()}>确认开多</button>
            <button className="btn danger" disabled={s.submitting} onClick={() => void this.sell()}>平仓卖出</button>
          </div>
          <div className="small muted">
            环境：{state.mode === "live" ? "实盘" : "模拟"} · 可用 {state.account.quoteFree.toFixed(2)} {state.account.quoteAsset}
          </div>
        </div>
      </GlassCard>
    );
  }
}
