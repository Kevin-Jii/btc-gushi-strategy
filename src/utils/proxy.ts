/**
 * 出站代理支持：读 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy。
 * 未设置时直连，行为不变。基于 https-proxy-agent（HTTP CONNECT 隧道），
 * 同时供 OKX REST（https.request）与 WebSocket（ws 的 agent 选项）使用。
 * 例：HTTPS_PROXY=http://127.0.0.1:7897（Clash Verge 混合端口，以实际为准）
 */
import https from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";

export interface HttpsTextResponse {
  status: number;
  text: string;
}

/**
 * 代理支持：统一读取 HTTPS_PROXY 等环境变量，为 OKX REST 与 WebSocket 提供同一 Agent。
 * 未设置代理时返回 undefined 即直连，行为与加代理前一致；Agent 单例缓存避免重复建连。
 */
export class ProxySupport {
public static proxyUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  // 容错一：没写协议（如 127.0.0.1:7897）自动补 http://，否则 URL 解析直接抛错。
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    // 容错二：本机代理写成 https:// 会让 Agent 先对 Clash 做 TLS 握手，
    // Clash 混合端口只说 HTTP CONNECT，握手被断开（disconnected before secure TLS）。
    // 本机回环地址一律降级 http://，隧道内对目标站仍是完整 TLS，不降安全性。
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    if (loopback && url.protocol === "https:") url.protocol = "http:";
    return url.toString();
  } catch {
    return withScheme;
  }
}

/** 代理地址脱敏描述：只留 host:port，绝不带账号密码，供日志与报错定位链路。 */
public static describeProxy(env: NodeJS.ProcessEnv = process.env): string {
  const raw = ProxySupport.proxyUrlFromEnv(env);
  if (!raw) return "直连（未配置代理）";
  try {
    const url = new URL(raw);
    return `代理 ${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;
  } catch {
    return "代理（地址格式异常，请检查 HTTPS_PROXY）";
  }
}

private static cachedAgent: HttpsProxyAgent<string> | null | undefined;

/** 有代理配置时返回 Agent，否则返回 undefined（直连）。 */
public static createProxyAgent(): HttpsProxyAgent<string> | undefined {
  if (ProxySupport.cachedAgent === undefined) {
    const url = ProxySupport.proxyUrlFromEnv();
    // keepAlive 关闭：代理软件重启/切节点后，池里复用的旧隧道 socket 已死，
    // 复用会报 TLS 握手前断开；每次新建 CONNECT 隧道成本可忽略。
    ProxySupport.cachedAgent = url ? new HttpsProxyAgent(url, { keepAlive: false, timeout: 10_000 }) : null;
  }
  return ProxySupport.cachedAgent ?? undefined;
}


/** HTTPS 请求（自动走代理或直连），替代 fetch 以便统一代理行为。 */
public static httpsRequestText(
  url: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body = "",
  timeoutMs = 10_000,
): Promise<HttpsTextResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) },
        agent: ProxySupport.createProxyAgent(),
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error(`请求超时（${timeoutMs}ms）：${url}`)));
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}
}

export const proxyUrlFromEnv = ProxySupport.proxyUrlFromEnv;
export const describeProxy = ProxySupport.describeProxy;
export const createProxyAgent = ProxySupport.createProxyAgent;
export const httpsRequestText = ProxySupport.httpsRequestText;
