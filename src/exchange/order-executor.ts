/**
 * 订单执行器
 * 负责把策略的目标金额/数量转换为交易所可接受的现货订单
 */

import type { OrderFill, SymbolRules, TradingClient } from "./trading-types.js";

/**
 * 将数值向下取整到指定步长的倍数
 */
function floorToStep(value: number, step: number): number {
  if (step <= 0) return value;
  return Math.floor(value / step) * step;
}

/** 负责把策略的目标金额/数量转换为交易所可接受的现货订单。 */
export class OrderExecutor {
  private rules: SymbolRules | null = null;

  public constructor(
    private readonly client: TradingClient,
    private readonly symbol: string,
  ) {}

  public async loadRules(): Promise<SymbolRules> {
    this.rules = await this.client.getSymbolRules(this.symbol);
    if (this.rules.minNotional <= 0) {
      this.rules.minNotional = 0;
    }
    return this.rules;
  }

  private async getRules(): Promise<SymbolRules> {
    return this.rules ?? this.loadRules();
  }

  /** 使用 quoteOrderQty 买入，金额由账户可用余额和仓位比例决定。 */
  public async buyWithQuote(quoteAmount: number, leverage?: number, contracts?: number): Promise<OrderFill> {
    const rules = await this.getRules();
    if (!Number.isFinite(quoteAmount) || quoteAmount <= 0) throw new Error("Buy amount must be positive");
    if (rules.minNotional > 0 && quoteAmount < rules.minNotional) {
      throw new Error(`Buy amount ${quoteAmount} is below exchange minNotional ${rules.minNotional}`);
    }
    return this.client.marketBuy(this.symbol, quoteAmount, leverage, contracts);
  }

  /** 开空：保证金口径与开多一致（名义=保证金×杠杆），客户端不支持做空时明确报错。 */
  public async openShortWithQuote(quoteAmount: number, leverage?: number, contracts?: number): Promise<OrderFill> {
    if (!Number.isFinite(quoteAmount) || quoteAmount <= 0) throw new Error("开空保证金必须为正数");
    if (!this.client.marketOpenShort) throw new Error("当前交易客户端不支持开空（需 OKX 永续）");
    return this.client.marketOpenShort(this.symbol, quoteAmount, leverage, contracts);
  }

  /** 按持仓方向平仓：多头 sell 平多、空头 buy 平空，均 reduceOnly 封顶。 */
  public async closeQuantity(side: "long" | "short", quantity: number): Promise<OrderFill> {
    if (side === "long") return this.sellQuantity(quantity);
    const rules = await this.getRules();
    const contractValue = Math.max(rules.contractValue ?? 1, 1e-12);
    const stepInBase = rules.quantityStep * contractValue;
    const minInBase = rules.minQuantity * contractValue;
    const normalized = floorToStep(quantity, stepInBase);
    if (normalized < minInBase || normalized <= 0) {
      throw new Error(`平空数量 ${quantity} 低于交易所最小量 ${minInBase}`);
    }
    if (!this.client.marketCloseShort) throw new Error("当前交易客户端不支持平空（需 OKX 永续）");
    return this.client.marketCloseShort(this.symbol, normalized);
  }

  /** 卖出数量向下对齐 stepSize，并在不足最小量时拒绝下单。 */
  public async sellQuantity(quantity: number): Promise<OrderFill> {
    const rules = await this.getRules();
    // quantity 是标的数量；永续的 quantityStep/minQuantity 是张数，需乘 contractValue 换算到标的单位。
    const contractValue = Math.max(rules.contractValue ?? 1, 1e-12);
    const stepInBase = rules.quantityStep * contractValue;
    const minInBase = rules.minQuantity * contractValue;
    const normalized = floorToStep(quantity, stepInBase);
    if (normalized < minInBase || normalized <= 0) {
      throw new Error(`Sell quantity ${quantity} is below exchange minQty ${minInBase}`);
    }
    return this.client.marketSell(this.symbol, normalized);
  }
}
