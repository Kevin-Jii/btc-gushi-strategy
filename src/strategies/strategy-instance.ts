/**
 * 策略实例模型：用户在策略页新增/编辑的「一条可运行策略」。
 *
 * 与策略类型的区别：
 * - 策略类型（type）是算法本身，目前只有葛氏（gushi-ma）与 MACD+KDJ
 *   （macd-kdj-momentum）两种，执行引擎按类型评估信号；
 * - 策略实例是算法的一份配置：标的、周期、仓位比例、杠杆与止损参数。
 *   同一类型可以建多条实例（不同标的/周期/参数），但执行引擎同一时刻
 *   只订阅一个标的+周期，所以只有与当前图表标的+周期一致且已启用的
 *   实例真正运行，其余明确显示「未运行」而不是假装在跑。
 *
 * 本文件只管模型、默认值与参数校验，不做存储与下单：
 * 存储在 persistence/strategy-instance-store，运行接线在 DashboardRuntime。
 */

/** 策略类型：与执行引擎内部 id 保持一致，订单归因也按这个 id 落库。 */
export type StrategyType = "gushi-ma" | "macd-kdj-momentum";

/** 策略类型中文名，前后端共用同一口径。 */
export const STRATEGY_TYPE_NAMES: Record<StrategyType, string> = {
  "gushi-ma": "葛氏八法则 · MA 趋势",
  "macd-kdj-momentum": "MACD + KDJ 动量策略",
};

/** 葛氏实例允许的周期（与手动交易/自动执行口径一致）。 */
export const GUSHI_INTERVALS = ["1h", "1d", "1w", "1M"] as const;
/** MACD+KDJ 实例只允许短周期，引擎对其他周期直接拒绝启用。 */
export const MACD_KDJ_INTERVALS = ["5m", "15m"] as const;

/** 一条策略实例的完整配置（持久化结构）。 */
export interface StrategyInstance {
  /** 实例 id：默认实例沿用类型 id 保订单归因，新增实例为 inst- 前缀随机 id。 */
  id: string;
  /** 用户起的名字，列表第一列展示。 */
  name: string;
  type: StrategyType;
  /** OKX 交易对，如 BTC-USDT-SWAP；新增时走 OKX instruments 查询选择。 */
  symbol: string;
  interval: string;
  /** 是否启用自动执行；启用不等于正在运行，还要与当前标的+周期一致。 */
  enabled: boolean;
  /** 仓位比例：入场保证金 = 可用余额 × 该比例，范围 (0, 1]。 */
  positionFraction: number;
  /** 自动入场杠杆，1–100 整数。 */
  leverage: number;
  /** 固定止损比例，如 0.08 = 跌破入场价 8% 平仓。 */
  stopLossPct: number;
  /** 移动止损回撤比例，如 0.08 = 从峰值回撤 8% 平仓。 */
  trailingStopPct: number;
  /** 内置默认实例不可删除（可编辑/停用），保证原有行为不回退。 */
  builtin: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 新增/编辑表单提交的参数（id/enabled/时间戳由后端管理）。 */
export interface StrategyInstanceInput {
  name: string;
  type: StrategyType;
  symbol: string;
  interval: string;
  positionFraction: number;
  leverage: number;
  stopLossPct: number;
  trailingStopPct: number;
}

/** 实例模型工具：默认值、校验与 id 生成集中在这里，路由层不散写判断。 */
export class StrategyInstanceModel {
  /**
   * 首次启动种下的两个默认实例：参数与改造前全局配置完全一致
   * （仓位比例/杠杆来自运行配置，止损来自策略配置），行为不回退。
   * 葛氏默认周期取当前运行周期（不在允许集时退到 1d），MACD+KDJ 取 15m。
   */
  public static defaults(input: {
    symbol: string;
    interval: string;
    positionFraction: number;
    leverage: number;
    stopLossPct: number;
    trailingStopPct: number;
  }): StrategyInstance[] {
    const now = Date.now();
    const gushiInterval = (GUSHI_INTERVALS as readonly string[]).includes(input.interval) ? input.interval : "1d";
    return [
      {
        id: "gushi-ma",
        name: "葛氏八法则 · 默认",
        type: "gushi-ma",
        symbol: input.symbol,
        interval: gushiInterval,
        enabled: false,
        positionFraction: input.positionFraction,
        leverage: input.leverage,
        stopLossPct: input.stopLossPct,
        trailingStopPct: input.trailingStopPct,
        builtin: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "macd-kdj-momentum",
        name: "MACD + KDJ · 默认",
        type: "macd-kdj-momentum",
        symbol: input.symbol,
        interval: "15m",
        enabled: false,
        positionFraction: input.positionFraction,
        leverage: input.leverage,
        stopLossPct: input.stopLossPct,
        trailingStopPct: input.trailingStopPct,
        builtin: true,
        createdAt: now,
        updatedAt: now,
      },
    ];
  }

