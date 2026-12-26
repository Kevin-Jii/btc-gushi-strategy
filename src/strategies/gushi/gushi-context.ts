/**
 * 葛氏策略专用上下文类型。
 * 与主路径共用同一份定义（strategies/gushi.ts），此处仅重导出，
 * 保证插件与主路径的上下文字段永远一致，不再各维护一份接口。
 */
export type { GushiContext } from "../gushi.js";
