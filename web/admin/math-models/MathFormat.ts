/**
 * math-models/MathFormat —— 数学模型数值格式化服务。
 * 职责：统一数据模型 tab 的百分比/倍数/开关状态显示口径；
 * null 一律显示「样本不足」，绝不把缺数据渲染成 0 误导判断。
 */
export class MathFormat {
  /** 百分数：null 显示样本不足；digits 为小数位。 */
  public static pct(value: number | null | undefined, digits = 1): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "样本不足";
    return `${value.toFixed(digits)}%`;
  }

  /** 带符号百分数（偏离/斜率等有方向的量）。 */
  public static signedPct(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "样本不足";
    return `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
  }

  /** 普通数字：null 显示样本不足。 */
  public static num(value: number | null | undefined, digits = 2): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "样本不足";
    return value.toFixed(digits);
  }

  /** 开关状态文案。 */
  public static onOff(enabled: boolean): string {
    return enabled ? "已开启" : "已关闭";
  }
}
