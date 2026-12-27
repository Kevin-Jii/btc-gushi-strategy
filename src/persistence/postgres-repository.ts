/**
 * PostgreSQL 仓储：订单/AI审核/快照/绩效的落库与查询，SQL 全参数化。
 *  * 主要 class：PostgresRepository，工厂见 PostgresRepositoryFactory；未启用时上层降级内存运行。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolConfig } from "pg";
import type { AiHistoryQuery, AiHistoryRecord, AiReviewQuery, PersistedAiReview, PersistedAiReviewRecord, PersistedOrder, PersistedTradeOutcomeReview, OrderQuery, StrategyMonitorSnapshot, StrategyPerformance, TradingPersistence } from "./persistence-types.js";
import { StrategyInstanceModel, type StrategyInstance } from "../strategies/strategy-instance.js";


export class PostgresRepository implements TradingPersistence {
  /** 数据库 numeric 字段可能是字符串，统一转有限数，异常值按 0 处理避免 NaN 污染统计。 */
  private static finiteNumber(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

  private readonly pool: Pool;

  public constructor(config: PoolConfig) {
    this.pool = new Pool(config);
  }

  public async initialize(): Promise<void> {
    const compiledSchemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "postgres-schema.sql");
    const sourceSchemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/persistence/postgres-schema.sql");
    let sql: string;
    try {
      sql = await fs.readFile(compiledSchemaPath, "utf8");
    } catch {
      sql = await fs.readFile(sourceSchemaPath, "utf8");
    }
    await this.pool.query(sql);
  }

  public async saveOrder(order: PersistedOrder): Promise<void> {
    await this.pool.query(
      `INSERT INTO strategy_orders (
        exchange_order_id, strategy_id, strategy_name, strategy_version,
        platform, trading_mode, symbol, candle_interval, side, position_side, quantity,
        price, reason, executed_at, entry_order_id, realized_profit,
        realized_profit_percent
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT (platform, trading_mode, exchange_order_id) DO UPDATE SET
        quantity = EXCLUDED.quantity,
        price = EXCLUDED.price,
        reason = EXCLUDED.reason,
        entry_order_id = EXCLUDED.entry_order_id,
        realized_profit = EXCLUDED.realized_profit,
        realized_profit_percent = EXCLUDED.realized_profit_percent`,
      [order.exchangeOrderId, order.strategyId, order.strategyName, order.strategyVersion,
        order.platform, order.mode, order.symbol, order.interval, order.side, order.positionSide ?? null,
        order.quantity, order.price, order.reason, new Date(order.executedAt),
        order.entryOrderId ?? null, order.realizedProfit ?? null,
        order.realizedProfitPercent ?? null],
    );
  }

  public async saveAiReview(review: PersistedAiReview): Promise<void> {
    const { input, result } = review;
    await this.pool.query(
      `INSERT INTO ai_strategy_reviews (
        strategy_id, strategy_name, strategy_version, platform, trading_mode,
        symbol, candle_interval, candle_timestamp, recommendation, confidence,
        rule_status, allow_entry, model, source, summary, evidence, risks,
        invalidation, strategy_signal, market_context, generated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18,$19::jsonb,$20::jsonb,$21)
      ON CONFLICT (strategy_id, symbol, candle_interval, candle_timestamp, generated_at) DO NOTHING`,
      [review.strategyId, review.strategyName, review.strategyVersion, input.platform,
        input.mode, input.symbol, review.interval, new Date(input.candle.timestamp),
        result.recommendation, result.confidence, result.ruleStatus, result.allowEntry,
        result.model, result.source, result.summary, JSON.stringify(result.evidence),
        JSON.stringify(result.risks), result.invalidation,
        JSON.stringify(input.evaluation),
        JSON.stringify({ candle: input.candle, recentCandles: input.recentCandles, position: input.position, recentOrders: input.recentOrders ?? [] }),
        new Date(result.generatedAt)],
    );
  }

  public async saveMonitorSnapshot(snapshot: StrategyMonitorSnapshot): Promise<void> {
    await this.pool.query(`INSERT INTO strategy_monitor_snapshots (strategy_id,symbol,candle_interval,recorded_at,equity,unrealized_profit,position_quantity,entry_price,mark_price,termination_condition,strategy_signal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [snapshot.strategyId, snapshot.symbol, snapshot.interval, new Date(snapshot.timestamp), snapshot.equity, snapshot.unrealizedProfit, snapshot.positionQuantity, snapshot.entryPrice, snapshot.markPrice, snapshot.terminationCondition, snapshot.signal]);
  }

  public async saveTradeOutcomeReview(review: PersistedTradeOutcomeReview): Promise<void> {
    await this.pool.query(`INSERT INTO ai_trade_outcome_reviews (strategy_id,symbol,candle_interval,entry_order_id,exit_order_id,entry_price,exit_price,quantity,realized_profit,realized_profit_percent,review,reviewed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) ON CONFLICT (entry_order_id,exit_order_id) DO NOTHING`, [review.strategyId, review.symbol, review.interval, review.entryOrderId, review.exitOrderId, review.entryPrice, review.exitPrice, review.quantity, review.realizedProfit, review.realizedProfitPercent, JSON.stringify(review.review), new Date(review.review.reviewedAt)]);
  }

  public async loadTradeOutcomeReviews(limit = 20, strategyId?: string): Promise<PersistedTradeOutcomeReview[]> {
    const bounded = Math.max(1, Math.min(limit, 100));
    const values: unknown[] = []; const where = strategyId ? "WHERE strategy_id = $1" : "";
    if (strategyId) values.push(strategyId); values.push(bounded);
    const result = await this.pool.query(`SELECT * FROM ai_trade_outcome_reviews ${where} ORDER BY reviewed_at DESC LIMIT $${values.length}`, values);
    return result.rows.map((row) => ({ id: Number(row.id), strategyId: String(row.strategy_id), symbol: String(row.symbol), interval: String(row.candle_interval), entryOrderId: String(row.entry_order_id), exitOrderId: String(row.exit_order_id), entryPrice: PostgresRepository.finiteNumber(row.entry_price), exitPrice: PostgresRepository.finiteNumber(row.exit_price), quantity: PostgresRepository.finiteNumber(row.quantity), realizedProfit: PostgresRepository.finiteNumber(row.realized_profit), realizedProfitPercent: PostgresRepository.finiteNumber(row.realized_profit_percent), review: row.review }));
  }

  public async loadRecentOrders(limit = 100): Promise<PersistedOrder[]> {
    return this.loadOrders({ limit });
  }

  public async loadOrders(query: OrderQuery = {}): Promise<PersistedOrder[]> {
    const boundedLimit = Math.max(1, Math.min(query.limit ?? 100, 1000));
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (query.strategyId) { values.push(query.strategyId); conditions.push(`strategy_id = $${values.length}`); }
    if (query.symbol) { values.push(query.symbol); conditions.push(`symbol = $${values.length}`); }
    if (query.side) { values.push(query.side); conditions.push(`side = $${values.length}`); }
    values.push(boundedLimit);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await this.pool.query(`SELECT * FROM strategy_orders ${where} ORDER BY executed_at DESC LIMIT $${values.length}`, values);
    return result.rows.map((row) => ({
      exchangeOrderId: String(row.exchange_order_id), strategyId: String(row.strategy_id),
      strategyName: String(row.strategy_name), strategyVersion: String(row.strategy_version),
      platform: String(row.platform), mode: String(row.trading_mode), symbol: String(row.symbol),
      interval: String(row.candle_interval), side: row.side as "BUY" | "SELL",
      ...(row.position_side === "long" || row.position_side === "short" ? { positionSide: row.position_side } : {}),
      quantity: PostgresRepository.finiteNumber(row.quantity), price: PostgresRepository.finiteNumber(row.price), reason: String(row.reason),
      executedAt: new Date(row.executed_at).getTime(),
      ...(row.entry_order_id ? { entryOrderId: String(row.entry_order_id) } : {}),
      ...(row.realized_profit !== null ? { realizedProfit: PostgresRepository.finiteNumber(row.realized_profit) } : {}),
      ...(row.realized_profit_percent !== null ? { realizedProfitPercent: PostgresRepository.finiteNumber(row.realized_profit_percent) } : {}),
    }));
  }

  public async loadAiReviews(query: AiReviewQuery = {}): Promise<PersistedAiReviewRecord[]> {
    const boundedLimit = Math.max(1, Math.min(query.limit ?? 100, 1000));
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (query.strategyId) { values.push(query.strategyId); conditions.push(`strategy_id = $${values.length}`); }
    if (query.symbol) { values.push(query.symbol); conditions.push(`symbol = $${values.length}`); }
    values.push(boundedLimit);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await this.pool.query(`SELECT * FROM ai_strategy_reviews ${where} ORDER BY generated_at DESC LIMIT $${values.length}`, values);
    return result.rows.map((row): PersistedAiReviewRecord => ({
      id: Number(row.id), strategyId: String(row.strategy_id), strategyName: String(row.strategy_name), strategyVersion: String(row.strategy_version),
      platform: String(row.platform), mode: String(row.trading_mode), symbol: String(row.symbol), interval: String(row.candle_interval),
      input: { symbol: String(row.symbol), platform: String(row.platform), mode: String(row.trading_mode), candle: row.market_context.candle, recentCandles: row.market_context.recentCandles, evaluation: row.strategy_signal, position: row.market_context.position },
      result: { generatedAt: new Date(row.generated_at).getTime(), recommendation: row.recommendation, confidence: PostgresRepository.finiteNumber(row.confidence), ruleStatus: row.rule_status, positionSizingApproved: true, allowEntry: Boolean(row.allow_entry), model: String(row.model), source: row.source, summary: String(row.summary), evidence: row.evidence, risks: row.risks, invalidation: String(row.invalidation) },
      generatedAt: new Date(row.generated_at).getTime(),
    }));
  }

  /** 保存一条 AI 历史（id 冲突忽略，旧表回填可重复执行不重复）。 */
  public async saveAiHistory(record: AiHistoryRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ai_history (id,kind,symbol,candle_interval,title,prompt,summary,conclusion,confidence,model,payload,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) ON CONFLICT (id) DO NOTHING`,
      [record.id, record.kind, record.symbol, record.interval, record.title, record.prompt, record.summary, record.conclusion, record.confidence, record.model, JSON.stringify(record.payload ?? {}), new Date(record.createdAt)],
    );
  }

  /** AI 历史分页列表（新到旧），返回本页与总数供抽屉滚动加载。 */
  public async loadAiHistory(query: AiHistoryQuery = {}): Promise<{ items: AiHistoryRecord[]; total: number }> {
    const limit = Math.max(1, Math.min(Math.floor(query.limit ?? 20), 100));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const values: unknown[] = []; const where = query.kind ? "WHERE kind = $1" : "";
    if (query.kind) values.push(query.kind);
    const count = await this.pool.query(`SELECT COUNT(*)::int AS total FROM ai_history ${where}`, values);
    const result = await this.pool.query(`SELECT * FROM ai_history ${where} ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
    return { items: result.rows.map((row) => PostgresRepository.toAiHistory(row)), total: Number(count.rows[0]?.total ?? 0) };
  }

  /** AI 历史详情：按 id 取一条，不存在返回 null。 */
  public async loadAiHistoryById(id: string): Promise<AiHistoryRecord | null> {
    const result = await this.pool.query(`SELECT * FROM ai_history WHERE id = $1`, [id]);
    return result.rows[0] ? PostgresRepository.toAiHistory(result.rows[0]) : null;
  }

  /** 删除单条 AI 历史，返回是否删到。 */
  public async deleteAiHistory(id: string): Promise<boolean> {
    const result = await this.pool.query(`DELETE FROM ai_history WHERE id = $1`, [id]);
    return (result.rowCount ?? 0) > 0;
  }

  /** 清空全部 AI 历史（抽屉二次确认后调用），返回删除条数。 */
  public async clearAiHistory(): Promise<number> {
    const result = await this.pool.query(`DELETE FROM ai_history`);
    return result.rowCount ?? 0;
  }

  private static toAiHistory(row: Record<string, unknown>): AiHistoryRecord {
    return { id: String(row.id), kind: row.kind as AiHistoryRecord["kind"], createdAt: new Date(row.created_at as string).getTime(), symbol: String(row.symbol ?? ""), interval: String(row.candle_interval ?? ""), title: String(row.title ?? ""), prompt: String(row.prompt ?? ""), summary: String(row.summary ?? ""), conclusion: String(row.conclusion ?? ""), confidence: row.confidence === null || row.confidence === undefined ? null : PostgresRepository.finiteNumber(row.confidence as string), model: String(row.model ?? ""), payload: row.payload ?? {} };
  }

  public async loadStrategyPerformance(strategyId?: string): Promise<StrategyPerformance[]> {
    const values = strategyId ? [strategyId] : [];
    const filter = strategyId ? "WHERE strategy_id = $1" : "";
    const result = await this.pool.query(`SELECT strategy_id,
      COALESCE(SUM(realized_profit), 0) AS realized_profit,
      COALESCE(SUM(realized_profit_percent), 0) AS realized_profit_percent,
      COUNT(*) FILTER (WHERE realized_profit IS NOT NULL)::int AS completed_trades
      FROM strategy_orders ${filter} GROUP BY strategy_id`, values);
    return result.rows.map((row) => ({ strategyId: String(row.strategy_id),
      realizedProfit: PostgresRepository.finiteNumber(row.realized_profit),
      realizedProfitPercent: PostgresRepository.finiteNumber(row.realized_profit_percent),
      completedTrades: PostgresRepository.finiteNumber(row.completed_trades) }));
  }

  /** 读取全部策略实例（策略页配置）；坏数据行经模型校验跳过，不让整表不可用。 */
  public async loadStrategyInstances(): Promise<StrategyInstance[]> {
    const result = await this.pool.query(`SELECT * FROM strategy_instances ORDER BY builtin DESC, created_at ASC`);
    return result.rows
      .map((row) => StrategyInstanceModel.fromStored({
        id: row.id,
        name: row.name,
        type: row.strategy_type,
        symbol: row.symbol,
        interval: row.candle_interval,
        enabled: row.enabled,
        positionFraction: PostgresRepository.finiteNumber(row.position_fraction),
        leverage: Number(row.leverage),
        stopLossPct: PostgresRepository.finiteNumber(row.stop_loss_pct),
        trailingStopPct: PostgresRepository.finiteNumber(row.trailing_stop_pct),
        // OU 参数与卡尔曼平滑开关：旧表无此列时为 undefined，模型回退默认值（平滑关）。
        ouLookbackBars: row.ou_lookback_bars == null ? undefined : Number(row.ou_lookback_bars),
        ouEntryZ: row.ou_entry_z == null ? undefined : PostgresRepository.finiteNumber(row.ou_entry_z),
        ouExitZ: row.ou_exit_z == null ? undefined : PostgresRepository.finiteNumber(row.ou_exit_z),
        ouMaxHalfLifeBars: row.ou_max_half_life_bars == null ? undefined : Number(row.ou_max_half_life_bars),
        kalmanSmoothing: row.kalman_smoothing === true,
        direction: row.direction ?? undefined,
        // 葛氏均线/阈值：旧表无列时 undefined 回退模型默认值（20/60/120/1.1/0.08/0.12）。
        gushiFastMA: row.gushi_fast_ma == null ? undefined : Number(row.gushi_fast_ma),
        gushiMidMA: row.gushi_mid_ma == null ? undefined : Number(row.gushi_mid_ma),
        gushiSlowMA: row.gushi_slow_ma == null ? undefined : Number(row.gushi_slow_ma),
        gushiVolumeMultiplier: row.gushi_volume_multiplier == null ? undefined : PostgresRepository.finiteNumber(row.gushi_volume_multiplier),
        gushiG4BiasThreshold: row.gushi_g4_bias_threshold == null ? undefined : PostgresRepository.finiteNumber(row.gushi_g4_bias_threshold),
        gushiG5BiasThreshold: row.gushi_g5_bias_threshold == null ? undefined : PostgresRepository.finiteNumber(row.gushi_g5_bias_threshold),
        // EMA+分型固定止盈与 MACD+KDJ 入场条件参数：旧表无列时 undefined 回退模型默认值。
        takeProfitPct: row.take_profit_pct == null ? undefined : PostgresRepository.finiteNumber(row.take_profit_pct),
        macdKdjVolumeMultiplier: row.macd_kdj_volume_multiplier == null ? undefined : PostgresRepository.finiteNumber(row.macd_kdj_volume_multiplier),
        macdKdjKdjOversold: row.macd_kdj_kdj_oversold == null ? undefined : PostgresRepository.finiteNumber(row.macd_kdj_kdj_oversold),
        macdKdjJOversold: row.macd_kdj_j_oversold == null ? undefined : PostgresRepository.finiteNumber(row.macd_kdj_j_oversold),
        macdKdjRequireDifPositive: row.macd_kdj_require_dif_positive == null ? undefined : row.macd_kdj_require_dif_positive === true,
        macdKdjRequireKdjOversold: row.macd_kdj_require_kdj_oversold == null ? undefined : row.macd_kdj_require_kdj_oversold === true,
        builtin: row.builtin,
        createdAt: new Date(row.created_at).getTime(),
        updatedAt: new Date(row.updated_at).getTime(),
      }))
      .filter((item): item is StrategyInstance => item !== null);
  }

  /** 保存策略实例（按 id upsert，新增与编辑同一入口）。 */
  public async saveStrategyInstance(instance: StrategyInstance): Promise<void> {
    await this.pool.query(
      `INSERT INTO strategy_instances (
        id, name, strategy_type, symbol, candle_interval, enabled,
        position_fraction, leverage, stop_loss_pct, trailing_stop_pct,
        ou_lookback_bars, ou_entry_z, ou_exit_z, ou_max_half_life_bars,
        kalman_smoothing, take_profit_pct, macd_kdj_volume_multiplier,
        macd_kdj_kdj_oversold, macd_kdj_j_oversold,
        macd_kdj_require_dif_positive, macd_kdj_require_kdj_oversold,
        direction, builtin, created_at, updated_at,
        gushi_fast_ma, gushi_mid_ma, gushi_slow_ma,
        gushi_volume_multiplier, gushi_g4_bias_threshold, gushi_g5_bias_threshold
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        strategy_type = EXCLUDED.strategy_type,
        symbol = EXCLUDED.symbol,
        candle_interval = EXCLUDED.candle_interval,
        enabled = EXCLUDED.enabled,
        position_fraction = EXCLUDED.position_fraction,
        leverage = EXCLUDED.leverage,
        stop_loss_pct = EXCLUDED.stop_loss_pct,
        trailing_stop_pct = EXCLUDED.trailing_stop_pct,
        ou_lookback_bars = EXCLUDED.ou_lookback_bars,
        ou_entry_z = EXCLUDED.ou_entry_z,
        ou_exit_z = EXCLUDED.ou_exit_z,
        ou_max_half_life_bars = EXCLUDED.ou_max_half_life_bars,
        kalman_smoothing = EXCLUDED.kalman_smoothing,
        take_profit_pct = EXCLUDED.take_profit_pct,
        macd_kdj_volume_multiplier = EXCLUDED.macd_kdj_volume_multiplier,
        macd_kdj_kdj_oversold = EXCLUDED.macd_kdj_kdj_oversold,
        macd_kdj_j_oversold = EXCLUDED.macd_kdj_j_oversold,
        macd_kdj_require_dif_positive = EXCLUDED.macd_kdj_require_dif_positive,
        macd_kdj_require_kdj_oversold = EXCLUDED.macd_kdj_require_kdj_oversold,
        direction = EXCLUDED.direction,
        gushi_fast_ma = EXCLUDED.gushi_fast_ma,
        gushi_mid_ma = EXCLUDED.gushi_mid_ma,
        gushi_slow_ma = EXCLUDED.gushi_slow_ma,
        gushi_volume_multiplier = EXCLUDED.gushi_volume_multiplier,
        gushi_g4_bias_threshold = EXCLUDED.gushi_g4_bias_threshold,
        gushi_g5_bias_threshold = EXCLUDED.gushi_g5_bias_threshold,
        builtin = EXCLUDED.builtin,
        updated_at = EXCLUDED.updated_at`,
      [instance.id, instance.name, instance.type, instance.symbol, instance.interval, instance.enabled,
        instance.positionFraction, instance.leverage, instance.stopLossPct, instance.trailingStopPct,
        instance.ouLookbackBars, instance.ouEntryZ, instance.ouExitZ, instance.ouMaxHalfLifeBars,
        instance.kalmanSmoothing, instance.takeProfitPct, instance.macdKdjVolumeMultiplier,
        instance.macdKdjKdjOversold, instance.macdKdjJOversold,
        instance.macdKdjRequireDifPositive, instance.macdKdjRequireKdjOversold,
        instance.direction ?? "long", instance.builtin, new Date(instance.createdAt), new Date(instance.updatedAt),
        instance.gushiFastMA ?? 20, instance.gushiMidMA ?? 60, instance.gushiSlowMA ?? 120,
        instance.gushiVolumeMultiplier ?? 1.1, instance.gushiG4BiasThreshold ?? 0.08, instance.gushiG5BiasThreshold ?? 0.12],
    );
  }

  /** 读取键值设置（全局策略控制开关等）；不存在返回 null，由上层回退默认值。 */
  public async loadAppSetting(key: string): Promise<unknown> {
    const result = await this.pool.query(`SELECT setting_value FROM app_settings WHERE setting_key = $1`, [key]);
    return result.rows[0]?.setting_value ?? null;
  }

  /** 保存键值设置（按 key upsert，整体覆盖 JSON 值）。 */
  public async saveAppSetting(key: string, value: unknown): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (setting_key, setting_value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
      [key, JSON.stringify(value)],
    );
  }

  /** 删除策略实例；内置实例的删除拦截在上层业务做，这里只执行。 */
  public async deleteStrategyInstance(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM strategy_instances WHERE id = $1`, [id]);
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * PostgreSQL 仓储工厂：按环境变量决定是否启用持久化；未启用返回 null，
 * 调用方据此降级为纯内存运行，不影响交易主流程。
 */
export class PostgresRepositoryFactory {
public static createPostgresRepository(env: NodeJS.ProcessEnv): PostgresRepository | null {
  if ((env.POSTGRES_ENABLED ?? "true").toLowerCase() === "false") return null;
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("缺少 DATABASE_URL；如需关闭 PostgreSQL 持久化，请设置 POSTGRES_ENABLED=false");
  const ssl = (env.POSTGRES_SSL ?? "false").toLowerCase() === "true" ? { rejectUnauthorized: false } : undefined;
  return new PostgresRepository({ connectionString, ...(ssl ? { ssl } : {}), max: Number(env.POSTGRES_POOL_MAX ?? 10) });
}
}

export const createPostgresRepository = PostgresRepositoryFactory.createPostgresRepository;
