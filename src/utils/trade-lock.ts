/**
 * 交易串行锁：把手动下单、自动信号、平仓等入口排队串行执行，
 * 杜绝并发重复下单/重复平仓。任一操作失败不阻塞队列后续操作。
 * 幂等口径：锁只保证本进程内串行，跨进程/网络重试的幂等靠 clOrdId 查单。
 */
export class TradeLock {
  private queue: Promise<void> = Promise.resolve();

  /** 排队执行一个异步操作，返回其结果；前序失败不影响本次执行。 */
  public run<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}
