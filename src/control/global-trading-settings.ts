/**
 * 全局策略控制设置：设置页开关的唯一模型与校验口径。
 *
 * 设计口径（页面文案与执行链路必须一致）：
 * - masterTradingEnabled 是全局总开关（熔断）：关闭后手动与策略的新订单都拦截；
 *   但止损平仓（平多/平空）默认仍放行，只有 blockStopLossSell 打开才连止损一起拦。
 * - autoTradingEnabled 是自动交易总开关：关闭后策略不入场、不按信号卖出；
 *   止损仍按 blockStopLossSell 单独判断，手动交易不受它影响。
 * - 其余方向/仓位/风险开关只约束策略自动下单，不约束手动交易。
 * - 金额上限为 0 表示不限制；单笔上限按保证金计，持仓上限按名义价值计。
 * - 数学风控（GARCH/Kelly/VaR）默认关闭，只管策略入场定仓/预检，
 *   不拦止损与手动交易；计算口径在 src/math-models/。
 * - Sigmoid 动态天平默认关闭：独立仓位层（不产生信号），开=入场权重由
 *   天平目标决定（封顶实例仓位）再经 GARCH/Kelly/VaR，持仓中按楔形
 *   粉尘阈值调仓；不拦止损与手动交易，口径见 math-models/sigmoid-balance.ts。
 */

/** 策略方向控制：both=买卖都允许，buyOnly=只买不卖，sellOnly=只卖不买。 */
export type StrategyDirectionMode = "both" | "buyOnly" | "sellOnly";

export interface GlobalTradingSettings {
  /** 全局交易总开关（熔断）：关=手动与策略新订单全拦，止损默认仍放行。 */
  masterTradingEnabled: boolean;
  /** 自动交易总开关：关=策略不入场、不信号卖出，实例启用状态保留。 */
  autoTradingEnabled: boolean;
  /**
   * 策略方向（订单方向口径，存量值不变）：buyOnly=只买不卖（可开多/平空，
   * 不可开空/信号平多），sellOnly=只卖不买（可开空/平多，不可开多/信号平空），
   * both=双向。止损平仓不受方向控制。实例方向另行决定策略是否产生做空入场。
   */
  directionMode: StrategyDirectionMode;
  /** 禁止策略新开仓：只允许已有仓位按信号/止损退出。 */
  blockNewPositions: boolean;
  /** 禁止策略平仓已有仓位（键名沿用）：信号平多/平空都拦截，止损平仓不受影响。 */
  blockStrategySellExisting: boolean;
  /** 禁止止损平仓（危险，键名沿用）：止损触发也不平多/平空，默认关闭。 */
  blockStopLossSell: boolean;
  /** 策略单笔最大保证金（USDT），0=不限制；超出时按上限缩量入场。 */
  maxSingleMarginUsdt: number;
  /** 策略最大持仓名义价值（USDT，保证金×杠杆），0=不限制；超出时缩量。 */
  maxPositionNotionalUsdt: number;
  /** 每日最大亏损停机（USDT），0=不限制；当日已实现+未实现亏损达到后停自动交易。 */
  dailyMaxLossUsdt: number;
  /** GARCH 波动率动态仓位：高波动自动降仓（只降不升），只管策略入场。 */
  garchEnabled: boolean;
  /** GARCH 目标年化波动率（%）：预测波动高于它按比例降仓。 */
  garchTargetVolPct: number;
  /** GARCH 回看根数（收盘价序列长度）。 */
  garchLookbackBars: number;
  /** Kelly 半 Kelly 仓位上限：仓位不超过按历史胜率/赔率算的上限。 */
  kellyEnabled: boolean;
  /** VaR/CVaR 事前限额：开仓预检预估 VaR 超限拦截。 */
  varEnabled: boolean;
  /** 单笔预估 VaR 限额（占权益 %）。 */
  varLimitPct: number;
  /** VaR 历史模拟回看根数。 */
  varLookbackBars: number;
  /** Sigmoid 动态天平开关：开=天平定入场目标权重+持仓调仓，默认关。 */
  sigmoidEnabled: boolean;
  /** 天平 β 激进系数（0~8）：信号→权重敏感度，默认 2。 */
  sigmoidBeta: number;
  /** 天平 γ 库存偏置系数（0~8）：弹簧恢复力，默认 1。 */
  sigmoidGamma: number;
  /** 天平最小调仓阈值（权重百分点 0.5~30）：楔形粉尘半宽，默认 5。 */
  sigmoidMinRebalancePct: number;
  // 注：卡尔曼信号平滑已改为策略实例级开关（数学模型预处理层与策略解耦，
  // 见 StrategyInstance.kalmanSmoothing），不再是全局设置；旧存储里的
  // kalmanEnabled 字段会被忽略，各实例默认关、行为不变。
  /** AI 数学分析定时自动开关：默认关；开=按间隔自动生成结构化分析进活动日志，只分析不下单。 */
  aiMathAutoAnalysisEnabled: boolean;
  /** AI 数学分析定时间隔（分钟，5~1440）；开关关时不生效。 */
  aiMathAutoAnalysisIntervalMinutes: number;
  /** 最近一次变更时间（Unix 毫秒），页面展示与日志对账用。 */
  updatedAt: number;
}

