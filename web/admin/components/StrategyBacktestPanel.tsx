/**
 * StrategyBacktestPanel —— 策略历史回测弹窗。
 * 职责：选数据来源（OKX 历史 K 线拉取 / CSV 文件导入）、填回测参数，
 * 调后端严格按策略逐根回测，展示汇总、权益曲线、交易与信号明细，
 * 以及最后一根已收盘 K 线「现在有没有可下单信号」的明确结论。
 * 口径：回测只模拟、绝不下真实单；信号收盘确认、下一根开盘成交，
 * 与后端 methodology 明示一致。仓位/杠杆/止损取实例参数，不在本弹窗改。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { GlobalTradingSettings, StrategyInstanceView } from "../../../src/dashboard/dashboard-types.js";
import type { ApiClient, StrategyBacktestResult } from "../services/ApiClient.js";
import { FormatService } from "../services/FormatService.js";
import { DashboardStateDefaults } from "../services/DashboardStateDefaults.js";
import { MonteCarloSummaryCard } from "../math-models/MonteCarloSummaryCard.js";
import { ChartTradeMarkers } from "../services/ChartTradeMarkers.js";

interface StrategyBacktestPanelProps {
  api: ApiClient;
  instance: StrategyInstanceView;
  /** 设置页当前设置：数学风控勾选默认值与参数（目标波动/限额/回看）以此为准。 */
  settings: GlobalTradingSettings;
  onClose: () => void;
}

interface StrategyBacktestPanelState {
  source: "okx" | "csv";
  /** 回测周期：默认实例实盘周期，可改选 4h/1d/1w 等，不改变实盘配置。 */
  interval: string;
  /** OKX 拉取根数（字符串保存输入，提交时转数字）。 */
  limit: string;
  startDate: string;
  endDate: string;
  csvName: string;
  csvText: string;
  initialCapital: string;
  /** 手续费/滑点以 % 输入，提交时除以 100。 */
  feePercent: string;
  slippagePercent: string;
  /** 调参尝试次数（DSR 输入）：为挑参数试过几次就填几，默认 1。 */
  trialCount: string;
  /** 数学风控回测开关：初始跟随设置页，勾选只影响本次回测、不改实盘设置。 */
  mathGarch: boolean;
  mathKelly: boolean;
  mathVar: boolean;
  /** 卡尔曼信号平滑勾选（策略无关预处理）：初始跟随该实例开关，只影响本次回测。 */
  kalmanFilter: boolean;
  /** 最优停止可选出场勾选：默认关，只影响本次回测对比，不进实盘。 */
  optimalStopping: boolean;
  /** Sigmoid 天平勾选：初始跟随设置页开关，只影响本次回测。 */
  sigmoidBalance: boolean;
  running: boolean;
  error: string | null;
  result: StrategyBacktestResult | null;
}

const TYPE_NAMES: Record<StrategyInstanceView["type"], string> = {
  "gushi-ma": "葛氏",
  "macd-kdj-momentum": "MACD+KDJ",
  "ou-mean-reversion": "OU 均值回归",
  "ema-fractal": "EMA+威廉分型",
};

/**
 * 各周期单根时长（毫秒），只用于估算所选时间范围大约能拉到多少根，
 * 提交前拦住「1w 周期只选 1 天」这类必然不足 130 根的范围。
 * 1M 按 30 天近似估算即可；大小写敏感：1m 分钟、1M 月。
 */
const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "5m": 300_000, "15m": 900_000,
  "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000, "1w": 604_800_000, "1M": 2_592_000_000,
};

/**
 * 回测周期选项：4 小时/一天/一周为主，1h/1M 可选；实例实盘周期不在此列时
 * （MACD+KDJ 的 5m/15m）渲染时补到最前，保证默认值永远可选。
 * 与后端 ChartInterval.BACKTEST_SUPPORTED 同口径，非法值后端明确报错。
 */
