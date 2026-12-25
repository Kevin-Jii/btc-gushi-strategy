/**
 * 出站代理支持：读 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy。
 * 未设置时直连，行为不变。基于 https-proxy-agent（HTTP CONNECT 隧道），
 * 同时供 OKX REST（https.request）与 WebSocket（ws 的 agent 选项）使用。
 * 例：HTTPS_PROXY=http://127.0.0.1:7897（Clash Verge 混合端口，以实际为准）
 */
import https from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";

export function proxyUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

let cachedAgent: HttpsProxyAgent<string> | null | undefined;

/** 有代理配置时返回 Agent，否则返回 undefined（直连）。 */
export function createProxyAgent(): HttpsProxyAgent<string> | undefined {
  if (cachedAgent === undefined) {
    const url = proxyUrlFromEnv();
    cachedAgent = url ? new HttpsProxyAgent(url) : null;
  }
  return cachedAgent ?? undefined;
}

export interface HttpsTextResponse {
  status: number;
  text: string;
}

/** HTTPS 请求（自动走代理或直连），替代 fetch 以便统一代理行为。 */
export function httpsRequestText(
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
        agent: createProxyAgent(),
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
