/**
 * LangChain 审核器配置与模型输出清洗。
 * 安全口径：无 API Key 时审核器保持关闭、不影响确定性策略；
 * 模型给的仓位建议先清洗无效值再过严格 schema，AI 无下单工具、只做审核。
 */
import type { AiDecisionMode } from "./ai-types.js";

/** LangChain 审核器配置：开关、决策模式、模型与节流/置信阈值。 */
export interface LangChainAdvisorConfig {
  enabled: boolean;
  decisionMode: AiDecisionMode;
  apiKey: string;
  model: string;
  baseUrl?: string;
  minIntervalMs: number;
  minConfidence: number;
}

/**
 * 配置工厂与输出清洗（无状态静态方法）。
 * createLangChainAdvisorConfig 从环境变量装配；sanitizeModelValidation
 * 把模型用 0 表示“不提供建议”的仓位字段移除，避免严格校验误杀整条结果。
 */
export class LangChainAdvisorConfigFactory {
/** 模型常用 0 表示“不提供建议”；将无效仓位值移除，再由严格 schema 校验其余字段。 */
public static sanitizeModelValidation(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const output = { ...(value as Record<string, unknown>) };
  const margin = Number(output.recommendedMargin);
  const contracts = Number(output.recommendedContracts);
  const leverage = Number(output.recommendedLeverage);
  if (!Number.isFinite(margin) || margin <= 0) delete output.recommendedMargin;
  if (!Number.isFinite(contracts) || contracts <= 0) delete output.recommendedContracts;
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) delete output.recommendedLeverage;
  if (output.positionSizingApproved === true && (!output.recommendedMargin || !output.recommendedContracts || !output.recommendedLeverage)) output.positionSizingApproved = false;
  return output;
}


private static numberEnv(value: string | undefined, fallback: number): number {
  if (!value || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 从环境变量创建 LangChain 审核器；没有模型密钥时保持关闭，不影响原策略。 */
public static createLangChainAdvisorConfig(
  env: NodeJS.ProcessEnv = process.env,
): LangChainAdvisorConfig {
  const apiKey = (
    env.LANGCHAIN_OPENAI_API_KEY ??
    env.OPENAI_API_KEY ??
    ""
  ).trim();
  const requestedMode = (env.LANGCHAIN_DECISION_MODE ?? "advisory")
    .trim()
    .toLowerCase();
  const decisionMode: AiDecisionMode =
    requestedMode === "veto" ? "veto" : "advisory";
  const enabled = env.LANGCHAIN_ENABLED === "true" && apiKey !== "";
  const minConfidence = Math.min(
    1,
    Math.max(0, LangChainAdvisorConfigFactory.numberEnv(env.LANGCHAIN_MIN_CONFIDENCE, 0.7)),
  );
  return {
    enabled,
    decisionMode,
    apiKey,
    model: (env.LANGCHAIN_MODEL ?? "gpt-4o-mini").trim(),
    ...(env.LANGCHAIN_BASE_URL?.trim()
      ? { baseUrl: env.LANGCHAIN_BASE_URL.trim() }
      : {}),
    minIntervalMs: Math.max(
      0,
      LangChainAdvisorConfigFactory.numberEnv(env.LANGCHAIN_MIN_INTERVAL_MS, 15 * 60 * 1000),
    ),
    minConfidence,
  };
}

}

export const sanitizeModelValidation = LangChainAdvisorConfigFactory.sanitizeModelValidation;
export const createLangChainAdvisorConfig = LangChainAdvisorConfigFactory.createLangChainAdvisorConfig;