const BACKTEST_INTERVAL_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "5m", label: "5 分钟（5m）" },
  { value: "15m", label: "15 分钟（15m）" },
  { value: "1h", label: "1 小时（1h）" },
  { value: "4h", label: "4 小时（4h）" },
  { value: "1d", label: "一天（1d）" },
  { value: "1w", label: "一周（1w）" },
  { value: "1M", label: "一月（1M）" },
];

/** 回测至少需要的已收盘 K 线根数（与后端校验一致，MA120 预热）。 */
const MIN_CANDLES = 130;

export class StrategyBacktestPanel extends Component<StrategyBacktestPanelProps, StrategyBacktestPanelState> {
  public constructor(props: StrategyBacktestPanelProps) {
    super(props);
    // 回测周期默认跟实例实盘周期；数学风控勾选默认跟随设置页开关。
    this.state = {
      ...this.state,
      interval: props.instance.interval,
      mathGarch: props.settings?.garchEnabled === true,
      mathKelly: props.settings?.kellyEnabled === true,
      mathVar: props.settings?.varEnabled === true,
      kalmanFilter: props.instance.kalmanSmoothing === true,
      sigmoidBalance: props.settings?.sigmoidEnabled === true,
    };
  }

  public state: StrategyBacktestPanelState = {
    source: "okx",
    interval: "1d",
    limit: "1000",
    startDate: "",
    endDate: "",
    csvName: "",
    csvText: "",
    initialCapital: "10000",
    feePercent: "0.05",
    slippagePercent: "0.05",
    trialCount: "1",
    mathGarch: false,
    mathKelly: false,
    mathVar: false,
    kalmanFilter: false,
    optimalStopping: false,
    sigmoidBalance: false,
    running: false,
    error: null,
    result: null,
  };

