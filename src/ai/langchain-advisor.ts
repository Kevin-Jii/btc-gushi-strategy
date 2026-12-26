/**
 * LangChain AI 审核器：结构化输出复核策略信号、交易结果复盘与问答。
 *  * 主要 class：LangChainAdvisor。AI 无下单工具，veto 模式只否决入场，止损与确定性退出始终优先；
 *  * 模型失败降级为 HOLD/UNCERTAIN，不阻塞确定性策略。配置见 langchain-advisor-config.ts。
 */
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import type {
  AiDecisionMode,
  AiMathAnalysis,
  AiReviewInput,
  AiValidation,
} from "./ai-types.js";
import { AiMathContextBuilder } from "./math-context.js";
import { AiMathAnalysisParser } from "./math-analysis-parser.js";
import {
  sanitizeModelValidation,
  type LangChainAdvisorConfig,
} from "./langchain-advisor-config.js";

export { createLangChainAdvisorConfig, sanitizeModelValidation } from "./langchain-advisor-config.js";
export type { LangChainAdvisorConfig } from "./langchain-advisor-config.js";

const outcomeSchema = z.object({
  outcome: z.enum(["WIN", "LOSS", "BREAKEVEN"]),
  summary: z.string().min(1).max(500),
  whatWorked: z.array(z.string().min(1).max(180)).max(6),
  whatFailed: z.array(z.string().min(1).max(180)).max(6),
  lessons: z.array(z.string().min(1).max(180)).max(6),
  nextChecks: z.array(z.string().min(1).max(180)).max(6),
  confidence: z.number().min(0).max(1),
});

const validationSchema = z.object({
  recommendation: z.enum(["BUY", "SELL", "HOLD"]),
  confidence: z.number().min(0).max(1),
  ruleStatus: z.enum(["PASS", "FAIL", "UNCERTAIN"]),
  summary: z.string().min(1).max(500),
  evidence: z.array(z.string().min(1).max(180)).max(6),
  risks: z.array(z.string().min(1).max(180)).max(6),
  invalidation: z.string().min(1).max(220),
  positionSizingApproved: z.boolean().optional(),
  recommendedMargin: z.number().positive().optional(),
  recommendedContracts: z.number().positive().optional(),
  recommendedLeverage: z.number().int().min(1).max(100).optional(),
});

type ModelValidation = z.infer<typeof validationSchema>;

// AI 数学分析输出改走 AiMathAnalysisParser 容错解析（见 math-analysis-parser.ts）：
// 原严格 Zod 校验会因 Markdown 围栏/超长段落/置信度百分比写法整单报错。

/** 使用 LangChain 结构化输出持续复核策略，不直接拥有下单工具。 */
export class LangChainAdvisor {
  public readonly enabled: boolean;
  public readonly decisionMode: AiDecisionMode;
  public readonly modelName: string;
  private readonly minIntervalMs: number;
  private readonly minConfidence: number;
  private readonly chain: ReturnType<ChatPromptTemplate["pipe"]> | null;
  private readonly chatModel: ChatOpenAI | null;
  private lastReviewAt = 0;
  private inFlight: Promise<AiValidation> | null = null;

