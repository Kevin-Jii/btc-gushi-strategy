/**
 * StrategyInstanceForm —— 新增/编辑策略实例的表单弹窗。
 * 职责：收集名称、类型、标的（OKX 查询选择）、周期、仓位比例、杠杆与止损参数，
 * OU 均值回归类型额外收集回望窗口/入场 z/出场 z/半衰期上限；
 * 百分比字段以 % 输入、提交时换算成后端的小数口径；校验以后端为准，
 * 后端报错原样显示在表单底部，不静默修正用户填的参数。
 * 协作：StrategyPage 控制开关与编辑对象；保存成功后关闭，列表经 WS 推送刷新。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState, StrategyInstanceView } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient, StrategyInstanceInput } from "../services/ApiClient.js";
import { SymbolSelector } from "./SymbolSelector.js";

interface StrategyInstanceFormProps {
  state: DashboardState;
  api: ApiClient;
  /** 编辑对象；null 表示新增。 */
  editing: StrategyInstanceView | null;
  onClose: () => void;
}

interface StrategyInstanceFormState {
  name: string;
  type: "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion";
  symbol: string;
  interval: string;
  /** 以下三项以百分比字符串保存输入，提交时除以 100。 */
  positionPercent: string;
  leverage: string;
  stopLossPercent: string;
  trailingPercent: string;
  /** OU 参数（仅 OU 类型展示/生效）：窗口根数、z 阈值、半衰期上限根数。 */
  ouLookbackBars: string;
  ouEntryZ: string;
  ouExitZ: string;
  ouMaxHalfLifeBars: string;
  /** MACD+KDJ 入场条件（仅该类型展示/生效）：量能倍数、K/J 超卖阈值与两个放宽开关，默认原硬条件。 */
  macdKdjVolumeMultiplier: string;
  macdKdjKdjOversold: string;
  macdKdjJOversold: string;
  macdKdjRequireDifPositive: boolean;
  macdKdjRequireKdjOversold: boolean;
  /** 卡尔曼信号平滑（数学模型预处理层，全类型通用）：只平滑信号输入，默认关。 */
  kalmanSmoothing: boolean;
  saving: boolean;
  error: string | null;
}

/** 各类型允许的周期，与后端校验同一口径，选错在前端先拦一层。 */
const INTERVALS: Record<StrategyInstanceFormState["type"], string[]> = {
  "gushi-ma": ["1h", "1d", "1w", "1M"],
  "macd-kdj-momentum": ["5m", "15m"],
  "ou-mean-reversion": ["1h", "4h", "1d", "1w"],
};

export class StrategyInstanceForm extends Component<StrategyInstanceFormProps, StrategyInstanceFormState> {
  public constructor(props: StrategyInstanceFormProps) {
    super(props);
    const editing = props.editing;
    this.state = editing
      ? {
          name: editing.name,
          type: editing.type,
          symbol: editing.symbol,
          interval: editing.interval,
          positionPercent: String(editing.positionFraction * 100),
          leverage: String(editing.leverage),
          stopLossPercent: String(editing.stopLossPct * 100),
          trailingPercent: String(editing.trailingStopPct * 100),
          ouLookbackBars: String(editing.ouLookbackBars ?? 60),
          ouEntryZ: String(editing.ouEntryZ ?? 2),
          ouExitZ: String(editing.ouExitZ ?? 0),
          ouMaxHalfLifeBars: String(editing.ouMaxHalfLifeBars ?? 30),
          macdKdjVolumeMultiplier: String(editing.macdKdjVolumeMultiplier ?? 1.2),
          macdKdjKdjOversold: String(editing.macdKdjKdjOversold ?? 35),
          macdKdjJOversold: String(editing.macdKdjJOversold ?? 20),
          macdKdjRequireDifPositive: editing.macdKdjRequireDifPositive !== false,
          macdKdjRequireKdjOversold: editing.macdKdjRequireKdjOversold !== false,
          kalmanSmoothing: editing.kalmanSmoothing === true,
          saving: false,
          error: null,
        }
      : {
          name: "",
          type: "gushi-ma",
          symbol: props.state.symbol,
          interval: INTERVALS["gushi-ma"].includes(props.state.interval) ? props.state.interval : "1d",
          positionPercent: "50",
          leverage: "3",
          stopLossPercent: "8",
          trailingPercent: "8",
          ouLookbackBars: "60",
          ouEntryZ: "2",
          ouExitZ: "0",
          ouMaxHalfLifeBars: "30",
          macdKdjVolumeMultiplier: "1.2",
          macdKdjKdjOversold: "35",
          macdKdjJOversold: "20",
          macdKdjRequireDifPositive: true,
          macdKdjRequireKdjOversold: true,
          kalmanSmoothing: false,
          saving: false,
          error: null,
        };
  }

