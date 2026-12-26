# BTC GuShi Strategy

This project implements the quantitative GuShi MA strategy as a TypeScript
backtesting engine and OKX live executor. Live trading only （只跑实盘，模拟盘已取消）;
startup requires an explicit confirmation environment variable.

## Run a backtest

The CSV must contain this header and one daily candle per row:

```csv
timestamp,open,high,low,close,volume
2025-01-01,93400,95000,92000,94500,12345
```

Then run:

```bash
npm install
npm run backtest -- data/btc-usdt/BTCUSDT-1d.csv
```

Optional environment variables are `INITIAL_CAPITAL`, `FEE_RATE`,
`POSITION_FRACTION`, and `CANDLES_CSV`. The default position fraction comes
from `targetPercent` in `src/config/strategy.config.ts`.

## Module map

- `src/data`: candle types, CSV loading, and no-look-ahead indicators.
- `src/indicators`: moving averages, bias, volume averages, support, and resistance.
- `src/strategy`: G1-G8 rules, trend filter, and per-bar evaluation.
- `src/risk`: fixed/trailing stops and cooldown bookkeeping.
- `src/backtest`: spot execution simulation and performance statistics.
- `src/exchange`: Binance and OKX Spot REST/WebSocket adapters, symbol filters, and order precision.
- `src/live`: close-only K-line strategy runner with balance/order synchronization.
- `src/ai`: LangChain 结构化策略审核器；默认关闭，可配置为建议或入场否决模式。
- `src/dashboard`: dashboard server, state aggregation, REST `/api/state`, `/api/orders`, `/api/ai-reviews`, `/api/performance`, and browser WebSocket `/ws`.
- `src/persistence`: PostgreSQL schema/repository for confirmed orders, AI reviews, and realized performance.
- `web/components`: independent React panels for market chart, assets, position, activity, metrics, AI审核、top bar, and sidebar。

Useful checks:

```bash
npm run check
npm run build
npm test
```

## 交易所

当前只支持 OKX 实盘（见下方「OKX 实盘」）。策略只处理已收盘 K 线，
下单前按交易所交易规则校验精度与最小下单量。密钥不要写进源码或日志。

## Start the visual dashboard

The dashboard keeps API credentials on the Node.js server. The React page only
receives sanitized account, strategy, market, and activity state.

```bash
npm run dev
```

This starts the backend first, waits for its health check, then starts the
Vite frontend. Open `http://127.0.0.1:15173`; Vite proxies `/api` and `/ws`
to the backend on port `18787`. Ports are configurable: frontend via
`VITE_PORT` (or `PORT`), backend via `DASHBOARD_PORT` (in `.env` or the
shell environment). `npm run start` builds and serves the frontend from the
backend directly at `http://127.0.0.1:18787`.

If `DASHBOARD_TOKEN` is set, log in once by opening
`http://127.0.0.1:15173/?token=<DASHBOARD_TOKEN>` (dev) or
`http://127.0.0.1:18787/?token=<DASHBOARD_TOKEN>` (backend-served); the
backend then sets an HttpOnly cookie for subsequent requests.

The backend-only command remains available as `npm run dashboard` for server
diagnostics. PostgreSQL persistence is enabled by default; set `DATABASE_URL` to your PostgreSQL connection string. For a local database, run `docker compose up -d postgres` after copying `.env.example` to `.env`. To intentionally run without persistence, set `POSTGRES_ENABLED=false`. The schema is applied automatically at dashboard startup. Historical replay APIs support filters such as `/api/orders?symbol=BTC-USDT&side=SELL&limit=100`, `/api/ai-reviews?limit=100`, and `/api/performance?strategyId=gushi-ma`.

Backtesting remains available through
`npm run backtest -- data/btc-usdt/BTCUSDT-1d.csv`.

## OKX 实盘（只跑实盘）

模拟盘已取消，本项目只跑实盘，下单即真实资金成交。在 `.env` 中配置实盘
API Key、Secret、Passphrase，并加确认行（没有不启动）：

```env
OKX_API_KEY=
OKX_API_SECRET=
OKX_API_PASSPHRASE=
OKX_LIVE_CONFIRM=I_UNDERSTAND_LIVE_TRADING
# 直连 OKX 失败时走代理（端口以 Clash 实际混合端口为准）
HTTPS_PROXY=http://127.0.0.1:7897
```

启动：

```bash
npm run dev        # 后台管理系统（先起后端再起前端）
npm run okx-live   # 仅命令行策略
```

`OKX_MODE` 不再需要；若仍设为 demo 会明确报错。密钥只放本地 `.env`，不要写进前端代码。

## 代理（Clash 等）

Node 后端不读系统代理。直连 OKX 失败时，在 `.env` 里设置（端口以 Clash 仪表盘实际混合端口为准，Clash Verge 默认 7897）：

```env
HTTPS_PROXY=http://127.0.0.1:7897
```

OKX REST 与 WebSocket 行情/账户流都会走代理；不设置则直连。

## LangChain 策略审核

LangChain 只接收必要的已收盘 K 线、确定性策略评估和非敏感持仓摘要，API 密钥始终留在 Node.js 后端。
复制 `.env.example` 后按需配置：

```env
LANGCHAIN_ENABLED=true
LANGCHAIN_DECISION_MODE=advisory
LANGCHAIN_OPENAI_API_KEY=你的 OpenAI API Key
LANGCHAIN_MODEL=gpt-4o-mini
```

`advisory` 模式只把 BUY/SELL/HOLD、规则状态、证据和风险显示在 Dashboard 中，不会阻止确定性策略下单。
`veto` 模式只有在确定性策略已经给出入场信号时才会等待 AI；AI 必须返回 BUY、PASS 且置信度达到
`LANGCHAIN_MIN_CONFIDENCE`，否则本次入场被否决。AI 没有下单工具，止损和确定性退出逻辑始终优先。

没有 API Key、AI 未启用、模型请求失败或返回 HOLD 时，原有策略继续运行；模型异常会以 HOLD 和 UNCERTAIN
记录在审核历史中。`LANGCHAIN_MIN_INTERVAL_MS` 默认 15 分钟，用于限制模型调用频率。

## 策略页与策略实例

策略页可新增/编辑/启停/删除策略实例（葛氏或 MACD+KDJ，标的走 OKX 查询，
含周期、仓位比例、杠杆与止损参数），实例存 PostgreSQL `strategy_instances`
表，未启用 PostgreSQL 时存 `data/strategy-instances.json`。
执行引擎同一时刻只订阅一个标的+周期：只有已启用且标的+周期与当前图表
一致的实例真正运行，其余明确显示未运行原因。内置葛氏与 MACD+KDJ
默认实例不可删除，只能停用。下单密码已移除；`DASHBOARD_TOKEN` 与
`OKX_LIVE_CONFIRM` 仍保留。
