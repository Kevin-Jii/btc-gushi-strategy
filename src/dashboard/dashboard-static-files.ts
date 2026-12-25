/**
 * 仪表盘静态文件：前端构建产物的路径解析与 Content-Type。
 * 安全口径：解析后路径必须仍在 web/dist 内，防 ../ 目录穿越读任意文件；
 * 畸形 URL 编码返回 null 而不是抛错崩进程。
 */
import path from "node:path";
import { DashboardConfig } from "./dashboard-config.js";

/** 静态文件工具集（无状态静态方法）。 */
export class DashboardStaticFiles {
public static safeFilePath(urlPath: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(DashboardConfig.webDist, relative);
  return candidate.startsWith(`${DashboardConfig.webDist}${path.sep}`) ? candidate : null;
}

public static contentType(filePath: string): string {
  const extension = path.extname(filePath);
  if (extension === ".html") return "text/html; charset=utf-8";
  if (extension === ".js") return "text/javascript; charset=utf-8";
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}
}
