/**
 * 开发启动器：先启动后端，等健康检查就绪后再启动前端。
 *
 * 为什么先后端：
 * - 前端 Vite 会代理 /api 与 /ws 到后端，后端没起来时先开前端会刷
 *   ws proxy ECONNRESET 噪音，页面也先于接口就绪、数据一片空白；
 * - 后端启动失败（端口占用、配置错误）时应立刻明确报错退出，
 *   不要把前端也拉起来假装正常。
 *
 * 用法：npm run dev（Ctrl+C 同时停前后端，任一退出则停另一个）。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 项目根目录（scripts/ 的上一级）。 */
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 开发启动器：负责后端启动、健康轮询、前端启动、日志前缀与信号转发。
 */
class DevLauncher {
  /** 后端子进程；未启动为 null。 */
  #backend = null;
  /** 前端子进程；后端就绪前为 null。 */
  #frontend = null;
  /** 是否正在收尾（防重复 kill 与重复退出）。 */
  #shuttingDown = false;

  /**
   * 读端口配置：优先进程环境变量，其次 .env 里的同名行
   * （只读端口号那一行，不碰其他配置），都没有用默认值。
   * @param {string[]} names 依次尝试的变量名
   * @param {number} fallback 默认端口
   */
  static resolvePort(names, fallback) {
    for (const name of names) {
      const fromEnv = Number(process.env[name]);
      if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv <= 65535) return fromEnv;
    }
    try {
      const envFile = readFileSync(path.join(projectRoot, ".env"), "utf8");
      for (const name of names) {
        const match = envFile.match(new RegExp(`^\\s*${name}\\s*=\\s*(\\d+)\\s*$`, "m"));
        if (match) return Number(match[1]);
      }
    } catch {
      // 没有 .env 就用默认端口，不报错。
    }
    return fallback;
  }

  /** 后端端口：DASHBOARD_PORT，默认 18787（避开常用端口）。 */
  static backendPort() {
    return DevLauncher.resolvePort(["DASHBOARD_PORT"], 18787);
  }

  /** 前端端口：VITE_PORT（或 PORT），默认 15173，与 vite.config.ts 口径一致。 */
  static frontendPort() {
    return DevLauncher.resolvePort(["VITE_PORT", "PORT"], 15173);
  }

  /**
   * 解析本地 bin 可执行文件（node_modules/.bin/<name>），
   * 找不到时回退到 PATH 上的同名命令。
   */
  static resolveBin(name) {
    const local = path.join(projectRoot, "node_modules", ".bin", name);
    return existsSync(local) ? local : name;
  }

  /**
   * 启动一个子进程并给输出加 [标签] 前缀（按行缓冲，避免半行错位）。
   * @param {string} label 日志前缀，如「后端」「前端」
   * @param {string} command 可执行文件
   * @param {string[]} args 参数
   * @returns {import("node:child_process").ChildProcess}
   */
  #spawnWithPrefix(label, command, args) {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: process.env,
      stdio: ["inherit", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) console.log(`[${label}] ${line}`);
      });
      stream.on("end", () => {
        if (buffer) console.log(`[${label}] ${buffer}`);
      });
    }
    return child;
  }

  /**
   * 轮询后端健康接口直到就绪、后端进程退出或超时。
   * @param {number} port 后端端口
   * @param {number} timeoutMs 最长等待毫秒
   * @returns {Promise<boolean>} true=就绪；false=后端已退出或超时
   */
  async #waitForBackend(port, timeoutMs = 60_000) {
    const url = `http://127.0.0.1:${port}/api/health`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.#backend || this.#backend.exitCode !== null) return false;
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) return true;
      } catch {
        // 后端还没监听端口，继续轮询。
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }

  /** 停掉一个子进程：先 SIGTERM，5 秒不退再 SIGKILL。 */
  static #stopChild(child) {
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 5_000).unref();
  }

  /**
   * 收尾退出：停前后端，以给定退出码结束启动器。
   * @param {number} code 退出码
   * @param {string} [reason] 退出原因（打印给用户看）
   */
  #shutdown(code, reason) {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    if (reason) console.error(reason);
    DevLauncher.#stopChild(this.#frontend);
    DevLauncher.#stopChild(this.#backend);
    // 给子进程一点收尾时间再退出，避免日志被截断。
    setTimeout(() => process.exit(code), 300);
  }

  /** 主流程：后端 → 健康就绪 → 前端；信号与子进程退出统一收尾。 */
  async run() {
    const port = DevLauncher.backendPort();

    // Ctrl+C / 终止信号：同时停前后端。
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => this.#shutdown(0, `\n收到 ${signal}，正在停止前后端…`));
    }

    console.log(`[启动器] 先启动后端（端口 ${port}），就绪后再启动前端…`);
    this.#backend = this.#spawnWithPrefix(
      "后端",
      DevLauncher.resolveBin("tsx"),
      ["src/dashboard/dashboard-server.ts"],
    );
    this.#backend.on("exit", (code) => {
      if (!this.#shuttingDown) {
        this.#shutdown(code ?? 1, `[启动器] 后端已退出（退出码 ${code ?? "?"}），停止前端。`);
      }
    });

    const ready = await this.#waitForBackend(port);
    if (!ready) {
      const backendGone = !this.#backend || this.#backend.exitCode !== null;
      this.#shutdown(
        1,
        backendGone
          ? "[启动器] 后端启动失败（见上方 [后端] 日志），前端不启动。"
          : `[启动器] 等待后端健康检查超时（60 秒，http://127.0.0.1:${port}/api/health 无响应），前端不启动。`,
      );
      return;
    }

    console.log(`[启动器] 后端就绪，启动前端…访问 http://127.0.0.1:${DevLauncher.frontendPort()}`);
    this.#frontend = this.#spawnWithPrefix("前端", DevLauncher.resolveBin("vite"), []);
    this.#frontend.on("exit", (code) => {
      if (!this.#shuttingDown) {
        this.#shutdown(code ?? 1, `[启动器] 前端已退出（退出码 ${code ?? "?"}），停止后端。`);
      }
    });
  }
}

await new DevLauncher().run();
