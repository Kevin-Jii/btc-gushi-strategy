/**
 * 葛氏八法则规则（插件入口）：只做委托，不再复制规则实现。
 * 规则唯一实现在主路径 strategies/gushi.ts 的 GushiRules；
 * 插件配置先经 GushiConfigAdapter 逐字段映射为规则阈值配置，
 * 再调用同一套 G1-G8，保证插件与实盘/回测口径永远一致。
 */

import { GushiRules } from "../gushi.js";
import type { GushiContext } from "./gushi-context.js";
import { GushiConfigAdapter, type GushiStrategyConfig } from "./gushi-config.js";

/**
 * 葛氏八法则规则（插件版委托层）：签名保持不变，
 * 内部全部转发主路径 GushiRules，改规则只改一处。
 */
export class GushiPluginRules {
public static checkG1(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG1(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG2(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG2(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG3(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG3(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG4(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG4(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG5(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG5(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG6(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG6(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG7(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG7(ctx, GushiConfigAdapter.toRuleConfig(config));
}

public static checkG8(ctx: GushiContext, config: GushiStrategyConfig): boolean {
  return GushiRules.checkG8(ctx, GushiConfigAdapter.toRuleConfig(config));
}
}

export const checkG1 = GushiPluginRules.checkG1;
export const checkG2 = GushiPluginRules.checkG2;
export const checkG3 = GushiPluginRules.checkG3;
export const checkG4 = GushiPluginRules.checkG4;
export const checkG5 = GushiPluginRules.checkG5;
export const checkG6 = GushiPluginRules.checkG6;
export const checkG7 = GushiPluginRules.checkG7;
export const checkG8 = GushiPluginRules.checkG8;
