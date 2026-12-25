/**
 * FormatService —— 数字/时间格式化工具（服务层，静态方法集合）。
 * 职责：统一全站价格、金额、盈亏、百分比、时间的显示口径；
 * 空值/非法值一律显示 "--"，避免把 0 或 NaN 误读成真实行情。
 */
export class FormatService {
  public static price(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return "--";
    return value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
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
