/**
 * MarketChart —— 专业 K 线图表（lightweight-charts v5，TradingView 开源库）。
 * 职责：蜡烛 + 成交量独立 pane + 指标开关（MA/EMA/MACD/KDJ/RSI/VOL）+
 * 画线（水平线/趋势线，overlay canvas，localStorage 按币种+周期持久化）+
 * 策略订单标记 + 十字读数 + 最新价/支撑阻力线 + 全屏。
 * 数据来自 DashboardState（/api/state + /ws），只展示不请求；指标前端纯计算。
 * 防无限更新三道闸：读数 setState 不触发 setData、同值守卫+rAF 节流、数据指纹守卫。
 */
import { Component, createRef } from "react";
import type { ReactElement } from "react";
import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle,
  createChart, createSeriesMarkers,
} from "lightweight-charts";
import type {
  AutoscaleInfoProvider, IChartApi, IPriceLine, ISeriesApi, ISeriesMarkersPluginApi, MouseEventParams,
  SeriesMarker, Time, UTCTimestamp,
} from "lightweight-charts";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";
import { IndicatorService } from "../services/IndicatorService.js";
import { BACKTEST_MARKERS_EVENT, ChartTradeMarkers } from "../services/ChartTradeMarkers.js";
import type { TradeMarkerPoint } from "../services/ChartTradeMarkers.js";
import { ChartToolbar } from "./ChartToolbar.js";
import type { IndicatorToggles } from "./ChartToolbar.js";
import { ChartDrawingStore } from "./ChartDrawing.js";
import { ChartDrawingLayer, DRAW_COLOR } from "./ChartDrawingLayer.js";
import type { ChartDrawingItem, DrawingTool } from "./ChartDrawing.js";

interface MarketChartProps {
  state: DashboardState;
  theme: "light" | "dark";
}

interface ChartReadout {
  time: number; open: number; high: number; low: number; close: number; volume: number;
  ma20: number | null; ma60: number | null; ma120: number | null;
  ema20: number | null; ema50: number | null; ema100: number | null;
  /** MACD 三值读数：DIF/DEA 两线 + 柱（HIST=2*(DIF-DEA)），与副图同色。 */
  macdDif: number | null; macdDea: number | null; macdHist: number | null; kdjK: number | null; rsi: number | null;
}

interface MarketChartState {
  readout: ChartReadout | null;
  toggles: IndicatorToggles;
  tool: DrawingTool;
  drawings: ChartDrawingItem[];
  selectedId: string | null;
}

const MA_COLORS = { ma20: "#4d8dff", ma60: "#e0a458", ma120: "#b18ce0" } as const;
const EMA_COLORS = { ema20: "#0891b2", ema50: "#e0a458", ema100: "#b18ce0" } as const; // EMA20青蓝/50橙/100紫，与涨跌拉开色相
/** MACD 线色按主题分开：浅色底用深蓝/深橙（旧 #4d8dff/#e0a458 细线在白底发淡看不清），深色底用亮一档。 */
const MACD_COLORS = {
  light: { dif: "#1d4ed8", dea: "#c2610a" },
  dark: { dif: "#5b9dff", dea: "#f0b269" },
} as const;
/** KDJ 三线同 MACD 口径按主题分深浅：浅色底深蓝/深橙/深紫，1px 浅色细线在白底看不清。 */
const KDJ_COLORS = {
  light: { k: "#1d4ed8", d: "#c2610a", j: "#7c3aed" },
  dark: { k: "#5b9dff", d: "#f0b269", j: "#c4a6f5" },
} as const;
const RSI_COLOR = "#7c5cd6"; // 紫色，与涨跌红绿都不撞
/**
 * 涨跌配色按主题分开：浅色底上 OKX 原色偏淡、细蜡烛容易发灰，
 * 浅色用更深更饱和的绿/红；深色底用更亮一档保证对比。
 * 成交量/MACD 柱用同色高不透明度（旧版 0.5 透明在白底上冲成灰粉/灰绿）。
 */
const UP_DOWN = {
  light: { up: "#049e6a", down: "#e02b4a", upBar: "rgba(4,158,106,0.85)", downBar: "rgba(224,43,74,0.85)" },
  dark: { up: "#34c98e", down: "#ff5468", upBar: "rgba(52,201,142,0.8)", downBar: "rgba(255,84,104,0.8)" },
} as const;
const TOGGLE_STORAGE_KEY = "chart-indicators";

type LineApi = ISeriesApi<"Line">;
type HistApi = ISeriesApi<"Histogram">;

export class MarketChart extends Component<MarketChartProps, MarketChartState> {
  private readonly wrapRef = createRef<HTMLDivElement>();
  private readonly containerRef = createRef<HTMLDivElement>();
  private readonly overlayRef = createRef<HTMLCanvasElement>();
  private chart: IChartApi | null = null;
  private candleSeries: ISeriesApi<"Candlestick"> | null = null;
  private markers: ISeriesMarkersPluginApi<Time> | null = null;
  private volumeSeries: HistApi | null = null;
  private maSeries: Record<"ma20" | "ma60" | "ma120", LineApi | null> = { ma20: null, ma60: null, ma120: null };
  private emaSeries: Record<"ema20" | "ema50" | "ema100", LineApi | null> = { ema20: null, ema50: null, ema100: null };
  private macdSeries: { dif: LineApi | null; dea: LineApi | null; hist: HistApi | null } = { dif: null, dea: null, hist: null };
  private kdjSeries: Record<"k" | "d" | "j", LineApi | null> = { k: null, d: null, j: null };
  private rsiSeries: LineApi | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private lastPriceLine: IPriceLine | null = null;
  private supportLine: IPriceLine | null = null;
  private resistanceLine: IPriceLine | null = null;
  private lastFittedCount = 0;
  private lastFittedFirstTime = 0;
  private lastFingerprint = "";
  /** 上次全量/增量同步时的支撑阻力+订单标记键：变化时走全量，增量只处理最后一根 tick。 */
  private lastMetaKey = "";
  private lastPriceDigits = -1;
  private candlesCache: DashboardState["market"]["recentCandles"] = [];
  private indicatorCache: {
    ma20: Array<number | null>; ma60: Array<number | null>; ma120: Array<number | null>;
    ema20: Array<number | null>; ema50: Array<number | null>; ema100: Array<number | null>;
    macdDif: Array<number | null>; macdDea: Array<number | null>; macdHist: Array<number | null>;
    kdjK: Array<number | null>; rsi: Array<number | null>;
  } = { ma20: [], ma60: [], ma120: [], ema20: [], ema50: [], ema100: [], macdDif: [], macdDea: [], macdHist: [], kdjK: [], rsi: [] };
  private hovering = false;
  private readoutRaf = 0;
  private pendingReadout: ChartReadout | null = null;
  /** 画线 overlay 渲染层（草稿状态在层内）。 */
  private readonly drawingLayer = new ChartDrawingLayer({
    chart: () => this.chart,
    series: () => this.candleSeries,
    canvas: () => this.overlayRef.current,
    container: () => this.containerRef.current,
  });
  private drawingKey = "";

  public state: MarketChartState = {
    readout: null,
    toggles: MarketChart.loadToggles(),
    tool: "none",
    drawings: [],
    selectedId: null,
  };