  /** 切换类型时周期跟随到该类型允许集，当前周期不合法则取第一个。 */
  private changeType = (type: StrategyInstanceFormState["type"]): void => {
    this.setState((prev) => ({
      type,
      interval: INTERVALS[type].includes(prev.interval) ? prev.interval : INTERVALS[type][0],
    }));
  };

  /** 组装提交参数；百分比换算回小数，数值合法性交后端统一校验并回中文错误。 */
  private input(): StrategyInstanceInput {
    const s = this.state;
    return {
      name: s.name.trim(),
      type: s.type,
      symbol: s.symbol,
      interval: s.interval,
      positionFraction: Number(s.positionPercent) / 100,
      leverage: Number(s.leverage),
      stopLossPct: Number(s.stopLossPercent) / 100,
      trailingStopPct: Number(s.trailingPercent) / 100,
      ouLookbackBars: Number(s.ouLookbackBars),
      ouEntryZ: Number(s.ouEntryZ),
      ouExitZ: Number(s.ouExitZ),
      ouMaxHalfLifeBars: Number(s.ouMaxHalfLifeBars),
      macdKdjVolumeMultiplier: Number(s.macdKdjVolumeMultiplier),
      macdKdjKdjOversold: Number(s.macdKdjKdjOversold),
      macdKdjJOversold: Number(s.macdKdjJOversold),
      macdKdjRequireDifPositive: s.macdKdjRequireDifPositive,
      macdKdjRequireKdjOversold: s.macdKdjRequireKdjOversold,
      kalmanSmoothing: s.kalmanSmoothing,
    };
  }

