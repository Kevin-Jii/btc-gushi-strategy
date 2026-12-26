/**
 * 确定性伪随机数发生器（mulberry32 + Box-Muller 高斯）。
 * 进化必须可复现：同种子、同数据、同参数跑出同一挑战者，
 * 便于复核与排查；不用 Math.random 避免结果不可重演。
 */
export class SeededRandom {
  private state: number;
  /** Box-Muller 备用高斯值（成对生成）。 */
  private spareGaussian: number | null = null;

  public constructor(seed: number) {
    // 种子归一化到 32 位无符号，0 种子也可用（加常数防退化）。
    this.state = (Math.floor(Math.abs(seed)) >>> 0) || 0x9e3779b9;
  }

  /** 下一个 [0,1) 均匀随机数。 */
  public next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** [min,max) 均匀随机数。 */
  public range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** [0,n) 随机整数（锦标赛抽样用）。 */
  public intBelow(n: number): number {
    return Math.min(n - 1, Math.floor(this.next() * n));
  }

  /** 标准正态高斯随机数（变异用）。 */
  public gaussian(): number {
    if (this.spareGaussian !== null) {
      const value = this.spareGaussian;
      this.spareGaussian = null;
      return value;
    }
    let u = 0;
    let v = 0;
    let s = 0;
    do {
      u = this.next() * 2 - 1;
      v = this.next() * 2 - 1;
      s = u * u + v * v;
    } while (s >= 1 || s === 0);
    const multiplier = Math.sqrt((-2 * Math.log(s)) / s);
    this.spareGaussian = v * multiplier;
    return u * multiplier;
  }
}
