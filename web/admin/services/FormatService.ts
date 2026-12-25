/**
 * FormatService —— 数字/时间格式化工具（服务层，静态方法集合）。
 * 职责：统一全站价格、金额、盈亏、百分比、时间的显示口径；
 * 空值/非法值一律显示 "--"，避免把 0 或 NaN 误读成真实行情。
 */
export class FormatService {
  /**
   * 价格小数位按量级自适应：任意币种都不能被固定 2 位小数吞成 0.00
   * （PEPE 等小价格约 0.00001，2 位小数直接显示 0.00，等于没价格）。
   * 口径：>=10 显示 2 位（BTC/ETH/SOL 与交易所一致）；1~10 显示 4 位（XRP/DOGE）；
   * <1 按有效数字推导（约 5 位有效数字，上限 10 位小数），保证首位非零数字后还有精度。
   * 图表轴精度也用同一口径（MarketChart 调 priceDigits 设置 priceFormat）。
   */
  public static priceDigits(value: number): number {
    const abs = Math.abs(value);
    if (!Number.isFinite(abs) || abs === 0) return 2;
    if (abs >= 10) return 2;
    if (abs >= 1) return 4;
    return Math.min(10, Math.max(4, -Math.floor(Math.log10(abs)) + 4));
  }

  /** 价格格式化：不传 digits 时按量级自适应（见 priceDigits），传了则尊重调用方。 */
  public static price(value: number | null | undefined, digits?: number): string {
    if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return "--";
    const fractionDigits = digits ?? FormatService.priceDigits(value);
    return value.toLocaleString("en-US", { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits });
  }

  /**
   * 价格轴专用紧凑格式：右轴宽度有限，BTC 六位数全写（120,000.00）
   * 会把轴撑宽甚至截断标签。>=1 万缩写为 K（120.0K / 81.2K），
   * 其余走 price 自适应精度；顶部读数条仍显示完整价格，不受影响。
   */
  public static axisPrice(value: number): string {
    if (!Number.isFinite(value)) return "--";
    const abs = Math.abs(value);
    if (abs >= 10000) return `${(value / 1000).toFixed(1)}K`;
    return FormatService.price(value);
  }

  public static amount(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "--";
    return value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  public static signed(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "--";
    const sign = value > 0 ? "+" : "";
    return `${sign}${value.toFixed(digits)}`;
  }

  public static percent(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "--";
    return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
  }

  public static time(timestamp: number | null | undefined): string {
    if (!timestamp) return "--";
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  }

  public static quantity(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "--";
    return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
  }
}