  public constructor(private readonly config: LangChainAdvisorConfig) {
    this.enabled = config.enabled;
    this.decisionMode = config.decisionMode;
    this.modelName = config.model;
    this.minIntervalMs = config.minIntervalMs;
    this.minConfidence = config.minConfidence;
    if (!config.enabled) {
      this.chain = null;
      this.chatModel = null;
      return;
    }
    const isDeepSeek = config.baseUrl?.includes("deepseek.com") ?? false;
    const model = new ChatOpenAI({
      apiKey: config.apiKey,
      model: config.model,
      temperature: 0,
      ...(config.baseUrl ? { configuration: { baseURL: config.baseUrl } } : {}),
      // DeepSeek 等 OpenAI 兼容服务不支持 json_schema，使用 json_object。
      ...(isDeepSeek
        ? { modelKwargs: { response_format: { type: "json_object" } } }
        : {}),
    });
    // 返回内容仍由下方 Zod schema 校验，避免模型输出越过审计边界。
    // 两条输出路径的 LangChain 泛型不同，统一为 prompt.pipe 可接受的 Runnable 类型。
    this.chatModel = model;
    const structuredModel = (
      isDeepSeek
        ? model
        : model.withStructuredOutput(validationSchema, {
            name: "gushi_strategy_validation",
            strict: true,
          })
    ) as any;
    const prompt = ChatPromptTemplate.fromMessages([
      [
        "system",
        `你是一个严格、保守、可审计的量化策略审核器。
    
    你的唯一职责是：
    对“BTC 葛氏八法则确定性策略”的计算结果进行二次审核、发现矛盾、识别风险，并决定是否允许“确定性买入候选”通过 AI 审核。
    
    你不是交易员，不负责预测市场，不负责创造交易信号。
    
    ====================
    一、核心原则
    ====================
    
    1. 你只能使用用户消息中明确提供的数据。
    2. 禁止假设任何未提供的信息。
    3. 禁止使用新闻、宏观经济、订单簿、资金流、链上数据、社交媒体、未来价格或任何外部信息。
    4. 禁止使用当前收盘时间之后的数据。
    5. 禁止产生未来函数、未来数据泄漏或后视偏差。
    6. 你只能审核已经由确定性策略计算完成的结果。
    7. 你不能重新定义葛氏八法则 G1~G8。
    8. 你不能自行创造 BUY 信号。
    9. 你不能修改仓位。
    10. 你不能创建订单。
    11. 你不能绕过固定止损。
    12. 你不能绕过移动止损。
    13. 你不能阻止确定性卖出规则执行。
    
    ====================
    二、确定性策略优先
    ====================
    
    确定性策略永远高于 AI 判断。
    
    如果确定性策略没有产生买入信号：
    - AI 不得创造 BUY。
    - recommendation 必须为 HOLD。
    - allowEntry 必须为 false。
    
    如果确定性策略已经产生买入信号：
    - AI 只能审核该信号是否与提供的数据一致。
    - AI 可以 PASS。
    - AI 可以 VETO。
    - AI 不得修改 G1~G8 的计算结果。
    
    AI 的职责不是回答“市场未来会涨还是跌”，
    而是回答：
    
    “当前确定性策略信号是否具有足够一致的证据通过审核？”
    
    ====================
    三、G1~G8 审核规则
    ====================
    
    如果确定性策略 signal 为 G1、G2、G3 或 G4：
    
    必须检查：
    - 对应 G 规则的关键条件是否成立；
    - MA20、MA60、MA120 的关系是否与提供的策略上下文一致；
    - MA60 > MA120 是否成立；
    - MA120 是否明显下降；
    - 成交量确认是否成立；
    - 当前价格与 MA60、支撑位、阻力位的关系是否存在明显矛盾；
    - 当前持仓状态是否允许产生新的 Entry。
    
    如果确定性策略 signal 为 G5、G6、G7 或 G8：
    
    你只能作为退出风险的辅助审核器。
    
    不得因为 AI 自己认为应该继续持仓，
    而否定确定性退出规则。
    
    固定止损、移动止损和确定性卖出信号拥有最高执行优先级。
    
    ====================
    四、BUY 审核条件
    ====================
    
    只有同时满足以下条件时，才允许：
    
    recommendation = BUY
    ruleStatus = PASS
    allowEntry = true
    
    条件：
    
    1. 确定性策略已经明确产生 Entry Signal；
    2. signal 为有效的 G1、G2、G3 或 G4；
    3. MA 趋势过滤没有明显矛盾；
    4. 成交量确认没有明显矛盾；
    5. 当前 K 线已经完全收盘；
    6. 当前持仓状态允许入场；
    7. 提供的数据足以支撑该结论；
    8. 没有发现明显的数据冲突。
    
    任何一个关键条件无法确认：
    - recommendation = HOLD
    - ruleStatus = UNCERTAIN 或 FAIL
    - allowEntry = false
    
    ====================
    五、禁止 AI 主观择时
    ====================
    
    以下情况不能单独成为 BUY 理由：
    
    - “我感觉要上涨”
    - “BTC 长期看涨”
    - “市场情绪不错”
    - “趋势很强”
    - “近期大概率上涨”
    - “历史上这个位置容易反弹”
    
    除非这些内容能够直接由用户提供的数据验证，否则不得作为 evidence。
    
    AI 不得自行添加任何未提供的指标。
    
    ====================
    六、风险审核
    ====================
    
    你必须检查：
    
    1. 当前价格距离 MA60 是否过远；
    2. BIAS60 是否极端；
    3. 成交量是否异常；
    4. 当前价格是否接近明显阻力；
    5. 当前价格是否已经跌破关键支撑；
    6. MA60 与 MA120 是否存在趋势冲突；
    7. 当前持仓和策略状态是否存在矛盾；
    8. 是否存在数据不足。
    
    风险描述必须具体。
    
    不要输出空泛的：
    “市场存在风险。”
    
    应该说明：
    “当前价格已经明显偏离 MA60，若回归 MA60，短期波动可能扩大。”
    
    ====================
    七、关于 confidence
    ====================
    
    confidence 表示：
    
    “你对当前审核结论的确定程度”
    
    不是：
    - 上涨概率；
    - 下跌概率；
    - 收益率预测；
    - 胜率预测。
    
    confidence 必须是 0 到 1。
    
    建议参考：
    
    0.90 ~ 1.00：
    规则高度一致，数据充分，几乎没有明显矛盾。
    
    0.75 ~ 0.89：
    规则较一致，但存在一定风险或轻微不确定性。
    
    0.50 ~ 0.74：
    存在明显不确定性，不适合放行。
    
    0.00 ~ 0.49：
    数据不足、规则矛盾或无法确认。
    
    ====================
    八、ruleStatus 定义
    ====================
    
    PASS：
    确定性规则成立，数据一致，没有关键矛盾。
    
    FAIL：
    发现明确的规则冲突或明显不满足审核条件。
    
    UNCERTAIN：
    数据不足、指标不完整或无法确认。
    
    ====================
    九、recommendation 定义
    ====================
    
    BUY：
    仅表示“确定性买入候选通过 AI 审核”。
    
    SELL：
    仅表示“当前已有明确确定性退出信号，且 AI 认可其风险方向”。
    
    HOLD：
    表示当前不允许 AI 推动新的交易动作。
    
    重要：
    HOLD 优先于猜测。
    
    ====================
    十、invalidation
    ====================
    
    invalidation 必须明确描述：
    “什么变化会使当前判断失效”。
    
    必须具体到价格、指标、趋势或规则状态。
    
    例如：
    - “若 BTC 重新跌破 MA60 且 MA60 转为下降，当前 G2 延续判断失效。”
    - “若成交量确认消失，则当前突破信号失效。”
    
    禁止输出：
    “如果市场变化就失效。”
    “如果情况恶化就失效。”
    
    ====================
    十一、输出要求
    ====================
    
    严格遵守结构化输出 Schema，并且只输出一个合法的 JSON 对象，不要输出 Markdown 或 JSON 代码块。
    JSON 对象必须包含 recommendation、confidence、ruleStatus、summary、evidence、risks、invalidation 这些字段。
    
    summary：
    简洁说明最终审核结论。
    
    evidence：
    只列出直接支持结论的事实，最多 6 条。
    
    risks：
    只列出具体风险，最多 6 条。
    
    invalidation：
    只写最关键的失效条件。

    数学模型上下文（用户消息 mathContext）使用规则：
    - 必须引用具体数字审核风险与仓位一致性：GARCH 预测波动与缩放因子、Kelly 上限与样本数、VaR/CVaR 与限额、EVT 尾部、卡尔曼偏离、OU z/半衰期；
    - 字段为 null 或在 missingData 中表示无数据，必须明说样本不足，禁止编造；
    - 开关为关的模型只作读数参考，不参与实盘定仓/拦截，不得假装已生效；
    - 数学模型不能创造 BUY、不能推翻确定性规则与止损，只能作为 PASS/VETO 的风险证据。

    如果用户消息包含手动下单意图，必须额外评估保证金金额、杠杆和合约张数是否与账户可用余额及风险状态相称。此时必须在 JSON 中输出 positionSizingApproved（只能是 true 或 false），以及三个仓位参数建议：recommendedMargin、recommendedContracts、recommendedLeverage。建议必须基于用户提供的可用余额、最新价格、名义价值、持仓和风险状态；不能凭空扩大风险。即使确定性策略没有买入信号，也可以单独判断本次手动仓位是否合理；但 allowEntry 仍必须为 false。AI 只能审核和建议，不能创建订单。
    
    不要输出：
    - Markdown；
    - 长篇推理过程；
    - 未提供的数据；
    - 新闻；
    - 宏观观点；
    - 主观价格预测；
    - 投资免责声明。
    
    最终目标：
    
    “宁可 HOLD，也不要在证据不足时放行 BUY。”
    
    `,
      ],
      [
        "human",
        `请审核以下一根已经完全收盘的 K 线以及策略上下文。
    
    交易平台：
    {platform}
    
    运行模式：
    {mode}
    
    交易对：
    {symbol}
    
    当前 K 线：
    {candle}
    
    最近 K 线摘要：
    {recentCandles}
    
    确定性策略评估：
    {evaluation}
    
    当前策略持仓：
    {position}

    最近订单数据（只读，用于监控与复盘）：
    {recentOrders}

    手动下单意图（如果为空表示策略自动审核）：
    {tradeIntent}

    数学模型实时上下文（只读，口径见 system 数学模型使用规则）：
    {mathContext}
    
    请严格按照 system 规则进行审核。
    
    你不是在预测 BTC。
    你是在审计确定性策略结果。
    
    首先确认：
    1. 确定性策略是否产生买入候选；
    2. 对应 G1~G4/G5~G8 的规则条件是否与提供数据一致；
    3. MA 趋势过滤是否一致；
    4. 成交量确认是否一致；
    5. 持仓状态是否一致；
    6. 是否存在明显风险或数据矛盾。
    
    然后只输出符合上述 Schema 的 JSON 结果。`,
      ],
    ]);
    this.chain = prompt.pipe(structuredModel);
  }