  /** 生成新增实例 id：时间戳 + 随机段，足够本地唯一且可读。 */
  public static newId(): string {
    return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /**
   * 校验并归一化表单参数；任何一项不合法直接抛中文错误给前端展示，
   * 不静默修正，避免用户以为填的参数生效了其实被改掉。
   */
  public static validateInput(raw: unknown): StrategyInstanceInput {
    const parsed = (raw ?? {}) as Record<string, unknown>;
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!name || name.length > 40) throw new Error("策略名称必填且不超过 40 个字");
    const type = parsed.type === "gushi-ma" || parsed.type === "macd-kdj-momentum" ? parsed.type : null;
    if (!type) throw new Error("策略类型无效");
    const symbol = typeof parsed.symbol === "string" ? parsed.symbol.trim().toUpperCase() : "";
    if (!/^[A-Z0-9]+-[A-Z0-9]+(-SWAP)?$/.test(symbol)) throw new Error("标的格式无效，请从 OKX 币种列表选择");
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    const allowed: readonly string[] = type === "gushi-ma" ? GUSHI_INTERVALS : MACD_KDJ_INTERVALS;
    if (!allowed.includes(interval)) {
      throw new Error(type === "gushi-ma" ? "葛氏策略只支持 1h / 1d / 1w / 1M 周期" : "MACD + KDJ 策略只支持 5m / 15m 周期");
    }
    const positionFraction = Number(parsed.positionFraction);
    if (!Number.isFinite(positionFraction) || positionFraction <= 0 || positionFraction > 1) {
      throw new Error("仓位比例必须是 0 到 1 之间（不含 0），如 0.5 表示用可用余额的一半做保证金");
    }
    const leverage = Number(parsed.leverage);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    const stopLossPct = Number(parsed.stopLossPct);
    if (!Number.isFinite(stopLossPct) || stopLossPct <= 0 || stopLossPct >= 1) throw new Error("固定止损比例必须是 0 到 1 之间，如 0.08 表示 8%");
    const trailingStopPct = Number(parsed.trailingStopPct);
    if (!Number.isFinite(trailingStopPct) || trailingStopPct <= 0 || trailingStopPct >= 1) throw new Error("移动止损比例必须是 0 到 1 之间，如 0.08 表示 8%");
    return { name, type, symbol, interval, positionFraction, leverage, stopLossPct, trailingStopPct };
  }

  /** 从持久化行/JSON 恢复实例；字段缺失或类型不对返回 null，由调用方跳过坏数据。 */
  public static fromStored(raw: unknown): StrategyInstance | null {
    const row = (raw ?? {}) as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id) return null;
    try {
      const input = StrategyInstanceModel.validateInput(row);
      return {
        ...input,
        id: row.id,
        enabled: row.enabled === true,
        builtin: row.builtin === true,
        createdAt: Number(row.createdAt) || Date.now(),
        updatedAt: Number(row.updatedAt) || Date.now(),
      };
    } catch {
      return null;
    }
  }
}
