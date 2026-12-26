/**
 * AI 数学分析容错解析器：把模型五花八门的输出收敛成固定五段结构。
 *
 * 背景：analyzeMath 原先对模型输出做严格 JSON.parse + Zod 上限校验，
 * 模型只要返回 Markdown 代码块、段落超长、置信度写成 85% / 85、
 * cautions 写成单个字符串、或用了中文字段名，整单就报错让用户重试，
 * 而重试大概率还是同样的格式。本解析器逐层容错：
 * 提取 JSON 块 -> 字段别名 -> 类型归一 -> 超长截断 -> 缺失补位 ->
 * 纯文本按标题分段兜底。实在解析不出也返回可读降级结果，不抛错。
 * 只做格式收敛，不改分析内容口径；降级情况通过 warnings 暴露给调用方打日志。
 */

/** 解析后的五段结构，与 AiMathAnalysis 的分析字段一一对应。 */
export interface ParsedMathAnalysis {
  summary: string;
  currentState: string;
  risk: string;
  positionAdvice: string;
  signalConsistency: string;
  cautions: string[];
  confidence: number;
  /** 是否走了降级路径（补位/分段兜底/空输出），调用方据此打日志与提示。 */
  degraded: boolean;
  /** 容错过程中发生的修正说明，便于日志排查模型输出格式问题。 */
  warnings: string[];
}

/** 各文本段长度上限：超长截断而不是整单校验失败。 */
const LIMITS = {
  summary: 500,
  currentState: 800,
  risk: 800,
  positionAdvice: 800,
  signalConsistency: 800,
  cautionItem: 220,
  cautionCount: 8,
} as const;

/** 字段别名表：英文变体 + 中文字段名，模型爱怎么写都尽量接住。 */
const FIELD_ALIASES: Record<string, string[]> = {
  summary: ["summary", "conclusion", "overview", "结论", "总结", "摘要", "一句话结论"],
  currentState: ["currentState", "current_state", "state", "status", "当前状态", "现状", "状态"],
  risk: ["risk", "risks", "riskAnalysis", "风险", "风险分析"],
  positionAdvice: ["positionAdvice", "position_advice", "position", "advice", "仓位建议", "仓位", "建议"],
  signalConsistency: ["signalConsistency", "signal_consistency", "consistency", "信号一致性", "一致性"],
  cautions: ["cautions", "caution", "notes", "warnings", "注意事项", "注意", "提醒"],
  confidence: ["confidence", "置信度", "可信度"],
};

/** 缺失段的补位文案：明说无数据，不编造分析。 */
const FALLBACKS: Record<string, string> = {
  summary: "AI 未给出明确结论（输出格式异常，已降级展示）。",
  currentState: "AI 未提供当前状态分析，请结合数据模型页读数自行判断。",
  risk: "AI 未提供风险分析，请结合 VaR/CVaR 与 EVT 读数自行判断。",
  positionAdvice: "AI 未提供仓位建议，维持现有仓位与开关设置，不要据此调整。",
  signalConsistency: "AI 未提供信号一致性分析。",
};

/** 纯文本分段标题：模型不用 JSON 时按中文标题切段。 */
const SECTION_HEADINGS: Array<{ field: string; pattern: RegExp }> = [
  { field: "summary", pattern: /(?:一句话)?(?:结论|总结|摘要)/ },
  { field: "currentState", pattern: /当前状态|现状/ },
  { field: "risk", pattern: /风险(?:分析)?/ },
  { field: "positionAdvice", pattern: /仓位建议|仓位/ },
  { field: "signalConsistency", pattern: /信号一致性|一致性/ },
  { field: "cautions", pattern: /注意事项|注意|提醒/ },
  { field: "confidence", pattern: /置信度|可信度/ },
];

