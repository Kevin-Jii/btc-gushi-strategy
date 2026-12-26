/**
 * SettingsPage —— 设置页（全局策略控制开关）。
 * 职责：分组展示交易/仓位/风险开关，改动即时提交后端持久化并生效，
 * 状态以后端状态快照为准（推送实时同步，保存失败提示并回滚显示）。
 * 口径（与后端守卫一致，页面明示）：
 * - 手动交易只受「全局交易总开关」约束，其余开关只管策略自动下单。
 * - 止损卖出单独控制：总开关/自动开关/方向都不拦止损，
 *   只有打开危险开关「禁止止损平仓」才会连止损一起停。
 * - 金额上限 0=不限制；单笔按保证金、持仓按名义价值，超出自动缩量。
 * - 数学风控（GARCH/Kelly/VaR）默认关闭，只管策略入场定仓/预检；
 *   开启前先看 docs/数学方法第一批验收.md 的 ETH 对比，实盘先关自动观察。
 * - Sigmoid 动态天平默认关闭：独立仓位层，目标权重/当前权重/信号实时读数
 *   在本页与数据模型 tab 同源展示，β/γ/粉尘阈值可调；ETH 对比见
 *   docs/Sigmoid动态天平第二阶段.md，结论未达硬线、默认保持关。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState, GlobalTradingSettings, StrategyDirectionMode } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { GlassCard } from "../components/GlassCard.js";
import { SettingToggle } from "../components/SettingToggle.js";
import { DashboardStateDefaults } from "../services/DashboardStateDefaults.js";
import { VarLimitAdvisor } from "../math-models/VarLimitAdvisor.js";

interface SettingsPageProps {
  state: DashboardState;
  api: ApiClient;
}

interface SettingsPageState {
  /** 正在保存的字段名，防连点；null 表示空闲。 */
  savingKey: string | null;
  /** 金额输入草稿：输入中不提交，失焦/回车才保存。 */
  drafts: Record<string, string>;
  error: string | null;
}

/** 金额字段定义：键名 + 名称 + 说明，三处金额行共用同一渲染。 */
const AMOUNT_FIELDS: Array<{
  key: "maxSingleMarginUsdt" | "maxPositionNotionalUsdt" | "dailyMaxLossUsdt";
  label: string;
  description: string;
}> = [
  {
    key: "maxSingleMarginUsdt",
    label: "单笔最大保证金（USDT）",
    description: "策略单次入场保证金上限，超出按上限缩量。0 = 不限制。手动下单不受此限制。",
  },
  {
    key: "maxPositionNotionalUsdt",
    label: "最大持仓名义价值（USDT）",
    description: "策略持仓名义价值上限（保证金 × 杠杆），超出按上限缩量。0 = 不限制。",
  },
  {
    key: "dailyMaxLossUsdt",
    label: "每日最大亏损停机（USDT）",
    description: "当日已实现 + 未实现亏损达到此金额后，自动关闭自动交易并拦截策略入场。0 = 不限制。",
  },
];