  private save = async (): Promise<void> => {
    this.setState({ saving: true, error: null });
    try {
      if (this.props.editing) await this.props.api.updateStrategyInstance(this.props.editing.id, this.input());
      else await this.props.api.createStrategyInstance(this.input());
      this.props.onClose();
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "保存策略失败" });
    } finally {
      this.setState({ saving: false });
    }
  };

  public render(): ReactElement {
    const s = this.state;
    const editing = this.props.editing;
    return (
      <div className="strategy-modal-backdrop" onClick={this.props.onClose}>
        {/* 点弹窗内部不关闭，只有点击遮罩或取消才关，避免填一半误关丢参数。 */}
        <div className="strategy-modal glass" onClick={(event) => event.stopPropagation()}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0, fontSize: 15 }}>{editing ? `编辑策略 · ${editing.name}` : "新增策略"}</h2>
            <button className="btn" onClick={this.props.onClose}>取消</button>
          </div>
          <div className="strategy-form-grid">
            <div className="field">
              <label>名称</label>
              <input className="input" value={s.name} maxLength={40} placeholder="如 BTC 葛氏日线" onChange={(e) => this.setState({ name: e.target.value })} />
            </div>
            <div className="field">
              <label>类型{editing ? "（不可修改）" : ""}</label>
              <select className="input" value={s.type} disabled={Boolean(editing)} onChange={(e) => this.changeType(e.target.value as StrategyInstanceFormState["type"])}>
                <option value="gushi-ma">葛氏八法则 · MA 趋势</option>
                <option value="macd-kdj-momentum">MACD + KDJ 动量策略</option>
                <option value="ou-mean-reversion">OU 均值回归 · 震荡</option>
              </select>
            </div>
            <div className="field">
              <label>标的（OKX 查询）</label>
              <SymbolSelector
                symbol={s.symbol}
                instruments={this.props.state.instruments}
                switching={false}
                api={this.props.api}
                onSymbolChange={(symbol) => this.setState({ symbol })}
              />
            </div>
            <div className="field">
              <label>周期</label>
              <select className="input" value={s.interval} onChange={(e) => this.setState({ interval: e.target.value })}>
                {INTERVALS[s.type].map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </div>
            <div className="field">
              <label>仓位比例 %（可用余额做保证金）</label>
              <input className="input" inputMode="decimal" value={s.positionPercent} onChange={(e) => this.setState({ positionPercent: e.target.value })} />
            </div>
            <div className="field">
              <label>杠杆（倍）</label>
              <input className="input" inputMode="numeric" value={s.leverage} onChange={(e) => this.setState({ leverage: e.target.value })} />
            </div>
            <div className="field">
              <label>固定止损 %</label>
              <input className="input" inputMode="decimal" value={s.stopLossPercent} onChange={(e) => this.setState({ stopLossPercent: e.target.value })} />
            </div>
            <div className="field">
              <label>移动止损回撤 %</label>
              <input className="input" inputMode="decimal" value={s.trailingPercent} onChange={(e) => this.setState({ trailingPercent: e.target.value })} />
            </div>
            {s.type === "ou-mean-reversion" && (
              <>
                <div className="field">
                  <label>OU 回望窗口（根）</label>
                  <input className="input" inputMode="numeric" value={s.ouLookbackBars} onChange={(e) => this.setState({ ouLookbackBars: e.target.value })} />
                </div>
                <div className="field">
                  <label>OU 入场 z（偏离均值 σ）</label>
                  <input className="input" inputMode="decimal" value={s.ouEntryZ} onChange={(e) => this.setState({ ouEntryZ: e.target.value })} />
                </div>
                <div className="field">
                  <label>OU 出场 z（回归至）</label>
                  <input className="input" inputMode="decimal" value={s.ouExitZ} onChange={(e) => this.setState({ ouExitZ: e.target.value })} />
                </div>
                <div className="field">
                  <label>OU 半衰期上限（根）</label>
                  <input className="input" inputMode="decimal" value={s.ouMaxHalfLifeBars} onChange={(e) => this.setState({ ouMaxHalfLifeBars: e.target.value })} />
                </div>
              </>
            )}
            {s.type === "macd-kdj-momentum" && (
              <>
                <div className="field">
                  <label>量能确认倍数（×前20根均量）</label>
                  <input className="input" inputMode="decimal" value={s.macdKdjVolumeMultiplier} onChange={(e) => this.setState({ macdKdjVolumeMultiplier: e.target.value })} />
                </div>
                <div className="field">
                  <label>K 超卖阈值</label>
                  <input className="input" inputMode="decimal" value={s.macdKdjKdjOversold} onChange={(e) => this.setState({ macdKdjKdjOversold: e.target.value })} />
                </div>
                <div className="field">
                  <label>J 超卖阈值</label>
                  <input className="input" inputMode="decimal" value={s.macdKdjJOversold} onChange={(e) => this.setState({ macdKdjJOversold: e.target.value })} />
                </div>
              </>
            )}
          </div>
          {s.type === "macd-kdj-momentum" && (
            <>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                <input type="checkbox" checked={s.macdKdjRequireDifPositive} onChange={(e) => this.setState({ macdKdjRequireDifPositive: e.target.checked })} />
                <span>入场要求 DIF&gt;0（默认开=原硬条件；关=放宽，ETH 回测单独去掉只多 0~3 笔，先回测再改实盘）</span>
              </label>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                <input type="checkbox" checked={s.macdKdjRequireKdjOversold} onChange={(e) => this.setState({ macdKdjRequireKdjOversold: e.target.checked })} />
                <span>入场要求 KDJ 超卖（默认开=原硬条件；关=只看金叉，ETH 1d/4h 交易大增但 1h 转负，先回测再改实盘）</span>
              </label>
            </>
          )}
          <label className="small" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <input type="checkbox" checked={s.kalmanSmoothing} onChange={(e) => this.setState({ kalmanSmoothing: e.target.checked })} />
            <span>卡尔曼信号平滑（数学模型预处理层，策略无关）：信号输入先经卡尔曼滤波平滑再喂策略，只平滑输入、不改规则/成交价/止损。默认关，先历史回测对比再开实盘。</span>
          </label>
          {s.type === "macd-kdj-momentum" && (
            <div className="small muted">提示：MACD+KDJ 持仓止损走 ATR 口径，上面的固定/移动止损百分比对该类型不生效；仓位比例与杠杆生效。</div>
          )}
          {s.type === "ou-mean-reversion" && (
            <div className="small muted">提示：OU 逆势入场（z 向下穿越入场阈值且半衰期过滤通过才买，回归出场阈值离场），单边行情靠固定止损兜底；先历史回测、默认停用，不要直接开自动。</div>
          )}
          <div className="small muted">保存后默认停用（编辑不改变启停状态）；启用后仅当标的+周期与当前图表一致时真正运行。</div>
          {s.error && <div className="strategy-form-error">{s.error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn" disabled={s.saving} onClick={this.props.onClose}>取消</button>
            <button className="btn primary" disabled={s.saving} onClick={() => void this.save()}>
              {s.saving ? "保存中…" : editing ? "保存修改" : "新增策略"}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