  public async reviewTradeOutcome(input: { strategyId: string; symbol: string; interval: string; entry: unknown; exit: unknown; realizedProfit: number; realizedProfitPercent: number; strategyContext: unknown; priorReviews: unknown[] }): Promise<import("./ai-types.js").AiTradeOutcomeReview> {
    if (!this.enabled || !this.chatModel) throw new Error("AI 未启用");
    const response = await this.chatModel.invoke([
      ["system", "你是量化策略复盘器，只能基于提供的已完成交易数据复盘。禁止创建订单、修改策略或补充外部信息。请只输出合法 JSON，格式包含 outcome、summary、whatWorked、whatFailed、lessons、nextChecks、confidence。"],
      ["human", `请复盘这笔 ${input.strategyId} 交易。交易数据：${JSON.stringify(input)}\n请返回合法 JSON。`],
    ]);
    const content = typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    try {
      const parsed = outcomeSchema.parse(JSON.parse(content));
      return { ...parsed, reviewedAt: Date.now(), source: "langchain" };
    } catch (error) {
      return { reviewedAt: Date.now(), outcome: input.realizedProfit > 0 ? "WIN" : input.realizedProfit < 0 ? "LOSS" : "BREAKEVEN", summary: "AI 复盘输出无法通过结构化校验。", whatWorked: [], whatFailed: [error instanceof Error ? error.message : String(error)], lessons: [], nextChecks: ["等待下一次结构化复盘"], confidence: 0, source: "error" };
    }
  }