/** 设置页提交的局部更新：只传改动字段，后端合并后整体校验再保存。 */
export type GlobalTradingSettingsPatch = Partial<Omit<GlobalTradingSettings, "updatedAt">>;

/** 下单来源：守卫据此区分手动与策略，手动只受全局总开关约束。 */
export type TradeSource = "strategy" | "manual";
/** 平仓原因类别：信号卖出与止损卖出分开控制，手动卖出只看总开关。 */
export type CloseKind = "signal" | "stopLoss" | "manual";

/** 守卫判定结果：allowed=false 时 reason 为给用户看的中文拦截原因。 */
export interface GuardDecision {
  allowed: boolean;
  reason: string | null;
  /** 入场缩量后的保证金（仅入场判定返回）；未缩量时等于期望保证金。 */
  marginUsdt?: number;
  /** 是否因上限缩量，调用方据此打日志提示。 */
  capped?: boolean;
}

const BOOLEAN_KEYS = [
  "masterTradingEnabled",
  "autoTradingEnabled",
  "blockNewPositions",
  "blockStrategySellExisting",
  "blockStopLossSell",
  "garchEnabled",
  "kellyEnabled",
  "varEnabled",
  "sigmoidEnabled",
  "aiMathAutoAnalysisEnabled",
] as const;
const AMOUNT_KEYS = ["maxSingleMarginUsdt", "maxPositionNotionalUsdt", "dailyMaxLossUsdt"] as const;
/** 数学风控数值参数：键名 -> [最小值, 最大值, 单位说明]，校验与日志共用。 */
const MATH_NUMBER_KEYS = {
  garchTargetVolPct: [10, 300, "%"],
  garchLookbackBars: [50, 1000, "根"],
  varLimitPct: [0.5, 50, "% 权益"],
  varLookbackBars: [50, 1000, "根"],
  sigmoidBeta: [0, 8, ""],
  sigmoidGamma: [0, 8, ""],
  sigmoidMinRebalancePct: [0.5, 30, "个百分点"],
  aiMathAutoAnalysisIntervalMinutes: [5, 1440, "分钟"],
} as const;

