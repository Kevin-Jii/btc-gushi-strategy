/**
 * 策略注册中心
 * 管理所有已注册的策略实例
 */

import type { Strategy } from "./strategy.interface.js";
import type { StrategyMetadata } from "./strategy-types.js";


/**
 * 策略注册中心错误
 */
export class StrategyRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrategyRegistryError";
  }
}
