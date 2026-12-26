/**
 * StrategyPage —— 策略页（实例管理）。
 * 职责：顶部自动交易总览（运行/启用计数、全部暂停、新增策略），
 * 主体为策略实例表格（启停/编辑/删除），下方保留执行绩效表。
 * 新增/编辑走 StrategyInstanceForm 弹窗，标的走 OKX 查询选择；
 * 自动交易开关在本页逐实例可见可控，不再需要下单密码。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState, StrategyInstanceView } from "../../../src/dashboard/dashboard-types.js";
import { ApiClient } from "../services/ApiClient.js";
import { StrategyBacktestPanel } from "../components/StrategyBacktestPanel.js";
import { StrategyInstanceForm } from "../components/StrategyInstanceForm.js";
import { StrategyInstanceTable } from "../components/StrategyInstanceTable.js";
import { StrategyList } from "../components/StrategyList.js";

interface StrategyPageProps {
  state: DashboardState;
  api: ApiClient;
}

interface StrategyPageState {
  /** 表单弹窗是否打开；editing 为 null 时是新增。 */
  formOpen: boolean;
  editing: StrategyInstanceView | null;
  /** 历史回测弹窗对象；null 表示未打开。 */
  backtesting: StrategyInstanceView | null;
  pausing: boolean;
}

export class StrategyPage extends Component<StrategyPageProps, StrategyPageState> {
  public state: StrategyPageState = { formOpen: false, editing: null, backtesting: null, pausing: false };

  /** 全部暂停：一键停用所有实例；已有持仓的止损平仓不受影响。 */
  private pauseAll = async (): Promise<void> => {
    if (!window.confirm("确认全部暂停？所有策略实例将停止接受新入场（已有持仓止损不受影响）。")) return;
    this.setState({ pausing: true });
    try {
      await this.props.api.pauseAllStrategyInstances();
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "全部暂停失败");
    } finally {
      this.setState({ pausing: false });
    }
  };

  public render(): ReactElement {
    const { state, api } = this.props;
    const instances = state.strategyInstances;
    const enabledCount = instances.filter((item) => item.enabled).length;
    const runningCount = instances.filter((item) => item.running).length;
    return (
      <div className="grid">
        {/* 顶部工具条：自动交易状态一目了然，新增与全部暂停都在这里。 */}
        <div className="glass card strategy-toolbar">
          <div className="row" style={{ gap: 16 }}>
            <span className="strategy-toolbar-title">自动交易</span>
            <span className="small muted">
              当前 {state.symbol} · {state.interval} · 运行中 {runningCount} 条 · 已启用 {enabledCount} 条 · 共 {instances.length} 条
            </span>
            <span className={runningCount > 0 && state.settings.masterTradingEnabled && state.settings.autoTradingEnabled ? "badge strategy-running" : "badge"}>
              {!state.settings.masterTradingEnabled
                ? "全局总开关已关闭"
                : !state.settings.autoTradingEnabled
                  ? "自动交易总开关已关闭（设置页）"
                  : runningCount > 0 ? "自动交易运行中" : "自动交易未运行"}
            </span>
          </div>
          <div className="row">
            <button className="btn" disabled={this.state.pausing || enabledCount === 0} onClick={() => void this.pauseAll()}>
              {this.state.pausing ? "暂停中…" : "全部暂停"}
            </button>
            <button className="btn primary" onClick={() => this.setState({ formOpen: true, editing: null })}>新增策略</button>
          </div>
        </div>
        <StrategyInstanceTable
          state={state}
          api={api}
          onEdit={(instance) => this.setState({ formOpen: true, editing: instance })}
          onBacktest={(instance) => this.setState({ backtesting: instance })}
        />
        <StrategyList state={state} />
        {this.state.backtesting && (
          <StrategyBacktestPanel
            api={api}
            instance={this.state.backtesting}
            settings={state.settings}
            onClose={() => this.setState({ backtesting: null })}
          />
        )}
        {this.state.formOpen && (
          <StrategyInstanceForm
            state={state}
            api={api}
            editing={this.state.editing}
            onClose={() => this.setState({ formOpen: false, editing: null })}
          />
        )}
      </div>
    );
  }
}
