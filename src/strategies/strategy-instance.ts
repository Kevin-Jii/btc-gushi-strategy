/**
 * 策略实例模型：用户在策略页新增/编辑的「一条可运行策略」。
 *
 * 与策略类型的区别：
 * - 策略类型（type）是算法本身：葛氏（gushi-ma）、MACD+KDJ
 *   （macd-kdj-momentum）与 OU 均值回归（ou-mean-reversion），
 *   执行引擎按类型评估信号；
 * - 策略实例是算法的一份配置：标的、周期、仓位比例、杠杆与止损参数。
 *   同一类型可以建多条实例（不同标的/周期/参数），但执行引擎同一时刻
 *   只订阅一个标的+周期，所以只有与当前图表标的+周期一致且已启用的
 *   实例真正运行，其余明确显示「未运行」而不是假装在跑。
 *
 * 本文件只管模型、默认值与参数校验，不做存储与下单：
 * 存储在 persistence/strategy-instance-store，运行接线在 DashboardRuntime。
 */

/** 策略类型：与执行引擎内部 id 保持一致，订单归因也按这个 id 落库。 */
export type StrategyType = "gushi-ma" | "macd-kdj-momentum" | "ou-mean-reversion" | "ema-fractal";

/** 实例交易方向：long=只做多（默认，存量行为不变），short=只做空，both=多空双向。 */
export type StrategyDirection = "long" | "short" | "both";

/** 策略类型中文名，前后端共用同一口径。 */
export const STRATEGY_TYPE_NAMES: Record<StrategyType, string> = {
  "gushi-ma": "葛氏八法则 · MA 趋势",
  "macd-kdj-momentum": "MACD + KDJ 动量策略",
  "ou-mean-reversion": "OU 均值回归 · 震荡",
  "ema-fractal": "EMA20/50/100 + 威廉分型 · 5分钟",
};

