/**
 * Vite 前端配置：开发服务器端口与后端代理目标的唯一来源。
 * 端口口径：前端默认 15173、后端默认 18787（避开常用端口与
 * 其他项目端口）；可用环境变量覆盖——前端 VITE_PORT（或 PORT），
 * 后端 DASHBOARD_PORT，写在 .env 或启动命令环境里均可。
 *
 * 生产构建代码混淆（仅 production，dev 不混淆保调试）：
 * - 默认开启；OBFUSCATE=false（或 0/off/no）关闭，如排查线上问题时
 *   用 npm run build:web:plain 构建未混淆产物对照。
 * - 只混淆业务 chunk：react-vendor / chart / rolldown-runtime 是公开
 *   开源库，混淆只涨体积、拖慢启动，不混淆。
 * - 注释剥离：production 产物 JS/CSS/HTML 全部去注释（含许可证注释），
 *   dev 保留注释方便调试。中文 UI 文案是字符串不是注释，不受影响。
 * - 混淆只是提高阅读门槛，不防逆向；密钥绝不进前端，靠后端鉴权。
 */
import { createLogger, defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import JavaScriptObfuscator from "javascript-obfuscator";

/** 解析端口环境变量：非法或未设置时回退默认值，避免配错直接起不来。 */
function resolvePort(raw: string | undefined, fallback: number): number {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

/** 混淆开关：默认开，显式 false/0/off/no 才关。 */
function resolveObfuscate(raw: string | undefined): boolean {
  return !["false", "0", "off", "no"].includes((raw ?? "").trim().toLowerCase());
}

/** 不混淆的公开库 chunk（文件名带 hash，按前缀匹配）。 */
const VENDOR_CHUNK = /(^|\/)(react-vendor|chart|rolldown-runtime)-[^/]+\.js$/;

/**
 * 业务 chunk 混淆插件：generateBundle 阶段对打包后的业务代码做
 * 变量名十六进制化、字符串数组 base64 打乱、适度控制流平坦化。
 * transformObjectKeys 必须关：对象键是 API 字段名，改了请求就错。
 * renameGlobals 关：保住跨 chunk 的 import 绑定名。
 * seed 固定：同源码两次构建产物一致，文件名 hash 与内容对得上。
 */
function obfuscatePlugin(enabled: boolean): Plugin {
  return {
    name: "obfuscate-business-chunks",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      if (!enabled) return;
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk" || !item.fileName.endsWith(".js")) continue;
        if (VENDOR_CHUNK.test(item.fileName)) continue;
        item.code = JavaScriptObfuscator.obfuscate(item.code, {
          compact: true,
          controlFlowFlattening: true,
          controlFlowFlatteningThreshold: 0.25,
          deadCodeInjection: false,
          debugProtection: false,
          disableConsoleOutput: false,
          identifierNamesGenerator: "hexadecimal",
          numbersToExpressions: false,
          renameGlobals: false,
          selfDefending: false,
          simplify: true,
          splitStrings: false,
          stringArray: true,
          stringArrayEncoding: ["base64"],
          stringArrayIndexShift: true,
          stringArrayRotate: true,
          stringArrayShuffle: true,
          stringArrayThreshold: 1,
          stringArrayWrappersCount: 1,
          stringArrayWrappersType: "variable",
          transformObjectKeys: false,
          unicodeEscapeSequence: false,
          seed: 20261226,
          target: "browser",
        }).getObfuscatedCode();
        // 混淆后旧 sourcemap 已对不上，且生产不发布 sourcemap。
        item.map = null;
      }
    },
  };
}

/**
 * index.html 注释剥离（仅 production）：Vite 不处理 HTML 内联
 * script/style 的注释，这里定向去掉 HTML 注释、内联 CSS 的
 * /* *\/ 与内联 JS 的整行 // 和 /* *\/ 注释。内联脚本无字符串里
 * 含 // 的写法（无 URL 字面量），整行匹配安全；新增内联代码时
 * 不要在字符串里写 // 开头的内容。
 */