/** 字段中文名：变更日志与拦截提示共用，避免各处文案不一致。 */
export const SETTING_LABELS: Record<keyof Omit<GlobalTradingSettings, "updatedAt">, string> = {
  masterTradingEnabled: "全局交易总开关",
  autoTradingEnabled: "自动交易总开关",
  directionMode: "策略方向控制",
  blockNewPositions: "禁止策略新开仓",
  blockStrategySellExisting: "禁止策略平仓已有仓位",
  blockStopLossSell: "禁止止损平仓",
  maxSingleMarginUsdt: "单笔最大保证金",
  maxPositionNotionalUsdt: "最大持仓名义价值",
  dailyMaxLossUsdt: "每日最大亏损停机",
  garchEnabled: "GARCH 波动率动态仓位",
  garchTargetVolPct: "GARCH 目标年化波动率",
  garchLookbackBars: "GARCH 回看根数",
  kellyEnabled: "Kelly 半 Kelly 仓位上限",
  varEnabled: "VaR/CVaR 事前限额",
  varLimitPct: "单笔 VaR 限额",
  varLookbackBars: "VaR 回看根数",
  sigmoidEnabled: "Sigmoid 动态天平仓位",
  sigmoidBeta: "天平 β 激进系数",
  sigmoidGamma: "天平 γ 库存偏置系数",
  sigmoidMinRebalancePct: "天平最小调仓阈值",
  aiMathAutoAnalysisEnabled: "AI 数学分析定时自动",
  aiMathAutoAnalysisIntervalMinutes: "AI 数学分析间隔",
};

/**
 * 全局设置模型：默认值、存储还原、局部更新校验与下单守卫判定。
 * 纯逻辑无 IO，存储在 GlobalSettingsStore，执行接线在 LiveTrader。
 */
export class GlobalTradingSettingsModel {
  /** 默认值：全部放行、上限不限制，与加设置页之前的行为完全一致。 */
  public static defaults(): GlobalTradingSettings {
    return {
      masterTradingEnabled: true,
      autoTradingEnabled: true,
      directionMode: "both",
      blockNewPositions: false,
      blockStrategySellExisting: false,
      blockStopLossSell: false,
      maxSingleMarginUsdt: 0,
      maxPositionNotionalUsdt: 0,
      dailyMaxLossUsdt: 0,
      // 数学风控三项默认关闭：升级后行为与现状完全一致，
      // 是否开启由用户看 ETH 回测验收结果后在设置页手动决定（先关自动观察）。
      garchEnabled: false,
      garchTargetVolPct: 60,
      garchLookbackBars: 250,
      kellyEnabled: false,
      varEnabled: false,
      varLimitPct: 10,
      varLookbackBars: 250,
      // Sigmoid 天平默认关闭：ETH 回测对比固定 50% 基线后再决定是否开启
      // （结论见 docs/Sigmoid动态天平第二阶段.md），关时行为与现状一致。
      sigmoidEnabled: false,
      sigmoidBeta: 2,
      sigmoidGamma: 1,
      sigmoidMinRebalancePct: 5,
      // AI 数学分析定时默认关：只分析不下单，是否定时由用户在数据模型 tab 手动开。
      aiMathAutoAnalysisEnabled: false,
      aiMathAutoAnalysisIntervalMinutes: 60,
      updatedAt: 0,
    };
  }

  /** 从存储还原：坏字段逐个回退默认值，绝不因一份坏数据把开关读成危险状态。 */
  public static fromStored(value: unknown): GlobalTradingSettings {
    const base = GlobalTradingSettingsModel.defaults();
    if (!value || typeof value !== "object") return base;
    const row = value as Record<string, unknown>;
    for (const key of BOOLEAN_KEYS) {
      if (typeof row[key] === "boolean") base[key] = row[key] as boolean;
    }
    if (row.directionMode === "both" || row.directionMode === "buyOnly" || row.directionMode === "sellOnly") {
      base.directionMode = row.directionMode;
    }
    for (const key of AMOUNT_KEYS) {
      const amount = Number(row[key]);
      if (Number.isFinite(amount) && amount >= 0) base[key] = amount;
    }
    for (const [key, [min, max]] of Object.entries(MATH_NUMBER_KEYS) as Array<[keyof typeof MATH_NUMBER_KEYS, readonly [number, number, string]]>) {
      const value = Number(row[key]);
      if (Number.isFinite(value) && value >= min && value <= max) base[key] = value;
    }
    const updatedAt = Number(row.updatedAt);
    if (Number.isFinite(updatedAt) && updatedAt >= 0) base.updatedAt = updatedAt;
    return base;
  }

