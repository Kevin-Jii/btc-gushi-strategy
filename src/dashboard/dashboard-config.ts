/**
 * 仪表盘配置：监听地址/端口/鉴权令牌与前端构建产物路径的唯一来源。
 * 安全口径：非本机地址监听时必须设置 DASHBOARD_TOKEN，否则拒绝启动，
 * 避免交易接口无鉴权暴露到局域网/公网。与 DashboardAuth、DashboardServer 协作。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 仪表盘静态配置（进程启动时从环境变量读取一次）。 */
export class DashboardConfig {
  /** 项目根目录（src/dashboard 上两级）。 */
  public static readonly projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  /** 前端构建产物目录，静态文件服务从此读取。 */
  public static readonly webDist = path.join(DashboardConfig.projectRoot, "web", "dist");
  /** HTTP/WS 监听端口，默认 18787（避开常用端口），可用 DASHBOARD_PORT 覆盖。 */
  public static readonly port = Number(process.env.DASHBOARD_PORT ?? 18787);
  /** 监听地址，默认只绑本机回环。 */
  public static readonly host = process.env.DASHBOARD_HOST ?? "127.0.0.1";
  /** 鉴权令牌；未设置时仅允许本机回环访问。 */
  public static readonly token = process.env.DASHBOARD_TOKEN?.trim() || null;
  private static readonly loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);

  /** 启动前校验：对外监听必须有令牌，宁可拒绝启动也不裸奔。 */
  public static assertSafeBinding(): void {
    if (!DashboardConfig.loopbackHosts.has(DashboardConfig.host) && !DashboardConfig.token) {
      throw new Error("DASHBOARD_HOST 非本机地址时必须设置 DASHBOARD_TOKEN，拒绝无鉴权对外监听");
    }
  }
}
