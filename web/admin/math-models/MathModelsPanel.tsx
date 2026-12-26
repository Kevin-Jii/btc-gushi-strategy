/**
 * math-models/MathModelsPanel —— 首页底部「数据模型」tab 内容。
 * 职责：把全部数学模型的实时数据同屏展示——GARCH 波动率/Kelly 上限/
 * VaR-CVaR/EVT 尾部/卡尔曼滤波/OU 均值回归/Sigmoid 动态天平（信号/
 * 目标权重/当前权重/βγ，参数在设置页调）/策略绩效评价与各开关状态。
 * 数据全部来自状态推送（settingsRuntime.mathRisk + settings + executions），
 * 随推送自动刷新；无数据明示「样本不足」，不编造、不自行请求、不下单。
 * 口径：卡尔曼/OU 为展示读数（近 300 根重放/按实例参数评估）；
 * 卡尔曼平滑是策略无关的预处理层，是否启用以各策略实例的开关为准
 * （实例表单勾选），本卡徽标汇总正在运行且已开启平滑的实例；
 * 夏普/Calmar/DSR 在历史回测报告里。
 */
import { Component } from "react";
import type { ReactElement, ReactNode } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { MathFormat } from "./MathFormat.js";
import { MATH_STRATEGY_NAMES } from "./types.js";
import { DashboardStateDefaults } from "../services/DashboardStateDefaults.js";
import { ResearchModelsCard } from "./ResearchModelsCard.js";
import { AiMathAnalysisCard } from "./AiMathAnalysisCard.js";
import type { ApiClient } from "../services/ApiClient.js";

interface MathModelsPanelProps {
  state: DashboardState;
  api: ApiClient;
}

/** 单个模型卡：标题行（模型名 + 开关徽标）+ 指标行列表。 */
class ModelCard extends Component<{ title: string; badge: string; badgeOn: boolean; children: ReactNode }> {
  public render(): ReactElement {
    const { title, badge, badgeOn, children } = this.props;
    return (
      <section className="mm-card">
        <header className="mm-card-head">
          <h3>{title}</h3>
          <span className={`badge ${badgeOn ? "strategy-running" : ""}`}>{badge}</span>
        </header>
        <dl className="mm-rows">{children}</dl>
      </section>
    );
  }
}

/** 指标行：左标签右等宽数值，可带说明小字。 */
class ModelRow extends Component<{ label: string; value: string; hint?: string; tone?: "up" | "down" | "warn" }> {
  public render(): ReactElement {
    const { label, value, hint, tone } = this.props;
    return (
      <div className="mm-row">
        <dt>{label}{hint ? <small>{hint}</small> : null}</dt>
        <dd className={tone ?? ""}>{value}</dd>
      </div>
    );
  }
}