  /**
   * 校验并合并局部更新：未知字段忽略，类型不对直接抛中文错误，
   * 不静默吞掉用户的改动。返回合并后的完整设置（updatedAt 由调用方刷新）。
   */
  public static applyPatch(current: GlobalTradingSettings, patch: unknown): GlobalTradingSettings {
    if (!patch || typeof patch !== "object") throw new Error("设置参数无效");
    const row = patch as Record<string, unknown>;
    const next: GlobalTradingSettings = { ...current };
    let touched = false;
    for (const key of BOOLEAN_KEYS) {
      if (row[key] === undefined) continue;
      if (typeof row[key] !== "boolean") throw new Error(`${SETTING_LABELS[key]}必须是开关值`);
      next[key] = row[key] as boolean;
      touched = true;
    }
    if (row.directionMode !== undefined) {
      if (row.directionMode !== "both" && row.directionMode !== "buyOnly" && row.directionMode !== "sellOnly") {
        throw new Error("策略方向控制取值无效");
      }
      next.directionMode = row.directionMode;
      touched = true;
    }
    for (const key of AMOUNT_KEYS) {
      if (row[key] === undefined) continue;
      const amount = Number(row[key]);
      if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) {
        throw new Error(`${SETTING_LABELS[key]}必须是 0 到 10000000 之间的金额（0=不限制）`);
      }
      next[key] = amount;
      touched = true;
    }
    for (const [key, [min, max, unit]] of Object.entries(MATH_NUMBER_KEYS) as Array<[keyof typeof MATH_NUMBER_KEYS, readonly [number, number, string]]>) {
      if (row[key] === undefined) continue;
      const value = Number(row[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${SETTING_LABELS[key]}必须是 ${min} 到 ${max} ${unit} 之间`);
      }
      // 回看根数必须是整数，波动率/限额允许小数。
      next[key] = key.endsWith("Bars") || key.endsWith("Minutes") ? Math.floor(value) : value;
      touched = true;
    }
    if (!touched) throw new Error("没有可更新的设置项");
    return next;
  }

  /** 变更摘要：逐字段对比生成中文日志文案，无变化返回空数组。 */
  public static describeChanges(before: GlobalTradingSettings, after: GlobalTradingSettings): string[] {
    const changes: string[] = [];
    const directionLabel = (mode: StrategyDirectionMode): string =>
      mode === "buyOnly" ? "只买不卖" : mode === "sellOnly" ? "只卖不买" : "双向";
    for (const key of BOOLEAN_KEYS) {
      if (before[key] !== after[key]) changes.push(`${SETTING_LABELS[key]}：${before[key] ? "开" : "关"} → ${after[key] ? "开" : "关"}`);
    }
    if (before.directionMode !== after.directionMode) {
      changes.push(`${SETTING_LABELS.directionMode}：${directionLabel(before.directionMode)} → ${directionLabel(after.directionMode)}`);
    }
    for (const key of AMOUNT_KEYS) {
      if (before[key] !== after[key]) {
        const fmt = (value: number): string => (value === 0 ? "不限制" : `${value} USDT`);
        changes.push(`${SETTING_LABELS[key]}：${fmt(before[key])} → ${fmt(after[key])}`);
      }
    }
    for (const [key, [, , unit]] of Object.entries(MATH_NUMBER_KEYS) as Array<[keyof typeof MATH_NUMBER_KEYS, readonly [number, number, string]]>) {
      if (before[key] !== after[key]) {
        changes.push(`${SETTING_LABELS[key]}：${before[key]} ${unit} → ${after[key]} ${unit}`);
      }
    }
    return changes;
  }

  /**
   * 入场守卫（下单前统一校验）：
   * 手动入场只看全局总开关；策略入场依次看总开关、自动开关、方向、
   * 禁止新开仓、每日亏损，最后按单笔/持仓上限缩量而不是直接拒绝。
   * @param desiredMarginUsdt 策略期望保证金（可用余额×仓位比例）。
   * @param dailyPnlUsdt 当日已实现+未实现盈亏，负数表示亏损。
   */
  public static checkEntry(
    settings: GlobalTradingSettings,
    source: TradeSource,
    desiredMarginUsdt: number,
    leverage: number,
    dailyPnlUsdt: number,
    /** 入场方向：long=开多（买单），short=开空（卖单）。默认 long，存量调用不变。 */
    positionSide: "long" | "short" = "long",
  ): GuardDecision {
    if (!settings.masterTradingEnabled) {
      return { allowed: false, reason: "全局交易总开关已关闭，禁止新开仓（设置页可重新打开）" };
    }
    if (source === "manual") return { allowed: true, reason: null, marginUsdt: desiredMarginUsdt, capped: false };
    if (!settings.autoTradingEnabled) return { allowed: false, reason: "自动交易总开关已关闭，策略不入场" };
    if (positionSide === "long" && settings.directionMode === "sellOnly") return { allowed: false, reason: "方向控制为「只卖不买」，策略不开多（可开空）" };
    if (positionSide === "short" && settings.directionMode === "buyOnly") return { allowed: false, reason: "方向控制为「只买不卖」，策略不开空（可开多）" };
    if (settings.blockNewPositions) return { allowed: false, reason: "已开启「禁止策略新开仓」，只允许已有仓位退出" };
    if (settings.dailyMaxLossUsdt > 0 && dailyPnlUsdt <= -settings.dailyMaxLossUsdt) {
      return { allowed: false, reason: `当日亏损 ${Math.abs(dailyPnlUsdt).toFixed(2)} USDT 已达到每日最大亏损 ${settings.dailyMaxLossUsdt} USDT，自动交易停机` };
    }
    let margin = desiredMarginUsdt;
    if (settings.maxSingleMarginUsdt > 0) margin = Math.min(margin, settings.maxSingleMarginUsdt);
    if (settings.maxPositionNotionalUsdt > 0 && leverage > 0) {
      margin = Math.min(margin, settings.maxPositionNotionalUsdt / leverage);
    }
    if (!(margin > 0)) return { allowed: false, reason: "仓位上限把可下保证金压到 0，策略不入场" };
    return { allowed: true, reason: null, marginUsdt: margin, capped: margin < desiredMarginUsdt };
  }

  /**
   * 平仓守卫：信号卖出与止损卖出分开控制。
   * - 手动卖出：只看全局总开关。
   * - 止损平仓（平多/平空）：只看 blockStopLossSell（总开关/自动开关/方向/
   *   禁止平仓都不拦止损，避免熔断时仓位失去保护；要连止损一起停必须
   *   单独打开危险开关）。
   * - 信号平仓：看总开关、自动开关、禁止平仓已有仓位与方向（平多是卖单、
   *   只买不卖时拦；平空是买单、只卖不买时拦）。
   * @param positionSide 被平仓位方向，默认 long（存量调用不变）。
   */
  public static checkClose(settings: GlobalTradingSettings, kind: CloseKind, positionSide: "long" | "short" = "long"): GuardDecision {
    const closeLabel = positionSide === "short" ? "平空" : "平多";
    if (kind === "stopLoss") {
      return settings.blockStopLossSell
        ? { allowed: false, reason: `已开启「禁止止损平仓」，止损触发但不${closeLabel}（危险设置）` }
        : { allowed: true, reason: null };
    }
    if (!settings.masterTradingEnabled) {
      return { allowed: false, reason: `全局交易总开关已关闭，禁止${closeLabel}（止损除外）` };
    }
    if (kind === "manual") return { allowed: true, reason: null };
    if (!settings.autoTradingEnabled) return { allowed: false, reason: `自动交易总开关已关闭，策略不按信号${closeLabel}（止损仍生效）` };
    if (settings.blockStrategySellExisting) return { allowed: false, reason: `已开启「禁止策略平仓已有仓位」，信号${closeLabel}被拦截（止损仍生效）` };
    if (positionSide === "long" && settings.directionMode === "buyOnly") return { allowed: false, reason: "方向控制为「只买不卖」，信号平多被拦截（止损仍生效）" };
    if (positionSide === "short" && settings.directionMode === "sellOnly") return { allowed: false, reason: "方向控制为「只卖不买」，信号平空被拦截（止损仍生效）" };
    return { allowed: true, reason: null };
  }
}
