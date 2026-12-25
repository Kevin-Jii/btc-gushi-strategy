/**
 * MarketChart —— 专业 K 线图表组件（lightweight-charts v5）。
 * 职责：大图展示蜡烛 + 成交量副图 + MA20/MA60/MA120 均线（与葛氏策略口径一致），
 * 十字光标 OHLC/涨跌幅/均线读数、最新价线、支撑/阻力虚线、千分位价格与本地时区时间。
 * 数据来自 DashboardState.market.recentCandles（/api/state 快照 + /ws 增量），
 * 组件只做展示、不请求接口；周期/标的切换在页面层完成，图表随状态推送更新。
 * 协作：被 pages/OverviewPage 引用，占总览页主要面积。
 *
 * 为什么用 class 生命周期管理图表：lightweight-charts 是命令式 API，
 * 图表实例必须在挂载时创建、卸载时销毁、数据变化时 setData，
 * class 的 componentDidMount/DidUpdate/WillUnmount 正好一一对应。
 */
import { Component, createRef } from "react";
import type { ReactElement } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
} from "lightweight-charts";
import type {
  IChartApi,
  IPriceLine,
  ISeriesApi,
  MouseEventParams,
  UTCTimestamp,
} from "lightweight-charts";
import type { DashboardState } from "../../../src/dashboard/dashboard-types.js";
import { FormatService } from "../services/FormatService.js";

interface MarketChartProps {
  state: DashboardState;
  theme: "light" | "dark";
}

/** 十字光标读数：悬停哪根 K 线就显示哪根，未悬停时显示最新一根。 */
interface ChartReadout {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ma20: number | null;
  ma60: number | null;
  ma120: number | null;
}

interface MarketChartState {
  readout: ChartReadout | null;
}

/** 均线配色：与毛玻璃主题协调，MA20 蓝 / MA60 橙 / MA120 紫，图例与线条同色。 */
// 均线/涨跌色：深浅共用一档降饱和色，深色下不荧光、浅色下可读
const MA_COLORS = { ma20: "#4d9fff", ma60: "#e0a458", ma120: "#b18ce0" } as const;
const UP_COLOR = "#4cc38a";
const DOWN_COLOR = "#f26d6d";

export class MarketChart extends Component<MarketChartProps, MarketChartState> {
  private readonly containerRef = createRef<HTMLDivElement>();
  private chart: IChartApi | null = null;
  private candleSeries: ISeriesApi<"Candlestick"> | null = null;
  private volumeSeries: ISeriesApi<"Histogram"> | null = null;
  private maSeries: Record<"ma20" | "ma60" | "ma120", ISeriesApi<"Line"> | null> = {
    ma20: null, ma60: null, ma120: null,
  };
  private resizeObserver: ResizeObserver | null = null;
  /** 最新价线与支撑/阻力线：价格变化时先移除旧线再画新线，避免残线堆叠。 */
  private lastPriceLine: IPriceLine | null = null;
  private supportLine: IPriceLine | null = null;
  private resistanceLine: IPriceLine | null = null;
  /** 上次已绘制的 K 线数量与首根时间，用于判断是否需要 fitContent（切换标的/周期才重置缩放）。 */
  private lastFittedCount = 0;
  private lastFittedFirstTime = 0;
  /** 当前全部 K 线与均线缓存，供十字光标回调按时间查读数。 */
  private candlesCache: DashboardState["market"]["recentCandles"] = [];
  private maCache: Record<"ma20" | "ma60" | "ma120", Array<number | null>> = {
    ma20: [], ma60: [], ma120: [],
  };

  public state: MarketChartState = { readout: null };
  /** 是否正悬停十字光标：悬停时读数锁定悬停根，未悬停时读数跟随最新价跳动。 */
  private hovering = false;