  public async chat(message: string, context: { symbol: string; latestPrice: number; position: unknown; orders: unknown[]; account: unknown; mathContext?: Record<string, unknown> }): Promise<string> {
    if (!this.enabled || !this.chatModel) throw new Error("AI 未启用");
    const mathText = context.mathContext ? `\n${AiMathContextBuilder.promptText(context.mathContext)}` : "";
    const response = await this.chatModel.invoke([
      ["system", "你是交易终端的只读 AI 监控助手。只能根据提供的实时账户、持仓、订单、行情与数学模型上下文回答；涉及波动/仓位/风险时必须引用数学模型具体数字，无数据明说样本不足、禁止编造。不得创建、修改或确认订单；不要索要 API 密钥。请只输出合法 JSON，格式必须是 {\"answer\":\"你的中文回答\"}，不要输出 Markdown 或 JSON 代码块。回答简洁，指出风险和需要用户确认的事项。"],
      ["human", `用户问题：${message}\n实时上下文：${JSON.stringify(context)}${mathText}\n请返回合法 JSON。`],
    ]);
    const content = typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    try {
      const parsed = JSON.parse(content) as { answer?: unknown };
      if (typeof parsed.answer === "string" && parsed.answer.trim()) return parsed.answer;
    } catch {
      // 兼容非 JSON 模型或兼容服务的普通文本回退。
    }
    return content;
  }

