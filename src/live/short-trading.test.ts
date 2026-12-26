/**
 * 做空全链路单测：EMA 空头出场镜像、全局守卫方向语义、实例方向默认值、
 * 风控止损镜像。不下真单、不读 .env，纯逻辑断言（npm test 串行执行）。
 */
import assert from "node:assert/strict";
import { EmaFractalRules } from "../strategies/ema-fractal/ema-fractal-rules.js";
import { GlobalTradingSettingsModel } from "../control/global-trading-settings.js";
import { StrategyInstanceModel } from "../strategies/strategy-instance.js";
import { evaluateRiskExit } from "../risk/risk-manager.js";
import type { Candle, Position } from "../data/types.js";
import type { StrategyConfig } from "../config/strategy.config.js";

const candle = (open: number, high: number, low: number, close: number): Candle =>
  ({ timestamp: 0, open, high, low, close, volume: 1 });

// EMA 空头：入场 100，涨到 110 止损、跌到 85 止盈，同根双触先止损。
assert.equal(EmaFractalRules.checkExit(candle(100, 111, 99, 105), 100, "short")?.reason.includes("止损"), true);
assert.equal(EmaFractalRules.checkExit(candle(100, 101, 84, 90), 100, "short")?.reason.includes("止盈"), true);
assert.equal(EmaFractalRules.checkExit(candle(100, 115, 80, 100), 100, "short")?.reason.includes("止损"), true, "同根双触保守先止损");
assert.equal(EmaFractalRules.checkExit(candle(112, 113, 111, 112), 100, "short")?.price, 112, "跳空越过止损按开盘价");
assert.equal(EmaFractalRules.checkExit(candle(100, 105, 95, 100), 100, "short"), null);
// 多头口径不变（默认参数）。
assert.equal(EmaFractalRules.checkExit(candle(100, 101, 89, 95), 100)?.reason.includes("止损"), true);
assert.equal(EmaFractalRules.checkExit(candle(100, 116, 99, 110), 100)?.reason.includes("止盈"), true);

// 全局守卫：方向开关订单口径，存量多头行为不变、空头镜像。
const base = GlobalTradingSettingsModel.defaults();
assert.equal(GlobalTradingSettingsModel.checkEntry(base, "strategy", 100, 3, 0, "short").allowed, true, "双向可开空");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, directionMode: "buyOnly" }, "strategy", 100, 3, 0, "short").allowed, false, "只买不卖不开空");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, directionMode: "buyOnly" }, "strategy", 100, 3, 0, "long").allowed, true, "只买不卖可开多（存量不变）");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, directionMode: "sellOnly" }, "strategy", 100, 3, 0, "short").allowed, true, "只卖不买可开空");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, directionMode: "sellOnly" }, "strategy", 100, 3, 0, "long").allowed, false, "只卖不买不开多（存量不变）");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, blockNewPositions: true }, "strategy", 100, 3, 0, "short").allowed, false, "禁止新开仓拦开空");
assert.equal(GlobalTradingSettingsModel.checkEntry({ ...base, autoTradingEnabled: false }, "strategy", 100, 3, 0, "short").allowed, false, "自动关不开空");

// 平仓守卫：禁止平仓拦信号平空，止损平空只看危险开关。
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, blockStrategySellExisting: true }, "signal", "short").allowed, false, "禁止平仓拦信号平空");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, blockStrategySellExisting: true }, "stopLoss", "short").allowed, true, "止损平空不受禁止平仓拦截");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, blockStopLossSell: true }, "stopLoss", "short").allowed, false, "危险开关拦止损平空");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, directionMode: "sellOnly" }, "signal", "short").allowed, false, "只卖不买拦信号平空（买单）");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, directionMode: "sellOnly" }, "stopLoss", "short").allowed, true, "止损平空不受方向拦截");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, directionMode: "buyOnly" }, "signal", "long").allowed, false, "只买不卖拦信号平多（存量不变）");
assert.equal(GlobalTradingSettingsModel.checkClose({ ...base, masterTradingEnabled: false }, "stopLoss", "short").allowed, true, "熔断不拦止损平空");

// 实例方向：默认只做多，旧存储缺失按 long，非法值报错。
const defaults = StrategyInstanceModel.defaults({ symbol: "BTC-USDT-SWAP", interval: "5m", positionFraction: 0.5, leverage: 3, stopLossPct: 0.08, trailingStopPct: 0.08 });
assert.equal(defaults.every((item) => item.direction === "long" && !item.enabled), true, "默认实例只做多且停用");
const legacy = StrategyInstanceModel.fromStored({ ...defaults[3], direction: undefined });
assert.equal(legacy?.direction, "long", "旧存储缺失方向按只做多");
assert.throws(() => StrategyInstanceModel.validateInput({ ...defaults[3], direction: "all" }), /交易方向/);

// 风控镜像：空头固定止损在上方、移动止损跟随最低价。
const config = { stopLossPct: 0.1, trailingStopPct: 0.05, trailingActivationProfit: 0.05 } as StrategyConfig;
const shortPosition: Position = { side: "short", entryPrice: 100, quantity: 1, entryTimestamp: 0, entryBarIndex: 0, peakPrice: 100 };
assert.equal(evaluateRiskExit(candle(100, 111, 99, 105), shortPosition, config)?.reason, "fixed-stop");
assert.equal(evaluateRiskExit(candle(100, 105, 95, 100), shortPosition, config), null);
const trailed: Position = { ...shortPosition, peakPrice: 90 };
assert.equal(evaluateRiskExit(candle(94, 95, 93, 94), trailed, config)?.reason, "trailing-stop", "空头移动止损=最低价×1.05");

console.log("short-trading.test.ts 全部通过");
