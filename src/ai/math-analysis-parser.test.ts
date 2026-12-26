/**
 * AI 数学分析容错解析器单元测试：覆盖模型各种畸形输出。
 * 运行：npm test（已并入）或 npx tsx src/ai/math-analysis-parser.test.ts。
 */
import assert from "node:assert/strict";
import { AiMathAnalysisParser } from "./math-analysis-parser.js";

const good = {
  summary: "波动偏高，仓位宜降。",
  currentState: "GARCH 预测波动 90%。",
  risk: "VaR99 为 4.2%。",
  positionAdvice: "缩放因子 0.67。",
  signalConsistency: "卡尔曼偏离 1.69%。",
  cautions: ["样本有限"],
  confidence: 0.8,
};

// 标准 JSON：原样通过，不降级。
const parsedGood = AiMathAnalysisParser.parse(JSON.stringify(good));
assert.equal(parsedGood.summary, good.summary);
assert.equal(parsedGood.confidence, 0.8);
assert.equal(parsedGood.degraded, false);

// Markdown 代码块 + 前后废话：提取 JSON 块。
const fenced = AiMathAnalysisParser.parse(`好的，分析如下：\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\`\n以上。`);
assert.equal(fenced.risk, good.risk);
assert.equal(fenced.degraded, false);

// 超长段落：截断而不是整单失败。
const long = AiMathAnalysisParser.parse(JSON.stringify({ ...good, risk: "险".repeat(2000) }));
assert.ok(long.risk.length <= 800);
assert.ok(long.warnings.some((w) => w.includes("截断")));

// 置信度各种写法：85 / "85%" / "0.85" / 高。
assert.equal(AiMathAnalysisParser.parse(JSON.stringify({ ...good, confidence: 85 })).confidence, 0.85);
assert.equal(AiMathAnalysisParser.parse(JSON.stringify({ ...good, confidence: "85%" })).confidence, 0.85);
assert.equal(AiMathAnalysisParser.parse(JSON.stringify({ ...good, confidence: "0.85" })).confidence, 0.85);
assert.equal(AiMathAnalysisParser.parse(JSON.stringify({ ...good, confidence: "高" })).confidence, 0.8);

// cautions 单个字符串：拆分；缺失：补位不崩。
const cautionString = AiMathAnalysisParser.parse(
  JSON.stringify({ ...good, cautions: "注意波动；注意样本" }),
);
assert.deepEqual(cautionString.cautions, ["注意波动", "注意样本"]);
const noCautions = AiMathAnalysisParser.parse(JSON.stringify({ ...good, cautions: undefined }));
assert.ok(noCautions.cautions.length >= 1);

// 中文字段名 + 嵌套包装。
const chinese = AiMathAnalysisParser.parse(
  JSON.stringify({ analysis: { 结论: "降仓", 当前状态: "波动高", 风险: "尾部厚", 仓位建议: "半仓", 信号一致性: "一致", 注意事项: ["小心"], 置信度: "70%" } }),
);
assert.equal(chinese.summary, "降仓");
assert.equal(chinese.confidence, 0.7);
assert.equal(chinese.degraded, false);

// 字段缺失：补位 + 降级标记，其余字段保留。
const partial = AiMathAnalysisParser.parse(JSON.stringify({ summary: "只有结论", confidence: 0.6 }));
assert.equal(partial.summary, "只有结论");
assert.equal(partial.degraded, true);
assert.ok(partial.risk.includes("未提供"));

// 尾逗号 + 智能引号 + 截断未闭合：轻量修复。
const repaired = AiMathAnalysisParser.parse('{"summary":"结论",}');
assert.equal(repaired.summary, "结论");
const truncated = AiMathAnalysisParser.parse('{"summary":"结论","risk":"风险很大');
assert.equal(truncated.summary, "结论");
assert.equal(truncated.risk, "风险很大");

// 纯文本带中文标题：分段兜底。
const plain = AiMathAnalysisParser.parse(
  "结论：波动偏高。\n当前状态：GARCH 90%。\n风险：VaR 4.2%。\n仓位建议：降到六成。\n信号一致性：基本一致。\n注意事项：样本有限\n置信度：80%",
);
assert.ok(plain.summary.includes("波动偏高"));
assert.ok(plain.risk.includes("VaR"));
assert.equal(plain.confidence, 0.8);
assert.equal(plain.degraded, true);

// 无标题纯文本与空输出：可读降级，不抛错。
const bare = AiMathAnalysisParser.parse("市场波动很大，建议谨慎。");
assert.ok(bare.summary.length > 0);
assert.equal(bare.degraded, true);
const empty = AiMathAnalysisParser.parse("");
assert.equal(empty.confidence, 0);
assert.equal(empty.degraded, true);
assert.ok(empty.cautions[0]?.includes("降级"));

// 内容块数组形态（LangChain content parts）。
const parts = AiMathAnalysisParser.parse([{ type: "text", text: JSON.stringify(good) }]);
assert.equal(parts.summary, good.summary);

// 日志摘要脱敏截断。
const summary = AiMathAnalysisParser.summarizeRaw(`key sk-1234567890abcdef ${"x".repeat(800)}`);
assert.ok(!summary.includes("sk-1234567890abcdef"));
assert.ok(summary.length <= 520);

console.log("math-analysis-parser tests passed");
