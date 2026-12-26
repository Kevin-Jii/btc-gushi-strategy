/**
 * Vite 前端配置：开发服务器端口与后端代理目标的唯一来源。
 * 端口口径：前端默认 15173、后端默认 18787（避开常用端口与
 * 其他项目端口）；可用环境变量覆盖——前端 VITE_PORT（或 PORT），
 * 后端 DASHBOARD_PORT，写在 .env 或启动命令环境里均可。
 */
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

/** 解析端口环境变量：非法或未设置时回退默认值，避免配错直接起不来。 */
function resolvePort(raw: string | undefined, fallback: number): number {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

export default defineConfig(({ mode }) => {
  // 读取 .env（含无 VITE_ 前缀的后端端口），与后端 dotenv 口径一致。
  const env = loadEnv(mode, process.cwd(), "");
  const frontendPort = resolvePort(env.VITE_PORT ?? env.PORT, 15173);
  const backendPort = resolvePort(env.DASHBOARD_PORT, 18787);
  return {
    // 样式全部走 web/admin/styles/glass.css，不再引入 UnoCSS（旧 shortcut 与
    // preflight 已无组件使用，preflight 写死的深色底还会与浅色主题打架）。
    plugins: [react()],
    server: {
      host: "127.0.0.1",
      port: frontendPort,
      // 端口被占时明确报错，不自动漂移到别的端口造成书签/代理对不上。
      strictPort: true,
      proxy: {
        "/api": `http://127.0.0.1:${backendPort}`,
        "/ws": { target: `ws://127.0.0.1:${backendPort}`, ws: true },
      },
    },
    preview: {
      host: "127.0.0.1",
      port: frontendPort,
      strictPort: true,
    },
    build: {
      outDir: "web/dist",
      emptyOutDir: true,
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes("node_modules")) {
              if (id.includes("react") || id.includes("react-dom")) {
                return "react-vendor";
              }
              if (id.includes("lightweight-charts")) {
                return "chart";
              }
            }
          },
        },
      },
    },
  };
});
