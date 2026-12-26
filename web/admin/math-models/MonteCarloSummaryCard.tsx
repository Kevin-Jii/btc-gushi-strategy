/**
 * math-models/MonteCarloSummaryCard —— 回测报告蒙特卡洛稳健性展示卡。
 * 职责：展示后端区块自助重采样的收益/回撤分布分位数与尾部概率，
 * 数据全部来自回测结果 summary.monteCarlo，不自行计算、不编造；
 * 旧后端未返回或样本不足时明示占位。只展示，不下单。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { StrategyBacktestResult } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";

interface MonteCarloSummaryCardProps {
  monteCarlo: StrategyBacktestResult["summary"]["monteCarlo"] | null | undefined;
  optimalStopping: StrategyBacktestResult["summary"]["optimalStopping"] | null | undefined;
}

/** 蒙特卡洛分布 + 最优停止触发情况，一卡展示（回测报告内）。 */
export class MonteCarloSummaryCard extends Component<MonteCarloSummaryCardProps> {
  /** 分位数行文本：p5 / p25 / p50 / p75 / p95，带符号百分数。 */
  private quantileText(q: { p5: number; p25: number; p50: number; p75: number; p95: number }): string {
    const fmt = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
    return `p5 ${fmt(q.p5)} · p25 ${fmt(q.p25)} · p50 ${fmt(q.p50)} · p75 ${fmt(q.p75)} · p95 ${fmt(q.p95)}`;
  }

  public render(): ReactElement {
    const mc = this.props.monteCarlo ?? null;
    const stopping = this.props.optimalStopping ?? null;
    return (
      <div className="backtest-summary">
        <div>
          <span>蒙特卡洛重采样收益分布</span>
          <strong>{mc ? `中位 ${mc.returnQuantiles.p50 >= 0 ? "+" : ""}${mc.returnQuantiles.p50.toFixed(1)}%` : "暂无"}</strong>
          <small>{mc ? this.quantileText(mc.returnQuantiles) : "旧后端未返回或样本不足，重启后端后重跑"}</small>
        </div>
        <div>
          <span>蒙特卡洛回撤分布</span>
          <strong className="down">{mc ? `尾部 p5 ${mc.drawdownQuantiles.p5.toFixed(1)}%` : "暂无"}</strong>
          <small>{mc ? this.quantileText(mc.drawdownQuantiles) : "暂无"}</small>
        </div>
        <div>
          <span>重采样尾部概率</span>
          <strong>{mc ? `亏损 ${mc.probLossPct.toFixed(1)}%` : "暂无"}</strong>
          <small>{mc ? `回撤>20% 概率 ${mc.probDrawdownOver20Pct.toFixed(1)}% · 回撤>30% 概率 ${mc.probDrawdownOver30Pct.toFixed(1)}%` : "暂无"}</small>
        </div>
        <div>
          <span>重采样口径</span>
          <strong>{mc ? `${mc.paths} 条路径 · 区块 ${mc.blockLength} 根` : "暂无"}</strong>
          <small>{mc ? `权益逐根收益区块自助（样本 ${mc.samples} 根，固定种子可复现）；中位最终权益 ${FormatService.amount(mc.medianFinalEquity)}` : "暂无"}</small>
        </div>
        <div>
          <span>最优停止出场（默认关）</span>
          <strong>{stopping?.enabled ? `已开启 · 触发 ${stopping.exits} 次` : "未开启"}</strong>
          <small>勾选后对比提前止盈对收益/回撤的影响；只提前止盈、不延迟硬止损，不进实盘</small>
        </div>
      </div>
    );
  }
}
