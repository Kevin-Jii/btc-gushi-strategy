/**
 * ChartDrawingLayer —— 图表画线 overlay 渲染层。
 * 职责：在图表上方的 canvas 上绘制水平线/趋势线（含选中态、水平线价格标签、
 * 趋势线草稿预览），并做像素命中检测与点击坐标→时间/价格换算。
 * 坐标每次重绘时经 lightweight-charts 坐标系实时投影，缩放/滚动天然跟随；
 * 数据模型与持久化在 ChartDrawing.ts，交互状态由 MarketChart 持有。
 */
import type { IChartApi, ISeriesApi, UTCTimestamp } from "lightweight-charts";
import { FormatService } from "../services/FormatService.js";
import { ChartDrawingStore } from "./ChartDrawing.js";
import type { ChartDrawingItem, DrawingPoint } from "./ChartDrawing.js";

export const DRAW_COLOR = "#e0a458";

interface DrawingLayerDeps {
  chart: () => IChartApi | null;
  series: () => ISeriesApi<"Candlestick"> | null;
  canvas: () => HTMLCanvasElement | null;
  container: () => HTMLDivElement | null;
}

export class ChartDrawingLayer {
  /** 趋势线草稿：第一点（时间+价格）与鼠标像素位置。 */
  public draftPoint: DrawingPoint | null = null;
  public draftCursor: { x: number; y: number } | null = null;

  public constructor(private readonly deps: DrawingLayerDeps) {}

  public cancelDraft(): void {
    this.draftPoint = null;
    this.draftCursor = null;
  }

  /** 点击像素坐标换算成画线点（时间秒 + 价格）；点在轴外返回 null。 */
  public pointFromPixel(x: number, y: number): DrawingPoint | null {
    const chart = this.deps.chart();
    const series = this.deps.series();
    if (!chart || !series) return null;
    const time = chart.timeScale().coordinateToTime(x);
    const price = series.coordinateToPrice(y);
    if (time === null || price === null) return null;
    return { time: Number(time), price };
  }

  /** 命中检测：返回距点击像素 6px 内的最上层画线 id，未命中返回 null。 */
  public hitTest(drawings: ChartDrawingItem[], x: number, y: number): string | null {
    const width = this.deps.container()?.clientWidth ?? 0;
    for (let i = drawings.length - 1; i >= 0; i -= 1) {
      const item = drawings[i]!;
      const seg = this.segment(item, width);
      if (seg && ChartDrawingStore.distanceToSegment(x, y, seg[0], seg[1], seg[2], seg[3]) <= 6) {
        return item.id;
      }
    }
    return null;
  }

  /** 画线投影为像素线段；端点不在可见坐标系内返回 null（水平线横贯全宽）。 */
  private segment(item: ChartDrawingItem, width: number): [number, number, number, number] | null {
    const chart = this.deps.chart();
    const series = this.deps.series();
    if (!chart || !series) return null;
    const y1 = series.priceToCoordinate(item.p1.price);
    if (y1 === null) return null;
    if (item.kind === "horizontal") return [0, y1, width, y1];
    if (!item.p2) return null;
    const x1 = chart.timeScale().timeToCoordinate(item.p1.time as UTCTimestamp);
    const x2 = chart.timeScale().timeToCoordinate(item.p2.time as UTCTimestamp);
    const y2 = series.priceToCoordinate(item.p2.price);
    if (x1 === null || x2 === null || y2 === null) return null;
    return [x1, y1, x2, y2];
  }

  /** 全量重绘 overlay：缩放/滚动/数据/尺寸/选中变化时调用。 */
  public redraw(drawings: ChartDrawingItem[], selectedId: string | null): void {
    // overlay 只是画线层：任何投影/绘制异常只丢画线显示，绝不冒泡崩整图。
    try { this.redrawUnsafe(drawings, selectedId); }
    catch (err) { console.error("[ChartDrawingLayer] 画线重绘失败，已跳过", err); }
  }

  private redrawUnsafe(drawings: ChartDrawingItem[], selectedId: string | null): void {
    const canvas = this.deps.canvas();
    const container = this.deps.container();
    if (!canvas || !container) return;
    const width = container.clientWidth;
    const height = container.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    for (const item of drawings) {
      const seg = this.segment(item, width);
      if (!seg) continue;
      const selected = item.id === selectedId;
      ctx.strokeStyle = item.color;
      ctx.lineWidth = selected ? 2 : 1.2;
      ctx.setLineDash(item.kind === "horizontal" ? [6, 4] : []);
      ctx.beginPath();
      ctx.moveTo(seg[0], seg[1]);
      ctx.lineTo(seg[2], seg[3]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (selected) {
        ctx.fillStyle = item.color;
        for (const [cx, cy] of [[seg[0], seg[1]], [seg[2], seg[3]]] as Array<[number, number]>) {
          ctx.beginPath();
          ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (item.kind === "horizontal") {
        ctx.fillStyle = item.color;
        ctx.font = "11px -apple-system, 'PingFang SC', sans-serif";
        ctx.textAlign = "right";
        ctx.fillText(FormatService.price(item.p1.price), width - 64, seg[1] - 4);
      }
    }
    // 趋势线草稿：第一点到鼠标的虚线预览。
    const chart = this.deps.chart();
    const series = this.deps.series();
    if (this.draftPoint && this.draftCursor && chart && series) {
      const x1 = chart.timeScale().timeToCoordinate(this.draftPoint.time as UTCTimestamp);
      const y1 = series.priceToCoordinate(this.draftPoint.price);
      if (x1 !== null && y1 !== null) {
        ctx.strokeStyle = DRAW_COLOR;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(this.draftCursor.x, this.draftCursor.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }
}
