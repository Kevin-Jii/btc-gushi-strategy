/**
 * EvolutionPage —— 进化实验室（第一阶段 GA 参数进化）。
 * 职责：选实例与数据启动进化、轮询进度、展示代际曲线/代际表、
 * 挑战者参数与当前实例对比、样本外复核与 DSR、人工晋升/丢弃。
 * 纪律：进化只产出挑战者，晋升生成新实例且默认停用，绝不自动上线；
 * 过拟合警告与样本外/DSR 必须在晋升按钮旁可见，不藏起来。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import type {
  CrucibleWindowResult, EvolutionChallenger, GeneDefinition,
} from "../../../src/evolution/evolution-types.js";
import type { ApiClient, EvolutionSnapshot } from "../services/ApiClient.js";
import { EvolutionFitnessChart } from "../components/EvolutionFitnessChart.js";

interface EvolutionPageProps {
  state: DashboardState;
  api: ApiClient;
}

interface EvolutionPageState {
  instanceId: string;
  source: "okx" | "csv";
  interval: string;
  limit: string;
  populationSize: string;
  generations: string;
  fatalDrawdownPct: string;
  seed: string;
  csvName: string;
  csvContent: string;
  snapshot: EvolutionSnapshot | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
}

const WINDOW_LABELS: Record<CrucibleWindowResult["name"], string> = {
  short: "短窗口（训练后25%）",
  medium: "中窗口（训练后50%）",
  long: "长窗口（全训练段）",
  oos: "样本外（最近20%，未参与进化）",
};

export class EvolutionPage extends Component<EvolutionPageProps, EvolutionPageState> {
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  public constructor(props: EvolutionPageProps) {
    super(props);
    const first = props.state.strategyInstances[0];
    this.state = {
      instanceId: first?.id ?? "",
      source: "okx",
      interval: first?.interval ?? "1d",
      limit: "3000",
      populationSize: "32",
      generations: "10",
      fatalDrawdownPct: "60",
      seed: "42",
      csvName: "",
      csvContent: "",
      snapshot: null,
      busy: false,
      error: null,
      notice: null,
    };
  }

  public componentDidMount(): void {
    void this.refresh();
    // 进度轮询：进化在后端后台跑，页面每 1.5 秒拉一次状态与挑战者列表。
    this.pollTimer = setInterval(() => void this.refresh(true), 1500);
  }

  public componentWillUnmount(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  private refresh = async (silent = false): Promise<void> => {
    try {
      const snapshot = await this.props.api.getEvolution();
      if (silent) this.setState({ snapshot });
      else this.setState({ snapshot, error: null });
    } catch (error) {
      if (!silent) this.setState({ error: error instanceof Error ? error.message : "进化状态拉取失败" });
    }
  };

  private start = async (): Promise<void> => {
    const s = this.state;
    if (!s.instanceId) {
      this.setState({ error: "请先选择策略实例" });
      return;
    }
    if (s.source === "csv" && !s.csvContent) {
      this.setState({ error: "请先选择 CSV 历史数据文件" });
      return;
    }
    this.setState({ busy: true, error: null, notice: null });
    try {
      const snapshot = await this.props.api.startEvolution({
        instanceId: s.instanceId,
        source: s.source,
        interval: s.interval,
        limit: Number(s.limit),
        populationSize: Number(s.populationSize),
        generations: Number(s.generations),
        fatalDrawdownPct: Number(s.fatalDrawdownPct),
        seed: Number(s.seed),
        ...(s.source === "csv" ? { csv: s.csvContent } : {}),
      });
      this.setState({ snapshot, notice: "进化已在后台启动，只评估不下单；完成后产出挑战者，需人工晋升。" });
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "启动进化失败" });
    } finally {
      this.setState({ busy: false });
    }
  };

  private onCsvFile = async (file: File | null): Promise<void> => {
    if (!file) return;
    const text = await file.text();
    this.setState({ csvName: file.name, csvContent: text });
  };

  private promote = async (challenger: EvolutionChallenger): Promise<void> => {
    const ok = window.confirm(
      `确认晋升该挑战者？将生成一条新实例「${challenger.sourceInstanceName}·进化」（默认停用），原实例保留。\n` +
      `请先看完样本外复核、DSR 与过拟合警告再确认。`,
    );
    if (!ok) return;
    this.setState({ busy: true, error: null, notice: null });
    try {
      const snapshot = await this.props.api.promoteChallenger(challenger.id);
      this.setState({ snapshot, notice: "已晋升为新实例（默认停用），到策略信号页手动启用前请先回测复核。" });
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "晋升失败" });
    } finally {
      this.setState({ busy: false });
    }
  };

  private discard = async (challenger: EvolutionChallenger): Promise<void> => {
    if (!window.confirm("确认丢弃该挑战者参数包？记录会保留可追溯。")) return;
    this.setState({ busy: true, error: null, notice: null });
    try {
      const snapshot = await this.props.api.discardChallenger(challenger.id);
      this.setState({ snapshot, notice: "挑战者已丢弃。" });
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "丢弃失败" });
    } finally {
      this.setState({ busy: false });
    }
  };

  /** 参数展示格式：比例转百分比，其余保留 4 位有效数字。 */
  private static formatParam(def: GeneDefinition, value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return "-";
    if (def.format === "pct") return `${(value * 100).toFixed(2)}%`;
    return def.integer ? String(Math.round(value)) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  }

  private static signed(value: number, digits = 1): string {
    return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
  }

  private renderWindowRow(label: string, challenger: CrucibleWindowResult | null, baseline: CrucibleWindowResult | null): ReactElement {
    const cell = (item: CrucibleWindowResult | null): string => {
      if (!item) return "无数据";
      if (item.skipped) return "级联短路跳过";
      return `收益 ${EvolutionPage.signed(item.returnPct)}% · Alpha ${EvolutionPage.signed(item.alphaPct)} · 回撤 ${item.maxDrawdownPct.toFixed(1)}% · ${item.totalTrades} 笔`;
    };
    return (
      <tr key={label}>
        <td>{label}</td>
        <td style={{ fontFamily: "ui-monospace, monospace" }}>{cell(challenger)}</td>
        <td style={{ fontFamily: "ui-monospace, monospace" }}>{cell(baseline)}</td>
        <td style={{ fontFamily: "ui-monospace, monospace" }}>
          {challenger && !challenger.skipped ? `买入持有 ${EvolutionPage.signed(challenger.buyHoldReturnPct)}%` : "-"}
        </td>
      </tr>
    );
  }

  private renderChallenger(challenger: EvolutionChallenger): ReactElement {
    const statusLabel = challenger.status === "pending" ? "待人工决定"
      : challenger.status === "promoted" ? "已晋升为新实例（默认停用）" : "已丢弃";
    return (
      <div key={challenger.id} className="glass card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>挑战者 · {challenger.sourceInstanceName}</h2>
          <span className="badge">{statusLabel}</span>
        </div>
        <div className="small muted" style={{ marginTop: 6 }}>
          {challenger.symbol} · {challenger.interval} · {challenger.candleCount} 根 K 线
          （{new Date(challenger.dataStartTime).toLocaleDateString("zh-CN")} 至 {new Date(challenger.dataEndTime).toLocaleDateString("zh-CN")}）
          · 种群 {challenger.populationSize} × {challenger.generations} 代（实跑 {challenger.generationsRun} 代，种子 {challenger.seed}）
          · {new Date(challenger.createdAt).toLocaleString("zh-CN", { hour12: false })}
        </div>
        <div className="row" style={{ marginTop: 8, gap: 16 }}>
          <span>适应度 <b style={{ fontFamily: "ui-monospace, monospace" }}>{challenger.fitness.toFixed(1)}</b>
            <span className="muted">（基线 {challenger.baselineFitness.toFixed(1)}）</span></span>
          <span>DSR <b style={{ fontFamily: "ui-monospace, monospace" }}>
            {challenger.deflatedSharpePct === null ? "-" : `${challenger.deflatedSharpePct.toFixed(0)}% ${challenger.deflatedSharpeVerdict ?? ""}`}
          </b><span className="muted">（尝试 {challenger.trialCount} 次=种群×代数）</span></span>
        </div>

        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table className="table-compact">
            <thead><tr><th>参数</th><th>挑战者</th><th>当前实例（进化时）</th></tr></thead>
            <tbody>
              {challenger.geneDefinitions.map((def) => (
                <tr key={def.field}>
                  <td>{def.label}</td>
                  <td style={{ fontFamily: "ui-monospace, monospace" }}>{EvolutionPage.formatParam(def, challenger.params[def.field])}</td>
                  <td style={{ fontFamily: "ui-monospace, monospace" }}>{EvolutionPage.formatParam(def, challenger.baselineParams[def.field])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead><tr><th>窗口</th><th>挑战者</th><th>基线</th><th>基准</th></tr></thead>
            <tbody>
              {challenger.windows.map((window) => this.renderWindowRow(
                WINDOW_LABELS[window.name], window,
                challenger.baselineWindows.find((item) => item.name === window.name) ?? null,
              ))}
              {this.renderWindowRow(WINDOW_LABELS.oos, challenger.oos, challenger.baselineOos)}
            </tbody>
          </table>
        </div>

        <div style={{ marginTop: 10 }}>
          {challenger.warnings.map((warning) => (
            <div key={warning} className="small" style={{ color: "var(--down, #c0392b)", marginTop: 2 }}>⚠ {warning}</div>
          ))}
        </div>

        {challenger.status === "pending" && (
          <div className="row" style={{ marginTop: 12, justifyContent: "flex-end" }}>
            <button className="btn" disabled={this.state.busy} onClick={() => void this.discard(challenger)}>丢弃</button>
            <button className="btn primary" disabled={this.state.busy} onClick={() => void this.promote(challenger)}>
              人工晋升为新实例（默认停用）
            </button>
          </div>
        )}
      </div>
    );
  }

  public render(): ReactElement {
    const s = this.state;
    const instances = this.props.state.strategyInstances;
    const status = s.snapshot?.status;
    const challengers = s.snapshot?.challengers ?? [];
    const running = status?.running === true;
    return (
      <div className="grid">
        <div className="glass card">
          <h2>进化实验室 · GA 参数进化</h2>
          <div className="small muted" style={{ marginTop: 6 }}>
            多窗口坩埚适应度（长/中/短加权、Alpha 对买入持有、回撤惩罚、fatal 硬否决），
            最近 20% 数据留作样本外不参与进化。只产出挑战者参数包，人工晋升才生成新实例且默认停用，绝不自动上线、不下真单。
            EMA+分型止盈15%/止损10%锁定不进化，杠杆不进化。
          </div>
          <div className="row" style={{ marginTop: 12, alignItems: "flex-end" }}>
            <div className="field">
              <label>策略实例</label>
              <select className="input" value={s.instanceId} onChange={(e) => {
                const instance = instances.find((item) => item.id === e.target.value);
                this.setState({ instanceId: e.target.value, interval: instance?.interval ?? s.interval });
              }}>
                {instances.map((instance) => (
                  <option key={instance.id} value={instance.id}>{instance.name} · {instance.symbol} · {instance.interval}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>数据来源</label>
              <select className="input" value={s.source} onChange={(e) => this.setState({ source: e.target.value as "okx" | "csv" })}>
                <option value="okx">OKX 历史 K 线</option>
                <option value="csv">CSV 导入</option>
              </select>
            </div>
            <div className="field">
              <label>进化周期</label>
              <select className="input" value={s.interval} onChange={(e) => this.setState({ interval: e.target.value })}>
                {["5m", "15m", "1h", "4h", "1d", "1w"].map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </div>
            {s.source === "okx" ? (
              <div className="field">
                <label>拉取根数（390~5000）</label>
                <input className="input" inputMode="numeric" value={s.limit} onChange={(e) => this.setState({ limit: e.target.value })} />
              </div>
            ) : (
              <div className="field">
                <label>CSV 文件{s.csvName ? `（${s.csvName}）` : ""}</label>
                <input className="input" type="file" accept=".csv,text/csv" onChange={(e) => void this.onCsvFile(e.target.files?.[0] ?? null)} />
              </div>
            )}
            <div className="field">
              <label>种群（默认32）</label>
              <input className="input" inputMode="numeric" value={s.populationSize} onChange={(e) => this.setState({ populationSize: e.target.value })} />
            </div>
            <div className="field">
              <label>代数（默认10）</label>
              <input className="input" inputMode="numeric" value={s.generations} onChange={(e) => this.setState({ generations: e.target.value })} />
            </div>
            <div className="field">
              <label>fatal 回撤%（默认60）</label>
              <input className="input" inputMode="decimal" value={s.fatalDrawdownPct} onChange={(e) => this.setState({ fatalDrawdownPct: e.target.value })} />
            </div>
            <div className="field">
              <label>随机种子</label>
              <input className="input" inputMode="numeric" value={s.seed} onChange={(e) => this.setState({ seed: e.target.value })} />
            </div>
            <button className="btn primary" disabled={s.busy || running} onClick={() => void this.start()}>
              {running ? "进化运行中…" : "启动进化"}
            </button>
          </div>
          {s.error && <div className="small" style={{ color: "var(--down, #c0392b)", marginTop: 8 }}>{s.error}</div>}
          {s.notice && <div className="small muted" style={{ marginTop: 8 }}>{s.notice}</div>}
          {status?.error && <div className="small" style={{ color: "var(--down, #c0392b)", marginTop: 8 }}>上次进化失败：{status.error}</div>}
        </div>

        <div className="glass card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2>进化进度</h2>
            <span className="badge">{running ? `运行中 · 第 ${(status?.generation ?? 0) + 1}/${status?.generations ?? 0} 代` : "空闲"}</span>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            {status?.instanceName ? `${status.instanceName} · ` : ""}
            已评估个体 {status?.evaluatedIndividuals ?? 0}
            {status?.bestFitness !== null && status?.bestFitness !== undefined
              ? ` · 当前最优适应度 ${status.bestFitness.toFixed(1)}` : ""}
            {status?.baselineFitness !== null && status?.baselineFitness !== undefined
              ? ` · 基线适应度 ${status.baselineFitness.toFixed(1)}` : ""}
          </div>
          <div style={{ marginTop: 10 }}>
            <EvolutionFitnessChart stats={status?.generationStats ?? []} />
          </div>
          {(status?.generationStats.length ?? 0) > 0 && (
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table className="table-compact">
                <thead><tr><th>代</th><th>最优适应度</th><th>平均适应度</th><th>新评估</th><th>缓存命中</th><th>fatal</th></tr></thead>
                <tbody>
                  {status!.generationStats.map((item) => (
                    <tr key={item.generation} style={{ fontFamily: "ui-monospace, monospace" }}>
                      <td>{item.generation + 1}</td>
                      <td>{item.bestFitness.toFixed(1)}</td>
                      <td>{item.meanFitness.toFixed(1)}</td>
                      <td>{item.evaluated}</td>
                      <td>{item.cacheHits}</td>
                      <td>{item.fatalCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {challengers.length === 0 ? (
          <div className="glass card"><div className="small muted">暂无挑战者参数包。启动一轮进化后，最优参数会出现在这里，人工晋升才生成新实例。</div></div>
        ) : challengers.map((challenger) => this.renderChallenger(challenger))}
      </div>
    );
  }
}