/** 葛氏实例允许的周期（与手动交易/自动执行口径一致）。 */
export const GUSHI_INTERVALS = ["1h", "1d", "1w", "1M"] as const;
/** MACD+KDJ 实例只允许短周期，引擎对其他周期直接拒绝启用。 */
export const MACD_KDJ_INTERVALS = ["5m", "15m"] as const;
/** OU 均值回归允许周期：震荡打法以 4h/1d 为主，含 1h/1w 对照。 */
export const OU_INTERVALS = ["1h", "4h", "1d", "1w"] as const;
/** EMA+威廉分型周期：定版默认 5m，允许 15m/1h 对照（回测周期可另选）。 */
export const EMA_FRACTAL_INTERVALS = ["5m", "15m", "1h"] as const;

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
  /** 固定止盈比例：仅 EMA+分型生效且锁定 0.15；其余类型 0=不启用。 */
  takeProfitPct: number;
  /** OU 回望窗口（根，仅 OU 类型生效）：均值/σ/半衰期估计窗口。 */
  ouLookbackBars: number;
  /** OU 入场 z 阈值（仅 OU 类型生效）：z 向下穿越 −ouEntryZ 入场。 */
  ouEntryZ: number;
  /** OU 出场 z 阈值（仅 OU 类型生效）：z 向上穿越 −ouExitZ 离场。 */
  ouExitZ: number;
  /** OU 半衰期上限（根，仅 OU 类型生效）：超过判定非均值回归不入场。 */
  ouMaxHalfLifeBars: number;
  /** MACD+KDJ 量能确认倍数（仅该类型生效）：量 > 前 20 根均量×倍数，默认 1.2。 */
  macdKdjVolumeMultiplier: number;
  /** MACD+KDJ K 超卖阈值（仅该类型生效）：K 低于它算超卖，默认 35。 */
  macdKdjKdjOversold: number;
  /** MACD+KDJ J 超卖阈值（仅该类型生效）：J 低于它算超卖，默认 20。 */
  macdKdjJOversold: number;
  /** MACD+KDJ 是否要求 DIF>0（仅该类型生效）：默认 true=原硬条件，关=放宽研究。 */
  macdKdjRequireDifPositive: boolean;
  /** MACD+KDJ 是否要求 KDJ 超卖（仅该类型生效）：默认 true=原硬条件，关=只看金叉。 */
  macdKdjRequireKdjOversold: boolean;
  /**
   * 卡尔曼信号平滑（数学模型预处理层，与策略类型解耦）：
   * 开=本实例的信号输入先经卡尔曼滤波平滑再喂策略（葛氏/MACD+KDJ/OU 通用），
   * 只平滑信号输入，不改策略规则、成交价与止损价；默认关，关时行为与现状一致。
   */
  kalmanSmoothing: boolean;
  /**
   * 实例交易方向：默认 long。仅 EMA+分型有做空入场规则；其余策略选
   * short/both 也不会编造做空信号（无信号即不下空单，表单明示）。
   * 改为 both/short 且实例启用后，空头信号才真正下单。
   */
  direction: StrategyDirection;
  /** 葛氏快线周期（仅 gushi-ma 生效）：默认 20，进化实验室可调、晋升后实盘同口径。 */
  gushiFastMA: number;
  /** 葛氏中线周期（仅 gushi-ma 生效）：默认 60，须满足快<中<慢。 */
  gushiMidMA: number;
  /** 葛氏慢线周期（仅 gushi-ma 生效）：默认 120。 */
  gushiSlowMA: number;
  /** 葛氏量能确认倍数（仅 gushi-ma 生效）：量 > 量均线×倍数，默认 1.1。 */
  gushiVolumeMultiplier: number;
  /** 葛氏 G4 乖离阈值（仅 gushi-ma 生效）：默认 0.08。 */
  gushiG4BiasThreshold: number;
  /** 葛氏 G5 乖离阈值（仅 gushi-ma 生效）：默认 0.12。 */
  gushiG5BiasThreshold: number;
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
  /** 固定止盈（EMA+分型锁定 0.15 由后端强制，其余类型忽略填 0）。 */
  takeProfitPct: number;
  /** OU 参数（非 OU 类型忽略但保留默认值，表单只在 OU 类型展示）。 */
  ouLookbackBars: number;
  ouEntryZ: number;
  ouExitZ: number;
  ouMaxHalfLifeBars: number;
  /** MACD+KDJ 入场条件参数（非该类型忽略但保留默认值，表单只在该类型展示）。 */
  macdKdjVolumeMultiplier: number;
  macdKdjKdjOversold: number;
  macdKdjJOversold: number;
  macdKdjRequireDifPositive: boolean;
  macdKdjRequireKdjOversold: boolean;
  /** 卡尔曼信号平滑开关（全策略类型通用，默认关；旧表单缺失按关处理）。 */
  kalmanSmoothing: boolean;
  /** 实例交易方向（旧表单/旧存储缺失按 long，只做多行为不变）。 */
  direction: StrategyDirection;
  /** 葛氏均线/阈值（非葛氏类型忽略但保留默认值，表单只在葛氏类型展示；旧表单缺失回退默认 20/60/120/1.1/0.08/0.12）。 */
  gushiFastMA: number;
  gushiMidMA: number;
  gushiSlowMA: number;
  gushiVolumeMultiplier: number;
  gushiG4BiasThreshold: number;
  gushiG5BiasThreshold: number;
}

