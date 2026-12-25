/**
 * 日志模块：无依赖控制台日志，供后端所有模块共用。
 * 主要 class：ConsoleLogger（实现 Logger 接口）；createLogger/logger 为兼容旧调用的工厂与单例。
 * 副作用：仅写 stdout/stderr，不落盘、不发网络。
 */
export type LogLevel = "info" | "warn" | "error";

/** 日志接口：业务代码只依赖此接口，便于测试时替换。 */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * 控制台日志器：带时间戳、作用域与级别前缀。
 * 参数 scope 用于区分来源模块；三档级别分别走 console.log/warn/error。
 */
export class ConsoleLogger implements Logger {
  public constructor(private readonly scope = "app") {}

  /** 输出 info 级别日志。 */
  public info(message: string): void { this.write("info", message); }
  /** 输出 warn 级别日志（可恢复异常、降级提示）。 */
  public warn(message: string): void { this.write("warn", message); }
  /** 输出 error 级别日志（失败、拒绝启动等）。 */
  public error(message: string): void { this.write("error", message); }

  /** 统一拼前缀并按级别分发，避免各级别格式漂移。 */
  private write(level: LogLevel, message: string): void {
    const prefix = `[${new Date().toISOString()}] [${this.scope}] [${level.toUpperCase()}]`;
    if (level === "error") console.error(`${prefix} ${message}`);
    else if (level === "warn") console.warn(`${prefix} ${message}`);
    else console.log(`${prefix} ${message}`);
  }
}

/** 创建指定作用域的日志器（兼容旧调用）。 */
export const createLogger = (scope = "app"): Logger => new ConsoleLogger(scope);

/** 全局默认日志器单例。 */
export const logger = createLogger("btc-gushi");
