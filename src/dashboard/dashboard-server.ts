/**
 * 仪表盘服务器入口（装配层）：创建运行时、路由表、HTTP 与 WebSocket 服务，
 * 统一执行鉴权/同源检查后分发到路由或静态文件。业务逻辑在 DashboardRuntime，
 * 本文件只做装配与进程生命周期（监听、信号关闭）。
 */
import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { logger } from "../utils/logger.js";
import { DashboardConfig } from "./dashboard-config.js";
import { DashboardAuth } from "./dashboard-auth.js";
import { DashboardHttp } from "./dashboard-http.js";
import { DashboardStaticFiles } from "./dashboard-static-files.js";
import { DashboardRuntime } from "./dashboard-runtime.js";
import { DashboardRoutes } from "./dashboard-routes.js";

/** 仪表盘服务器：main() 为唯一启动入口。 */
export class DashboardServer {
  /** 启动 HTTP/WS 服务；交易运行时初始化失败时静态页面仍可用，错误写入状态供前端展示。 */
  public static async main(): Promise<void> {
    DashboardConfig.assertSafeBinding();
    const runtime = new DashboardRuntime();
    const routes = DashboardRoutes.create(runtime);
    const server = http.createServer((request, response) => {
      let requestUrl: URL;
      try {
        requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      } catch {
        DashboardHttp.json(response, 400, { error: "请求地址无效" });
        return;
      }
      if (DashboardConfig.token && DashboardAuth.tokenMatches(requestUrl.searchParams.get("token"))) {
        response.setHeader("Set-Cookie", `dashboard_token=${encodeURIComponent(DashboardConfig.token)}; HttpOnly; SameSite=Strict; Path=/`);
      }
      if (request.method === "POST" && !DashboardAuth.hasSameOrigin(request)) {
        DashboardHttp.json(response, 403, { error: "跨站请求被拒绝" });
        return;
      }
      if (requestUrl.pathname.startsWith("/api/") && requestUrl.pathname !== "/api/health" && !DashboardAuth.isAuthorized(request, requestUrl)) {
        DashboardHttp.json(response, 401, { error: "未授权：请设置 DASHBOARD_TOKEN 后通过 ?token= 访问一次" });
        return;
      }
      const route = routes[requestUrl.pathname];
      if (route) {
        if (request.method !== route.method) { DashboardHttp.json(response, 405, { error: `${route.method} required` }); return; }
        void route.handler(request, response, requestUrl).catch((error) => DashboardHttp.json(response, route.errorStatus ?? 400, { error: DashboardHttp.errorMessage(error) }));
        return;
      }
      let filePath = DashboardStaticFiles.safeFilePath(requestUrl.pathname);
      if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        if (request.method === "GET" && !path.extname(requestUrl.pathname)) filePath = path.join(DashboardConfig.webDist, "index.html");
        else {
          DashboardHttp.json(response, 404, { error: "页面资源不存在，请先运行 npm run build:web" });
          return;
        }
      }
      const isHashedAsset = requestUrl.pathname.startsWith("/assets/");
      response.writeHead(200, { "Content-Type": DashboardStaticFiles.contentType(filePath), "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache" });
      fs.createReadStream(filePath).on("error", (error) => {
        if (!response.headersSent) DashboardHttp.json(response, 500, { error: DashboardHttp.errorMessage(error) });
        else response.destroy(error);
      }).pipe(response);
    });
    const websocketServer = new WebSocketServer({
      server,
      verifyClient: ({ req }, done) => {
        let requestUrl: URL | undefined;
        try { requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`); } catch { requestUrl = undefined; }
        if (DashboardAuth.isAuthorized(req, requestUrl) && DashboardAuth.hasSameOrigin(req)) done(true);
        else done(false, 401, "Unauthorized");
      },
    });
    websocketServer.on("connection", (socket) => runtime.addClient(socket));
    server.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        logger.error(`端口 ${DashboardConfig.host}:${DashboardConfig.port} 已被占用，应该已有一个后端在运行。先执行 lsof -ti:${DashboardConfig.port} | xargs kill 再重启，或用 DASHBOARD_PORT 换端口。`);
      } else {
        logger.error(`Dashboard HTTP 服务错误：${DashboardHttp.errorMessage(error)}`);
      }
      process.exitCode = 1;
    });
    server.listen(DashboardConfig.port, DashboardConfig.host, () => {
      logger.info(`Dashboard running at http://${DashboardConfig.host === "0.0.0.0" ? "127.0.0.1" : DashboardConfig.host}:${DashboardConfig.port}`);
      void runtime.start().catch((error: unknown) => {
        runtime.reportStartupError(error);
        logger.error(`交易服务初始化失败，静态页面仍保持可用：${DashboardHttp.errorMessage(error)}`);
      });
    });

    const shutdown = async (): Promise<void> => {
      await runtime.stop();
      websocketServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      process.exitCode = 0;
    };
    process.once("SIGINT", () => { void shutdown(); });
    process.once("SIGTERM", () => { void shutdown(); });
  }
}

void DashboardServer.main().catch((error: unknown) => {
  logger.error(`Dashboard HTTP 服务启动失败：${DashboardHttp.errorMessage(error)}`);
  process.exitCode = 1;
});