export class MathModelsPanel extends Component<MathModelsPanelProps> {
  public render(): ReactElement {
    const { state } = this.props;
    // 空值防御：数据未到/旧后端缺字段时显示样本不足占位，不整页崩溃。
    const settings = DashboardStateDefaults.settings(state.settings);
    const math = DashboardStateDefaults.mathRisk(state.settingsRuntime?.mathRisk, state.interval);
    const evt = math.evt;
    const kalman = math.kalman;
    const ou = math.ou;
    const sigmoid = math.sigmoid;
    // 卡尔曼平滑为实例级开关：徽标汇总运行中且已开启的实例（策略无关）。
    const kalmanOnInstances = (Array.isArray(state.strategyInstances) ? state.strategyInstances : []).filter((item) => item.running && item.kalmanSmoothing);
    return (
      <div className="mm-panel">
        <p className="mm-note">
          {state.symbol} · {math.interval} · 随状态推送刷新；风控开关在设置页调整，卡尔曼平滑在策略实例表单勾选。
          卡尔曼/OU 为展示读数（近 {kalman.bars} 根已收盘 K 线），不改变实盘信号。
        </p>
        <AiMathAnalysisCard state={state} api={this.props.api} />
        <div className="mm-grid">
          <ModelCard title="GARCH 波动率仓位" badge={MathFormat.onOff(settings.garchEnabled)} badgeOn={settings.garchEnabled}>
            <ModelRow label="预测年化波动" value={MathFormat.pct(math.garchForecastVolPct, 0)} />
            <ModelRow label="目标年化波动" value={MathFormat.pct(settings.garchTargetVolPct, 0)} />
            <ModelRow label="降仓缩放因子" value={(Number.isFinite(math.garchScale) ? math.garchScale : 1).toFixed(2)} hint="只降不升，下限 0.10"
              tone={math.garchScale < 1 ? "warn" : undefined} />
            <ModelRow label="回看根数" value={`${settings.garchLookbackBars} 根`} />
          </ModelCard>

          <ModelCard title="Sigmoid 动态天平仓位" badge={MathFormat.onOff(settings.sigmoidEnabled)} badgeOn={settings.sigmoidEnabled}>
            <ModelRow label="多头分数" value={MathFormat.num(sigmoid.bullishScore)} hint="趋势偏离/动量/均线结构合成 ∈(-1,1)"
              tone={sigmoid.bullishScore === null ? undefined : sigmoid.bullishScore >= 0 ? "up" : "down"} />
            <ModelRow label="三特征" value={sigmoid.trendBias === null ? "样本不足" : `${sigmoid.trendBias.toFixed(2)} / ${(sigmoid.momentum ?? 0).toFixed(2)} / ${(sigmoid.structure ?? 0).toFixed(2)}`} hint="趋势偏离 / 动量 / 均线结构" />
            <ModelRow label="目标权重" value={MathFormat.pct(sigmoid.targetWeightPct)} hint="封顶实例仓位，入场定仓基数" />
            <ModelRow label="当前权重" value={MathFormat.pct(sigmoid.currentWeightPct)} hint="保证金/权益市价估算，无仓为 0" />
            <ModelRow label="参数 β / γ / 粉尘阈值" value={`${settings.sigmoidBeta} / ${settings.sigmoidGamma} / ${settings.sigmoidMinRebalancePct} 个百分点`} hint="设置页可调，默认关" />
            <div className="mm-reason">{sigmoid.note}</div>
          </ModelCard>

          <ModelCard title="VaR / CVaR 事前限额" badge={MathFormat.onOff(settings.varEnabled)} badgeOn={settings.varEnabled}>
            <ModelRow label="单根 99% VaR" value={MathFormat.pct(math.var99Pct)} />
            <ModelRow label="单根 99% CVaR" value={MathFormat.pct(math.cvar99Pct)} hint="尾部平均损失" />
            <ModelRow label="单笔限额" value={MathFormat.pct(settings.varLimitPct)} hint="占权益，超限拦截开仓" />
            <ModelRow label="回看根数" value={`${settings.varLookbackBars} 根`} />
          </ModelCard>

          <ModelCard title="EVT 尾部风险" badge="只展示" badgeOn={false}>
            <ModelRow label="99.9% VaR 外推" value={evt ? MathFormat.pct(evt.var999Pct) : "样本不足"} tone="warn" />
            <ModelRow label="99.9% CVaR 外推" value={evt ? MathFormat.pct(evt.cvar999Pct) : "样本不足"} />
            <ModelRow label="99% VaR 外推" value={evt ? MathFormat.pct(evt.var99Pct) : "样本不足"} />
            <ModelRow label="形状参数 ξ" value={evt ? evt.shapeXi.toFixed(2) : "样本不足"} hint=">0 肥尾" />
            <ModelRow label="阈值 / 超阈值样本" value={evt ? `${evt.thresholdPct.toFixed(1)}% / ${evt.exceedances} 根` : "样本不足"} />
            <ModelRow label="历史最大单根损失" value={evt ? MathFormat.pct(evt.maxObservedLossPct) : "样本不足"} />
            <ModelRow label="样本根数" value={evt ? `${evt.samples} 根` : "样本不足"} />
          </ModelCard>

          <ModelCard title="卡尔曼信号平滑（预处理层）" badge={kalmanOnInstances.length > 0 ? `${kalmanOnInstances.length} 个实例开启` : "未开启"} badgeOn={kalmanOnInstances.length > 0}>
            <ModelRow label="开启实例" value={kalmanOnInstances.length > 0 ? kalmanOnInstances.map((item) => item.name).join("、") : "无（实例表单勾选，默认关）"} hint="策略无关，只平滑信号输入" />
            <ModelRow label="平滑趋势价" value={FormatService.price(kalman.filteredClose)} />
            <ModelRow label="最新已收盘价" value={FormatService.price(kalman.latestClose)} />
            <ModelRow label="现价偏离平滑价" value={MathFormat.signedPct(kalman.deviationPct)}
              tone={kalman.deviationPct === null ? undefined : kalman.deviationPct >= 0 ? "up" : "down"} />
            <ModelRow label="趋势斜率" value={kalman.slopePctPerBar === null ? "样本不足" : `${MathFormat.signedPct(kalman.slopePctPerBar, 3)}/根`}
              tone={kalman.slopePctPerBar === null ? undefined : kalman.slopePctPerBar >= 0 ? "up" : "down"} />
            <ModelRow label="重放根数" value={`${kalman.bars} 根`} hint="展示口径，不改信号状态" />
          </ModelCard>

          <ModelCard title="OU 均值回归" badge={ou.buy ? "入场信号" : ou.sell ? "离场信号" : "无信号"} badgeOn={Boolean(ou.buy)}>
            <ModelRow label="z 分数" value={MathFormat.num(ou.zScore)} hint={`上一根 ${MathFormat.num(ou.prevZScore)}`}
              tone={ou.zScore === null ? undefined : ou.zScore <= -ou.entryZ ? "warn" : undefined} />
            <ModelRow label="半衰期" value={ou.halfLifeBars === null ? "无（非均值回归）" : `${ou.halfLifeBars.toFixed(1)} 根`}
              hint={`上限 ${ou.maxHalfLifeBars} 根`} />
            <ModelRow label="均值回归判定" value={ou.meanReverting === null ? "样本不足" : ou.meanReverting ? "通过" : "未通过"}
              tone={ou.meanReverting ? "up" : "warn"} />
            <ModelRow label="参数" value={`窗口 ${ou.lookbackBars} · 入场 −${ou.entryZ}σ · 离场 −${ou.exitZ}σ`} />
            <ModelRow label="评估实例" value={ou.instanceName} />
            <div className="mm-reason">{ou.reason}</div>
          </ModelCard>

          <ResearchModelsCard />

          <ModelCard title="Kelly 半 Kelly 上限" badge={MathFormat.onOff(settings.kellyEnabled)} badgeOn={settings.kellyEnabled}>
            {math.kelly.map((item) => (
              <div key={item.strategyId} className="mm-kelly">
                <ModelRow label={MATH_STRATEGY_NAMES[item.strategyId] ?? item.strategyId}
                  value={item.halfKellyCapPct === null ? "不约束" : MathFormat.pct(item.halfKellyCapPct)}
                  hint={`样本 ${item.samples} 笔 · 胜率 ${(Number.isFinite(item.winRatePct) ? item.winRatePct : 0).toFixed(1)}% · 赔率 ${item.payoffRatio === null ? "--" : (Number.isFinite(item.payoffRatio) ? item.payoffRatio : 0).toFixed(2)}`}
                  tone={item.halfKellyCapPct === 0 ? "down" : undefined} />
                <div className="mm-reason">{item.note}</div>
              </div>
            ))}
          </ModelCard>
        </div>

        <section className="mm-card mm-wide">
          <header className="mm-card-head">
            <h3>策略绩效评价（实盘已完成交易）</h3>
            <span className="badge">夏普 / Calmar / DSR 见历史回测报告</span>
          </header>
          <div className="table-wrap">
            <table>
              <colgroup><col style={{ width: "28%" }} /><col style={{ width: "12%" }} /><col style={{ width: "12%" }} /><col style={{ width: "12%" }} /><col style={{ width: "18%" }} /><col style={{ width: "18%" }} /></colgroup>
              <thead>
                <tr>
                  <th>策略</th><th className="num">已完成</th><th className="num">胜率</th>
                  <th className="num">盈亏比</th><th className="num">已实现盈亏</th><th className="num">未实现盈亏</th>
                </tr>
              </thead>
              <tbody>
                {(Array.isArray(state.executions) ? state.executions : []).map((item) => (
                  <tr key={item.strategyId}>
                    <td>{item.strategyName}</td>
                    <td className="num">{item.completedTrades}</td>
                    <td className="num">{item.completedTrades > 0 ? `${(Number.isFinite(item.winRatePct) ? item.winRatePct : 0).toFixed(1)}%` : "--"}</td>
                    <td className="num">{item.completedTrades > 0 ? (Number.isFinite(item.profitFactor) ? item.profitFactor : 0).toFixed(2) : "--"}</td>
                    <td className={`num ${item.realizedProfit >= 0 ? "up" : "down"}`}>{FormatService.signed(item.realizedProfit)}</td>
                    <td className={`num ${item.unrealizedProfit >= 0 ? "up" : "down"}`}>{FormatService.signed(item.unrealizedProfit)}</td>
                  </tr>
                ))}
                {(!Array.isArray(state.executions) || state.executions.length === 0) && (
                  <tr><td colSpan={6}>暂无绩效数据</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    );
  }
}