function stripHtmlCommentsPlugin(): Plugin {
  return {
    name: "strip-html-comments",
    apply: "build",
    transformIndexHtml(html) {
      return html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<style([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, css) =>
          `<style${attrs}>${css.replace(/\/\*[\s\S]*?\*\//g, "")}</style>`)
        .replace(/<script([^>]*)>([\s\S]*?)<\/script>/gi, (m, attrs, js) => {
          if (/\bsrc\s*=/.test(attrs)) return m;
          const stripped = js
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .split("\n")
            .filter((line: string) => !line.trimStart().startsWith("//"))
            .join("\n");
          return `<script${attrs}>${stripped}</script>`;
        });
    },
  };
}

/**
 * 代理断连类错误：后端重启/浏览器关页时，代理往已断开的 socket
 * 写数据会抛 EPIPE/ECONNRESET，属预期内无害噪音，不打堆栈刷屏，
 * 5 秒内同类只提示一行；其他错误保留完整输出便于排查。
 */
const PROXY_DISCONNECT_CODES = new Set(["EPIPE", "ECONNRESET", "ECONNABORTED", "ECONNREFUSED"]);
let lastProxyDisconnectWarnAt = 0;
const configureProxy: NonNullable<ProxyOptions["configure"]> = (proxy) => {
  proxy.on("error", (err, _req, res) => {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (PROXY_DISCONNECT_CODES.has(code)) {
      const now = Date.now();
      if (now - lastProxyDisconnectWarnAt > 5000) {
        lastProxyDisconnectWarnAt = now;
        console.warn(`[proxy] 后端连接断开（${code}），等待后端恢复…`);
      }
      // HTTP 请求回 502 让前端走连接异常提示；WS 直接销毁 socket。
      if (res && "writeHead" in res) {
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "后端连接断开，请稍后重试" }));
      } else if (res && "destroy" in res) {
        res.destroy();
      }
      return;
    }
    console.error("[proxy] 代理错误：", err);
  });
};

/**
 * Vite 自身 logger 对 ws proxy 断连也会打整段堆栈（与上面的钩子
 * 独立），这里过滤掉断连类堆栈，只保留其他错误原样输出。
 */
function createFilteredLogger() {
  const logger = createLogger();
  const originalError = logger.error.bind(logger);
  let lastDisconnectAt = 0;
  logger.error = (msg, options) => {
    if (/EPIPE|ECONNRESET|ECONNABORTED/.test(msg)) {
      lastDisconnectAt = Date.now();
      return;
    }
    // 堆栈帧若与断连错误分开输出，紧随其后的帧一并吞掉。
    if (/^\s*at\s/.test(msg) && Date.now() - lastDisconnectAt < 2000) return;
    originalError(msg, options);
  };
  return logger;
}

export default defineConfig(({ mode }) => {
  // 读取 .env（含无 VITE_ 前缀的后端端口），与后端 dotenv 口径一致。
  const env = loadEnv(mode, process.cwd(), "");
  const frontendPort = resolvePort(env.VITE_PORT ?? env.PORT, 15173);
  const backendPort = resolvePort(env.DASHBOARD_PORT, 18787);
  const isProduction = mode === "production";
  return {
    customLogger: createFilteredLogger(),
    // 样式全部走 web/admin/styles/glass.css，不再引入 UnoCSS（旧 shortcut 与
    // preflight 已无组件使用，preflight 写死的深色底还会与浅色主题打架）。
    plugins: [react(), obfuscatePlugin(resolveObfuscate(env.OBFUSCATE)), stripHtmlCommentsPlugin()],
    // production 剥离全部注释（含许可证注释）；dev 保留注释调试。
    esbuild: isProduction ? { legalComments: "none" as const } : undefined,
    server: {
      host: "127.0.0.1",
      port: frontendPort,
      // 端口被占时明确报错，不自动漂移到别的端口造成书签/代理对不上。
      strictPort: true,
      proxy: {
        "/api": { target: `http://127.0.0.1:${backendPort}`, configure: configureProxy },
        "/ws": { target: `ws://127.0.0.1:${backendPort}`, ws: true, configure: configureProxy },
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
      // 生产不发布 sourcemap：源码结构不随产物外泄，排错用未混淆构建。
      sourcemap: false,
      // JS/CSS 压缩同时剥离注释（与 esbuild.legalComments 一起兜底）。
      minify: true,
      cssMinify: true,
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
