/**
 * K 线周期口径：全项目唯一的周期白名单与 OKX bar 映射。
 * 主要 class：ChartInterval。前端选项、后端校验、REST/WS 订阅都以此为准，
 * 避免各处各写一份白名单导致「前端能选、后端报错」。
 * 注意大小写敏感：1m 是 1 分钟，1M 是 1 个月，绝不能 toLowerCase 后再匹配。
 * OKX 不支持 1Y（年）bar，故白名单不含 1y；此前选 1y 会订阅不存在的频道而报错。
 */
export class ChartInterval {
  /** 支持的周期（图表选项含 1m–1M；4h 供历史回测选周期，OKX bar 为 4H）。 */
  public static readonly SUPPORTED = ["1m", "5m", "15m", "1h", "4h", "1d", "1w", "1M"] as const;

  /**
   * 历史回测可选周期：回测周期可与实例实盘周期不同（如实盘 1d、回测改看 4h），
   * 只影响回测拉数与逐根评估，不改变实例实盘配置。含 MACD+KDJ 实例的 5m/15m，
   * 保证默认回测周期（实例周期）永远在可选集内。
   */
  public static readonly BACKTEST_SUPPORTED = ["5m", "15m", "1h", "4h", "1d", "1w", "1M"] as const;

  /** 历史 K 线根数：OKX 单次上限 300，取满保证 MA120 与信号预热（1m 同样 300 根）。 */
  public static readonly HISTORY_LIMIT = 300;

  /** 校验并规范化周期；非法周期抛明确错误，列出支持范围，而不是让订阅环节崩。 */
  public static normalize(interval: string): string {
    const normalized = interval.trim();
    if (!(ChartInterval.SUPPORTED as readonly string[]).includes(normalized)) {
      throw new Error(`不支持的 K 线周期「${interval}」，支持：${ChartInterval.SUPPORTED.join(" / ")}`);
    }
    return normalized;
  }

  /**
   * 校验回测周期参数：未传（undefined/null/空串）时用实例实盘周期作默认；
   * 传了就必须是回测可选集内的值，非法直接抛中文错误，不静默回退，
   * 避免用户以为在用 4h 回测、实际跑的是别的周期。
   */
  public static normalizeBacktest(interval: unknown, fallback: string): string {
    if (interval === undefined || interval === null || interval === "") return fallback;
    const normalized = typeof interval === "string" ? interval.trim() : "";
    if (!(ChartInterval.BACKTEST_SUPPORTED as readonly string[]).includes(normalized)) {
      throw new Error(`不支持的回测周期「${String(interval)}」，支持：${ChartInterval.BACKTEST_SUPPORTED.join(" / ")}`);
    }
    return normalized;
  }

  /** 周期 -> OKX bar 参数（REST candles 与 WS candle 频道共用）。 */
  public static toBar(interval: string): string {
    const known: Record<string, string> = {
      "1m": "1m", "5m": "5m", "15m": "15m",
      "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1W", "1M": "1M",
    };
    const bar = known[interval];
    if (!bar) throw new Error(`不支持的 K 线周期「${interval}」，支持：${ChartInterval.SUPPORTED.join(" / ")}`);
    return bar;
  }

  /** 周期毫秒数（算 closeTime 用）；1M 按 30 天近似，大小写敏感区分 1m/1M。 */
  public static milliseconds(interval: string): number {
    const known: Record<string, number> = {
      "1m": 60_000, "5m": 300_000, "15m": 900_000,
      "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000, "1w": 604_800_000, "1M": 2_592_000_000,
    };
    return known[interval] ?? 86_400_000;
  }
}
