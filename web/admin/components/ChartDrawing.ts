/**
 * ChartDrawing —— 图表画线的数据模型与持久化。
 * 职责：水平线/趋势线的数据结构、按「币种+周期」存取 localStorage、命中检测几何。
 * 渲染与交互在 MarketChart 的 overlay canvas 里完成，本文件不碰 DOM 图表实例。
 * 坐标存「时间(秒)+价格」而不是像素，缩放/滚动后由图表坐标系重新投影，天然跟随。
 */
export type DrawingTool = "none" | "horizontal" | "trend";

export interface DrawingPoint {
  /** K 线时间，秒（与 lightweight-charts UTCTimestamp 一致）。 */
  time: number;
  price: number;
}

export interface ChartDrawingItem {
  id: string;
  kind: "horizontal" | "trend";
  /** 水平线只用 p1.price；趋势线用 p1/p2 两点。 */
  p1: DrawingPoint;
  p2: DrawingPoint | null;
  color: string;
}

const STORAGE_PREFIX = "chart-drawings:";

export class ChartDrawingStore {
  /** 读取某币种+周期的画线；数据损坏时返回空数组而不是抛错崩图。 */
  public static load(symbol: string, interval: string): ChartDrawingItem[] {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + symbol + ":" + interval);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(ChartDrawingStore.isValid);
    } catch {
      return [];
    }
  }

  public static save(symbol: string, interval: string, items: ChartDrawingItem[]): void {
    try {
      localStorage.setItem(STORAGE_PREFIX + symbol + ":" + interval, JSON.stringify(items));
    } catch {
      // 存储满/隐私模式时静默失败，画线仍在内存中可用，不打扰交易界面。
    }
  }

  public static createId(): string {
    return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  private static isValid(item: unknown): item is ChartDrawingItem {
    if (typeof item !== "object" || item === null) return false;
    const it = item as Partial<ChartDrawingItem>;
    // 数值必须有限：NaN/Infinity 坐标投影时会污染 overlay 绘制。
    const finitePoint = (pt: Partial<DrawingPoint> | null | undefined): boolean =>
      typeof pt?.time === "number" && Number.isFinite(pt.time) &&
      typeof pt?.price === "number" && Number.isFinite(pt.price);
    return (
      typeof it.id === "string" &&
      (it.kind === "horizontal" || it.kind === "trend") &&
      finitePoint(it.p1) &&
      (it.p2 === null || it.p2 === undefined || finitePoint(it.p2)) &&
      typeof it.color === "string"
    );
  }

  /** 点到线段的像素距离，命中检测用（阈值由调用方定，如 6px）。 */
  public static distanceToSegment(
    px: number, py: number, x1: number, y1: number, x2: number, y2: number,
  ): number {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return Math.hypot(px - cx, py - cy);
  }
}
