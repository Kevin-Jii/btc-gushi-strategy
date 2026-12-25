/**
 * 指标计算器基类
 * 提供通用的默认实现
 */

import type {
  IndicatorCalculator,
  IndicatorInput,
  IndicatorResult,
  IndicatorValue,
  IndicatorParamDefinition,
  IndicatorType,
  IndicatorCategory,
} from "./indicator-types.js";


/**
 * 指标注册表
 * 管理所有已注册的指标计算器
 */
export class IndicatorRegistry {
  private readonly calculators = new Map<string, IndicatorCalculator>();

  /**
   * 注册指标计算器
   */
  register(calculator: IndicatorCalculator): void {
    const key = `${calculator.name}-${JSON.stringify(calculator.paramDefinitions.map(p => p.default))}`;
    this.calculators.set(calculator.name, calculator);
  }

  /**
   * 获取指标计算器
   */
  get(name: string): IndicatorCalculator | undefined {
    return this.calculators.get(name);
  }

  /**
   * 检查指标是否已注册
   */
  has(name: string): boolean {
    return this.calculators.has(name);
  }

  /**
   * 获取所有已注册的指标
   */
  all(): IndicatorCalculator[] {
    return [...this.calculators.values()];
  }

  /**
   * 按类别获取指标
   */
  getByCategory(category: IndicatorCategory): IndicatorCalculator[] {
    return this.all().filter((calc) => calc.category === category);
  }

  /**
   * 清空注册表
   */
  clear(): void {
    this.calculators.clear();
  }
}

/** 全局指标注册表单例 */
export const globalIndicatorRegistry = new IndicatorRegistry();
