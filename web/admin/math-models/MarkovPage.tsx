/**
 * math-models/MarkovPage —— 马尔可夫概率矩阵可视化页面（左侧菜单「概率矩阵」）。
 * 职责：把后端马尔可夫模型读数（settingsRuntime.mathRisk.markov）可视化——
 * 转移概率矩阵热力图、稳态分布条形、当前状态高亮、n 步涨跌概率、
 * 有持仓/订单时的持仓卡（未来涨跌概率、期望收益、止损/止盈先触发概率）。
 * 数据默认来自状态推送（跟随图表周期）；页内可另选矩阵周期，经后端接口
 * 按所选周期拉历史 K 线重算，只改矩阵展示、不切换图表/实盘策略周期、不下单。
 * 切换失败保留旧矩阵并提示；样本不足明示，不编造。
 * 颜色口径：跌状态红、涨状态绿、横盘灰，热力深浅 = 概率大小；
 * 专业终端+毛玻璃、高密度、数字等宽右对齐，与数据模型 tab 同风格。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { DashboardStateDefaults } from "../services/DashboardStateDefaults.js";
import { MathFormat } from "./MathFormat.js";
import type { ApiClient } from "../services/ApiClient.js";

type MarkovView = DashboardState["settingsRuntime"]["mathRisk"]["markov"];

/** 矩阵可选周期：与后端 ChartInterval 白名单一致（1m 分钟、1M 月，大小写敏感）。 */
const MARKOV_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d", "1w", "1M"] as const;

/** 页面状态：所选矩阵周期（null=跟随图表）、手动拉取的矩阵、局部加载与错误。 */
interface MarkovPageState {
  selectedInterval: string | null;
  manualMarkov: MarkovView | null;
  loading: boolean;
  error: string | null;
}

/** 状态语义色变量：大跌/小跌红、横盘灰、小涨/大涨绿。 */
const STATE_COLORS = ["var(--down)", "var(--down)", "var(--text-3)", "var(--up)", "var(--up)"] as const;

/** 概率格式化：0~1 小数转百分比，非法显示 --。 */
function prob(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  return `${(value * 100).toFixed(digits)}%`;
}

/** 热力格背景：语义色按概率浓度混入面板底色（概率越大颜色越深）。 */
function heatBackground(stateIndex: number, probability: number): string {
  const pct = Math.round(Math.max(0, Math.min(1, probability)) * 72);
  return `color-mix(in srgb, ${STATE_COLORS[stateIndex]} ${pct}%, transparent)`;
}

export class MarkovPage extends Component<{ state: DashboardState; api: ApiClient }, MarkovPageState> {
  public state: MarkovPageState = { selectedInterval: null, manualMarkov: null, loading: false, error: null };

  /** 标的切换后旧手动矩阵作废：已选周期则按新标的重拉，跟随图表则等推送。 */
  public componentDidUpdate(prevProps: { state: DashboardState }): void {
    if (prevProps.state.symbol !== this.props.state.symbol && this.state.selectedInterval) {
      void this.loadInterval(this.state.selectedInterval);
    }
  }

  /** 切换矩阵周期：局部 loading，失败保留旧矩阵并显示后端原因；不切换图表周期。 */
  private async loadInterval(interval: string): Promise<void> {
    this.setState({ selectedInterval: interval, loading: true, error: null });
    try {
      const markov = await this.props.api.getMarkov(interval);
      // 拉取期间用户又切了周期/标的时丢弃过期结果，防旧矩阵盖新选择。
      if (this.state.selectedInterval === interval && markov.symbol === this.props.state.symbol) {
        this.setState({ manualMarkov: markov, loading: false });
      } else if (this.state.selectedInterval === interval) {
        this.setState({ loading: false });
      }
    } catch (error) {
      if (this.state.selectedInterval === interval) {
        this.setState({ loading: false, error: error instanceof Error ? error.message : "概率矩阵拉取失败" });
      }
    }
  }

  /** 回到跟随图表周期：清手动矩阵，恢复状态推送口径。 */
  private followChart = (): void => {
    this.setState({ selectedInterval: null, manualMarkov: null, loading: false, error: null });
  };