  /**
   * 分片读取 CSV 文件文本（1h 全历史约 6.4MB/78569 行）：每片 1MB 解码后
   * 让出主线程，避免整文件同步解码卡住弹窗；列映射与逐行校验在后端
   * （上限 200000 行分片解析），错误原样回显。文件上限 12MB 与后端
   * 16MB 请求体上限留余量，超限前端先拦并明示。
   */
  private pickCsv = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      this.setState({ error: "CSV 文件超过 12MB 上限，请缩小时间范围后重试（1h 全历史约 6.4MB 可整段导入）" });
      return;
    }
    try {
      const decoder = new TextDecoder("utf-8");
      const parts: string[] = [];
      const chunkBytes = 1024 * 1024;
      for (let offset = 0; offset < file.size; offset += chunkBytes) {
        const buffer = await file.slice(offset, offset + chunkBytes).arrayBuffer();
        parts.push(decoder.decode(buffer, { stream: offset + chunkBytes < file.size }));
        // 每片让出主线程一帧，长文件读取不冻结弹窗。
        await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      }
      this.setState({ csvName: file.name, csvText: parts.join(""), error: null });
    } catch {
      this.setState({ error: "读取 CSV 文件失败，请重新选择" });
    }
  };

  /**
   * 估算所选时间范围大约能拉到的根数；起止都留空返回 null（按根数往前拉）。
   * 只填结束时间也返回 null：后端从结束时间往前翻页拉满根数，不受范围限制。
   * 只填起始时间则按「起始到现在」估算。
   */
  private estimatedRangeCandles(): number | null {
    const s = this.state;
    if (!s.startDate) return null;
    const start = new Date(s.startDate).getTime();
    const end = s.endDate ? new Date(s.endDate).getTime() : Date.now();
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    const duration = INTERVAL_MS[s.interval] ?? 86_400_000;
    return Math.floor((end - start) / duration) + 1;
  }

  /** 运行回测：参数合法性以后端为准，失败显示后端中文原因。 */
  private run = async (): Promise<void> => {
    const s = this.state;
    if (s.source === "csv" && !s.csvText) {
      this.setState({ error: "请先选择 CSV 历史数据文件" });
      return;
    }
    if (s.source === "okx") {
      // 起止默认留空=按根数往前拉；一旦填了范围，先估算根数，
      // 不足 130 根直接拦下并给具体建议，不再白拉一趟只拿到 0 根。
      const estimated = this.estimatedRangeCandles();
      if (estimated !== null && estimated < MIN_CANDLES) {
        const duration = INTERVAL_MS[s.interval] ?? 86_400_000;
        const end = s.endDate ? new Date(s.endDate).getTime() : Date.now();
        const suggestedStart = new Date(end - MIN_CANDLES * duration).toLocaleDateString("zh-CN");
        this.setState({
          error: `所选时间范围按 ${s.interval} 周期大约只有 ${Math.max(estimated, 0)} 根 K 线，至少需要 ${MIN_CANDLES} 根。` +
            `请清空起止时间（按拉取根数往前拉），或把起始时间提前到 ${suggestedStart} 之前。`,
        });
        return;
      }
    }
    this.setState({ running: true, error: null });
    try {
      const result = await this.props.api.runStrategyBacktest({
        instanceId: this.props.instance.id,
        source: s.source,
        interval: s.interval,
        limit: Number(s.limit),
        ...(s.startDate ? { startTime: new Date(s.startDate).getTime() } : {}),
        ...(s.endDate ? { endTime: new Date(s.endDate).getTime() } : {}),
        ...(s.source === "csv" ? { csv: s.csvText } : {}),
        initialCapital: Number(s.initialCapital),
        feeRate: Number(s.feePercent) / 100,
        slippageRate: Number(s.slippagePercent) / 100,
        trialCount: Number(s.trialCount),
        mathRisk: { garchEnabled: s.mathGarch, kellyEnabled: s.mathKelly, varEnabled: s.mathVar },
        kalmanFilter: s.kalmanFilter,
        optimalStopping: s.optimalStopping,
        sigmoidBalance: { enabled: s.sigmoidBalance },
      });
      this.setState({ result });
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : "回测失败" });
    } finally {
      this.setState({ running: false });
    }
  };

  /** 权益曲线简单折线：归一化到 viewBox，涨绿跌红按总盈亏着色。 */
  private equityChart(result: StrategyBacktestResult): ReactElement {
    const points = result.equity ?? [];
    if (points.length < 2) return <div className="empty">权益数据不足</div>;
    // 长历史（1h 全历史 78569 点）先抽稀到约 1000 点再拼路径，
    // min/max 用循环求（展开 7.8 万个参数会爆栈）；抽稀只影响画线不改数据。
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const point of points) {
      if (point.equity < min) min = point.equity;
      if (point.equity > max) max = point.equity;
    }
    const span = max - min || 1;
    const stride = Math.max(1, Math.ceil(points.length / 1000));
    const sampled = points.filter((_, index) => index % stride === 0 || index === points.length - 1);
    const path = sampled.map((point, index) => {
      const x = (index / (sampled.length - 1)) * 100;
      const y = 36 - ((point.equity - min) / span) * 32;
      return `${index === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`;
    }).join(" ");
    return (
      <svg className="backtest-equity" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="回测权益曲线">
        <path d={path} fill="none" strokeWidth="0.7" className={result.summary.totalPnl >= 0 ? "backtest-equity-up" : "backtest-equity-down"} />
      </svg>
    );
  }

  private timeText(timestamp: number): string {
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  }

  /**
   * 信号执行状态文案：形态方向不等于下单。
   * ignored 一律显示未入场/未平仓；queued 且 executed 才是实际成交；
   * queued 但未 executed 通常是最后一根信号，等待下一根开盘。
   */
  /**
   * 把本次回测交易点写入本地存储供 K 线图回放标记（方块样式，与真实成交箭头区分）。
   * 只存入场/出场点与价格，不下单；币种/周期不一致时图表自动不画。
   */
  private markTradesOnChart(result: StrategyBacktestResult): void {
    const points: Array<{ timestamp: number; side: "BUY" | "SELL"; label: string; price: number }> = [];
    for (const trade of result.trades ?? []) {
      const short = trade.positionSide === "short";
      points.push({
        timestamp: trade.entryTimestamp, side: short ? "SELL" : "BUY",
        label: short ? "回测开空" : "回测开多", price: trade.entryPrice,
      });
      points.push({
        timestamp: trade.exitTimestamp, side: short ? "BUY" : "SELL",
        label: short ? "回测平空" : "回测平多", price: trade.exitPrice,
      });
    }
    if (result.openPosition) {
      const short = result.openPosition.positionSide === "short";
      points.push({
        timestamp: result.openPosition.entryTimestamp, side: short ? "SELL" : "BUY",
        label: short ? "回测开空" : "回测开多", price: result.openPosition.entryPrice,
      });
    }
    ChartTradeMarkers.saveBacktest({
      symbol: result.instance.symbol, interval: result.interval, createdAt: Date.now(), points,
    });
  }

  private signalStatus(signal: StrategyBacktestResult["signals"][number]): { text: string; className: string } {
    if (signal.action === "ignored") {
      return { text: signal.side === "BUY" ? "未入场" : "未平仓", className: "is-ignored" };
    }
    if (signal.action === "queued-entry") {
      return signal.executed
        ? { text: "已入场", className: "is-entered" }
        : { text: "待入场", className: "is-pending" };
    }
    return signal.executed
      ? { text: "已平仓", className: "is-exited" }
      : { text: "待平仓", className: "is-pending" };
  }

  public render(): ReactElement {
    const s = this.state;
    const instance = this.props.instance;
    const result = s.result;
    // 空值防御：旧后端回测结果缺 metrics/kelly/evt 时显示占位，不整弹窗崩溃。
    const metrics = result?.summary?.metrics ?? null;
    const kellySummary = result?.summary?.kelly ?? null;
    const evtSummary = result?.summary?.evt ?? null;
    // 实例实盘周期不在常规选项内时（5m/15m）补到最前，默认选中值永远可选。
    const intervalOptions = BACKTEST_INTERVAL_OPTIONS.some((item) => item.value === instance.interval)
      ? BACKTEST_INTERVAL_OPTIONS
      : [{ value: instance.interval, label: `实例周期（${instance.interval}）` }, ...BACKTEST_INTERVAL_OPTIONS];
    return (
      <div className="strategy-modal-backdrop" onClick={this.props.onClose}>
        <div className="strategy-modal strategy-modal-wide glass" onClick={(event) => event.stopPropagation()}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0, fontSize: 15 }}>
              历史回测 · {instance.name}
              <span className="small muted">（{TYPE_NAMES[instance.type]} · {instance.symbol} · 实盘周期 {instance.interval}）</span>
            </h2>
            <button className="btn" onClick={this.props.onClose}>关闭</button>
          </div>

          <div className="small muted">
            严格按策略回测：信号与实盘同一函数、只用已收盘 K 线，收盘确认后下一根开盘成交（含手续费与滑点）；
            仓位 {(instance.positionFraction * 100).toFixed(0)}% · 杠杆 {instance.leverage}x · 止损 {(instance.stopLossPct * 100).toFixed(1)}% / 移动 {(instance.trailingStopPct * 100).toFixed(1)}% 取实例参数。
            回测周期可改选 4 小时 / 一天 / 一周等，与实盘周期不同只影响本次模拟、不改变实盘配置；CSV 按所选周期解读、不做重采样。
            回测只模拟，不会下真实单。
          </div>

          <div className="segmented" role="tablist" aria-label="数据来源">
            <button type="button" className={s.source === "okx" ? "active" : ""} onClick={() => this.setState({ source: "okx" })}>
              OKX 历史 K 线
            </button>
            <button type="button" className={s.source === "csv" ? "active" : ""} onClick={() => this.setState({ source: "csv" })}>
              导入 CSV
            </button>
          </div>

          <div className="strategy-form-grid backtest-form-grid">
            <div className="field">
              <label>回测周期（默认实盘周期 {instance.interval}，可改选）</label>
              <select className="input" value={s.interval} onChange={(e) => this.setState({ interval: e.target.value, error: null })}>
                {intervalOptions.map((item) => (
                  <option key={item.value} value={item.value}>{item.label}</option>
                ))}
              </select>
            </div>
            {s.source === "okx" ? (
              <>
                <div className="field">
                  <label>拉取根数（已收盘，最多 5000）</label>
                  <select className="input" value={s.limit} onChange={(e) => this.setState({ limit: e.target.value })}>
                    {["300", "500", "1000", "2000", "5000"].map((item) => (
                      <option key={item} value={item}>{item} 根</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>起始时间（可选，留空按根数往前拉）</label>
                  <input className="input" type="datetime-local" autoComplete="off" value={s.startDate} onChange={(e) => this.setState({ startDate: e.target.value })} />
                </div>
                <div className="field">
                  <label>结束时间（可选，留空到最新）</label>
                  <input className="input" type="datetime-local" autoComplete="off" value={s.endDate} onChange={(e) => this.setState({ endDate: e.target.value })} />
                  {(s.startDate || s.endDate) && (
                    <button type="button" className="btn" onClick={() => this.setState({ startDate: "", endDate: "", error: null })}>
                      清空时间（按根数拉取）
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="field">
                <label>CSV 文件（timestamp/time, open, high, low, close, volume；上限 200000 行，1h 全历史可整段导入）</label>
                <input
                  className="input"
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => void this.pickCsv(e.target.files?.[0])}
                />
                {s.csvName && <span className="small muted">已选择 {s.csvName}</span>}
              </div>
            )}
            <div className="field">
              <label>初始资金 USDT</label>
              <input className="input" inputMode="decimal" value={s.initialCapital} onChange={(e) => this.setState({ initialCapital: e.target.value })} />
            </div>
            <div className="field">
              <label>手续费 %（单边，按名义价值）</label>
              <input className="input" inputMode="decimal" value={s.feePercent} onChange={(e) => this.setState({ feePercent: e.target.value })} />
            </div>
            <div className="field">
              <label>滑点 %（单边）</label>
              <input className="input" inputMode="decimal" value={s.slippagePercent} onChange={(e) => this.setState({ slippagePercent: e.target.value })} />
            </div>
            <div className="field">
              <label>调参尝试次数（DSR 防过拟合，试过几次填几）</label>
              <input className="input" inputMode="numeric" value={s.trialCount} onChange={(e) => this.setState({ trialCount: e.target.value })} />
            </div>
            <div className="field">
              <label>数学风控（参数取设置页，勾选只影响本次回测）</label>
              <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
                <label className="small">
                  <input type="checkbox" checked={s.mathGarch} onChange={(e) => this.setState({ mathGarch: e.target.checked })} />
                  {" "}GARCH 降仓（目标 {DashboardStateDefaults.settings(this.props.settings).garchTargetVolPct}%）
                </label>
                <label className="small">
                  <input type="checkbox" checked={s.mathKelly} onChange={(e) => this.setState({ mathKelly: e.target.checked })} />
                  {" "}Kelly 上限
                </label>
                <label className="small">
                  <input type="checkbox" checked={s.mathVar} onChange={(e) => this.setState({ mathVar: e.target.checked })} />
                  {" "}VaR 预检（限额 {DashboardStateDefaults.settings(this.props.settings).varLimitPct}% 权益）
                </label>
                <label className="small">
                  <input type="checkbox" checked={s.kalmanFilter} onChange={(e) => this.setState({ kalmanFilter: e.target.checked })} />
                  {" "}卡尔曼信号平滑（预处理层，只平滑信号输入）
                </label>
                <label className="small">
                  <input type="checkbox" checked={s.optimalStopping} onChange={(e) => this.setState({ optimalStopping: e.target.checked })} />
                  {" "}最优停止出场（默认关，提前止盈对比，不进实盘）
                </label>
                <label className="small">
                  <input type="checkbox" checked={s.sigmoidBalance} onChange={(e) => this.setState({ sigmoidBalance: e.target.checked })} />
                  {" "}Sigmoid 动态天平（β {DashboardStateDefaults.settings(this.props.settings).sigmoidBeta} · γ {DashboardStateDefaults.settings(this.props.settings).sigmoidGamma} · 粉尘阈值 {DashboardStateDefaults.settings(this.props.settings).sigmoidMinRebalancePct} 个百分点，参数取设置页）
                </label>
              </div>
            </div>
          </div>

          {s.error && <div className="strategy-form-error">{s.error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn primary" disabled={s.running} onClick={() => void this.run()}>
              {s.running ? "回测中…（拉数据+逐根模拟）" : "开始回测"}
            </button>
          </div>

          {result && (
            <div className="backtest-result">
              <div className={`backtest-latest${result.latest.canOrder ? " can-order" : ""}`}>
                <strong>{result.latest.canOrder ? "有可下单信号" : "无可下单信号"}</strong>
                <span>{result.latest.reason}</span>
                <span className="small muted">
                  回测周期 {result.interval} · 最后一根 {this.timeText(result.latest.at)} · 收盘 {FormatService.price(result.latest.price)}
                </span>
              </div>

              <div className="backtest-summary">
                <div><span>数据（{result.interval} 周期）</span><strong>{result.candleCount} 根</strong><small>{this.timeText(result.startTime)} ~ {this.timeText(result.endTime)}</small></div>
                <div><span>最终权益</span><strong>{FormatService.amount(result.summary.finalEquity)}</strong><small>初始 {FormatService.amount(result.summary.initialCapital)}</small></div>
                <div><span>总盈亏</span><strong className={result.summary.totalPnl >= 0 ? "up" : "down"}>{FormatService.signed(result.summary.totalPnl)}</strong><small>{result.summary.returnPct.toFixed(2)}%</small></div>
                <div><span>实际交易 / 胜率</span><strong>{result.summary.totalTrades} 笔 · {result.summary.winRatePct.toFixed(1)}%</strong><small>已平仓盈 {result.summary.winningTrades} / 亏 {result.summary.losingTrades}</small></div>
                <div><span>最大回撤</span><strong className="down">{result.summary.maxDrawdownPct.toFixed(2)}%</strong><small>盈亏比 {result.summary.profitFactor < 0 ? "∞" : result.summary.profitFactor.toFixed(2)}</small></div>
                <div><span>形态信号（不等于下单）</span><strong>买形态 {result.summary.buySignals} · 卖形态 {result.summary.sellSignals}</strong><small>排队入场 {result.summary.queuedEntrySignals} · 未入场 {result.summary.ignoredBuySignals}；排队平仓 {result.summary.queuedExitSignals} · 未平仓 {result.summary.ignoredSellSignals}</small></div>
              </div>

              <div className="backtest-summary">
                <div><span>夏普（年化）</span><strong>{metrics ? metrics.sharpeRatio.toFixed(2) : "--"}</strong><small>{metrics ? `无风险利率 0；信息比率 ${metrics.informationRatio.toFixed(2)}（基准买入持有 ${metrics.benchmarkReturnPct.toFixed(1)}%）` : "旧后端未返回评价指标，重启后端后重跑"}</small></div>
                <div><span>Calmar / 年化收益</span><strong>{metrics ? metrics.calmarRatio.toFixed(2) : "--"}</strong><small>{metrics ? `年化 ${metrics.annualizedReturnPct.toFixed(1)}% ÷ 最大回撤 ${Math.abs(result.summary.maxDrawdownPct).toFixed(1)}%` : "暂无"}</small></div>
                <div><span>最长水下期</span><strong>{metrics ? `${metrics.maxUnderwaterDays.toFixed(0)} 天` : "--"}</strong><small>{metrics ? `${metrics.maxUnderwaterBars} 根 ${result.interval} K 线未创新高` : "暂无"}</small></div>
                <div><span>Deflated Sharpe（尝试 {metrics?.trialCount ?? "--"} 次）</span><strong className={metrics && metrics.deflatedSharpePct > 95 ? "up" : metrics && metrics.deflatedSharpePct >= 50 ? "" : "down"}>{metrics ? `${metrics.deflatedSharpePct.toFixed(1)}% · ${metrics.deflatedSharpeVerdict}` : "--"}</strong><small>&gt;95% 可信 / 50%~95% 存疑 / &lt;50% 疑似过拟合</small></div>
                <div><span>Kelly 建议（事后）</span><strong>{!kellySummary || kellySummary.halfKellyCapFraction === null ? "不约束" : `半 Kelly 上限 ${(kellySummary.halfKellyCapFraction * 100).toFixed(1)}%`}</strong><small>{kellySummary?.note ?? "暂无 Kelly 读数"}</small></div>
                <div><span>Sigmoid 天平调仓</span><strong>{result.summary.sigmoidBalance?.enabled ? `${result.summary.sigmoidBalance.rebalances} 次` : "未启用"}</strong><small>{result.summary.sigmoidBalance?.enabled ? `调仓手续费 ${FormatService.amount(result.summary.sigmoidBalance.rebalanceFees)} · 减仓已实现 ${FormatService.signed(result.summary.sigmoidBalance.rebalanceRealizedPnl)}（β ${result.summary.sigmoidBalance.beta} · γ ${result.summary.sigmoidBalance.gamma} · 阈值 ${result.summary.sigmoidBalance.minRebalancePct} 个百分点）` : "勾选天平后与固定仓位基线对比"}</small></div>
                <div><span>数学风控动作</span><strong>GARCH 降仓 {result.summary.garchScaledEntries} 次</strong><small>Kelly 拦截 {result.summary.kellyBlockedSignals} · VaR 拦截 {result.summary.varBlockedSignals}（原因见信号明细）{result.summary.kalmanFilter ? " · 卡尔曼信号平滑开" : ""}</small></div>
                <div><span>EVT 尾部风险（只展示）</span><strong>{evtSummary === null ? "样本不足" : `99.9% 单根损失约 ${evtSummary.var999Pct.toFixed(1)}%`}</strong><small>{evtSummary === null ? "样本不足以拟合尾部，不展示假数字" : `GPD 外推 ξ=${evtSummary.shapeXi.toFixed(2)} · 99% VaR ${evtSummary.var99Pct.toFixed(1)}% · 历史最大单根损失 ${evtSummary.maxObservedLossPct.toFixed(1)}%`}</small></div>
              </div>

              <MonteCarloSummaryCard monteCarlo={result.summary.monteCarlo} optimalStopping={result.summary.optimalStopping} />

              {result.openPosition && (
                <div className="small muted">
                  回测结束仍持有模拟{result.openPosition.positionSide === "short" ? "空头" : "多头"}仓位：{this.timeText(result.openPosition.entryTimestamp)} 以 {FormatService.price(result.openPosition.entryPrice)} 入场（{result.openPosition.entryReason}），
                  浮动盈亏 {FormatService.signed(result.openPosition.unrealizedPnl)}，已按最后收盘价计入权益，未强制平仓。
                </div>
              )}

              <div>
                <div className="small muted">权益曲线</div>
                {this.equityChart(result)}
              </div>

              <div>
                <div className="small muted">
                  交易明细（{(result.trades ?? []).length} 笔）
                  {(result.trades ?? []).length > 0 && (
                    <button type="button" className="chart-marker-clear" onClick={() => this.markTradesOnChart(result)}>
                      标记到 K 线图
                    </button>
                  )}
                  <span> 标记后关弹窗，在首页图表看方块回测点（币种/周期一致才显示）</span>
                </div>
                {(result.trades ?? []).length === 0
                  ? <div className="empty">这段历史里策略没有完成任何一笔交易</div>
                  : (
                    <div className="table-wrap backtest-table-wrap">
                      <table className="backtest-table">
                        <thead>
                          <tr>
                            <th className="align-left">方向</th><th className="align-left">入场</th><th className="align-left">出场</th>
                            <th>入场价</th><th>出场价</th><th>数量</th><th>保证金</th>
                            <th>净盈亏</th><th>收益率</th><th className="align-left">原因</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(result.trades ?? []).map((trade, index) => (
                            <tr key={`${trade.entryTimestamp}-${index}`}>
                              <td className="align-left"><span className={`badge ${trade.positionSide === "short" ? "down" : "up"}`}>{trade.positionSide === "short" ? "空头" : "多头"}</span></td>
                              <td className="align-left">{this.timeText(trade.entryTimestamp)}</td>
                              <td className="align-left">{this.timeText(trade.exitTimestamp)}</td>
                              <td>{FormatService.price(trade.entryPrice)}</td>
                              <td>{FormatService.price(trade.exitPrice)}</td>
                              <td>{trade.quantity.toFixed(6)}</td>
                              <td>{FormatService.amount(trade.margin)}</td>
                              <td className={trade.netPnl >= 0 ? "up" : "down"}>{FormatService.signed(trade.netPnl)}</td>
                              <td className={trade.returnPct >= 0 ? "up" : "down"}>{trade.returnPct.toFixed(2)}%</td>
                              <td className="align-left">{trade.entryReason} → {trade.exitReason}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
              </div>

              <div>
                <div className="small muted">形态信号明细（最近 {Math.min((result.signals ?? []).length, 100)} 条，共 {(result.signals ?? []).length} 条；未入场/未平仓表示没有下单）</div>
                {(result.signals ?? []).length === 0
                  ? <div className="empty">这段历史里没有出现买卖信号</div>
                  : (
                    <div className="table-wrap backtest-table-wrap">
                      <table className="backtest-table">
                        <thead>
                          <tr><th className="align-left">时间</th><th className="align-left">形态方向</th><th className="align-left">形态信号</th><th className="align-left">执行状态</th><th>收盘价</th><th className="align-left">原因</th></tr>
                        </thead>
                        <tbody>
                          {(result.signals ?? []).slice(-100).map((signal, index) => {
                            const status = this.signalStatus(signal);
                            const ignored = signal.action === "ignored";
                            return (
                              <tr key={`${signal.timestamp}-${index}`} className={ignored ? "backtest-signal-ignored" : undefined}>
                                <td className="align-left">{this.timeText(signal.timestamp)}</td>
                                <td className={`align-left ${ignored ? "backtest-signal-muted" : signal.side === "BUY" ? "up" : "down"}`}>
                                  {signal.side === "BUY" ? "买入形态" : "卖出形态"}
                                </td>
                                <td className="align-left">{signal.signal}</td>
                                <td className="align-left"><span className={`backtest-signal-status ${status.className}`}>{status.text}</span></td>
                                <td>{FormatService.price(signal.price)}</td>
                                <td className="align-left wrap-cell">{signal.reason}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
              </div>

              <div className="small muted backtest-notes">
                {(result.methodology ?? []).map((line) => <div key={line}>· {line}</div>)}
                {(result.warnings ?? []).map((line) => <div key={line} className="backtest-warning">· {line}</div>)}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
}
