CREATE TABLE IF NOT EXISTS strategy_orders (
  id BIGSERIAL PRIMARY KEY,
  exchange_order_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  trading_mode TEXT NOT NULL,
  symbol TEXT NOT NULL,
  candle_interval TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  quantity NUMERIC(36, 18) NOT NULL,
  price NUMERIC(36, 18) NOT NULL,
  reason TEXT NOT NULL,
  executed_at TIMESTAMPTZ NOT NULL,
  entry_order_id TEXT,
  realized_profit NUMERIC(36, 18),
  realized_profit_percent NUMERIC(18, 8),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (platform, trading_mode, exchange_order_id)
);

CREATE INDEX IF NOT EXISTS strategy_orders_strategy_time_idx
  ON strategy_orders (strategy_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS strategy_orders_symbol_time_idx
  ON strategy_orders (symbol, executed_at DESC);

CREATE TABLE IF NOT EXISTS ai_strategy_reviews (
  id BIGSERIAL PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  trading_mode TEXT NOT NULL,
  symbol TEXT NOT NULL,
  candle_interval TEXT NOT NULL,
  candle_timestamp TIMESTAMPTZ NOT NULL,
  recommendation TEXT NOT NULL CHECK (recommendation IN ('BUY', 'SELL', 'HOLD')),
  confidence NUMERIC(8, 6) NOT NULL,
  rule_status TEXT NOT NULL CHECK (rule_status IN ('PASS', 'FAIL', 'UNCERTAIN')),
  allow_entry BOOLEAN NOT NULL,
  model TEXT NOT NULL,
  source TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  risks JSONB NOT NULL DEFAULT '[]'::jsonb,
  invalidation TEXT NOT NULL,
  strategy_signal JSONB NOT NULL,
  market_context JSONB NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (strategy_id, symbol, candle_interval, candle_timestamp, generated_at)
);

CREATE INDEX IF NOT EXISTS ai_reviews_strategy_time_idx
  ON ai_strategy_reviews (strategy_id, generated_at DESC);
CREATE INDEX IF NOT EXISTS ai_reviews_symbol_time_idx
  ON ai_strategy_reviews (symbol, generated_at DESC);

CREATE TABLE IF NOT EXISTS strategy_monitor_snapshots (
  id BIGSERIAL PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  candle_interval TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  equity NUMERIC(36, 18) NOT NULL,
  unrealized_profit NUMERIC(36, 18) NOT NULL,
  position_quantity NUMERIC(36, 18) NOT NULL,
  entry_price NUMERIC(36, 18) NOT NULL,
  mark_price NUMERIC(36, 18) NOT NULL,
  termination_condition TEXT NOT NULL,
  strategy_signal TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS strategy_monitor_time_idx ON strategy_monitor_snapshots (strategy_id, symbol, recorded_at DESC);

CREATE TABLE IF NOT EXISTS ai_trade_outcome_reviews (
  id BIGSERIAL PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  candle_interval TEXT NOT NULL,
  entry_order_id TEXT NOT NULL,
  exit_order_id TEXT NOT NULL,
  entry_price NUMERIC(36, 18) NOT NULL,
  exit_price NUMERIC(36, 18) NOT NULL,
  quantity NUMERIC(36, 18) NOT NULL,
  realized_profit NUMERIC(36, 18) NOT NULL,
  realized_profit_percent NUMERIC(18, 8) NOT NULL,
  review JSONB NOT NULL,
  reviewed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (entry_order_id, exit_order_id)
);
CREATE INDEX IF NOT EXISTS ai_trade_outcome_strategy_time_idx ON ai_trade_outcome_reviews (strategy_id, reviewed_at DESC);

-- 策略实例：策略页新增/编辑的配置（类型/标的/周期/仓位/杠杆/止损）。
-- 执行引擎同一时刻只运行与当前标的+周期一致的启用实例，enabled 只代表开关。
CREATE TABLE IF NOT EXISTS strategy_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  strategy_type TEXT NOT NULL CHECK (strategy_type IN ('gushi-ma', 'macd-kdj-momentum', 'ou-mean-reversion', 'ema-fractal')),
  symbol TEXT NOT NULL,
  candle_interval TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  position_fraction NUMERIC(10, 6) NOT NULL,
  leverage INTEGER NOT NULL,
  stop_loss_pct NUMERIC(10, 6) NOT NULL,
  trailing_stop_pct NUMERIC(10, 6) NOT NULL,
  builtin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 全局键值设置：设置页策略控制开关（总开关/方向/仓位上限/每日亏损等）。
-- 一行一个键，setting_value 存完整 JSON，重启后按原开关恢复。
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 策略实例增列（幂等迁移，旧库启动自动补齐，initialize 每次执行本文件）：
-- OU 参数列 + 卡尔曼信号平滑实例级开关（数学模型预处理层，策略无关，默认关）
-- + EMA+分型固定止盈列 + MACD+KDJ 入场条件参数列（此前只在模型/文件存储，
-- PG 保存会丢失、重启回退默认值，一并补齐）；
-- 类型约束补齐全部现版策略类型（葛氏/MACD+KDJ/OU/EMA+分型）：旧约束缺
-- ema-fractal 时种默认实例/新增该类型会被 PG 拒绝（violates check constraint）。
-- 新增策略类型时必须同步这里与建表 CHECK，否则旧库启动迁移后仍会拒新类型。
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS ou_lookback_bars INTEGER NOT NULL DEFAULT 60;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS ou_entry_z NUMERIC(10, 6) NOT NULL DEFAULT 2;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS ou_exit_z NUMERIC(10, 6) NOT NULL DEFAULT 0;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS ou_max_half_life_bars NUMERIC(10, 6) NOT NULL DEFAULT 30;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS kalman_smoothing BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS take_profit_pct NUMERIC(10, 6) NOT NULL DEFAULT 0;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS macd_kdj_volume_multiplier NUMERIC(10, 6) NOT NULL DEFAULT 1.2;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS macd_kdj_kdj_oversold NUMERIC(10, 6) NOT NULL DEFAULT 35;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS macd_kdj_j_oversold NUMERIC(10, 6) NOT NULL DEFAULT 20;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS macd_kdj_require_dif_positive BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS macd_kdj_require_kdj_oversold BOOLEAN NOT NULL DEFAULT TRUE;
-- 实例交易方向：默认 long（只做多，存量行为不变），both/short 启用后才下空单。
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'long';
-- 葛氏均线/阈值实例化（进化实验室第一阶段）：默认值与全局配置一致，存量实例行为不变。
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_fast_ma INTEGER NOT NULL DEFAULT 20;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_mid_ma INTEGER NOT NULL DEFAULT 60;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_slow_ma INTEGER NOT NULL DEFAULT 120;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_volume_multiplier NUMERIC(10, 6) NOT NULL DEFAULT 1.1;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_g4_bias_threshold NUMERIC(10, 6) NOT NULL DEFAULT 0.08;
ALTER TABLE strategy_instances ADD COLUMN IF NOT EXISTS gushi_g5_bias_threshold NUMERIC(10, 6) NOT NULL DEFAULT 0.12;
-- 订单仓位方向：long=开多/平多，short=开空/平空；旧订单为空，前端按 reason 推断。
ALTER TABLE strategy_orders ADD COLUMN IF NOT EXISTS position_side TEXT;
ALTER TABLE strategy_instances DROP CONSTRAINT IF EXISTS strategy_instances_strategy_type_check;
ALTER TABLE strategy_instances ADD CONSTRAINT strategy_instances_strategy_type_check
  CHECK (strategy_type IN ('gushi-ma', 'macd-kdj-momentum', 'ou-mean-reversion', 'ema-fractal'));

-- AI 历史统一表：审核/聊天/数学分析/交易复盘全部落库，历史抽屉分页读取。
-- 旧 ai_strategy_reviews/ai_trade_outcome_reviews 保留，启动时幂等回填本表。
CREATE TABLE IF NOT EXISTS ai_history (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'chat', 'math', 'outcome')),
  symbol TEXT NOT NULL DEFAULT '',
  candle_interval TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  conclusion TEXT NOT NULL DEFAULT '',
  confidence NUMERIC(8, 6),
  model TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_history_time_idx ON ai_history (created_at DESC);
CREATE INDEX IF NOT EXISTS ai_history_kind_time_idx ON ai_history (kind, created_at DESC);