  public render(): ReactElement {
    const { state } = this.props;
    // 空值防御：旧后端/数据未到时 defaults 给样本不足占位，不整页崩溃。
    const math = DashboardStateDefaults.mathRisk(state.settingsRuntime?.mathRisk, state.interval);
    // 手动所选周期矩阵优先（标的须一致）；否则跟随图表周期推送矩阵。
    const manual = this.state.manualMarkov && this.state.manualMarkov.symbol === state.symbol
      ? this.state.manualMarkov : null;
    const markov = manual ?? math.markov;
    const matrixInterval = markov.interval || state.interval;
    const followingChart = this.state.selectedInterval === null;
    const labels = markov.stateLabels.length === 5 ? markov.stateLabels : ["大跌", "小跌", "横盘", "小涨", "大涨"];
    const analysis = markov.positionAnalysis;
    const summary = markov.positionSummary;
    const recentOrders = (Array.isArray(state.orders) ? state.orders : []).slice(0, 5);
    return (
      <div className="mm-panel mk-page">
        <div className="mk-toolbar">
          <span className="mk-toolbar-label">矩阵周期</span>
          <div className="segmented" role="group" aria-label="矩阵周期">
            {MARKOV_INTERVALS.map((interval) => (
              <button
                key={interval}
                type="button"
                className={(followingChart ? state.interval : this.state.selectedInterval) === interval ? "active" : ""}
                disabled={this.state.loading}
                onClick={() => void this.loadInterval(interval)}
              >
                {interval}
              </button>
            ))}
          </div>
          <button type="button" className="mk-follow" disabled={followingChart || this.state.loading} onClick={this.followChart}>
            跟随图表（{state.interval}）
          </button>
          {this.state.loading && <span className="mk-loading">正在按 {this.state.selectedInterval} 拉取重算…</span>}
        </div>
        {this.state.error && (
          <p className="mk-error">切换到 {this.state.selectedInterval} 失败：{this.state.error}（下方保留 {matrixInterval} 旧矩阵）</p>
        )}
        <p className="mm-note">
          {state.symbol} · 矩阵周期 {matrixInterval}{followingChart ? "（跟随图表）" : `（图表周期 ${state.interval} 不变）`} · 近 {markov.bars} 根已收盘 K 线 · {markov.returns} 个收益样本 ·
          当前状态 <b>{markov.currentStateLabel ?? "样本不足"}</b>
          {markov.currentReturnPct !== null ? `（最近一根 ${MathFormat.signedPct(markov.currentReturnPct)}）` : ""}
          · 矩阵周期只影响本页与 AI 引用口径，不改变实盘策略周期，只分析展示不自动下单。
        </p>
        <p className="mm-note">{markov.note}</p>

        {!markov.sufficient && (
          <section className="mm-card">
            <div className="empty">样本不足，暂无概率矩阵（需要更多已收盘 K 线）</div>
          </section>
        )}

        {markov.sufficient && (
          <>
            <div className="mk-grid">
              <section className="mm-card mk-matrix-card">
                <header className="mm-card-head">
                  <h3>转移概率矩阵 P（行=当前状态 → 列=下一根状态）</h3>
                  <span className="badge">每行和 = 100%</span>
                </header>
                <div className="table-wrap">
                  <table className="mk-matrix">
                    <thead>
                      <tr>
                        <th className="mk-corner">当前 \ 下一根</th>
                        {labels.map((label, index) => (
                          <th key={label} className="num" style={{ color: STATE_COLORS[index] }}>{label}</th>
                        ))}
                        <th className="num">样本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {markov.transitionMatrix.map((row, rowIndex) => (
                        <tr key={labels[rowIndex]} className={rowIndex === markov.currentState ? "mk-current-row" : ""}>
                          <th style={{ color: STATE_COLORS[rowIndex] }}>
                            {labels[rowIndex]}{rowIndex === markov.currentState ? " ← 当前" : ""}
                          </th>
                          {row.map((probability, colIndex) => (
                            <td
                              key={colIndex}
                              className="num mk-cell"
                              style={{ background: heatBackground(colIndex, probability) }}
                              title={`${labels[rowIndex]} → ${labels[colIndex]}：计数 ${markov.countMatrix[rowIndex]?.[colIndex] ?? 0} 次`}
                            >
                              {prob(probability)}
                            </td>
                          ))}
                          <td className="num">{markov.stateCounts[rowIndex] ?? 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mm-reason">
                  阈值（单根收益）：{markov.thresholdsPct.map((value) => MathFormat.signedPct(value)).join(" / ")}
                  {markov.sigmaPct !== null ? ` · σ=${MathFormat.pct(markov.sigmaPct, 2)}` : ""}
                  ；格子悬停看原始转移计数。
                </p>
              </section>

              <section className="mm-card">
                <header className="mm-card-head">
                  <h3>稳态分布 π（长期占比）</h3>
                  <span className="badge">πP = π</span>
                </header>
                <div className="mk-bars">
                  {markov.stationary.map((probability, index) => (
                    <div key={labels[index]} className="mk-bar-row">
                      <span className="mk-bar-label" style={{ color: STATE_COLORS[index] }}>{labels[index]}</span>
                      <span className="mk-bar-track">
                        <span
                          className="mk-bar-fill"
                          style={{ width: `${Math.max(0, Math.min(100, probability * 100))}%`, background: STATE_COLORS[index] }}
                        />
                      </span>
                      <span className="mk-bar-value">{prob(probability)}</span>
                      <span className="mk-bar-mean">均收 {MathFormat.signedPct(markov.stateMeanReturnPct[index])}</span>
                    </div>
                  ))}
                </div>
                <p className="mm-reason">稳态是长期平均占比，不代表下一根；下一根看当前状态行。</p>
                <header className="mm-card-head mk-subhead">
                  <h3>下一根概率（当前 {markov.currentStateLabel ?? "--"}）</h3>
                </header>
                <div className="mk-next">
                  {markov.nextProbabilities.map((probability, index) => (
                    <span key={labels[index]} className="mk-chip" style={{ background: heatBackground(index, probability) }}>
                      {labels[index]} {prob(probability)}
                    </span>
                  ))}
                </div>
              </section>
            </div>

            <section className="mm-card mm-wide">
              <header className="mm-card-head">
                <h3>n 步展望（从当前状态出发）</h3>
                <span className="badge">向量 × P^n</span>
              </header>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>步数</th><th className="num">涨概率</th><th className="num">跌概率</th>
                      <th className="num">横盘概率</th><th className="num">累计期望收益</th>
                      {labels.map((label, index) => (
                        <th key={label} className="num" style={{ color: STATE_COLORS[index] }}>{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {markov.horizons.map((horizon) => (
                      <tr key={horizon.steps}>
                        <td>未来 {horizon.steps} 根</td>
                        <td className="num up">{prob(horizon.upProbability)}</td>
                        <td className="num down">{prob(horizon.downProbability)}</td>
                        <td className="num">{prob(horizon.flatProbability)}</td>
                        <td className={`num ${horizon.expectedReturnPct >= 0 ? "up" : "down"}`}>
                          {MathFormat.signedPct(horizon.expectedReturnPct)}
                        </td>
                        {horizon.probabilities.map((probability, index) => (
                          <td key={index} className="num mk-cell" style={{ background: heatBackground(index, probability) }}>
                            {prob(probability)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}

        <section className="mm-card mm-wide">
          <header className="mm-card-head">
            <h3>仓位 / 订单概率分析</h3>
            <span className={`badge ${summary ? "strategy-running" : ""}`}>{summary ? `${summary.source} · ${summary.side === "long" ? "多头" : "空头"}` : "无持仓"}</span>
          </header>
          {!summary && (
            <p className="mm-reason">当前无持仓：上方为通用概率矩阵。开仓后这里会显示持仓方向未来涨跌概率、期望收益与止损/止盈先触发概率。</p>
          )}
          {summary && (
            <dl className="mm-rows">
              <div className="mm-row">
                <dt>持仓</dt>
                <dd>{summary.side === "long" ? "多头" : "空头"} {FormatService.quantity(summary.quantity)} @ {FormatService.price(summary.entryPrice)}，现价 {FormatService.price(summary.markPrice)}</dd>
              </div>
              {analysis && (
                <>
                  <div className="mm-row">
                    <dt>浮动收益</dt>
                    <dd className={analysis.unrealizedPct >= 0 ? "up" : "down"}>{MathFormat.signedPct(analysis.unrealizedPct)}</dd>
                  </div>
                  <div className="mm-row">
                    <dt>未来 10 根涨 / 跌概率</dt>
                    <dd><span className="up">{prob(analysis.upProbability10)}</span> / <span className="down">{prob(analysis.downProbability10)}</span></dd>
                  </div>
                  <div className="mm-row">
                    <dt>未来 10 根持仓期望收益</dt>
                    <dd className={analysis.expectedReturnPct10 >= 0 ? "up" : "down"}>{MathFormat.signedPct(analysis.expectedReturnPct10)}</dd>
                  </div>
                  <div className="mm-row">
                    <dt>止损价 / 假设止盈价</dt>
                    <dd>{analysis.stopPrice !== null ? FormatService.price(analysis.stopPrice) : "--"} / {analysis.takeProfitPrice !== null ? FormatService.price(analysis.takeProfitPrice) : "--"}</dd>
                  </div>
                  <div className="mm-row">
                    <dt>{analysis.horizonBars} 根内止损先触发</dt>
                    <dd className="down">{prob(analysis.stopFirstProbability)}</dd>
                  </div>
                  <div className="mm-row">
                    <dt>{analysis.horizonBars} 根内止盈先触发</dt>
                    <dd className="up">{prob(analysis.takeProfitFirstProbability)}</dd>
                  </div>
                  <div className="mm-row">
                    <dt>{analysis.horizonBars} 根内都未触发</dt>
                    <dd>{prob(analysis.neitherProbability)}</dd>
                  </div>
                </>
              )}
              {summary && !analysis && <div className="mm-reason">样本不足，暂无法做持仓路径模拟。</div>}
            </dl>
          )}
          {analysis && <p className="mm-reason">{analysis.note}</p>}
          {recentOrders.length > 0 && (
            <>
              <header className="mm-card-head mk-subhead"><h3>最近订单</h3></header>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>时间</th><th>策略</th><th>方向</th><th className="num">数量</th><th className="num">价格</th><th>原因</th></tr>
                  </thead>
                  <tbody>
                    {recentOrders.map((order) => (
                      <tr key={order.id}>
                        <td>{FormatService.time(order.timestamp)}</td>
                        <td>{order.strategyName}</td>
                        <td className={order.side === "BUY" ? "up" : "down"}>{order.side === "BUY" ? "买入" : "卖出"}</td>
                        <td className="num">{FormatService.quantity(order.quantity)}</td>
                        <td className="num">{FormatService.price(order.price)}</td>
                        <td>{order.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </div>
    );
  }
}
