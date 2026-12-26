/**
 * math-models/ResearchModelsCard —— 数学远期批研究模型状态卡。
 * 职责：在数据模型 tab 明示蒙特卡洛 / 最优停止 / 协整配对三项的
 * 定位与开关状态：蒙特卡洛与最优停止在回测报告里看分布与对比，
 * 协整配对为新策略类型默认停用、只做回测研究、未接实盘。
 * 本卡不请求数据、不编造读数、不下单。
 */
import { Component } from "react";
import type { ReactElement } from "react";

/** 研究模型状态卡（静态说明，真实读数在回测报告）。 */
export class ResearchModelsCard extends Component {
  public render(): ReactElement {
    return (
      <section className="mm-card">
        <header className="mm-card-head">
          <h3>研究模型（远期批）</h3>
          <span className="badge">默认停用 / 只回测</span>
        </header>
        <dl className="mm-rows">
          <div className="mm-row">
            <dt>蒙特卡洛路径重采样<small>权益收益区块自助，收益/回撤分位数</small></dt>
            <dd>回测报告展示</dd>
          </div>
          <div className="mm-row">
            <dt>最优停止可选出场<small>浮盈越界且漂移衰竭提前止盈，默认关</small></dt>
            <dd>回测弹窗勾选对比</dd>
          </div>
          <div className="mm-row">
            <dt>协整配对 · 双标的价差<small>新策略类型，Engle-Granger 判定 + z 穿越</small></dt>
            <dd>默认停用 · 未接实盘</dd>
          </div>
          <div className="mm-reason">
            协整配对需多标的并行引擎支撑（方案见 docs/多标的并行引擎方案.md），
            引擎落地并单独验收前保持停用；以上三项均不会据此下真实单。
          </div>
        </dl>
      </section>
    );
  }
}