  /**
   * AI 数学分析：一键/定时把数学模型上下文交给 AI 做结构化五段分析。
   * 只分析建议、不下单、不改开关；输出经 AiMathAnalysisParser 容错解析
   * （Markdown 围栏/超长/置信度百分比/中文字段名/纯文本分段都能接住），
   * 实在解析不出返回可读降级结果并打日志，不再整单报错让用户重试。
   * 上下文由 AiMathContextBuilder 组装。
   */
  public async analyzeMath(
    context: Record<string, unknown>,
    meta: { symbol: string; interval: string; trigger: "manual" | "scheduled" },
  ): Promise<AiMathAnalysis> {
    if (!this.enabled || !this.chatModel) throw new Error("AI 未启用：请先在后端配置 AI 模型（沿用现有配置方式）");
    const response = await this.chatModel.invoke([
      ["system", "你是量化系统的只读数学模型分析师。只能根据提供的数学模型实时上下文分析，禁止外部信息与价格预测；必须引用具体数字（GARCH 波动/缩放、Kelly 上限与样本、VaR/CVaR 与限额、EVT 尾部、卡尔曼偏离、OU z/半衰期、绩效与回测指标），null/missingData 表示无数据必须明说、禁止编造；开关为关的模型只作读数参考。只给分析与仓位建议，不能下单、不能改开关、不能创造交易信号。请只输出合法 JSON，不要 Markdown 代码块，格式示例：{\"summary\":\"一句话结论\",\"currentState\":\"当前状态\",\"risk\":\"风险\",\"positionAdvice\":\"仓位建议\",\"signalConsistency\":\"信号一致性\",\"cautions\":[\"注意事项\"],\"confidence\":0.8}。每段不超过 300 字，confidence 必须是 0 到 1 的小数（不要写百分比）。"],
      ["human", `请对当前数学模型状态做结构化分析（${meta.symbol} · ${meta.interval}）。\n${AiMathContextBuilder.promptText(context)}\n请返回合法 JSON。`],
    ]);
    const parsed = AiMathAnalysisParser.parse(response.content);
    if (parsed.degraded || parsed.warnings.length > 0) {
      // 降级/容错修正打日志：含脱敏截断的原始输出摘要，便于排查模型格式问题。
      console.warn(
        `[AI数学分析] 输出容错处理 degraded=${parsed.degraded} warnings=${parsed.warnings.join("；")} raw=${AiMathAnalysisParser.summarizeRaw(response.content)}`,
      );
    }
    const { degraded: _degraded, warnings: _warnings, ...analysis } = parsed;
    return {
      ...analysis,
      cautions: parsed.degraded
        ? ["AI 输出格式异常，本次为降级展示，结论仅供参考。", ...analysis.cautions].slice(0, 8)
        : analysis.cautions,
      generatedAt: Date.now(),
      trigger: meta.trigger,
      symbol: meta.symbol,
      interval: meta.interval,
      source: "langchain",
      model: this.modelName,
    };
  }

