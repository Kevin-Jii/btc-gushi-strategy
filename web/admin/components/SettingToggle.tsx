/**
 * SettingToggle —— 设置页单行开关（名称 + 说明 + 状态开关）。
 * 职责：统一开关行排版与危险标注；保存逻辑在 SettingsPage，
 * 本组件只上报切换意图，状态以后端返回为准（保存失败自动回滚显示）。
 * 样式复用策略页 strategy-switch 与新令牌，危险行红色边框+徽标醒目提示。
 */
import { Component } from "react";
import type { ReactElement } from "react";

interface SettingToggleProps {
  label: string;
  description: string;
  checked: boolean;
  /** 危险开关（如禁止止损卖出）：红色标注，打开前由页面二次确认。 */
  danger?: boolean;
  /** 保存进行中：禁用防连点，状态以服务端返回为准。 */
  busy?: boolean;
  onChange: (checked: boolean) => void;
}

export class SettingToggle extends Component<SettingToggleProps> {
  public render(): ReactElement {
    const { label, description, checked, danger, busy, onChange } = this.props;
    return (
      <div className={`setting-row${danger ? " danger" : ""}`}>
        <div className="setting-text">
          <div className="setting-label">
            {label}
            {danger && <span className="badge setting-danger-badge">危险</span>}
            <span className={checked ? "badge strategy-running" : "badge"}>{checked ? "已开启" : "已关闭"}</span>
          </div>
          <div className="small muted">{description}</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={label}
          className={`strategy-switch${checked ? " on" : ""}${danger && checked ? " danger-on" : ""}`}
          disabled={busy}
          onClick={() => onChange(!checked)}
        >
          <span className="strategy-switch-knob" />
        </button>
      </div>
    );
  }
}