export class AiMathAnalysisParser {
  /**
   * 解析模型原始输出（字符串 / 内容块数组 / 已解析对象）为五段结构。
   * 永不抛错：最差返回全补位的降级结果，degraded=true。
   */
  public static parse(raw: unknown): ParsedMathAnalysis {
    const warnings: string[] = [];
    const text = AiMathAnalysisParser.extractText(raw);
    const obj = AiMathAnalysisParser.extractObject(raw, text, warnings);
    if (obj) return AiMathAnalysisParser.fromObject(obj, warnings);
    return AiMathAnalysisParser.fromPlainText(text, warnings);
  }

  /**
   * 原始输出脱敏摘要：打日志用。截断 500 字、折叠空白，
   * 并抹掉疑似密钥/令牌串，避免模型回显上下文里的敏感内容进日志。
   */
  public static summarizeRaw(raw: unknown): string {
    const text = AiMathAnalysisParser.extractText(raw).replace(/\s+/g, " ").trim();
    const redacted = text
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
      .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***")
      .replace(/(api[_-]?key|secret|token|password)["'\s:=]+[^\s"',}]{6,}/gi, "$1=***");
    return redacted.length > 500 ? `${redacted.slice(0, 500)}…(共${redacted.length}字)` : redacted;
  }

  /** 把各种形态的模型输出抽成纯文本：字符串原样，内容块数组拼 text，对象转 JSON。 */
  private static extractText(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) {
      return raw
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object") {
            const record = part as Record<string, unknown>;
            if (typeof record.text === "string") return record.text;
            if (typeof record.content === "string") return record.content;
          }
          return "";
        })
        .join("");
    }
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      if ("content" in record) return AiMathAnalysisParser.extractText(record.content);
      try {
        return JSON.stringify(raw);
      } catch {
        return "";
      }
    }
    return raw == null ? "" : String(raw);
  }

  /**
   * 尝试得到字段对象：入参本身是对象直接用；文本则剥 Markdown 围栏、
   * 提取首个平衡 JSON 对象、做轻量修复（智能引号/尾逗号）后再解析。
   * 嵌套包装（{analysis:{...}} 等）自动下钻一层。
   */
  private static extractObject(
    raw: unknown,
    text: string,
    warnings: string[],
  ): Record<string, unknown> | null {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      if (!("content" in record)) return AiMathAnalysisParser.unwrap(record);
    }
    const jsonText = AiMathAnalysisParser.extractJsonBlock(text);
    if (!jsonText) return null;
    for (const candidate of [jsonText, AiMathAnalysisParser.repairJson(jsonText)]) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (candidate !== jsonText) warnings.push("JSON 经轻量修复后解析成功");
          return AiMathAnalysisParser.unwrap(parsed as Record<string, unknown>);
        }
      } catch {
        // 继续尝试修复版；都失败则走纯文本分段。
      }
    }
    warnings.push("文本含 JSON 样片段但解析失败，转纯文本分段");
    return null;
  }

  /** 下钻常见包装层：{analysis/result/data/output: {...}}。 */
  private static unwrap(record: Record<string, unknown>): Record<string, unknown> {
    const hasKnownField = Object.values(FIELD_ALIASES).some((aliases) =>
      aliases.some((alias) => alias in record),
    );
    if (hasKnownField) return record;
    for (const key of ["analysis", "result", "data", "output", "answer"]) {
      const inner = record[key];
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
      }
      if (typeof inner === "string") {
        const nested = AiMathAnalysisParser.extractJsonBlock(inner);
        if (nested) {
          try {
            const parsed: unknown = JSON.parse(AiMathAnalysisParser.repairJson(nested));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            // 内层也解析不了就保留外层，字段缺失走补位。
          }
        }
      }
    }
    return record;
  }

  /** 剥 Markdown 围栏并提取首个平衡的 {...} 对象（尊重字符串内括号）。 */
  private static extractJsonBlock(text: string): string | null {
    const unfenced = text.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "");
    const start = unfenced.indexOf("{");
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < unfenced.length; i += 1) {
      const ch = unfenced[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return unfenced.slice(start, i + 1);
      }
    }
    // 括号不平衡（输出被截断）：把剩余部分交给修复逻辑补尾括号。
    return unfenced.slice(start);
  }

  /** 轻量 JSON 修复：智能引号、尾逗号、截断未闭合的字符串与括号。 */
  private static repairJson(text: string): string {
    let repaired = text
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/,\s*([}\]])/g, "$1");
    // 补齐未闭合字符串与括号（模型输出被 max_tokens 截断时常见）。
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (const ch of repaired) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
    if (inString) repaired += '"';
    repaired = repaired.replace(/,\s*$/, "");
    if (depth > 0) repaired += "}".repeat(depth);
    return repaired;
  }

  /** 从字段对象组装五段：别名取值、类型归一、截断、缺失补位。 */
  private static fromObject(
    record: Record<string, unknown>,
    warnings: string[],
  ): ParsedMathAnalysis {
    let degraded = false;
    const pick = (field: string): unknown => {
      for (const alias of FIELD_ALIASES[field] ?? [field]) {
        if (alias in record && record[alias] != null && record[alias] !== "") {
          return record[alias];
        }
      }
      return undefined;
    };
    const textField = (field: keyof typeof FALLBACKS, limit: number): string => {
      const value = AiMathAnalysisParser.toText(pick(field));
      if (!value) {
        degraded = true;
        warnings.push(`字段 ${field} 缺失，已补位`);
        return FALLBACKS[field] as string;
      }
      return AiMathAnalysisParser.truncate(value, limit, field, warnings);
    };
    const cautions = AiMathAnalysisParser.toCautions(pick("cautions"), warnings);
    const confidence = AiMathAnalysisParser.toConfidence(pick("confidence"), warnings, () => {
      degraded = true;
    });
    return {
      summary: textField("summary", LIMITS.summary),
      currentState: textField("currentState", LIMITS.currentState),
      risk: textField("risk", LIMITS.risk),
      positionAdvice: textField("positionAdvice", LIMITS.positionAdvice),
      signalConsistency: textField("signalConsistency", LIMITS.signalConsistency),
      cautions,
      confidence,
      degraded,
      warnings,
    };
  }

  /**
   * 纯文本兜底：按中文标题分段；没有标题就整段作当前状态、
   * 首句作结论，其余补位。空输出返回全补位降级结果。
   */
  private static fromPlainText(text: string, warnings: string[]): ParsedMathAnalysis {
    const clean = text.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
    if (!clean) {
      warnings.push("模型输出为空，返回降级结果");
      return {
        summary: FALLBACKS.summary as string,
        currentState: FALLBACKS.currentState as string,
        risk: FALLBACKS.risk as string,
        positionAdvice: FALLBACKS.positionAdvice as string,
        signalConsistency: FALLBACKS.signalConsistency as string,
        cautions: ["AI 本次未返回可解析内容，已降级展示；可稍后重试。"],
        confidence: 0,
        degraded: true,
        warnings,
      };
    }
    warnings.push("模型未返回 JSON，按纯文本分段兜底");
    const sections = AiMathAnalysisParser.splitSections(clean);
    const get = (field: string, limit: number): string => {
      const value = sections[field]?.trim();
      return value
        ? AiMathAnalysisParser.truncate(value, limit, field, warnings)
        : (FALLBACKS[field] as string);
    };
    const firstSentence = clean.split(/[。\n]/)[0]?.trim() ?? "";
    return {
      summary: sections.summary?.trim()
        ? get("summary", LIMITS.summary)
        : AiMathAnalysisParser.truncate(firstSentence || clean, LIMITS.summary, "summary", warnings),
      currentState: sections.currentState?.trim()
        ? get("currentState", LIMITS.currentState)
        : AiMathAnalysisParser.truncate(clean, LIMITS.currentState, "currentState", warnings),
      risk: get("risk", LIMITS.risk),
      positionAdvice: get("positionAdvice", LIMITS.positionAdvice),
      signalConsistency: get("signalConsistency", LIMITS.signalConsistency),
      cautions: sections.cautions?.trim()
        ? AiMathAnalysisParser.toCautions(sections.cautions, warnings)
        : ["AI 输出非结构化格式，已按文本分段降级展示，结论仅供参考。"],
      confidence: AiMathAnalysisParser.toConfidence(sections.confidence, warnings, () => undefined),
      degraded: true,
      warnings,
    };
  }

  /** 按标题行切分纯文本：标题可带 Markdown #、序号、冒号。 */
  private static splitSections(text: string): Record<string, string> {
    const sections: Record<string, string> = {};
    let current: string | null = null;
    for (const line of text.split(/\r?\n/)) {
      const stripped = line.replace(/^[#>*\-\s\d.、]+/, "").trim();
      const heading = SECTION_HEADINGS.find(({ pattern }) => {
        const match = stripped.match(pattern);
        return match !== null && (match.index ?? 99) <= 2;
      });
      if (heading) {
        current = heading.field;
        const rest = stripped.replace(heading.pattern, "").replace(/^[:：\s]+/, "").trim();
        sections[current] = rest ? `${rest}\n` : "";
        continue;
      }
      if (current) sections[current] = `${sections[current] ?? ""}${line}\n`;
    }
    return sections;
  }

  /** 任意值转文本：字符串原样，数字转字符串，数组逐项拼接，对象取文本值拼接。 */
  private static toText(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (Array.isArray(value)) {
      return value.map((item) => AiMathAnalysisParser.toText(item)).filter(Boolean).join("；");
    }
    if (value && typeof value === "object") {
      return Object.values(value as Record<string, unknown>)
        .map((item) => AiMathAnalysisParser.toText(item))
        .filter(Boolean)
        .join("；");
    }
    return "";
  }

  /** cautions 归一：数组逐项、单个字符串按行/分号拆、对象取文本；逐项截断限条数。 */
  private static toCautions(value: unknown, warnings: string[]): string[] {
    let items: string[] = [];
    if (Array.isArray(value)) {
      items = value.map((item) => AiMathAnalysisParser.toText(item)).filter(Boolean);
    } else if (typeof value === "string" && value.trim()) {
      items = value.split(/[\n；;]+/).map((item) => item.replace(/^[-\d.、\s]+/, "").trim()).filter(Boolean);
      if (items.length > 1) warnings.push("cautions 为单个字符串，已拆分");
    } else {
      const single = AiMathAnalysisParser.toText(value);
      if (single) items = [single];
    }
    if (items.length === 0) return ["AI 未提供注意事项。"];
    return items
      .slice(0, LIMITS.cautionCount)
      .map((item) => AiMathAnalysisParser.truncate(item, LIMITS.cautionItem, "cautions", warnings));
  }

  /**
   * 置信度归一：0-1 原样，1-100 按百分比除 100，"85%"/"0.85" 解析数字，
   * 高/中/低映射 0.8/0.5/0.3，缺失或不可解析给 0.5 并标记降级。
   */
  private static toConfidence(
    value: unknown,
    warnings: string[],
    markDegraded: () => void,
  ): number {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^高/.test(trimmed)) return 0.8;
      if (/^中/.test(trimmed)) return 0.5;
      if (/^低/.test(trimmed)) return 0.3;
      const numeric = Number.parseFloat(trimmed.replace(/%$/, ""));
      if (Number.isFinite(numeric)) {
        return AiMathAnalysisParser.normalizeConfidence(
          trimmed.endsWith("%") ? numeric / 100 : numeric,
          warnings,
        );
      }
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return AiMathAnalysisParser.normalizeConfidence(value, warnings);
    }
    markDegraded();
    warnings.push("confidence 缺失或不可解析，按 0.5 处理");
    return 0.5;
  }

  private static normalizeConfidence(value: number, warnings: string[]): number {
    if (value > 1 && value <= 100) {
      warnings.push(`confidence=${value} 按百分比归一化`);
      return value / 100;
    }
    return Math.min(1, Math.max(0, value));
  }

  private static truncate(
    value: string,
    limit: number,
    field: string,
    warnings: string[],
  ): string {
    if (value.length <= limit) return value;
    warnings.push(`字段 ${field} 超长 ${value.length} 字，已截断到 ${limit}`);
    return `${value.slice(0, limit - 1)}…`;
  }
}