  public componentDidMount(): void {
    const container = this.containerRef.current;
    if (!container) return;
    const dark = this.props.theme === "dark";
    this.chart = createChart(container, {
      autoSize: false,
      width: container.clientWidth,
      height: container.clientHeight || 600,
      layout: {
        background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" },
        textColor: dark ? "rgba(235,235,245,0.72)" : "#6e6e73",
        fontFamily: "-apple-system, 'SF Pro Text', 'PingFang SC', sans-serif",
        fontSize: 12,
      },
      grid: {
        vertLines: { color: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)" },
        horzLines: { color: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)" },
      },
      // 十字光标吸附到 K 线收盘价，读数更稳；标签底色跟随主题。
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { color: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.3)", labelBackgroundColor: dark ? "#3a3f52" : "#636366" },
        horzLine: { color: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.3)", labelBackgroundColor: dark ? "#3a3f52" : "#636366" },
      },
      // 价格千分位 + 两位小数；时间按本地时区显示（图表库默认 UTC，必须显式转换）。
      localization: {
        locale: "zh-CN",
        priceFormatter: (price: number) => FormatService.price(price),
        timeFormatter: (time: UTCTimestamp) => MarketChart.formatLocalTime(Number(time) * 1000),
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderVisible: false,
        rightOffset: 6,
        tickMarkFormatter: (time: UTCTimestamp) => MarketChart.formatTick(Number(time) * 1000),
      },
      rightPriceScale: {
        borderVisible: false,
        // 顶部留白给均线图例，底部留给成交量副图，避免蜡烛与量柱重叠。
        scaleMargins: { top: 0.08, bottom: 0.22 },
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
    });
    this.candleSeries = this.chart.addSeries(CandlestickSeries, {
      upColor: UP_COLOR, downColor: DOWN_COLOR,
      wickUpColor: UP_COLOR, wickDownColor: DOWN_COLOR, borderVisible: false,
      // 最新价标签常显在右侧价格轴，配合下方最新价虚线。
      lastValueVisible: true,
      priceLineVisible: false,
    });
    // 成交量副图：独立价格轴叠加在底部 18% 区域，涨绿跌红半透明，不抢蜡烛视觉。
    this.volumeSeries = this.chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.chart.priceScale("volume").applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
      visible: false,
    });
    (Object.keys(MA_COLORS) as Array<keyof typeof MA_COLORS>).forEach((key) => {
      this.maSeries[key] = this.chart!.addSeries(LineSeries, {
        color: MA_COLORS[key],
        lineWidth: key === "ma20" ? 1 : 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
    });
    this.chart.subscribeCrosshairMove(this.handleCrosshairMove);
    // 容器尺寸变化（侧栏折叠、窗口缩放）时同步图表宽高，否则图表会溢出或留白。
    this.resizeObserver = new ResizeObserver(() => {
      if (this.chart && container.clientWidth > 0 && container.clientHeight > 0) {
        this.chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
      }
    });
    this.resizeObserver.observe(container);
    this.updateData();
  }

  public componentDidUpdate(prevProps: MarketChartProps): void {
    if (prevProps.theme !== this.props.theme && this.chart) {
      const dark = this.props.theme === "dark";
      this.chart.applyOptions({
        layout: { background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" }, textColor: dark ? "rgba(235,235,245,0.72)" : "#6e6e73" },
        grid: {
          vertLines: { color: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)" },
          horzLines: { color: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)" },
        },
      });
    }
    this.updateData();
  }

  public componentWillUnmount(): void {
    this.resizeObserver?.disconnect();
    this.chart?.unsubscribeCrosshairMove(this.handleCrosshairMove);
    this.chart?.remove();
    this.chart = null;
  }

  /**
   * 十字光标移动回调：按悬停时间查 K 线与均线，更新顶部读数条；
   * 鼠标离开图表时回落到最新一根，保证读数条永远有值。
   */
  private handleCrosshairMove = (param: MouseEventParams): void => {
    if (!param.time || this.candlesCache.length === 0) {
      this.hovering = false;
      this.setReadoutToLatest();
      return;
    }
    this.hovering = true;
    const targetMs = Number(param.time) * 1000;
    const index = this.candlesCache.findIndex((c) => Math.floor(c.timestamp / 1000) * 1000 === targetMs);
    if (index < 0) return;
    this.setState({ readout: this.buildReadout(index) });
  };

  /** 把状态里的 K 线同步到图表（蜡烛/量/三均线/价线），实时推送不重置用户缩放。 */
  private updateData(): void {
    if (!this.candleSeries || !this.volumeSeries || !this.chart) return;
    const candles = this.dedupedCandles();
    if (candles.length === 0) return;
    this.candlesCache = candles;
    const closes = candles.map((c) => c.close);
    this.maCache = {
      ma20: this.movingAverage(closes, 20),
      ma60: this.movingAverage(closes, 60),
      ma120: this.movingAverage(closes, 120),
    };
    const toTime = (timestamp: number): UTCTimestamp => Math.floor(timestamp / 1000) as UTCTimestamp;
    this.candleSeries.setData(candles.map((c) => ({
      time: toTime(c.timestamp), open: c.open, high: c.high, low: c.low, close: c.close,
    })));
    this.volumeSeries.setData(candles.map((c) => ({
      time: toTime(c.timestamp),
      value: c.volume,
      color: c.close >= c.open ? "rgba(76,195,138,0.42)" : "rgba(242,109,109,0.42)",
    })));
    (Object.keys(MA_COLORS) as Array<keyof typeof MA_COLORS>).forEach((key) => {
      this.maSeries[key]?.setData(this.maCache[key]
        .flatMap((value, index) => (value === null ? [] : [{ time: toTime(candles[index]!.timestamp), value }])));
    });
    this.updatePriceLines(candles[candles.length - 1]!.close);
    // 切换标的/周期（数量或首根时间大变）才 fitContent，实时同根更新保持缩放。
    const firstTime = candles[0]!.timestamp;
    if (Math.abs(candles.length - this.lastFittedCount) > 5 || firstTime !== this.lastFittedFirstTime) {
      this.chart.timeScale().fitContent();
      this.lastFittedCount = candles.length;
      this.lastFittedFirstTime = firstTime;
    }
    if (!this.hovering) this.setReadoutToLatest();
  }

  /** 最新价虚线 + 策略支撑/阻力虚线；每次更新先移除旧线，防止价线残留堆叠。 */
  private updatePriceLines(latestClose: number): void {
    if (!this.candleSeries) return;
    if (this.lastPriceLine) this.candleSeries.removePriceLine(this.lastPriceLine);
    this.lastPriceLine = this.candleSeries.createPriceLine({
      price: latestClose,
      color: latestClose >= (this.candlesCache[this.candlesCache.length - 1]?.open ?? latestClose) ? UP_COLOR : DOWN_COLOR,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "最新",
    });
    const { support, resistance } = this.props.state.strategy;
    if (this.supportLine) { this.candleSeries.removePriceLine(this.supportLine); this.supportLine = null; }
    if (this.resistanceLine) { this.candleSeries.removePriceLine(this.resistanceLine); this.resistanceLine = null; }
    if (support !== null) {
      this.supportLine = this.candleSeries.createPriceLine({
        price: support, color: "#4cc38a", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: "支撑",
      });
    }
    if (resistance !== null) {
      this.resistanceLine = this.candleSeries.createPriceLine({
        price: resistance, color: "#f26d6d", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: "阻力",
      });
    }
  }

  private setReadoutToLatest(): void {
    if (this.candlesCache.length === 0) return;
    const readout = this.buildReadout(this.candlesCache.length - 1);
    if (this.state.readout?.time !== readout.time || this.state.readout?.close !== readout.close) {
      this.setState({ readout });
    }
  }

  private buildReadout(index: number): ChartReadout {
    const candle = this.candlesCache[index]!;
    return {
      time: candle.timestamp,
      open: candle.open, high: candle.high, low: candle.low, close: candle.close,
      volume: candle.volume,
      ma20: this.maCache.ma20[index] ?? null,
      ma60: this.maCache.ma60[index] ?? null,
      ma120: this.maCache.ma120[index] ?? null,
    };
  }

  /** 按时间戳去重并排序：WS 推送可能重复发送同一根未收盘 K 线，图表库要求时间严格递增。 */
  private dedupedCandles(): DashboardState["market"]["recentCandles"] {
    const byTime = new Map<number, DashboardState["market"]["recentCandles"][number]>();
    for (const candle of this.props.state.market.recentCandles) byTime.set(candle.timestamp, candle);
    const latest = this.props.state.market.latestCandle;
    if (latest) byTime.set(latest.timestamp, latest);
    return [...byTime.values()].sort((a, b) => a.timestamp - b.timestamp);
  }

  /** 简单移动平均；不足周期处返回 null，图表上留空而不是画假线。 */
  private movingAverage(values: number[], period: number): Array<number | null> {
    const result: Array<number | null> = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
      sum += values[i]!;
      if (i >= period) sum -= values[i - period]!;
      if (i >= period - 1) result[i] = sum / period;
    }
    return result;
  }

  /** 本地时区完整时间（十字光标标签用）。 */
  private static formatLocalTime(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 时间轴刻度：本地时区月-日 时:分，跨年时带年份。 */
  private static formatTick(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return d.getHours() === 0 && d.getMinutes() === 0 ? base : `${base} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  public render(): ReactElement {
    const empty = this.props.state.market.recentCandles.length === 0;
    const readout = this.state.readout;
    const changePct = readout && readout.open !== 0 ? ((readout.close - readout.open) / readout.open) * 100 : null;
    const up = (changePct ?? 0) >= 0;
    return (
      <div className="chart-wrap">
        {/* 读数条：时间 + OHLC + 涨跌幅 + 量 + 三均线值，悬停十字光标时随之变化 */}
        <div className="chart-readout">
          {readout ? (
            <>
              <span className="muted">{MarketChart.formatLocalTime(readout.time)}</span>
              <span>开 <b>{FormatService.price(readout.open)}</b></span>
              <span>高 <b>{FormatService.price(readout.high)}</b></span>
              <span>低 <b>{FormatService.price(readout.low)}</b></span>
              <span>收 <b className={up ? "up" : "down"}>{FormatService.price(readout.close)}</b></span>
              <span className={up ? "up" : "down"}>{changePct === null ? "--" : FormatService.percent(changePct)}</span>
              <span className="muted">量 {FormatService.quantity(readout.volume)}</span>
              <span style={{ color: MA_COLORS.ma20 }}>MA20 {FormatService.price(readout.ma20)}</span>
              <span style={{ color: MA_COLORS.ma60 }}>MA60 {FormatService.price(readout.ma60)}</span>
              <span style={{ color: MA_COLORS.ma120 }}>MA120 {FormatService.price(readout.ma120)}</span>
            </>
          ) : (
            <span className="muted">暂无 K 线数据</span>
          )}
        </div>
        <div ref={this.containerRef} className="chart-box" />
        {empty && <div className="empty">暂无 K 线数据（行情未连接或正在加载）</div>}
      </div>
    );
  }
}
