/**
 * 仪表盘 HTTP 工具：JSON 响应、请求体读取（16MB 上限防打爆内存）、
 * 错误信息归一与数字格式化。路由层与运行时共用，保证响应格式一致。
 */
import type http from "node:http";

/** HTTP 工具集（无状态静态方法）。 */
export class DashboardHttp {
public static json(response: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

public static formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toFixed(8) : "0";
}

private static readonly maxBodyBytes = 16 * 1024 * 1024;

public static readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let received = 0;
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > DashboardHttp.maxBodyBytes) {
        reject(new Error("请求体过大"));
        request.destroy();
        return;
      }
      body += chunk;
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

public static errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
}