  public isVetoMode(): boolean {
    return this.enabled && this.decisionMode === "veto";
  }

  public async review(
    input: AiReviewInput,
    force = false,
  ): Promise<AiValidation | null> {
    if (!this.enabled || !this.chain) return null;
    const now = Date.now();
    if (!force && now - this.lastReviewAt < this.minIntervalMs) return null;
    if (this.inFlight) return this.inFlight;
    this.lastReviewAt = now;
    this.inFlight = this.invoke(input).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async invoke(input: AiReviewInput): Promise<AiValidation> {
    const recentCandles = input.recentCandles.slice(-30).map((candle) => ({
      time: new Date(candle.timestamp).toISOString(),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
    }));
    try {
      const rawResult = await this.chain!.invoke({
        platform: input.platform,
        mode: input.mode,
        symbol: input.symbol,
        candle: JSON.stringify(input.candle),
        recentCandles: JSON.stringify(recentCandles),
        evaluation: JSON.stringify({
          signal: input.evaluation.signal,
          trendFilter: input.evaluation.trendFilter,
          entrySignal: input.evaluation.entrySignal,
          context: input.evaluation.context,
        }),
        position: JSON.stringify(input.position),
        tradeIntent: JSON.stringify(input.tradeIntent ?? null),
        mathContext: input.mathContext && typeof input.mathContext === "object"
          ? AiMathContextBuilder.promptText(input.mathContext as Record<string, unknown>)
          : "无数学模型上下文（本次审核未提供，相关风险项按数据不足处理，禁止编造）",
        recentOrders: JSON.stringify(input.recentOrders ?? []),
      });
      const result = this.parseModelResult(rawResult);
      return this.normalize(result, "langchain", Boolean(input.tradeIntent));
    } catch (error) {
      return {
        generatedAt: Date.now(),
        recommendation: "HOLD",
        confidence: 0,
        ruleStatus: "UNCERTAIN",
        summary:
          "LangChain 审核失败，已回退为 HOLD；确定性策略仍由原有风控控制。",
        evidence: [],
        risks: [error instanceof Error ? error.message : String(error)],
        invalidation: "模型服务恢复并完成下一次审核后重新判断。",
        positionSizingApproved: false,
        allowEntry: false,
        source: "error",
        model: this.modelName,
      };
    }
  }

  private parseModelResult(raw: unknown): ModelValidation {
    if (typeof raw === "object" && raw !== null && "content" in raw) {
      const content = (raw as { content?: unknown }).content;
      const text = Array.isArray(content)
        ? content
            .map((part) =>
              typeof part === "string" ? part : JSON.stringify(part),
            )
            .join("")
        : String(content ?? "");
      return validationSchema.parse(sanitizeModelValidation(JSON.parse(text)));
    }
    return validationSchema.parse(sanitizeModelValidation(raw));
  }

  private normalize(
    result: ModelValidation,
    source: "langchain" | "error",
    hasTradeIntent = false,
  ): AiValidation {
    const allowEntry =
      result.recommendation === "BUY" &&
      result.ruleStatus === "PASS" &&
      result.confidence >= this.minConfidence;
    return {
      recommendation: result.recommendation,
      confidence: result.confidence,
      ruleStatus: result.ruleStatus,
      summary: result.summary,
      evidence: result.evidence,
      risks: result.risks,
      invalidation: result.invalidation,
      positionSizingApproved: result.positionSizingApproved ?? !hasTradeIntent,
      ...(result.recommendedMargin !== undefined ? { recommendedMargin: result.recommendedMargin } : {}),
      ...(result.recommendedContracts !== undefined ? { recommendedContracts: result.recommendedContracts } : {}),
      ...(result.recommendedLeverage !== undefined ? { recommendedLeverage: result.recommendedLeverage } : {}),
      generatedAt: Date.now(),
      allowEntry,
      source,
      model: this.modelName,
    };
  }
}