/** 实例模型工具：默认值、校验与 id 生成集中在这里，路由层不散写判断。 */
export class StrategyInstanceModel {
  /**
   * 首次启动种下的默认实例（葛氏/MACD+KDJ/OU，全部默认停用）：参数与改造前全局配置完全一致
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
        takeProfitPct: 0,
        ouLookbackBars: 60,
        ouEntryZ: 2,
        ouExitZ: 0,
        ouMaxHalfLifeBars: 30,
        macdKdjVolumeMultiplier: 1.2,
        macdKdjKdjOversold: 35,
        macdKdjJOversold: 20,
        macdKdjRequireDifPositive: true,
        macdKdjRequireKdjOversold: true,
        kalmanSmoothing: false,
        direction: "long",
        gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120,
        gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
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
        takeProfitPct: 0,
        ouLookbackBars: 60,
        ouEntryZ: 2,
        ouExitZ: 0,
        ouMaxHalfLifeBars: 30,
        macdKdjVolumeMultiplier: 1.2,
        macdKdjKdjOversold: 35,
        macdKdjJOversold: 20,
        macdKdjRequireDifPositive: true,
        macdKdjRequireKdjOversold: true,
        kalmanSmoothing: false,
        direction: "long",
        gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120,
        gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
        builtin: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        // OU 默认实例：数学方法第二批新增，默认停用不自动启用；
        // 仓位/杠杆/止损与其它默认实例同口径便于回测对比，周期取 4h（震荡段多）。
        id: "ou-mean-reversion",
        name: "OU 均值回归 · 默认",
        type: "ou-mean-reversion",
        symbol: input.symbol,
        interval: "4h",
        enabled: false,
        positionFraction: input.positionFraction,
        leverage: input.leverage,
        stopLossPct: input.stopLossPct,
        trailingStopPct: input.trailingStopPct,
        takeProfitPct: 0,
        ouLookbackBars: 60,
        ouEntryZ: 2,
        ouExitZ: 0,
        ouMaxHalfLifeBars: 30,
        macdKdjVolumeMultiplier: 1.2,
        macdKdjKdjOversold: 35,
        macdKdjJOversold: 20,
        macdKdjRequireDifPositive: true,
        macdKdjRequireKdjOversold: true,
        kalmanSmoothing: false,
        direction: "long",
        gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120,
        gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
        builtin: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        // EMA+威廉分型默认实例：定版 5m、止盈+15%/止损-10%锁定、默认停用；
        // 方向默认只做多；改双向/只做空并启用后空头才下单（见 ema-fractal-rules.ts）。
        id: "ema-fractal",
        name: "EMA+威廉分型 · 默认",
        type: "ema-fractal",
        symbol: input.symbol,
        interval: "5m",
        enabled: false,
        positionFraction: input.positionFraction,
        leverage: input.leverage,
        stopLossPct: 0.1,
        trailingStopPct: 0.1,
        takeProfitPct: 0.15,
        ouLookbackBars: 60,
        ouEntryZ: 2,
        ouExitZ: 0,
        ouMaxHalfLifeBars: 30,
        macdKdjVolumeMultiplier: 1.2,
        macdKdjKdjOversold: 35,
        macdKdjJOversold: 20,
        macdKdjRequireDifPositive: true,
        macdKdjRequireKdjOversold: true,
        kalmanSmoothing: false,
        direction: "long",
        gushiFastMA: 20, gushiMidMA: 60, gushiSlowMA: 120,
        gushiVolumeMultiplier: 1.1, gushiG4BiasThreshold: 0.08, gushiG5BiasThreshold: 0.12,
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
    const type = parsed.type === "gushi-ma" || parsed.type === "macd-kdj-momentum" || parsed.type === "ou-mean-reversion" || parsed.type === "ema-fractal" ? parsed.type : null;
    if (!type) throw new Error("策略类型无效");
    const symbol = typeof parsed.symbol === "string" ? parsed.symbol.trim().toUpperCase() : "";
    if (!/^[A-Z0-9]+-[A-Z0-9]+(-SWAP)?$/.test(symbol)) throw new Error("标的格式无效，请从 OKX 币种列表选择");
    const interval = typeof parsed.interval === "string" ? parsed.interval : "";
    const allowed: readonly string[] = type === "gushi-ma" ? GUSHI_INTERVALS : type === "ou-mean-reversion" ? OU_INTERVALS : type === "ema-fractal" ? EMA_FRACTAL_INTERVALS : MACD_KDJ_INTERVALS;
    if (!allowed.includes(interval)) {
      throw new Error(type === "gushi-ma" ? "葛氏策略只支持 1h / 1d / 1w / 1M 周期" : type === "ou-mean-reversion" ? "OU 均值回归只支持 1h / 4h / 1d / 1w 周期" : type === "ema-fractal" ? "EMA+威廉分型只支持 5m / 15m / 1h 周期（定版默认 5m）" : "MACD + KDJ 策略只支持 5m / 15m 周期");
    }
    const positionFraction = Number(parsed.positionFraction);
    if (!Number.isFinite(positionFraction) || positionFraction <= 0 || positionFraction > 1) {
      throw new Error("仓位比例必须是 0 到 1 之间（不含 0），如 0.5 表示用可用余额的一半做保证金");
    }
    const leverage = Number(parsed.leverage);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) throw new Error("杠杆必须是 1 到 100 的整数");
    const stopLossPct = Number(parsed.stopLossPct);
    if (!Number.isFinite(stopLossPct) || stopLossPct <= 0 || stopLossPct >= 1) throw new Error("固定止损比例必须是 0 到 1 之间，如 0.08 表示 8%");
    let stopLossPctFinal = stopLossPct;
    let trailingStopPct = Number(parsed.trailingStopPct);
    if (!Number.isFinite(trailingStopPct) || trailingStopPct <= 0 || trailingStopPct >= 1) throw new Error("移动止损比例必须是 0 到 1 之间，如 0.08 表示 8%");
    // EMA+分型止盈+15%/止损-10% 为定版锁定值：表单锁定展示，后端强制
    // 覆盖提交值（改了也不生效），移动止损不参与该策略出场一并锁定。
    let takeProfitPct = 0;
    if (type === "ema-fractal") { stopLossPctFinal = 0.1; trailingStopPct = 0.1; takeProfitPct = 0.15; }
    // OU 参数：旧存储/非 OU 表单可能缺失，缺失回退默认值；填了就严格校验不静默修正。
    const ouLookbackBars = parsed.ouLookbackBars === undefined ? 60 : Number(parsed.ouLookbackBars);
    if (!Number.isInteger(ouLookbackBars) || ouLookbackBars < 20 || ouLookbackBars > 500) {
      throw new Error("OU 回望窗口必须是 20 到 500 之间的整数（根）");
    }
    const ouEntryZ = parsed.ouEntryZ === undefined ? 2 : Number(parsed.ouEntryZ);
    if (!Number.isFinite(ouEntryZ) || ouEntryZ < 0.5 || ouEntryZ > 5) throw new Error("OU 入场 z 阈值必须在 0.5 到 5 之间，如 2 表示偏离均值 2σ 入场");
    const ouExitZ = parsed.ouExitZ === undefined ? 0 : Number(parsed.ouExitZ);
    if (!Number.isFinite(ouExitZ) || ouExitZ < -1 || ouExitZ >= ouEntryZ) throw new Error("OU 出场 z 阈值必须在 -1 到入场阈值之间（不含入场阈值），如 0 表示回到均值离场");
    const ouMaxHalfLifeBars = parsed.ouMaxHalfLifeBars === undefined ? 30 : Number(parsed.ouMaxHalfLifeBars);
    if (!Number.isFinite(ouMaxHalfLifeBars) || ouMaxHalfLifeBars < 1 || ouMaxHalfLifeBars > 500) {
      throw new Error("OU 半衰期上限必须在 1 到 500 根之间");
    }
    // MACD+KDJ 入场条件参数：旧存储/非该类型表单缺失回退原硬条件默认值
    // （量能 1.2、K 超卖 35、J 超卖 20、DIF>0 与超卖都要求），填了严格校验。
    const macdKdjVolumeMultiplier = parsed.macdKdjVolumeMultiplier === undefined ? 1.2 : Number(parsed.macdKdjVolumeMultiplier);
    if (!Number.isFinite(macdKdjVolumeMultiplier) || macdKdjVolumeMultiplier <= 0 || macdKdjVolumeMultiplier > 10) {
      throw new Error("MACD+KDJ 量能确认倍数必须在 0 到 10 之间，如 1.2 表示量超均量 1.2 倍确认");
    }
    const macdKdjKdjOversold = parsed.macdKdjKdjOversold === undefined ? 35 : Number(parsed.macdKdjKdjOversold);
    if (!Number.isFinite(macdKdjKdjOversold) || macdKdjKdjOversold < 0 || macdKdjKdjOversold > 100) {
      throw new Error("MACD+KDJ K 超卖阈值必须在 0 到 100 之间，如 35");
    }
    const macdKdjJOversold = parsed.macdKdjJOversold === undefined ? 20 : Number(parsed.macdKdjJOversold);
    if (!Number.isFinite(macdKdjJOversold) || macdKdjJOversold < 0 || macdKdjJOversold > 100) {
      throw new Error("MACD+KDJ J 超卖阈值必须在 0 到 100 之间，如 20");
    }
    if (parsed.macdKdjRequireDifPositive !== undefined && typeof parsed.macdKdjRequireDifPositive !== "boolean") {
      throw new Error("MACD+KDJ 要求 DIF>0 必须是开关值");
    }
    if (parsed.macdKdjRequireKdjOversold !== undefined && typeof parsed.macdKdjRequireKdjOversold !== "boolean") {
      throw new Error("MACD+KDJ 要求 KDJ 超卖必须是开关值");
    }
    const macdKdjRequireDifPositive = parsed.macdKdjRequireDifPositive !== false;
    const macdKdjRequireKdjOversold = parsed.macdKdjRequireKdjOversold !== false;
    // 卡尔曼平滑是实例级开关（策略无关预处理层）：旧存储/旧表单缺失按关，
    // 填了非布尔值直接报错，不静默当关掩盖用户意图。
    if (parsed.kalmanSmoothing !== undefined && typeof parsed.kalmanSmoothing !== "boolean") {
      throw new Error("卡尔曼信号平滑必须是开关值");
    }
    const kalmanSmoothing = parsed.kalmanSmoothing === true;
    // 实例方向：旧存储/旧表单缺失按 long（行为不变）；填了非法值直接报错。
    if (parsed.direction !== undefined && parsed.direction !== "long" && parsed.direction !== "short" && parsed.direction !== "both") {
      throw new Error("实例交易方向必须是只做多 / 只做空 / 多空双向");
    }
    const direction: StrategyDirection = parsed.direction === "short" || parsed.direction === "both" ? parsed.direction : "long";
    // 葛氏均线/阈值：旧存储/非葛氏表单缺失回退全局默认（20/60/120/1.1/0.08/0.12，
    // 与 strategy.config 默认一致，存量行为不变）；填了严格校验且快<中<慢。
    const gushiFastMA = parsed.gushiFastMA === undefined ? 20 : Number(parsed.gushiFastMA);
    const gushiMidMA = parsed.gushiMidMA === undefined ? 60 : Number(parsed.gushiMidMA);
    const gushiSlowMA = parsed.gushiSlowMA === undefined ? 120 : Number(parsed.gushiSlowMA);
    if (![gushiFastMA, gushiMidMA, gushiSlowMA].every((v) => Number.isInteger(v) && v >= 2 && v <= 500)) {
      throw new Error("葛氏均线周期必须是 2 到 500 之间的整数（根）");
    }
    if (!(gushiFastMA < gushiMidMA && gushiMidMA < gushiSlowMA)) {
      throw new Error(`葛氏均线周期必须满足快线<中线<慢线，当前 ${gushiFastMA}/${gushiMidMA}/${gushiSlowMA}`);
    }
    const gushiVolumeMultiplier = parsed.gushiVolumeMultiplier === undefined ? 1.1 : Number(parsed.gushiVolumeMultiplier);
    if (!Number.isFinite(gushiVolumeMultiplier) || gushiVolumeMultiplier <= 0 || gushiVolumeMultiplier > 10) {
      throw new Error("葛氏量能确认倍数必须在 0 到 10 之间，如 1.1");
    }
    const gushiG4BiasThreshold = parsed.gushiG4BiasThreshold === undefined ? 0.08 : Number(parsed.gushiG4BiasThreshold);
    const gushiG5BiasThreshold = parsed.gushiG5BiasThreshold === undefined ? 0.12 : Number(parsed.gushiG5BiasThreshold);
    if (!Number.isFinite(gushiG4BiasThreshold) || gushiG4BiasThreshold <= 0 || gushiG4BiasThreshold > 1
      || !Number.isFinite(gushiG5BiasThreshold) || gushiG5BiasThreshold <= 0 || gushiG5BiasThreshold > 1) {
      throw new Error("葛氏 G4/G5 乖离阈值必须在 0 到 1 之间，如 0.08 表示 8%");
    }
    return {
      name, type, symbol, interval, positionFraction, leverage, stopLossPct: stopLossPctFinal, trailingStopPct, takeProfitPct,
      ouLookbackBars, ouEntryZ, ouExitZ, ouMaxHalfLifeBars,
      macdKdjVolumeMultiplier, macdKdjKdjOversold, macdKdjJOversold,
      macdKdjRequireDifPositive, macdKdjRequireKdjOversold, kalmanSmoothing, direction,
      gushiFastMA, gushiMidMA, gushiSlowMA, gushiVolumeMultiplier, gushiG4BiasThreshold, gushiG5BiasThreshold,
    };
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
