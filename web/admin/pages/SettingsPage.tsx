/**
 * SettingsPage —— 设置页（全局策略控制开关）。
 * 职责：分组展示交易/仓位/风险开关，改动即时提交后端持久化并生效，
 * 状态以后端状态快照为准（推送实时同步，保存失败提示并回滚显示）。
 * 口径（与后端守卫一致，页面明示）：
 * - 手动交易只受「全局交易总开关」约束，其余开关只管策略自动下单。
 * - 止损卖出单独控制：总开关/自动开关/方向都不拦止损，
 *   只有打开危险开关「禁止止损卖出」才会连止损一起停。
 * - 金额上限 0=不限制；单笔按保证金、持仓按名义价值，超出自动缩量。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState, GlobalTradingSettings, StrategyDirectionMode } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { GlassCard } from "../components/GlassCard.js";
import { SettingToggle } from "../components/SettingToggle.js";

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
            只买不卖：策略可入场、信号卖出被拦截；只卖不买：策略不入场、已有仓位可信号退出。止损不受方向控制。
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
    const settings = state.settings;
    const runtime = state.settingsRuntime;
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
            description="关闭后策略不入场、不按信号卖出；各策略实例的启用状态保留，重新打开即恢复。止损仍生效，手动交易不受影响。"
            checked={settings.autoTradingEnabled}
            busy={busy}
            onChange={this.toggle("autoTradingEnabled", "自动交易总开关")}
          />
          {this.renderDirection(settings)}
          <SettingToggle
            label="禁止策略新开仓"
            description="只允许已有仓位按信号/止损退出，策略不再开新仓。手动买入不受影响。"
            checked={settings.blockNewPositions}
            busy={busy}
            onChange={this.toggle("blockNewPositions", "禁止策略新开仓")}
          />
        </GlassCard>

        <GlassCard title="仓位控制">
          <SettingToggle
            label="禁止策略卖出已有仓位"
            description="信号卖出被拦截并记日志，已有仓位继续持有；止损卖出不受此开关影响，手动卖出也不受影响。"
            checked={settings.blockStrategySellExisting}
            busy={busy}
            onChange={this.toggle("blockStrategySellExisting", "禁止策略卖出已有仓位")}
          />
          <SettingToggle
            label="禁止止损卖出"
            description="危险：固定/移动止损触发也不平仓，仓位失去止损保护。默认关闭，开启需二次确认。"
            checked={settings.blockStopLossSell}
            danger
            busy={busy}
            onChange={this.toggle("blockStopLossSell", "禁止止损卖出", true)}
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
      </div>
    );
  }
}
