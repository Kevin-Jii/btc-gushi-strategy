/**
 * AI 历史存储单测：文件兜底模式的追加/分页/详情/删除/清空与重启恢复。
 * 运行：tsx src/persistence/ai-history-store.test.ts（已并入 npm test）。
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AiHistoryStore } from "./ai-history-store.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-history-"));
const file = path.join(dir, "ai-history.json");
const store = new AiHistoryStore(null, file);

await store.append({ kind: "chat", symbol: "BTC-USDT-SWAP", interval: "1d", title: "AI 提问", prompt: "现在能买吗", summary: "先等确认", payload: { question: "现在能买吗", answer: "先等确认" } });
await store.append({ kind: "math", symbol: "BTC-USDT-SWAP", interval: "1d", title: "AI 数学分析", summary: "波动偏高", conclusion: "波动偏高", confidence: 0.7, payload: { summary: "波动偏高" } });
await store.append({ id: "legacy-review-1", kind: "review", title: "AI 审核", conclusion: "HOLD", payload: { summary: "观望" } });
// 同 id 重复追加不重复（旧表回填幂等）。
await store.append({ id: "legacy-review-1", kind: "review", title: "AI 审核", conclusion: "HOLD", payload: { summary: "观望" } });

const page = await store.list({ limit: 2, offset: 0 });
assert.equal(page.total, 3);
assert.equal(page.items.length, 2);
assert.equal((await store.list({ kind: "chat" })).total, 1);

// 新实例读同一文件 = 重启恢复。
const reopened = new AiHistoryStore(null, file);
assert.equal((await reopened.list()).total, 3);
const detail = await reopened.get("legacy-review-1");
assert.equal(detail?.conclusion, "HOLD");

assert.equal(await reopened.delete("legacy-review-1"), true);
assert.equal(await reopened.delete("legacy-review-1"), false);
assert.equal(await reopened.clear(), 2);
assert.equal((await reopened.list()).total, 0);

await fs.rm(dir, { recursive: true, force: true });
console.log("ai-history-store tests passed");