  private static loadToggles(): IndicatorToggles {
    // MACD 默认开：DIF/DEA/柱是常用副图，旧默认关导致用户以为三线没显示；
    // 已在 localStorage 存过开关的用户仍尊重其选择（下方布尔覆盖）。
    const fallback: IndicatorToggles = { ma: true, ema: false, fractal: false, macd: true, kdj: false, rsi: false, vol: true, trades: true, signals: false };
    try {
      const raw = localStorage.getItem(TOGGLE_STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw) as Partial<IndicatorToggles>;
      // 本地存储可能被旧版本/手动改坏：只接受布尔值，其余回落默认，防开关状态异常崩图。
      const clean = { ...fallback };
      (Object.keys(fallback) as Array<keyof IndicatorToggles>).forEach((key) => {
        if (typeof parsed?.[key] === "boolean") clean[key] = parsed[key] as boolean;
      });
      // 一次性迁移：旧版默认关时存下的 macd:false 会让新默认开永远不生效，
      // 用户反馈三线不显示后强制打开一次并落盘；之后再关尊重用户选择。
      if (!localStorage.getItem("chart-indicators-macd-default-on")) {
        clean.macd = true;
        localStorage.setItem("chart-indicators-macd-default-on", "1");
        localStorage.setItem(TOGGLE_STORAGE_KEY, JSON.stringify(clean));
      }
      return clean;
    } catch {
      return fallback;
    }
  }

  /** 回测标记变更（弹窗标记/图例清除）后强制重绘标记，不等下一次状态推送。 */
  private handleBacktestMarkersChanged = (): void => {
    try { this.updateData(true); } catch (err) { console.error("[MarketChart] 回测标记重绘失败", err); }
  };

