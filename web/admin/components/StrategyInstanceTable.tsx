/**
 * StrategyInstanceTable —— 策略实例列表（策略页主体）。
 * 职责：高密度表格展示每条实例的名称/类型/标的/周期/参数/状态/信号/绩效，
 * 并提供启停开关、编辑、删除操作。状态口径与后端一致：
 * 运行中=已启用且标的+周期与当前图表一致；已启用但不一致明确标注未运行原因，
 * 不用假状态糊弄。删除需二次确认，内置默认实例不给删除入口。
 * 协作：操作经 ApiClient 调后端，结果由 WS 状态推送回流刷新本表。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState, StrategyInstanceView } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { GlassCard } from "./GlassCard.js";

interface StrategyInstanceTableProps {
  state: DashboardState;
  api: ApiClient;
  onEdit: (instance: StrategyInstanceView) => void;
  onBacktest: (instance: StrategyInstanceView) => void;
}

interface StrategyInstanceTableState {
  /** 正在启停/删除的实例 id，期间禁用其按钮防连点。 */
  busyId: string | null;
}

const TYPE_NAMES: Record<StrategyInstanceView["type"], string> = {
  "gushi-ma": "葛氏",
  "macd-kdj-momentum": "MACD+KDJ",
  "ou-mean-reversion": "OU 均值回归",
  "ema-fractal": "EMA+威廉分型",
};

export class StrategyInstanceTable extends Component<StrategyInstanceTableProps, StrategyInstanceTableState> {
  public state: StrategyInstanceTableState = { busyId: null };

  /** 启停单个实例；失败弹后端具体原因（如同类型冲突、连接未恢复）。 */
  private toggle = async (instance: StrategyInstanceView): Promise<void> => {
    this.setState({ busyId: instance.id });
    try {
      await this.props.api.toggleStrategyInstance(instance.id, !instance.enabled);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "策略启停失败");
    } finally {
      this.setState({ busyId: null });
    }
  };

  /** 删除需二次确认并写清对象；内置实例后端也会拒绝，这里直接不给按钮。 */
  private remove = async (instance: StrategyInstanceView): Promise<void> => {
    if (!window.confirm(`确认删除策略「${instance.name}」（${instance.symbol} · ${instance.interval}）？删除后不可恢复。`)) return;
    this.setState({ busyId: instance.id });
    try {
      await this.props.api.deleteStrategyInstance(instance.id);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "删除策略失败");
    } finally {
      this.setState({ busyId: null });
    }
  };

  /** 状态徽标：运行中绿、已启用未运行橙、未启用灰，原因在名称下小字说明。 */
  private statusBadge(instance: StrategyInstanceView): ReactElement {
    if (instance.running) return <span className="badge strategy-running">运行中</span>;
    if (instance.enabled) return <span className="badge strategy-waiting">已启用 · 未运行</span>;
    return <span className="badge">未启用</span>;
  }

  public render(): ReactElement {
    const instances = this.props.state.strategyInstances;
    return (
      <GlassCard title="策略实例">
        {instances.length === 0 && <div className="empty">暂无策略实例，点右上角「新增策略」创建</div>}
        {instances.length > 0 && (
          <div className="table-wrap">
            <table className="strategy-table">
              <colgroup>
                <col style={{ width: "16%" }} /><col style={{ width: "9%" }} />
                <col style={{ width: "15%" }} /><col style={{ width: "7%" }} />
                <col style={{ width: "15%" }} /><col style={{ width: "13%" }} />
                <col style={{ width: "11%" }} /><col style={{ width: "14%" }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="align-left">名称</th><th className="align-left">类型</th>
                  <th className="align-left">标的</th><th className="align-left">周期</th>
                  <th className="align-left">仓位 / 杠杆 / 止损</th><th className="align-left">状态</th>
                  <th>近期绩效</th><th className="align-left">操作</th>
                </tr>
              </thead>
              <tbody>
                {instances.map((instance) => (
                  <tr key={instance.id}>
                    <td className="align-left">
                      <div className="strategy-name">{instance.name}{instance.builtin ? <span className="small muted"> · 内置</span> : null}</div>
                      {instance.notRunningReason && instance.enabled && (
                        <div className="small muted strategy-reason">{instance.notRunningReason}</div>
                      )}
                      {(instance.buySignal || instance.sellSignal) && (
                        <div className="small muted">信号 {instance.buySignal ?? instance.sellSignal}</div>
                      )}
                    </td>
                    <td className="align-left">{TYPE_NAMES[instance.type]}</td>
                    <td className="align-left">{instance.symbol}</td>
                    <td className="align-left">{instance.interval}</td>
                    <td className="align-left">
                      {instance.direction === "both" ? "多空双向" : instance.direction === "short" ? "只做空" : "只做多"} · {(instance.positionFraction * 100).toFixed(0)}% · {instance.leverage}x · 止损 {(instance.stopLossPct * 100).toFixed(1)}% / 移动 {(instance.trailingStopPct * 100).toFixed(1)}%
                      {instance.type === "ou-mean-reversion" && (
                        <div className="small muted">窗口 {instance.ouLookbackBars} 根 · 入场 z{instance.ouEntryZ} / 出场 z{instance.ouExitZ} · 半衰期≤{instance.ouMaxHalfLifeBars} 根</div>
                      )}
                    </td>
                    <td className="align-left">{this.statusBadge(instance)}</td>
                    <td className={instance.profit >= 0 ? "up" : "down"}>
                      {FormatService.signed(instance.profit)}
                      <div className="small muted">{FormatService.percent(instance.profitPercent)} · {instance.orderCount} 笔</div>
                    </td>
                    <td className="align-left">
                      <div className="row strategy-actions">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={instance.enabled}
                          aria-label={`${instance.enabled ? "停用" : "启用"} ${instance.name}`}
                          className={`strategy-switch${instance.enabled ? " on" : ""}`}
                          disabled={this.state.busyId === instance.id}
                          onClick={() => void this.toggle(instance)}
                        >
                          <span className="strategy-switch-knob" />
                        </button>
                        <button className="btn strategy-btn" onClick={() => this.props.onBacktest(instance)}>历史回测</button>
                        <button className="btn strategy-btn" onClick={() => this.props.onEdit(instance)}>编辑</button>
                        {!instance.builtin && (
                          <button className="btn strategy-btn danger-text" disabled={this.state.busyId === instance.id} onClick={() => void this.remove(instance)}>删除</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="small muted" style={{ marginTop: 8 }}>
          绩效按策略类型汇总（订单按类型归因），同类型实例共享；执行引擎同一时刻只订阅一个标的+周期，
          与当前图表不一致的已启用实例不会下单，切到其标的/周期后自动运行。
        </div>
      </GlassCard>
    );
  }
}
