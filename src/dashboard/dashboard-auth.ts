/**
 * 仪表盘鉴权：令牌校验（Bearer / x-dashboard-token / cookie / ?token=）、
 * 本机回环判定与同源检查。令牌比较用 timingSafeEqual 防时序攻击；
 * 未设令牌时只放行本机回环。HTTP 路由与 WebSocket 握手共用同一口径。
 */
import crypto from "node:crypto";
import type http from "node:http";
import { DashboardConfig } from "./dashboard-config.js";

/** 鉴权工具集（无状态静态方法）。 */
export class DashboardAuth {
public static isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

public static tokenMatches(candidate: string | null | undefined): boolean {
  if (!DashboardConfig.token || !candidate) return false;
  const expected = Buffer.from(DashboardConfig.token);
  const actual = Buffer.from(candidate);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

public static isAuthorized(request: http.IncomingMessage, requestUrl?: URL): boolean {
  if (!DashboardConfig.token) return DashboardAuth.isLoopbackAddress(request.socket.remoteAddress);
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ") && DashboardAuth.tokenMatches(authorization.slice(7))) return true;
  const headerToken = request.headers["x-dashboard-token"];
  if (typeof headerToken === "string" && DashboardAuth.tokenMatches(headerToken)) return true;
  const cookie = request.headers.cookie ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "dashboard_token" && DashboardAuth.tokenMatches(decodeURIComponent(rest.join("=")))) return true;
  }
  return DashboardAuth.tokenMatches(requestUrl?.searchParams.get("token"));
}

/** 主机名是否为本机回环（127.0.0.1 / localhost / ::1 视为同一台机器）。 */
private static isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

/**
 * 同源检查（CSRF 防护）：Origin 主机名与 Host 主机名相同即放行，端口可不同。
 * 为什么端口不同也算同源：本地开发时前端在 Vite（127.0.0.1:15173），
 * 经代理转发到后端（127.0.0.1:18787），浏览器发的 Origin 是 15173、
 * 后端看到的 Host 是 18787——是同一台机器上的自家页面，不是跨站攻击；
 * 若按 host:port 全等校验，周期切换/手动交易等全部 POST 会被误杀。
 * 另外 127.0.0.1 / localhost / ::1 互通放行（同一回环的不同写法）。
 * 真正跨站（Origin 主机名不同且非回环互通，如恶意网站 evil.com）仍拒绝，
 * CSRF 防护不放松到任意 Origin。
 */
public static hasSameOrigin(request: http.IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  const host = request.headers.host;
  if (!host) return false;
  try {
    // 只比主机名不比端口；统一小写并剥掉 IPv6 主机名的方括号（[::1] -> ::1）。
    const normalize = (hostname: string): string => hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const originHostname = normalize(new URL(origin).hostname);
    const hostHostname = normalize(new URL(`http://${host}`).hostname);
    if (originHostname === hostHostname) return true;
    return DashboardAuth.isLoopbackHostname(originHostname) && DashboardAuth.isLoopbackHostname(hostHostname);
  } catch {
    return false;
  }
}
}