  public componentDidMount(): void {
    window.addEventListener(BACKTEST_MARKERS_EVENT, this.handleBacktestMarkersChanged);
    const container = this.containerRef.current;
    if (!container) return;
    // 双挂载防御：新 chart 建立前先清旧 series 引用（卸载清理的双保险），
    // 指标 series 必须建在当前 chart 上，副图 pane 才有真实高度。
    this.resetSeriesRefs();
    const dark = this.props.theme === "dark";
    this.chart = createChart(container, {
      // autoSize 让库内部 ResizeObserver 实时跟随容器尺寸：手动 width +
      // 外部 RO 在布局未稳定时测宽会与卡片脱节，canvas 超出卡片导致
      // 右价格轴/底部时间轴标签被截断（2026-12-26 截图）。width/height
      // 只作 RO 不可用时的兜底。
      autoSize: true,
      width: container.clientWidth,
      height: container.clientHeight || 600,
      layout: {
        // 透明底让图表卡的强玻璃透出；轴文字跟新令牌保对比度
        background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" },
        textColor: dark ? "#c3cbd9" : "#4d5566",
        fontFamily: "-apple-system, 'SF Pro Text', 'PingFang SC', sans-serif",
        fontSize: 12,
        panes: { separatorColor: dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)", separatorHoverColor: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.24)" },
      },
      grid: {
        vertLines: { color: dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)" },
        horzLines: { color: dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)" },
      },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { color: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.3)", labelBackgroundColor: dark ? "#1a1a1c" : "#5c6270" },
        horzLine: { color: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.3)", labelBackgroundColor: dark ? "#1a1a1c" : "#5c6270" },
      },
      localization: {
        locale: "zh-CN",
        priceFormatter: (price: number) => FormatService.price(price),
        timeFormatter: (time: UTCTimestamp) => MarketChart.formatLocalTime(Number(time) * 1000),
      },
      timeScale: {
        timeVisible: true, secondsVisible: false, borderVisible: false, rightOffset: 10,
        tickMarkFormatter: (time: UTCTimestamp) => this.formatTick(Number(time) * 1000),
      },
      // 右价格轴留足宽度且整字显示：minimumWidth 保证「阻力/最新/支撑 +
      // 价格」标签有完整空间，entireTextOnly 禁止库把标签截成半截。
      rightPriceScale: {
        borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.06 },
        minimumWidth: 84, entireTextOnly: true,
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
    });
    const palette = UP_DOWN[this.props.theme];
    this.candleSeries = this.chart.addSeries(CandlestickSeries, {
      // 实体/边框/影线同色且边框可见：K 线再细也能一眼分涨跌
      upColor: palette.up, downColor: palette.down,
      borderUpColor: palette.up, borderDownColor: palette.down,
      wickUpColor: palette.up, wickDownColor: palette.down,
      borderVisible: true, lastValueVisible: true, priceLineVisible: false,
    });
    this.markers = createSeriesMarkers(this.candleSeries, []);
    // 预建全部副图 pane 并保活空 pane：槽位固定 1=VOL 2=MACD 3=KDJ 4=RSI。
    // 若等指标打开时才按需建 pane，开关增删 series 时库会回收空 pane，
    // 后面的 pane 索引整体前移，已建 series 还留在旧 pane、新 series 又按
    // 固定索引建，就会串进别人的 pane 叠在一起（MACD/KDJ 叠加根因）。
    for (let slot = 1; slot <= 4; slot++) this.chart.addPane(true);
    this.chart.subscribeCrosshairMove(this.handleCrosshairMove);
    this.chart.subscribeClick(this.handleChartClick);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.redrawOverlay);
    let lastW = 0;
    let lastH = 0;
    this.resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      // 图表尺寸由 autoSize 跟随容器，这里只在尺寸真变时重绘画线 overlay；
      // 不再手动 applyOptions({width,height})，避免与 autoSize 互相打架
      // 把 canvas 撑出卡片截断轴标签。同尺寸跳过防回环抖动。
      if (this.chart && w > 0 && h > 0 && (w !== lastW || h !== lastH)) {
        lastW = w;
        lastH = h;
        // 容器高度变化（布局重布/窄栏收起/窗口 resize/全屏）后必须按新高度
        // 重算 pane 高度：只靠 stretch 权重时库内部旧高度会把副图压成细线。
        requestAnimationFrame(() => { this.applyPaneStretch(); this.redrawOverlay(); });
      }
    });
    this.resizeObserver.observe(container);
    document.addEventListener("keydown", this.handleKeyDown);
    document.addEventListener("fullscreenchange", this.handleFullscreenChange);
    // 子系统逐个降级：画线/指标任一出问题只丢该功能，核心 K 线图照常挂载，
    // 不让 ErrorBoundary 把整个总览页换成错误页（新崩溃缺首行时的防御口径）。
    try { this.syncDrawingsFromStorage(); } catch (err) { console.error("[MarketChart] 画线恢复失败，已降级为空", err); }
    try { this.syncIndicatorSeries(); } catch (err) { console.error("[MarketChart] 指标初始化失败，已降级", err); }
    try { this.updateData(true); } catch (err) { console.error("[MarketChart] 首次数据同步失败", err); }
  }

  public componentDidUpdate(prevProps: MarketChartProps, prevState: MarketChartState): void {
    if (prevProps.theme !== this.props.theme && this.chart) {
      const dark = this.props.theme === "dark";
      this.chart.applyOptions({
        layout: { background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" }, textColor: dark ? "#c3cbd9" : "#4d5566" },
        grid: {
          vertLines: { color: dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)" },
          horzLines: { color: dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)" },
        },
      });
      // 主题切换同步涨跌配色：蜡烛实体/边框/影线换色，量柱与价格线重刷
      const palette = UP_DOWN[this.props.theme];
      this.candleSeries?.applyOptions({
        upColor: palette.up, downColor: palette.down,
        borderUpColor: palette.up, borderDownColor: palette.down,
        wickUpColor: palette.up, wickDownColor: palette.down,
      });
      // MACD 两线随主题换深浅色，浅色底不发淡、深色底不刺眼。
      this.macdSeries.dif?.applyOptions({ color: MACD_COLORS[this.props.theme].dif });
      this.macdSeries.dea?.applyOptions({ color: MACD_COLORS[this.props.theme].dea });
      // KDJ 三线同样随主题换深浅色，与读数条同色。
      this.kdjSeries.k?.applyOptions({ color: KDJ_COLORS[this.props.theme].k });
      this.kdjSeries.d?.applyOptions({ color: KDJ_COLORS[this.props.theme].d });
      this.kdjSeries.j?.applyOptions({ color: KDJ_COLORS[this.props.theme].j });
      try { this.updateData(true); } catch (err) { console.error("[MarketChart] 主题切换重刷失败", err); }
      this.redrawOverlay();
    }
    // 指标开关变化：增删 series 后强制重绘数据（指纹守卫会拦普通推送，这里显式放行）。
    if (prevState.toggles !== this.state.toggles) {
      try { this.syncIndicatorSeries(); this.updateData(true); }
      catch (err) { console.error("[MarketChart] 指标切换失败，已保留原图", err); }
    }
    if (prevState.drawings !== this.state.drawings || prevState.selectedId !== this.state.selectedId) {
      this.redrawOverlay();
    }
    // 闸一：只有外部状态快照变化才同步数据，内部读数 setState 不触发 setData。
    if (prevProps.state !== this.props.state) {
      try { this.syncDrawingsFromStorage(); } catch (err) { console.error("[MarketChart] 画线恢复失败", err); }
      try { this.updateData(false); } catch (err) { console.error("[MarketChart] 数据同步失败，已保留上一帧", err); }
    }
  }

  public componentWillUnmount(): void {
    window.removeEventListener(BACKTEST_MARKERS_EVENT, this.handleBacktestMarkersChanged);
    document.removeEventListener("keydown", this.handleKeyDown);
    document.removeEventListener("fullscreenchange", this.handleFullscreenChange);
    if (this.readoutRaf) cancelAnimationFrame(this.readoutRaf);
    this.resizeObserver?.disconnect();
    this.chart?.unsubscribeCrosshairMove(this.handleCrosshairMove);
    this.chart?.unsubscribeClick(this.handleChartClick);
    this.chart?.timeScale().unsubscribeVisibleLogicalRangeChange(this.redrawOverlay);
    this.chart?.remove();
    this.chart = null;
    // 必须清掉全部 series/价格线引用：React StrictMode 开发模式会
    // mount→unmount→mount 同一组件实例（state 与实例字段保留），不清的话
    // 第二次挂载 syncIndicatorSeries 看到旧引用非空就以为指标已建，实际
    // series 挂在已销毁的旧 chart 上——主图 MA/EMA 全消失，MACD/KDJ 副图
    // 只剩空 pane 被压成底部细线（2026-12-27 截图根因）。
    this.resetSeriesRefs();
  }

  /** 清空全部 series 与价格线引用，挂载/卸载时调用，保证指标在当前 chart 上重建。 */
  private resetSeriesRefs(): void {
    this.candleSeries = null;
    this.markers = null;
    this.volumeSeries = null;
    this.maSeries = { ma20: null, ma60: null, ma120: null };
    this.emaSeries = { ema20: null, ema50: null, ema100: null };
    this.macdSeries = { dif: null, dea: null, hist: null };
    this.kdjSeries = { k: null, d: null, j: null };
    this.rsiSeries = null;
    this.lastPriceLine = null;
    this.supportLine = null;
    this.resistanceLine = null;
    this.lastFittedCount = 0;
    this.lastFittedFirstTime = 0;
    this.lastFingerprint = "";
    this.lastMetaKey = "";
    this.candlesCache = [];
  }

  // ---------- 指标 series 增删 ----------

  /** 按开关增删指标 series；副图 pane 固定槽位：1=VOL 2=MACD 3=KDJ 4=RSI。 */
  private syncIndicatorSeries(): void {
    if (!this.chart) return;
    const t = this.state.toggles;
    // 固定槽位前先把 pane 补齐并保活：库默认会在 series 删空时自动移除空 pane，
    // 槽位随之错位，后续指标会串进别人的 pane。addPane(true) 保留空 pane，
    // applyPaneStretch 再把空 pane 压到近零高度。
    const ensurePane = (slot: number): void => {
      while (this.chart!.panes().length <= slot) this.chart!.addPane(true);
    };
    // 每次同步先补齐到 RSI 槽位：任何开关组合下 0~4 五个 pane 都存在，
    // 索引永不漂移；空 pane 由 applyPaneStretch 压到近零不占高度。
    ensurePane(4);
    const line = (color: string, pane = 0): LineApi => this.chart!.addSeries(LineSeries, {
      color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    }, pane);
    const drop = <T extends LineApi | HistApi>(s: T | null): null => {
      if (s) this.chart!.removeSeries(s);
      return null;
    };
    if (t.vol && !this.volumeSeries) {
      this.volumeSeries = this.chart.addSeries(HistogramSeries, {
        priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false,
        // 量柱轴下限钳到 0：成交量不可能为负，不显示负刻度。
        autoscaleInfoProvider: ((original) => {
          const info = original();
          if (!info?.priceRange) return info;
          return { ...info, priceRange: { minValue: 0, maxValue: info.priceRange.maxValue } };
        }) as AutoscaleInfoProvider,
      }, (ensurePane(1), 1));
      // 量柱在独立 pane，价格轴经系列自身取并隐藏——chart.priceScale(id) 只查
      // 主 pane，传自定义 id 会抛 incorrect ID 导致图表挂载崩溃。
      this.volumeSeries.priceScale().applyOptions({ visible: false });
    } else if (!t.vol) this.volumeSeries = drop(this.volumeSeries);
    (Object.keys(MA_COLORS) as Array<keyof typeof MA_COLORS>).forEach((key) => {
      if (t.ma && !this.maSeries[key]) this.maSeries[key] = line(MA_COLORS[key]);
      else if (!t.ma) this.maSeries[key] = drop(this.maSeries[key]);
    });
    (Object.keys(EMA_COLORS) as Array<keyof typeof EMA_COLORS>).forEach((key) => {
      if (t.ema && !this.emaSeries[key]) this.emaSeries[key] = line(EMA_COLORS[key]);
      else if (!t.ema) this.emaSeries[key] = drop(this.emaSeries[key]);
    });
    if (t.macd) {
      ensurePane(2);
      // 三条逐个补建：旧写法只看 dif 是否存在，任一创建失败/被删后
      // 其余两条永远补不回来，副图只剩一两条线。
      if (!this.macdSeries.hist) {
        this.macdSeries.hist = this.chart.addSeries(HistogramSeries, {
          priceFormat: { type: "price", precision: 2, minMove: 0.01 },
          lastValueVisible: false, priceLineVisible: false,
        }, 2);
      }
      // DIF/DEA 线宽 2：1px 细线在浅色毛玻璃底上几乎看不见。
      const macdLine = (color: string): LineApi => this.chart!.addSeries(LineSeries, {
        color, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
        priceFormat: { type: "price", precision: 2, minMove: 0.01 },
      }, 2);
      if (!this.macdSeries.dif) this.macdSeries.dif = macdLine(MACD_COLORS[this.props.theme].dif);
      if (!this.macdSeries.dea) this.macdSeries.dea = macdLine(MACD_COLORS[this.props.theme].dea);
      // 副图价格轴显式可见+自动缩放：不依赖默认，避免轴被隐藏/锁死时
      // 三线被压到 pane 外看不见。经系列自身取轴（chart.priceScale 只查主 pane）。
      this.macdSeries.dif.priceScale().applyOptions({
        visible: true, autoScale: true, scaleMargins: { top: 0.12, bottom: 0.12 },
        minimumWidth: 84, entireTextOnly: true,
      });
      // pane 若曾被隐藏/压扁，显式恢复可见（旧版库无 setVisible 时跳过不崩）。
      const macdPane = this.chart.panes()[2] as { setVisible?: (v: boolean) => void } | undefined;
      macdPane?.setVisible?.(true);
    } else if (!t.macd) {
      this.macdSeries.dif = drop(this.macdSeries.dif);
      this.macdSeries.dea = drop(this.macdSeries.dea);
      this.macdSeries.hist = drop(this.macdSeries.hist);
    }
    if (t.kdj) ensurePane(3);
    (Object.keys(KDJ_COLORS.light) as Array<keyof typeof KDJ_COLORS.light>).forEach((key) => {
      if (t.kdj && !this.kdjSeries[key]) {
        // KDJ 线宽 2 + 主题深色：与 MACD 同口径，浅色底不发淡。
        this.kdjSeries[key] = this.chart!.addSeries(LineSeries, {
          color: KDJ_COLORS[this.props.theme][key], lineWidth: 2,
          priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
        }, 3);
      } else if (!t.kdj) this.kdjSeries[key] = drop(this.kdjSeries[key]);
    });
    if (t.kdj && this.kdjSeries.k) {
      // 副图轴显式可见+自动缩放，不依赖默认，避免轴锁死时三线被压出 pane。
      this.kdjSeries.k.priceScale().applyOptions({
        visible: true, autoScale: true, scaleMargins: { top: 0.1, bottom: 0.1 },
        minimumWidth: 84, entireTextOnly: true,
      });
    }
    if (t.rsi && !this.rsiSeries) {
      ensurePane(4);
      this.rsiSeries = this.chart.addSeries(LineSeries, {
        color: RSI_COLOR, lineWidth: 2,
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      }, 4);
      this.rsiSeries.priceScale().applyOptions({
        visible: true, autoScale: true, scaleMargins: { top: 0.1, bottom: 0.1 },
        minimumWidth: 84, entireTextOnly: true,
      });
    } else if (!t.rsi) this.rsiSeries = drop(this.rsiSeries);
    // 强制归位：逐条核对 series 实际所在 pane，不在固定槽位就迁回去。
    // 只靠 addSeries 时传的索引不够——pane 曾被回收/重建时旧 series 会
    // 留在错位 pane，与另一指标叠在同一副图（MACD 与 KDJ 叠加）。
    const place = (series: LineApi | HistApi | null, slot: number): void => {
      if (series && series.getPane().paneIndex() !== slot) series.moveToPane(slot);
    };
    place(this.volumeSeries, 1);
    place(this.macdSeries.hist, 2);
    place(this.macdSeries.dif, 2);
    place(this.macdSeries.dea, 2);
    place(this.kdjSeries.k, 3);
    place(this.kdjSeries.d, 3);
    place(this.kdjSeries.j, 3);
    place(this.rsiSeries, 4);
    // 各副图 pane 显式可见：曾被压扁/隐藏的 pane 在指标打开时恢复，
    // 关闭的 pane 靠 stretch 近零收起，不用 setVisible(false) 以免索引口径变化。
    this.chart.panes().forEach((pane) => pane.setVisible(true));
    this.applyPaneStretch();
  }

  /**
   * 副图高度动态分配：主图约占六成（副图少时更高），开着的副图按权重
   * 分剩余（MACD 三线+柱给 1.25 份，其余 1 份），空 pane 压到近零。
   * 权重口径：1 个副图主图约 76%、2 个约 64%、4 个全开约 60%，
   * 开关任意组合副图都有真实高度，不会被压成细线。
   */
  private applyPaneStretch(): void {
    if (!this.chart) return;
    const panes = this.chart.panes();
    const t = this.state.toggles;
    // 按开关定权重而非按 pane 里有没有 series：series 一旦串 pane，
    // 按 getSeries 判空会把本该显示的副图压成细线、把串入的副图撑高，
    // 叠加与压扁互相放大。开关是唯一口径：开=给高度，关=近零。
    const enabled: Record<number, boolean> = { 1: t.vol, 2: t.macd, 3: t.kdj, 4: t.rsi };
    const weightOf = (index: number): number => {
      if (index === 0) return 0; // 主图权重下面按副图总权重推导
      if (!enabled[index]) return 0.001;
      return index === 2 ? 1.25 : 1;
    };
    const subWeight = panes.reduce((sum, _pane, index) => sum + weightOf(index), 0);
    // 主图权重保底 4 份；副图全开时按副图总权重 1.5 倍，主图稳在六成。
    const mainWeight = Math.max(4, subWeight * 1.5);
    panes.forEach((pane, index) => {
      pane.setStretchFactor(index === 0 ? mainWeight : weightOf(index));
    });
    // 显式像素高度兜底：stretch 权重在容器高度刚变化/首帧高度未稳时
    // 不保证立刻按权重分配，副图会被压成底部细线（2026-12-27 截图）。
    // 按容器实际高度扣时间轴约 28px 后真实分配：开着的副图每格保底
    // 72px 可见高度，主图吃剩余；关着的压到 1px。高度不足时按权重缩放。
    const containerH = this.containerRef.current?.clientHeight ?? 0;
    if (containerH < 200) return;
    const usable = containerH - 28;
    const openSubs = [1, 2, 3, 4].filter((i) => enabled[i]);
    const subMin = 72;
    let subTotal = Math.round((usable * subWeight) / (mainWeight + subWeight));
    subTotal = Math.max(subTotal, Math.min(openSubs.length * subMin, Math.round(usable * 0.45)));
    const mainH = Math.max(160, usable - subTotal);
    subTotal = usable - mainH;
    panes.forEach((pane, index) => {
      const setHeight = (pane as { setHeight?: (h: number) => void }).setHeight;
      if (!setHeight) return;
      if (index === 0) setHeight.call(pane, mainH);
      else if (!enabled[index]) setHeight.call(pane, 1);
      else setHeight.call(pane, Math.max(48, Math.round((subTotal * weightOf(index)) / Math.max(subWeight, 0.001))));
    });
  }

  // ---------- 数据同步 ----------

  private updateData(force: boolean): void {
    if (!this.candleSeries || !this.chart) return;
    const candles = this.dedupedCandles();
    if (candles.length === 0) return;
    // 闸三：指纹未变跳过整图 setData，账户/活动推送不重绘。
    const fingerprint = this.fingerprint(candles);
    if (!force && fingerprint === this.lastFingerprint) return;
    // 实时 tick 快路径：只有最后一根在变（或新根追加）时用 series.update()
    // 只刷最后一根，K 线随每秒推送跳动；全量 setData 留给切换/指标开关等。
    if (!force && this.tryIncrementalUpdate(candles)) {
      this.lastFingerprint = fingerprint;
      return;
    }
    this.lastFingerprint = fingerprint;
    this.lastMetaKey = this.metaKey();
    this.candlesCache = candles;
    const closes = candles.map((c) => c.close);
    const macd = IndicatorService.macd(closes);
    const kdj = IndicatorService.kdj(candles);
    const rsi = IndicatorService.rsi(closes);
    this.indicatorCache = {
      ma20: IndicatorService.sma(closes, 20),
      ma60: IndicatorService.sma(closes, 60),
      ma120: IndicatorService.sma(closes, 120),
      ema20: IndicatorService.ema(closes, 20),
      ema50: IndicatorService.ema(closes, 50),
      ema100: IndicatorService.ema(closes, 100),
      macdDif: macd.dif, macdDea: macd.dea, macdHist: macd.hist,
      kdjK: kdj.k,
      rsi,
    };
    const toTime = (ts: number): UTCTimestamp => Math.floor(ts / 1000) as UTCTimestamp;
    // 非有限值（NaN/Infinity）喂给 setData 会触发库断言整图崩，统一在此过滤。
    const lineData = (values: Array<number | null>) =>
      values.flatMap((v, i) => (v === null || !Number.isFinite(v) ? [] : [{ time: toTime(candles[i]!.timestamp), value: v }]));
    this.applyPriceFormat(candles[candles.length - 1]!.close);
    this.candleSeries.setData(candles.map((c) => ({
      time: toTime(c.timestamp), open: c.open, high: c.high, low: c.low, close: c.close,
    })));
    this.volumeSeries?.setData(candles.map((c) => ({
      time: toTime(c.timestamp), value: c.volume,
      color: c.close >= c.open ? UP_DOWN[this.props.theme].upBar : UP_DOWN[this.props.theme].downBar, // 量柱与当根 K 线同色
    })));
    this.maSeries.ma20?.setData(lineData(this.indicatorCache.ma20));
    this.maSeries.ma60?.setData(lineData(this.indicatorCache.ma60));
    this.maSeries.ma120?.setData(lineData(this.indicatorCache.ma120));
    this.emaSeries.ema20?.setData(lineData(this.indicatorCache.ema20));
    this.emaSeries.ema50?.setData(lineData(this.indicatorCache.ema50));
    this.emaSeries.ema100?.setData(lineData(this.indicatorCache.ema100));
    this.macdSeries.dif?.setData(lineData(macd.dif));
    this.macdSeries.dea?.setData(lineData(macd.dea));
    this.macdSeries.hist?.setData(macd.hist.flatMap((v, i) => (v === null || !Number.isFinite(v) ? [] : [{
      time: toTime(candles[i]!.timestamp), value: v,
      color: v >= 0 ? UP_DOWN[this.props.theme].upBar : UP_DOWN[this.props.theme].downBar,
    }])));
    this.kdjSeries.k?.setData(lineData(kdj.k));
    this.kdjSeries.d?.setData(lineData(kdj.d));
    this.kdjSeries.j?.setData(lineData(kdj.j));
    this.rsiSeries?.setData(lineData(rsi));
    try { this.updatePriceLines(candles[candles.length - 1]!.close); }
    catch (err) { console.error("[MarketChart] 价格线更新失败，已跳过", err); }
    try { this.updateMarkers(candles); }
    catch (err) { console.error("[MarketChart] 订单标记更新失败，已跳过", err); }
    const firstTime = candles[0]!.timestamp;
    if (Math.abs(candles.length - this.lastFittedCount) > 5 || firstTime !== this.lastFittedFirstTime) {
      this.chart.timeScale().fitContent();
      // fitContent 把首根 K 线贴到左边缘，首个时间刻度以该点居中绘制，
      // 左半截会被 canvas 切掉（如「03-02」只剩「3-02」）。逻辑范围
      // 向左扩 4 根留白，首尾刻度完整显示；右侧已有 rightOffset。
      const range = this.chart.timeScale().getVisibleLogicalRange();
      if (range) {
        this.chart.timeScale().setVisibleLogicalRange({ from: range.from - 4, to: range.to });
      }
      this.lastFittedCount = candles.length;
      this.lastFittedFirstTime = firstTime;
    }
    this.applyPaneStretch();
    if (!this.hovering) this.scheduleReadout(this.buildReadout(candles.length - 1));
    this.redrawOverlay();
  }

  private fingerprint(candles: DashboardState["market"]["recentCandles"]): string {
    const last = candles[candles.length - 1]!;
    let hash = 0;
    for (const c of candles) hash = (hash * 31 + Math.round(c.close * 1e6)) | 0;
    const s = this.props.state;
    return [
      candles.length, candles[0]!.timestamp, last.timestamp, last.open, last.high, last.low,
      last.close, last.volume, hash, s.strategy.support, s.strategy.resistance,
      s.symbol, s.interval, s.strategy.buy, s.strategy.sell,
      s.orders.map((o) => `${o.id}:${o.timestamp}`).join(","),
    ].join("|");
  }

  /** 支撑/阻力/订单标记的组合键：这些变了要全量重绘价格线与标记，不走 tick 快路径。 */
  private metaKey(): string {
    const s = this.props.state;
    return [s.strategy.support, s.strategy.resistance, s.symbol, s.interval, s.strategy.buy, s.strategy.sell,
      s.orders.map((o) => `${o.id}:${o.timestamp}`).join(",")].join("|");
  }

  /**
   * 实时 tick 增量更新：与上一帧相比只有最后一根变化（未收盘 K 线每秒推送）
   * 或尾部追加一根新 K 线时，用 series.update() 只刷最后一根——价格/高低/量
   * 与最新价标签随 tick 跳动，指标线尾点同步。不满足条件（切换币种/周期、
   * 历史被修正、支撑阻力/订单变化）返回 false 交全量 setData。
   * 注意 update() 只接受 time >= 最后一根的时间，所以前缀必须逐根未变；
   * 上一根收盘终值若在新根追加时才变化，前缀校验会拦下走全量，不丢数据。
   */
  private tryIncrementalUpdate(candles: DashboardState["market"]["recentCandles"]): boolean {
    const cache = this.candlesCache;
    if (!this.candleSeries || cache.length === 0) return false;
    if (candles.length !== cache.length && candles.length !== cache.length + 1) return false;
    if (candles[0]!.timestamp !== cache[0]!.timestamp) return false;
    if (this.metaKey() !== this.lastMetaKey) return false;
    const prefix = candles.length === cache.length ? cache.length - 1 : cache.length;
    for (let i = 0; i < prefix; i += 1) {
      if (candles[i]!.timestamp !== cache[i]!.timestamp || candles[i]!.close !== cache[i]!.close) return false;
    }
    const last = candles[candles.length - 1]!;
    const toTime = (ts: number): UTCTimestamp => Math.floor(ts / 1000) as UTCTimestamp;
    const time = toTime(last.timestamp);
    const closes = candles.map((c) => c.close);
    const macd = IndicatorService.macd(closes);
    const kdj = IndicatorService.kdj(candles);
    const rsi = IndicatorService.rsi(closes);
    this.indicatorCache = {
      ma20: IndicatorService.sma(closes, 20),
      ma60: IndicatorService.sma(closes, 60),
      ma120: IndicatorService.sma(closes, 120),
      ema20: IndicatorService.ema(closes, 20),
      ema50: IndicatorService.ema(closes, 50),
      ema100: IndicatorService.ema(closes, 100),
      macdDif: macd.dif, macdDea: macd.dea, macdHist: macd.hist,
      kdjK: kdj.k,
      rsi,
    };
    this.candlesCache = candles;
    this.applyPriceFormat(last.close);
    this.candleSeries.update({ time, open: last.open, high: last.high, low: last.low, close: last.close });
    this.volumeSeries?.update({
      time, value: last.volume,
      color: last.close >= last.open ? UP_DOWN[this.props.theme].upBar : UP_DOWN[this.props.theme].downBar,
    });
    const tail = candles.length - 1;
    const updLine = (series: LineApi | null, values: Array<number | null>): void => {
      const v = values[tail];
      if (series && v !== null && v !== undefined && Number.isFinite(v)) series.update({ time, value: v });
    };
    updLine(this.maSeries.ma20, this.indicatorCache.ma20);
    updLine(this.maSeries.ma60, this.indicatorCache.ma60);
    updLine(this.maSeries.ma120, this.indicatorCache.ma120);
    updLine(this.emaSeries.ema20, this.indicatorCache.ema20);
    updLine(this.emaSeries.ema50, this.indicatorCache.ema50);
    updLine(this.emaSeries.ema100, this.indicatorCache.ema100);
    updLine(this.macdSeries.dif, macd.dif);
    updLine(this.macdSeries.dea, macd.dea);
    const hist = macd.hist[tail];
    if (this.macdSeries.hist && hist !== null && hist !== undefined && Number.isFinite(hist)) {
      this.macdSeries.hist.update({
        time, value: hist,
        color: hist >= 0 ? UP_DOWN[this.props.theme].upBar : UP_DOWN[this.props.theme].downBar,
      });
    }
    updLine(this.kdjSeries.k, kdj.k);
    updLine(this.kdjSeries.d, kdj.d);
    updLine(this.kdjSeries.j, kdj.j);
    updLine(this.rsiSeries, rsi);
    try { this.updatePriceLines(last.close); }
    catch (err) { console.error("[MarketChart] 价格线更新失败，已跳过", err); }
    if (!this.hovering) this.scheduleReadout(this.buildReadout(tail));
    this.redrawOverlay();
    return true;
  }

  /** 小币种精度：按价格量级定小数位与 minMove，轴标签不显示 0.00；大价格轴用紧凑 K 格式防截断。 */
  private applyPriceFormat(price: number): void {
    if (!this.candleSeries || price <= 0) return;
    const digits = price >= 10 ? 2 : price >= 1 ? 4 : Math.min(10, Math.max(4, -Math.floor(Math.log10(price)) + 3));
    if (digits === this.lastPriceDigits) return;
    this.lastPriceDigits = digits;
    this.candleSeries.applyOptions({
      priceFormat: {
        type: "custom",
        minMove: 10 ** -digits,
        formatter: (p: number) => (Math.abs(p) >= 10000 ? `${(p / 1000).toFixed(1)}K` : FormatService.price(p)),
      },
    });
  }

  private updatePriceLines(latestClose: number): void {
    if (!this.candleSeries) return;
    if (this.lastPriceLine) this.candleSeries.removePriceLine(this.lastPriceLine);
    const open = this.candlesCache[this.candlesCache.length - 1]?.open ?? latestClose;
    this.lastPriceLine = this.candleSeries.createPriceLine({
      price: latestClose, color: latestClose >= open ? UP_DOWN[this.props.theme].up : UP_DOWN[this.props.theme].down,
      lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "最新",
    });
    const { support, resistance } = this.props.state.strategy;
    if (this.supportLine) { this.candleSeries.removePriceLine(this.supportLine); this.supportLine = null; }
    if (this.resistanceLine) { this.candleSeries.removePriceLine(this.resistanceLine); this.resistanceLine = null; }
    if (support !== null) {
      this.supportLine = this.candleSeries.createPriceLine({
        price: support, color: UP_DOWN[this.props.theme].up, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: "支撑",
      });
    }
    if (resistance !== null) {
      this.resistanceLine = this.candleSeries.createPriceLine({
        price: resistance, color: UP_DOWN[this.props.theme].down, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: "阻力",
      });
    }
  }

  /**
   * 买卖点标记：真实成交（绿▲买入/红▼卖出，文案开多/平多/开空/平空+成交价）、
   * 回测模拟点（菱形，前缀「回测」）、当前策略信号（圆点，开关控制）、威廉分型。
   * 时间对齐与分类走 ChartTradeMarkers；当前 K 线内成交对齐最后一根，不再被过滤。
   */
  private updateMarkers(candles: DashboardState["market"]["recentCandles"]): void {
    if (!this.markers) return;
    const symbol = this.props.state.symbol;
    const interval = this.props.state.interval;
    const markers: SeriesMarker<UTCTimestamp>[] = [];
    const push = (point: TradeMarkerPoint): void => {
      const buy = point.side === "BUY";
      const isSignal = point.source === "signal";
      const isBacktest = point.source === "backtest";
      markers.push({
        time: Math.floor(point.candleTimestamp / 1000) as UTCTimestamp,
        position: buy ? "belowBar" : "aboveBar",
        shape: isSignal ? "circle" : isBacktest ? "square" : buy ? "arrowUp" : "arrowDown",
        color: isSignal ? "#e0a458" : buy ? UP_DOWN[this.props.theme].up : UP_DOWN[this.props.theme].down,
        // 成交点放大一档并带价格，一眼能定位买卖位置；信号/回测点小一档不遮挡 K 线。
        size: point.source === "live" ? 2 : 1.2,
        text: `${point.label} ${FormatService.price(point.price)}`,
      });
    };
    if (this.state.toggles.trades) {
      ChartTradeMarkers.livePoints(this.props.state.orders, candles, symbol).forEach(push);
      ChartTradeMarkers.backtestPoints(ChartTradeMarkers.loadBacktest(), candles, symbol, interval).forEach(push);
    }
    if (this.state.toggles.signals) {
      ChartTradeMarkers.signalPoints(this.props.state, candles).forEach(push);
    }
    // 威廉分型标记（开关控制）：只显示箭头不带文字，避免遮挡K线。
    // 上分型在K线上方画向下箭头（橙色），下分型在K线下方画向上箭头（青色），只画已确认分型。
    if (this.state.toggles.fractal) {
      const fractals = IndicatorService.fractals(candles);
      for (const i of fractals.up) markers.push({ time: Math.floor(candles[i]!.timestamp / 1000) as UTCTimestamp, position: "aboveBar", shape: "arrowDown", color: "#e0a458" });
      for (const i of fractals.down) markers.push({ time: Math.floor(candles[i]!.timestamp / 1000) as UTCTimestamp, position: "belowBar", shape: "arrowUp", color: "#0891b2" });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    this.markers.setMarkers(markers);
  }

  // ---------- 十字读数（闸二：同值守卫 + rAF 节流） ----------

  private handleCrosshairMove = (param: MouseEventParams): void => {
    if (!param.time || this.candlesCache.length === 0) {
      this.hovering = false;
      if (this.candlesCache.length > 0) this.scheduleReadout(this.buildReadout(this.candlesCache.length - 1));
      return;
    }
    this.hovering = true;
    const targetMs = Number(param.time) * 1000;
    const index = this.candlesCache.findIndex((c) => Math.floor(c.timestamp / 1000) * 1000 === targetMs);
    if (index >= 0) this.scheduleReadout(this.buildReadout(index));
  };

  private scheduleReadout(readout: ChartReadout): void {
    this.pendingReadout = readout;
    if (this.readoutRaf) return;
    this.readoutRaf = requestAnimationFrame(() => {
      this.readoutRaf = 0;
      const next = this.pendingReadout;
      this.pendingReadout = null;
      if (!next) return;
      const cur = this.state.readout;
      const same = cur !== null && (Object.keys(next) as Array<keyof ChartReadout>)
        .every((key) => cur[key] === next[key]);
      if (!same) this.setState({ readout: next });
    });
  }

  private buildReadout(index: number): ChartReadout {
    const candle = this.candlesCache[index]!;
    const ic = this.indicatorCache;
    return {
      time: candle.timestamp, open: candle.open, high: candle.high, low: candle.low,
      close: candle.close, volume: candle.volume,
      ma20: ic.ma20[index] ?? null, ma60: ic.ma60[index] ?? null, ma120: ic.ma120[index] ?? null,
      ema20: ic.ema20[index] ?? null, ema50: ic.ema50[index] ?? null, ema100: ic.ema100[index] ?? null,
      macdDif: ic.macdDif[index] ?? null, macdDea: ic.macdDea[index] ?? null, macdHist: ic.macdHist[index] ?? null,
      kdjK: ic.kdjK[index] ?? null, rsi: ic.rsi[index] ?? null,
    };
  }

  // ---------- 画线 ----------

  private syncDrawingsFromStorage(): void {
    const key = `${this.props.state.symbol}:${this.props.state.interval}`;
    if (key === this.drawingKey) return;
    this.drawingKey = key;
    this.drawingLayer.cancelDraft();
    this.setState({
      drawings: ChartDrawingStore.load(this.props.state.symbol, this.props.state.interval),
      selectedId: null, tool: "none",
    });
  }

  private persistDrawings(items: ChartDrawingItem[]): void {
    ChartDrawingStore.save(this.props.state.symbol, this.props.state.interval, items);
  }

  /** overlay 点击放置画线点；坐标经图表坐标系换算成时间+价格存储。 */
  private handleOverlayClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    if (this.state.tool === "none") return;
    const rect = event.currentTarget.getBoundingClientRect();
    const point = this.drawingLayer.pointFromPixel(event.clientX - rect.left, event.clientY - rect.top);
    if (!point) return;
    if (this.state.tool === "horizontal") {
      const items = [...this.state.drawings, {
        id: ChartDrawingStore.createId(), kind: "horizontal" as const, p1: point, p2: null, color: DRAW_COLOR,
      }];
      this.persistDrawings(items);
      this.setState({ drawings: items, tool: "none" });
    } else if (!this.drawingLayer.draftPoint) {
      this.drawingLayer.draftPoint = point;
      this.redrawOverlay();
    } else {
      const items = [...this.state.drawings, {
        id: ChartDrawingStore.createId(), kind: "trend" as const,
        p1: this.drawingLayer.draftPoint, p2: point, color: DRAW_COLOR,
      }];
      this.drawingLayer.cancelDraft();
      this.persistDrawings(items);
      this.setState({ drawings: items, tool: "none" });
    }
  };

  private handleOverlayMove = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    if (!this.drawingLayer.draftPoint) return;
    const rect = event.currentTarget.getBoundingClientRect();
    this.drawingLayer.draftCursor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    this.redrawOverlay();
  };

  private handleContextMenu = (event: React.MouseEvent): void => {
    if (this.state.tool !== "none") {
      event.preventDefault();
      this.cancelDrawing();
    }
  };

  private cancelDrawing(): void {
    this.drawingLayer.cancelDraft();
    this.setState({ tool: "none", selectedId: null });
    this.redrawOverlay();
  }

  /** 非画线模式点击图表：命中画线则选中（Delete 删除），点空白取消选中。 */
  private handleChartClick = (param: MouseEventParams): void => {
    if (this.state.tool !== "none" || !param.point) return;
    const hit = this.drawingLayer.hitTest(this.state.drawings, param.point.x, param.point.y);
    if (hit !== this.state.selectedId) this.setState({ selectedId: hit });
  };

  private redrawOverlay = (): void => {
    this.drawingLayer.redraw(this.state.drawings, this.state.selectedId);
  };

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      if (this.state.tool !== "none" || this.state.selectedId) this.cancelDrawing();
    } else if ((event.key === "Delete" || event.key === "Backspace") && this.state.selectedId) {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const items = this.state.drawings.filter((d) => d.id !== this.state.selectedId);
      this.persistDrawings(items);
      this.setState({ drawings: items, selectedId: null });
    }
  };

  // ---------- 工具栏回调 / 全屏 ----------

  private handleToggle = (key: keyof IndicatorToggles): void => {
    const toggles = { ...this.state.toggles, [key]: !this.state.toggles[key] };
    try { localStorage.setItem(TOGGLE_STORAGE_KEY, JSON.stringify(toggles)); } catch { /* 静默 */ }
    this.setState({ toggles });
  };

  private handleToolChange = (tool: DrawingTool): void => {
    this.drawingLayer.cancelDraft();
    this.setState({ tool, selectedId: null });
    this.redrawOverlay();
  };

  private handleClearDrawings = (): void => {
    this.persistDrawings([]);
    this.setState({ drawings: [], selectedId: null });
  };

  private handleFullscreen = (): void => {
    const wrap = this.wrapRef.current;
    if (!wrap) return;
    // 全屏可能被浏览器拒绝（无用户手势/iframe 权限），吞掉 rejection 不冒泡成未处理异常。
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void wrap.requestFullscreen().catch(() => undefined);
  };

  private handleFullscreenChange = (): void => {
    // 全屏进出后容器尺寸变化，ResizeObserver 会同步图表；这里补一帧 overlay 重绘。
    requestAnimationFrame(() => this.redrawOverlay());
  };

  // ---------- 工具 ----------

  private dedupedCandles(): DashboardState["market"]["recentCandles"] {
    // 按「秒」去重而不是毫秒：库的时间轴是秒级 UTCTimestamp，同一秒内两根
    // （如 latestCandle 与历史最后一根毫秒不同）floor 后同 time，setData 会
    // 断言 data must be asc ordered 直接抛错整图崩——这是最可能的崩溃源。
    // 同时过滤非有限 OHLCV/时间戳的坏数据，宁可少一根也不能崩图。
    const bySecond = new Map<number, DashboardState["market"]["recentCandles"][number]>();
    const put = (candle: DashboardState["market"]["recentCandles"][number]): void => {
      const ok = [candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume]
        .every((v) => Number.isFinite(v));
      if (!ok || candle.timestamp <= 0) return;
      bySecond.set(Math.floor(candle.timestamp / 1000), candle);
    };
    for (const candle of this.props.state.market.recentCandles) put(candle);
    const latest = this.props.state.market.latestCandle;
    if (latest) put(latest);
    return [...bySecond.values()].sort((a, b) => a.timestamp - b.timestamp);
  }

  private static formatLocalTime(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 横轴刻度按周期自适应：1M 年月、1w/1d 月-日、1h 月-日+时、分钟级时:分（零点显月-日）。 */
  private formatTick(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    const interval = this.props.state.interval;
    if (interval === "1M") return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    if (interval === "1w" || interval === "1d") return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (interval === "1h") return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
    if (d.getHours() === 0 && d.getMinutes() === 0) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 图例计数：当前币种+周期范围内画了几个成交点；为 0 时说明是无订单还是不在范围内。 */
  private markerLegendText(): string {
    const candles = this.props.state.market.recentCandles;
    const orders = this.props.state.orders.filter((o) => !o.symbol || o.symbol === this.props.state.symbol);
    const live = ChartTradeMarkers.livePoints(orders, candles, this.props.state.symbol).length;
    const backtest = ChartTradeMarkers.backtestPoints(
      ChartTradeMarkers.loadBacktest(), candles, this.props.state.symbol, this.props.state.interval).length;
    if (live === 0 && orders.length === 0) return "暂无成交记录，有真实成交后自动显示";
    if (live === 0) return `当前 K 线范围内暂无成交点（该币种订单 ${orders.length} 笔，切换周期/币种后按范围过滤）`;
    return `当前范围成交点 ${live} 个${backtest > 0 ? ` · 回测点 ${backtest} 个` : ""}`;
  }

  public render(): ReactElement {
    const empty = this.props.state.market.recentCandles.length === 0;
    const readout = this.state.readout;
    const t = this.state.toggles;
    const changePct = readout && readout.open !== 0 ? ((readout.close - readout.open) / readout.open) * 100 : null;
    const up = (changePct ?? 0) >= 0;
    return (
      <div ref={this.wrapRef} className="chart-wrap" onContextMenu={this.handleContextMenu}>
        <ChartToolbar
          toggles={t}
          tool={this.state.tool}
          hasDrawings={this.state.drawings.length > 0}
          onToggle={this.handleToggle}
          onToolChange={this.handleToolChange}
          onClearDrawings={this.handleClearDrawings}
          onFullscreen={this.handleFullscreen}
        />
        {/* 读数条：OHLC + 涨跌 + 量 + 已开启指标当前值（与线同色） */}
        <div className="chart-readout">
          {readout ? (
            <>
              <span className="muted">{MarketChart.formatLocalTime(readout.time)}</span>
              <span>开 <b>{FormatService.price(readout.open)}</b></span>
              <span>高 <b>{FormatService.price(readout.high)}</b></span>
              <span>低 <b>{FormatService.price(readout.low)}</b></span>
              <span>收 <b className={up ? "up" : "down"}>{FormatService.price(readout.close)}</b></span>
              <span className={up ? "up" : "down"}>{changePct === null ? "--" : FormatService.percent(changePct)}</span>
              {t.vol && <span className="muted">量 {FormatService.quantity(readout.volume)}</span>}
              {t.ma && <span style={{ color: MA_COLORS.ma20 }}>MA20 {FormatService.price(readout.ma20)}</span>}
              {t.ma && <span style={{ color: MA_COLORS.ma60 }}>MA60 {FormatService.price(readout.ma60)}</span>}
              {t.ma && <span style={{ color: MA_COLORS.ma120 }}>MA120 {FormatService.price(readout.ma120)}</span>}
              {t.ema && <span style={{ color: EMA_COLORS.ema20 }}>EMA20 {FormatService.price(readout.ema20)}</span>}
              {t.ema && <span style={{ color: EMA_COLORS.ema50 }}>EMA50 {FormatService.price(readout.ema50)}</span>}
              {t.ema && <span style={{ color: EMA_COLORS.ema100 }}>EMA100 {FormatService.price(readout.ema100)}</span>}
              {t.macd && <span style={{ color: MACD_COLORS[this.props.theme].dif }}>DIF {readout.macdDif === null ? "--" : readout.macdDif.toFixed(2)}</span>}
              {t.macd && <span style={{ color: MACD_COLORS[this.props.theme].dea }}>DEA {readout.macdDea === null ? "--" : readout.macdDea.toFixed(2)}</span>}
              {t.macd && <span className={(readout.macdHist ?? 0) >= 0 ? "up" : "down"}>MACD柱 {readout.macdHist === null ? "--" : readout.macdHist.toFixed(2)}</span>}
              {t.kdj && <span style={{ color: KDJ_COLORS[this.props.theme].k }}>KDJ-K {readout.kdjK === null ? "--" : readout.kdjK.toFixed(1)}</span>}
              {t.rsi && <span style={{ color: RSI_COLOR }}>RSI {readout.rsi === null ? "--" : readout.rsi.toFixed(1)}</span>}
            </>
          ) : (
            <span className="muted">暂无 K 线数据</span>
          )}
        </div>
        {t.trades && (
          <div className="chart-marker-legend">
            <span className="up">▲ 买入成交（开多/平空）</span>
            <span className="down">▼ 卖出成交（平多/开空）</span>
            <span className="muted">■ 回测模拟点</span>
            {t.signals && <span style={{ color: "#e0a458" }}>● 策略信号（不等于下单）</span>}
            <span className="muted">{this.markerLegendText()}</span>
            {ChartTradeMarkers.loadBacktest() && (
              <button type="button" className="chart-marker-clear" onClick={() => ChartTradeMarkers.clearBacktest()}>
                清除回测标记
              </button>
            )}
          </div>
        )}
        {/* 内层画布舞台用独立类名，不与总览外层 chart-stage-wrap 共用，
            避免两层 flex 互相撑宽把 canvas 推出卡片截断轴标签 */}
        <div className="chart-canvas-stage">
          <div ref={this.containerRef} className="chart-box" />
          <canvas
            ref={this.overlayRef}
            className={`chart-overlay${this.state.tool !== "none" ? " drawing" : ""}`}
            onClick={this.handleOverlayClick}
            onMouseMove={this.handleOverlayMove}
          />
        </div>
        {empty && <div className="empty">暂无 K 线数据（行情未连接或正在加载）</div>}
      </div>
    );
  }
}