/** 数学风控数值参数：键名 + 名称 + 单位 + 说明，与后端校验范围一致。 */
const MATH_FIELDS: Array<{
  key: "garchTargetVolPct" | "garchLookbackBars" | "varLimitPct" | "varLookbackBars" | "sigmoidBeta" | "sigmoidGamma" | "sigmoidMinRebalancePct";
  label: string;
  unit: string;
  description: string;
}> = [
  {
    key: "garchTargetVolPct",
    label: "GARCH 目标年化波动率（%）",
    unit: "%",
    description: "预测波动高于目标时按比例降仓（只降不升）。ETH 验收用 60%，改小降仓更狠，属调参、回测时计入尝试次数。",
  },
  {
    key: "garchLookbackBars",
    label: "GARCH 回看根数",
    unit: "根",
    description: "用最近这么多根已收盘 K 线拟合波动率。实盘只加载 300 根历史，设超过 300 实际按已有根数算。",
  },
  {
    key: "varLimitPct",
    label: "单笔 VaR 限额（% 权益）",
    unit: "% 权益",
    description: "预估单笔 99% VaR 超过此比例拦截开仓。限额须按周期分档（见下方建议行）：1h 约 6%、4h 约 12%、1d 约 26%（名义/权益 1.5x 基准），统一 10% 在 1d/4h 误拦严重。",
  },
  {
    key: "sigmoidBeta",
    label: "天平 β 激进系数",
    unit: "",
    description: "信号→权重敏感度（0~8，默认 2）：越大权重随信号摆动越剧烈，0=恒定中枢。调参计入回测尝试次数。",
  },
  {
    key: "sigmoidGamma",
    label: "天平 γ 库存偏置系数",
    unit: "",
    description: "弹簧恢复力（0~8，默认 1）：仓位越重目标越被往下拉，防权重极端漂移；0=关弹簧。",
  },
  {
    key: "sigmoidMinRebalancePct",
    label: "天平最小调仓阈值（个百分点）",
    unit: "个百分点",
    description: "楔形粉尘半宽（0.5~30，默认 5）：目标与当前权重差小于它不调仓，突破才下调仓单，省手续费。",
  },
  {
    key: "varLookbackBars",
    label: "VaR 回看根数",
    unit: "根",
    description: "历史模拟法用最近这么多根收益算 99% 尾部分位与 CVaR。",
  },
];

export class SettingsPage extends Component<SettingsPageProps, SettingsPageState> {
  public state: SettingsPageState = { savingKey: null, drafts: {}, error: null };

