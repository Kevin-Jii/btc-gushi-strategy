/**
 * 仪表盘 API 路由表：路径 -> 方法/处理器/错误状态码的集中定义。
 * 处理器只做参数解析与响应，业务转发 DashboardRuntime；鉴权与同源检查
 * 在 DashboardServer 入口统一执行，路由本身不重复判断。
 */
import type http from "node:http";
import type { DashboardRuntime } from "./dashboard-runtime.js";
import { DashboardHttp } from "./dashboard-http.js";

/** 单条路由的处理器签名。 */
export type DashboardRouteHandler = (request: http.IncomingMessage, response: http.ServerResponse, requestUrl: URL) => Promise<void>;

/** 单条路由定义：HTTP 方法、处理器与业务错误时的状态码。 */
export interface DashboardRoute {
  method: "GET" | "POST";
  handler: DashboardRouteHandler;
  errorStatus?: number;
}

/** 路由表工厂：绑定运行时实例生成完整路由表。 */
export class DashboardRoutes {
  /** 生成全部 /api/* 路由；新增接口在此登记，不要散写到服务器入口。 */
  public static create(runtime: DashboardRuntime): Record<string, DashboardRoute> {
  return {
    "/api/state": { method: "GET", handler: async (_request, response) => { DashboardHttp.json(response, 200, runtime.state()); } },
    "/api/instruments": { method: "GET", errorStatus: 500, handler: async (_request, response) => { DashboardHttp.json(response, 200, await runtime.getInstruments()); } },
    "/api/orders": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      const query = { limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}), ...(requestUrl.searchParams.get("symbol") ? { symbol: requestUrl.searchParams.get("symbol")! } : {}), ...(requestUrl.searchParams.get("side") === "BUY" || requestUrl.searchParams.get("side") === "SELL" ? { side: requestUrl.searchParams.get("side") as "BUY" | "SELL" } : {}) };
      DashboardHttp.json(response, 200, await runtime.getOrders(query));
    } },
    "/api/ai-reviews": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      const query = { limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}), ...(requestUrl.searchParams.get("symbol") ? { symbol: requestUrl.searchParams.get("symbol")! } : {}) };
      DashboardHttp.json(response, 200, await runtime.getAiReviews(query));
    } },
    "/api/trade-outcome-reviews": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      DashboardHttp.json(response, 200, await runtime.getTradeOutcomeReviews({ limit: Number(requestUrl.searchParams.get("limit") ?? "100"), ...(requestUrl.searchParams.get("strategyId") ? { strategyId: requestUrl.searchParams.get("strategyId")! } : {}) }));
    } },
    "/api/performance": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => { DashboardHttp.json(response, 200, await runtime.getPerformance(requestUrl.searchParams.get("strategyId") ?? undefined)); } },
    "/api/interval": { method: "POST", errorStatus: 400, handler: async (request, response) => { await runtime.switchInterval(await DashboardHttp.readBody(request)); DashboardHttp.json(response, 200, runtime.state()); } },
    "/api/ai-chat": { method: "POST", handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.chatWithAi(await DashboardHttp.readBody(request))); } },
    // 马尔可夫概率矩阵按周期拉取：只重算展示矩阵，不切换图表/实盘周期，不下单。
    "/api/markov": { method: "GET", errorStatus: 400, handler: async (_request, response, requestUrl) => {
      DashboardHttp.json(response, 200, await runtime.markovForInterval(requestUrl.searchParams.get("interval") ?? undefined));
    } },
    // AI 数学分析一键触发：数学模型上下文 -> 结构化五段分析，只分析不下单。
    "/api/ai-math-analysis": { method: "POST", handler: async (_request, response) => { DashboardHttp.json(response, 200, await runtime.analyzeMathWithAi("manual")); } },
    // AI 历史抽屉：列表分页/详情/删除单条/清空，鉴权与同源检查在入口统一执行。
    "/api/ai-history": { method: "GET", errorStatus: 500, handler: async (_request, response, requestUrl) => {
      DashboardHttp.json(response, 200, await runtime.getAiHistory({ limit: Number(requestUrl.searchParams.get("limit") ?? "20"), offset: Number(requestUrl.searchParams.get("offset") ?? "0"), ...(requestUrl.searchParams.get("kind") ? { kind: requestUrl.searchParams.get("kind")! } : {}) }));
    } },
    "/api/ai-history/detail": { method: "GET", errorStatus: 404, handler: async (_request, response, requestUrl) => {
      DashboardHttp.json(response, 200, await runtime.getAiHistoryDetail(requestUrl.searchParams.get("id") ?? ""));
    } },
    "/api/ai-history/delete": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.deleteAiHistory(await DashboardHttp.readBody(request))); } },
    "/api/ai-history/clear": { method: "POST", errorStatus: 400, handler: async (_request, response) => { DashboardHttp.json(response, 200, await runtime.clearAiHistory()); } },
    "/api/ai-review": { method: "POST", handler: async (_request, response) => { await runtime.reviewLatest(); DashboardHttp.json(response, 200, runtime.state()); } },
    // 全局设置：局部更新合并校验后持久化并即时下发执行引擎，返回最新状态。
    "/api/settings": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.updateGlobalSettings(await DashboardHttp.readBody(request))); } },
    "/api/automation": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.configureAutomation(await DashboardHttp.readBody(request))); } },
    // 策略实例 CRUD：新增/编辑/启停/删除/全部暂停，参数校验错误统一 400 并带中文原因。
    "/api/strategy-instances": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.createStrategyInstance(await DashboardHttp.readBody(request))); } },
    "/api/strategy-instances/update": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.updateStrategyInstance(await DashboardHttp.readBody(request))); } },
    "/api/strategy-instances/toggle": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.setStrategyInstanceEnabled(await DashboardHttp.readBody(request))); } },
    "/api/strategy-instances/delete": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.deleteStrategyInstance(await DashboardHttp.readBody(request))); } },
    "/api/strategy-instances/pause-all": { method: "POST", errorStatus: 400, handler: async (_request, response) => { DashboardHttp.json(response, 200, await runtime.pauseAllStrategyInstances()); } },
    "/api/backtest": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.backtest(await DashboardHttp.readBody(request))); } },
    // 策略实例历史回测：OKX 历史 K 线分页拉取或 CSV 导入，严格按策略逐根模拟，只模拟不下单。
    "/api/evolution": { method: "GET", errorStatus: 400, handler: async (_request, response) => { DashboardHttp.json(response, 200, await runtime.evolutionSnapshot()); } },
    "/api/evolution/start": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.startEvolution(await DashboardHttp.readBody(request))); } },
    "/api/evolution/promote": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.promoteChallenger(await DashboardHttp.readBody(request))); } },
    "/api/evolution/discard": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.discardChallenger(await DashboardHttp.readBody(request))); } },
    "/api/strategy-instances/backtest": { method: "POST", errorStatus: 400, handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.historyBacktest(await DashboardHttp.readBody(request))); } },
    "/api/trade-review": { method: "POST", handler: async (request, response) => { DashboardHttp.json(response, 200, await runtime.reviewManualTrade(await DashboardHttp.readBody(request))); } },
    "/api/trade": { method: "POST", handler: async (request, response) => { await runtime.manualTrade(await DashboardHttp.readBody(request)); DashboardHttp.json(response, 200, runtime.state()); } },
    "/api/symbol": { method: "POST", errorStatus: 400, handler: async (request, response) => { await runtime.switchSymbol(await DashboardHttp.readBody(request)); DashboardHttp.json(response, 200, runtime.state()); } },
    // 立即重试连接：不等自动重试倒计时；只触发不等待结果，恢复进度经状态推送回流前端覆盖层。
    "/api/retry-connection": { method: "POST", handler: async (_request, response) => { void runtime.retryStartupNow(); DashboardHttp.json(response, 200, runtime.state()); } },
    "/api/health": { method: "GET", handler: async (_request, response) => { DashboardHttp.json(response, 200, { ok: true, updatedAt: Date.now() }); } },
  };
  }
}