  /** 提交局部更新：成功靠推送/返回状态刷新，失败提示原因且开关保持后端原值。 */
  private save = async (key: string, patch: Partial<GlobalTradingSettings>): Promise<void> => {
    if (this.state.savingKey) return;
    this.setState({ savingKey: key, error: null });
    try {
      await this.props.api.updateSettings(patch);
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "设置保存失败" });
    } finally {
      this.setState({ savingKey: null });
    }
  };

  /** 开关切换：危险开关打开前二次确认，关闭不确认（恢复保护优先）。 */
  private toggle = (key: keyof GlobalTradingSettings, label: string, danger = false) => (checked: boolean): void => {
    if (danger && checked && !window.confirm(
      `确认开启「${label}」？\n止损触发后也不会平仓，仓位将失去止损保护，可能持续亏损甚至强平。`,
    )) return;
    void this.save(key, { [key]: checked } as Partial<GlobalTradingSettings>);
  };

  /** 金额提交：失焦/回车触发；空值按 0（不限制），非法值本地拦截不发请求。 */
  private commitAmount = (key: (typeof AMOUNT_FIELDS)[number]["key"]): void => {
    const draft = this.state.drafts[key];
    if (draft === undefined) return;
    const value = draft.trim() === "" ? 0 : Number(draft);
    this.setState((prev) => {
      const drafts = { ...prev.drafts };
      delete drafts[key];
      return { drafts };
    });
    if (!Number.isFinite(value) || value < 0) {
      this.setState({ error: "金额必须是大于等于 0 的数字（0 = 不限制）" });
      return;
    }
    if (value === this.props.state.settings[key]) return;
    void this.save(key, { [key]: value } as Partial<GlobalTradingSettings>);
  };

  /** 数学风控数值提交：失焦/回车触发，范围以后端校验为准，失败提示并回滚。 */
  private commitMathNumber = (key: (typeof MATH_FIELDS)[number]["key"]): void => {
    const draft = this.state.drafts[key];
    if (draft === undefined) return;
    const value = Number(draft);
    this.setState((prev) => {
      const drafts = { ...prev.drafts };
      delete drafts[key];
      return { drafts };
    });
    if (!Number.isFinite(value) || value <= 0) {
      this.setState({ error: "数学风控参数必须是大于 0 的数字" });
      return;
    }
    if (value === this.props.state.settings[key]) return;
    void this.save(key, { [key]: value } as Partial<GlobalTradingSettings>);
  };

  private renderMathNumber(field: (typeof MATH_FIELDS)[number], settings: GlobalTradingSettings): ReactElement {
    const draft = this.state.drafts[field.key];
    return (
      <div className="setting-row" key={field.key}>
        <div className="setting-text">
          <div className="setting-label">
            {field.label}
            <span className="badge">{settings[field.key]} {field.unit}</span>
          </div>
          <div className="small muted">{field.description}</div>
        </div>
        <input
          className="input setting-amount"
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          value={draft ?? String(settings[field.key])}
          disabled={this.state.savingKey !== null}
          onChange={(event) => this.setState((prev) => ({ drafts: { ...prev.drafts, [field.key]: event.target.value } }))}
          onBlur={() => this.commitMathNumber(field.key)}
          onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }}
        />
      </div>
    );
  }

  private renderDirection(settings: GlobalTradingSettings): ReactElement {
    const options: Array<{ mode: StrategyDirectionMode; label: string }> = [
      { mode: "both", label: "双向" },
      { mode: "buyOnly", label: "只买不卖" },
      { mode: "sellOnly", label: "只卖不买" },
    ];
    return (
      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">策略方向控制</div>
          <div className="small muted">
            只买不卖：可开多/平空，不可开空/信号平多；只卖不买：可开空/平多，不可开多/信号平空。止损平仓不受方向控制。实例方向另行决定是否产生做空入场。
          </div>
        </div>
        <div className="segmented" role="group" aria-label="策略方向控制">
          {options.map((option) => (
            <button
              key={option.mode}
              type="button"
              className={settings.directionMode === option.mode ? "active" : ""}
              disabled={this.state.savingKey !== null}
              onClick={() => void this.save("directionMode", { directionMode: option.mode })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  private renderAmount(field: (typeof AMOUNT_FIELDS)[number], settings: GlobalTradingSettings): ReactElement {
    const draft = this.state.drafts[field.key];
    return (
      <div className="setting-row" key={field.key}>
        <div className="setting-text">
          <div className="setting-label">
            {field.label}
            <span className="badge">{settings[field.key] === 0 ? "不限制" : `${settings[field.key]} USDT`}</span>
          </div>
          <div className="small muted">{field.description}</div>
        </div>
        <input
          className="input setting-amount"
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          placeholder="0 = 不限制"
          value={draft ?? String(settings[field.key])}
          disabled={this.state.savingKey !== null}
          onChange={(event) => this.setState((prev) => ({ drafts: { ...prev.drafts, [field.key]: event.target.value } }))}
          onBlur={() => this.commitAmount(field.key)}
          onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }}
        />
      </div>
    );
  }

  public render(): ReactElement {
    const { state } = this.props;
    // 空值防御：首屏空状态/旧后端缺数学字段时补默认值占位，不整页崩溃。
    const settings = DashboardStateDefaults.settings(state.settings);
    const runtime = DashboardStateDefaults.settingsRuntime(state.settingsRuntime, state.interval);
    const busy = this.state.savingKey !== null;
    const updatedText = settings.updatedAt > 0
      ? new Date(settings.updatedAt).toLocaleString("zh-CN", { hour12: false })
      : "尚未修改（默认全部放行）";
    return (
      <div className="grid settings-page">
        <div className="glass card settings-head">
          <div>
            <div className="strategy-toolbar-title">全局策略控制</div>
            <div className="small muted">
              改动即时保存并生效，重启不丢；变更与拦截都会写入运行日志。
              手动交易只受「全局交易总开关」约束，其余开关只管策略自动下单。
            </div>
          </div>
          <div className="row">
            <span className={settings.masterTradingEnabled ? "badge strategy-running" : "badge setting-danger-badge"}>
              总开关 {settings.masterTradingEnabled ? "开" : "关"}
            </span>
            <span className={settings.autoTradingEnabled ? "badge strategy-running" : "badge"}>
              自动交易 {settings.autoTradingEnabled ? "开" : "关"}
            </span>
            <span className="small muted">最近变更 {updatedText}</span>
          </div>
        </div>

        {this.state.error && <div className="settings-error" role="alert">{this.state.error}</div>}
        {runtime.dailyLossLimitReached && (
          <div className="settings-error" role="alert">
            每日最大亏损已触发：当日盈亏 {runtime.dailyPnl.toFixed(2)} USDT，自动交易已停机（已有仓位止损仍生效）。
          </div>
        )}

        <GlassCard title="交易控制">
          <SettingToggle
            label="全局交易总开关"
            description="熔断开关：关闭后手动与策略的新订单全部拦截；止损平仓默认仍放行（除非打开下方危险开关）。"
            checked={settings.masterTradingEnabled}
            busy={busy}
            onChange={this.toggle("masterTradingEnabled", "全局交易总开关")}
          />
          <SettingToggle
            label="自动交易总开关"
            description="关闭后策略不开仓、不按信号平仓；各策略实例的启用状态保留，重新打开即恢复。止损平仓仍生效，手动交易不受影响。"
            checked={settings.autoTradingEnabled}
            busy={busy}
            onChange={this.toggle("autoTradingEnabled", "自动交易总开关")}
          />
          {this.renderDirection(settings)}
          <SettingToggle
            label="禁止策略新开仓"
            description="只允许已有仓位按信号/止损退出，策略不再开多/开空。手动开仓不受影响。"
            checked={settings.blockNewPositions}
            busy={busy}
            onChange={this.toggle("blockNewPositions", "禁止策略新开仓")}
          />
        </GlassCard>

        <GlassCard title="仓位控制">
          <SettingToggle
            label="禁止策略平仓已有仓位"
            description="信号平多/平空都被拦截并记日志，已有仓位继续持有；止损平仓不受此开关影响，手动平仓也不受影响。"
            checked={settings.blockStrategySellExisting}
            busy={busy}
            onChange={this.toggle("blockStrategySellExisting", "禁止策略平仓已有仓位")}
          />
          <SettingToggle
            label="禁止止损平仓"
            description="危险：止损触发也不平多/平空，仓位失去止损保护。默认关闭，开启需二次确认。"
            checked={settings.blockStopLossSell}
            danger
            busy={busy}
            onChange={this.toggle("blockStopLossSell", "禁止止损平仓", true)}
          />
          {AMOUNT_FIELDS.slice(0, 2).map((field) => this.renderAmount(field, settings))}
        </GlassCard>

        <GlassCard title="风险控制">
          {AMOUNT_FIELDS.slice(2).map((field) => this.renderAmount(field, settings))}
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">当日盈亏（停机口径）</div>
              <div className="small muted">已实现（今日卖出订单）+ 未实现（当前持仓），与后端守卫同一计算。</div>
            </div>
            <div className="setting-pnl">
              <span className={runtime.dailyPnl >= 0 ? "up" : "down"}>{runtime.dailyPnl.toFixed(2)} USDT</span>
              <span className="small muted">
                已实现 {runtime.dailyRealizedPnl.toFixed(2)} · 未实现 {runtime.dailyUnrealizedPnl.toFixed(2)}
              </span>
            </div>
          </div>
        </GlassCard>

        <GlassCard title="数学风控与信号层（默认关闭）">
          <div className="small muted">
            只管策略入场定仓/预检，不拦止损与手动交易；降仓与拦截都写运行日志。
            ETH 三周期验收结论见 docs/数学方法第一批验收.md：GARCH 三周期回撤与 Calmar 全改善但未达 10 个百分点硬线，
            Kelly 样本足时上限约 19%~21%（远低于现 50%），VaR 10% 限额在 1d/4h 误拦严重。
            开启任何一项前先关自动交易观察一轮日志，再开自动。
          </div>
          <SettingToggle
            label="GARCH 波动率动态仓位"
            description={`高波动自动降仓、只降不升（缩放下限 10%）。当前 ${runtime.mathRisk.interval} 预测年化波动 ${runtime.mathRisk.garchForecastVolPct === null ? "样本不足" : `${runtime.mathRisk.garchForecastVolPct.toFixed(0)}%`}，按目标 ${settings.garchTargetVolPct}% 缩放因子 ${runtime.mathRisk.garchScale.toFixed(2)}。`}
            checked={settings.garchEnabled}
            busy={busy}
            onChange={this.toggle("garchEnabled", "GARCH 波动率动态仓位")}
          />
          {MATH_FIELDS.slice(0, 2).map((field) => this.renderMathNumber(field, settings))}
          <SettingToggle
            label="Kelly 半 Kelly 仓位上限"
            description="按策略历史胜率/赔率算仓位上限，与实例仓位取小；已平仓样本 <30 笔不约束并在日志明示。上限算出为 0 时按 5% 保证金下限小仓探仓自愈（不再锁死）：新成交进入滚动样本，胜率/赔率恢复后上限自动转正并解除下限，每次探仓写日志。实盘样本按已实现价格收益×杠杆近似保证金收益。"
            checked={settings.kellyEnabled}
            busy={busy}
            onChange={this.toggle("kellyEnabled", "Kelly 半 Kelly 仓位上限")}
          />
          {runtime.mathRisk.kelly.map((item) => (
            <div className="setting-row" key={item.strategyId}>
              <div className="setting-text">
                <div className="setting-label">
                  {item.strategyId === "gushi-ma" ? "葛氏" : item.strategyId === "ou-mean-reversion" ? "OU 均值回归" : item.strategyId === "ema-fractal" ? "EMA+威廉分型" : "MACD+KDJ"} Kelly 读数
                  <span className="badge">
                    {typeof item.halfKellyCapPct !== "number" || !Number.isFinite(item.halfKellyCapPct) ? "不约束" : `上限 ${item.halfKellyCapPct.toFixed(1)}%`}
                  </span>
                </div>
                <div className="small muted">{item.note}</div>
              </div>
            </div>
          ))}
          <SettingToggle
            label="VaR/CVaR 事前限额"
            description={`开仓预检：预估单笔 99% VaR（名义/权益 × 标的单根 VaR）超限额拦截并记日志；持仓中不强平。当前 ${runtime.mathRisk.interval} 单根 VaR ${runtime.mathRisk.var99Pct === null ? "样本不足" : `${runtime.mathRisk.var99Pct.toFixed(1)}%`}、CVaR ${runtime.mathRisk.cvar99Pct === null ? "样本不足" : `${runtime.mathRisk.cvar99Pct.toFixed(1)}%`}。`}
            checked={settings.varEnabled}
            busy={busy}
            onChange={this.toggle("varEnabled", "VaR/CVaR 事前限额")}
          />
          {MATH_FIELDS.filter((field) => field.key.startsWith("var")).map((field) => this.renderMathNumber(field, settings))}
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">
                VaR 限额周期分档建议（当前 {runtime.mathRisk.interval}）
                <span className="badge">建议 {VarLimitAdvisor.suggestedLimitPct(runtime.mathRisk.interval)}% 权益</span>
              </div>
              <div className="small muted">{VarLimitAdvisor.hint(runtime.mathRisk.interval)}切换图表周期后建议值随周期变化；点右侧按钮才写入限额，不自动改已存设置。</div>
            </div>
            <button
              type="button"
              className="btn"
              disabled={busy || settings.varLimitPct === VarLimitAdvisor.suggestedLimitPct(runtime.mathRisk.interval)}
              onClick={() => void this.save("varLimitPct", { varLimitPct: VarLimitAdvisor.suggestedLimitPct(runtime.mathRisk.interval) })}
            >
              应用建议值
            </button>
          </div>
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">
                EVT 尾部风险（只展示不拦截）
                <span className="badge">
                  {runtime.mathRisk.evt === null ? "样本不足" : `99.9% 单根损失约 ${runtime.mathRisk.evt.var999Pct.toFixed(1)}%`}
                </span>
              </div>
              <div className="small muted">
                {runtime.mathRisk.evt === null
                  ? "当前 K 线样本不足以拟合广义帕累托尾部，暂不展示假数字。"
                  : `广义帕累托外推（${runtime.mathRisk.interval}，样本 ${runtime.mathRisk.evt.samples} 根、超阈值 ${runtime.mathRisk.evt.exceedances} 根、ξ=${runtime.mathRisk.evt.shapeXi.toFixed(2)}）：99% VaR ${runtime.mathRisk.evt.var99Pct.toFixed(1)}%、99.9% CVaR ${runtime.mathRisk.evt.cvar999Pct.toFixed(1)}%，样本内最大单根损失 ${runtime.mathRisk.evt.maxObservedLossPct.toFixed(1)}%。只作压力参考，不拦截下单。`}
              </div>
            </div>
          </div>
          <SettingToggle
            label="Sigmoid 动态天平仓位"
            description={`独立仓位层（不产生入场信号）：目标权重=1/(1+e^(β·Signal+γ·库存偏置))，封顶实例仓位后再经 GARCH 缩放/Kelly 取小/VaR 预检；持仓中目标与当前权重差突破粉尘阈值才调仓，止损优先。当前 ${runtime.mathRisk.interval} 多头分数 ${runtime.mathRisk.sigmoid.bullishScore === null ? "样本不足" : runtime.mathRisk.sigmoid.bullishScore.toFixed(2)}、目标权重 ${runtime.mathRisk.sigmoid.targetWeightPct === null ? "—" : `${runtime.mathRisk.sigmoid.targetWeightPct.toFixed(1)}%`}、当前权重 ${runtime.mathRisk.sigmoid.currentWeightPct === null ? "—" : `${runtime.mathRisk.sigmoid.currentWeightPct.toFixed(1)}%`}。ETH 三周期回测收益/Calmar 改善但回撤未一致改善，默认关，开启前先关自动观察日志。`}
            checked={settings.sigmoidEnabled}
            busy={busy}
            onChange={this.toggle("sigmoidEnabled", "Sigmoid 动态天平仓位")}
          />
          {MATH_FIELDS.filter((field) => field.key.startsWith("sigmoid")).map((field) => this.renderMathNumber(field, settings))}
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">
                天平实时读数（{runtime.mathRisk.interval}）
                <span className="badge">
                  {runtime.mathRisk.sigmoid.targetWeightPct === null ? "样本不足" : `目标 ${runtime.mathRisk.sigmoid.targetWeightPct.toFixed(1)}% · 当前 ${runtime.mathRisk.sigmoid.currentWeightPct === null ? "—" : `${runtime.mathRisk.sigmoid.currentWeightPct.toFixed(1)}%`}`}
                </span>
              </div>
              <div className="small muted">{runtime.mathRisk.sigmoid.note}</div>
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">卡尔曼信号平滑（实例级开关）</div>
              <div className="small muted">
                数学模型是独立预处理层、不绑定某个策略：平滑开关在每条策略实例的编辑表单里勾选（葛氏/MACD+KDJ/OU 通用，默认关），
                只平滑该实例的信号输入，规则/成交价/止损不变。先在历史回测弹窗勾选对比，达线再开实盘。
              </div>
            </div>
          </div>
        </GlassCard>
      </div>
    );
  }
}
