<p align="center">
  <img src="docs/assets/banner.svg" alt="BTC GuShi Strategy" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 7" />
  <img src="https://img.shields.io/badge/Node.js-ESM-339933?logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" alt="React 19" />
  <img src="https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white" alt="Vite 8" />
  <img src="https://img.shields.io/badge/lightweight--charts-5.2-2962FF" alt="lightweight-charts 5.2" />
  <img src="https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL" />
  <img src="https://img.shields.io/badge/OKX-实盘-000000" alt="OKX 实盘" />
  <img src="https://img.shields.io/badge/LangChain-AI审核-1C3C3C" alt="LangChain" />
</p>

<p align="center">
  <strong>葛氏量化交易终端</strong> · OKX 实盘 · 任意币种 · 策略实例 · 数学模型 · 历史回测
</p>

> ⚠️ **只跑实盘**：下单即真实资金成交。启动前请确认自动交易开关状态，先小仓位验证，再逐步放开。

## 目录

- [简介](#简介)
- [功能特性](#功能特性)
- [架构概览](#架构概览)
- [快速开始](#快速开始)
- [使用说明](#使用说明)
- [项目结构](#项目结构)
- [脚本命令](#脚本命令)
- [安全提醒](#安全提醒)
- [文档索引](#文档索引)
- [许可证](#许可证)

## 简介

BTC GuShi Strategy 是个人量化交易终端：以葛氏八法则（MA20 / MA60 / MA120）、MACD+KDJ 与 OU 均值回归为策略，连接 OKX 永续合约实盘，提供实时 K 线图表、策略实例管理、数学模型风控（GARCH / Kelly / VaR-CVaR / EVT / 卡尔曼）、全局风险开关与严格历史回测。

- 标的走 OKX 实时查询，任意 USDT 永续币种可选，默认 `BTC-USDT-SWAP`
- 策略只处理已收盘 K 线，信号收盘确认，避免未来数据
- 密钥只留在 Node.js 后端，前端只接收脱敏后的账户、行情与策略状态

## 功能特性

| 模块       | 说明                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 实时图表   | TradingView 开源库 lightweight-charts；指标开关（MA / EMA / MACD / KDJ / RSI / VOL）、画线、信号标记、全屏；最后一根 K 线随 tick 实时跳动 |
| 币种与周期 | OKX instruments 实时查询任意币种；周期 1m / 5m / 15m / 1h / 1d / 1w / 1M，切换带局部 loading                                              |
| 策略实例   | 新增 / 编辑 / 启停 / 删除策略实例（葛氏、MACD+KDJ、OU 均值回归），含标的、周期、仓位比例、杠杆、止损与卡尔曼信号平滑开关，持久化存储     |
| 数学模型   | GARCH 波动率动态仓位、Kelly 半 Kelly 仓位上限、VaR/CVaR 事前限额、EVT 尾部风险、卡尔曼滤波、OU 均值回归；风控三开关默认关闭，开启才影响定仓/预检 |
| 数据模型   | 首页底部「数据模型」tab 同屏展示各模型实时读数与开关状态，随状态推送自动刷新；样本不足明示，不编造数据                                    |
| 历史回测   | OKX 历史 K 线或 CSV 导入；回测周期可与实盘不同（4h / 1d / 1w 等）；严格逐根回测，给出交易明细、胜率、回撤、夏普 / Calmar / DSR 与最后一根可下单结论 |
| 全局开关   | 总开关熔断、自动交易、方向控制、禁止新开仓、禁止策略卖出已有仓位、仓位上限、每日最大亏损停机，及数学风控开关                              |
| AI 审核    | LangChain 结构化审核（默认关闭），建议 / 否决两种模式；AI 无下单工具，止损与确定性退出优先                                                |
| 连接恢复   | 代理支持（`HTTPS_PROXY`）、初始化失败后台自动重试、断线重连、全屏连接状态页                                                               |
| 界面       | 专业终端骨架 + 毛玻璃质感，深浅双主题，高密度、数字等宽右对齐                                                                             |

## 架构概览

```text
┌─────────────┐   /api · /ws    ┌──────────────────┐   REST / WebSocket   ┌─────────┐
│  React 前端  │ ──────────────▶ │  Node.js 后端     │ ───────────────────▶ │   OKX   │
│  web/admin  │ ◀────────────── │  src/dashboard   │ ◀─────────────────── │  实盘    │
└─────────────┘   状态推送       └────────┬─────────┘                      └─────────┘
                                          │
                          ┌───────────────┼────────────────┐
                          ▼               ▼                ▼
                     策略引擎         风险开关          PostgreSQL
                    src/strategies   src/control     src/persistence
```

- **策略层**只产出信号，不直接下单；**执行层**负责下单、止损与持仓同步；**开关层**在下单前统一校验拦截。
- 执行引擎同一时刻订阅一个标的 + 周期：只有已启用且与当前图表一致的策略实例真正运行，其余明确显示未运行原因。

## 快速开始

### 环境要求

- Node.js（支持 ESM 的当前版本）与 npm
- OKX 实盘 API Key（交易权限，按需绑定 IP 白名单）
- 可选：PostgreSQL（不启用时策略实例与设置降级存本地 JSON 文件）
- 可选：出站代理（直连 OKX 失败时，如 Clash）

### 安装与配置

```bash
npm install
cp .env.example .env   # 然后编辑 .env 填入自己的值
```

`.env` 配置项（密钥只填本地，不要提交到 git）：

| 变量                 | 必填 | 说明                                                                  |
| -------------------- | ---- | --------------------------------------------------------------------- |
| `OKX_API_KEY`        | 是   | OKX 实盘 API Key                                                      |
| `OKX_API_SECRET`     | 是   | OKX 实盘 API Secret                                                   |
| `OKX_API_PASSPHRASE` | 是   | OKX 实盘 Passphrase                                                   |
| `OKX_LIVE_CONFIRM`   | 是   | 实盘确认行，固定填 `I_UNDERSTAND_LIVE_TRADING`，没有不启动            |
| `HTTPS_PROXY`        | 否   | 出站代理，如 `http://127.0.0.1:7897`（端口以 Clash 实际混合端口为准） |
| `DASHBOARD_TOKEN`    | 否   | 后台访问令牌；设置后需带令牌登录一次                                  |
| `VITE_PORT`          | 否   | 前端端口，默认 `15173`                                                |
| `DASHBOARD_PORT`     | 否   | 后端端口，默认 `18787`                                                |
| `DASHBOARD_HOST`     | 否   | 后端监听地址，默认 `127.0.0.1`                                        |
| `POSTGRES_PASSWORD`  | 否   | 本地 Docker PostgreSQL 密码（`docker compose up -d postgres` 时）     |

### 启动

```bash
npm run dev
```

启动脚本先起后端、等健康检查通过后再起前端。浏览器打开：

- 前端（开发）：<http://127.0.0.1:15173>
- 后端健康检查：<http://127.0.0.1:18787/api/health>

生产式运行（构建后由后端直接托管前端）：

```bash
npm run start   # 打开 http://127.0.0.1:18787
```

若设置了 `DASHBOARD_TOKEN`，首次打开带令牌的地址登录：`http://127.0.0.1:15173/?token=<DASHBOARD_TOKEN>`，后端会写入 HttpOnly Cookie，后续请求自动携带。

## 使用说明

### 图表与币种

- 顶部币种筛选走 OKX 实时查询，输入如 `ETH` / `SOL` 搜索切换，默认 BTC。
- 周期切换时图表局部 loading；指标、画线（按币种 + 周期持久化）、全屏在图表工具栏。

### 策略实例

策略页可新增 / 编辑 / 启停 / 删除实例：选类型（葛氏 / MACD+KDJ / OU 均值回归）、标的、周期、仓位比例、杠杆与止损。OU 类型另有回望窗口、入场/出场 z 阈值与半衰期上限（周期 1h / 4h / 1d / 1w，逆势入场、回归离场，单边行情靠固定止损兜底）。各类型都可勾选「卡尔曼信号平滑」：信号输入先经卡尔曼滤波平滑再喂策略，只平滑输入、不改规则/成交价/止损，默认关，建议先历史回测对比再开实盘。内置默认实例（葛氏 / MACD+KDJ / OU，全部默认停用）不可删除，只能停用。实例存 PostgreSQL，未启用时存 `data/strategy-instances.json`，重启不丢。

### 数据模型 tab

首页底部页签区除持仓 / 订单 / 活动外有「数据模型」tab：GARCH 波动率、Kelly 上限、VaR/CVaR、EVT 尾部、卡尔曼滤波、OU 均值回归与策略绩效评价同屏展示，每张卡带对应开关徽标，数据随状态推送自动刷新。读数只是展示与风控输入，不自行下单；样本不足时明示「样本不足」。夏普 / Calmar / DSR 等绩效评价在历史回测报告里。

### 历史回测

策略列表每行「历史回测」按钮：

- 数据来源：OKX 历史 K 线（300–5000 根，起止时间留空按根数往前拉）或导入 CSV
- 回测周期可选 4h / 1d / 1w 等，可与实盘周期不同，只影响本次模拟
- 严格口径：信号与实盘同一函数、只用已收盘 K 线、收盘确认后下一根开盘成交（含手续费与滑点），无未来数据
- 结果区分「形态信号」与「实际入场」：趋势过滤未通过等未入场信号灰显并注明原因，不计入交易明细
- 评价指标含夏普 / 信息比率 / Calmar / 水下期 / Deflated Sharpe（DSR）：填入调参尝试次数后 DSR 按尝试次数打折，>95% 可信、50%–95% 存疑、<50% 疑似过拟合
- 回测可启用数学风控（GARCH 只降不升 / Kelly 上限 / VaR 预检，与实盘同一函数）与卡尔曼信号层（回测内仅葛氏生效）做对照，只影响本次模拟

### 全局设置开关

设置页统一管理，改动即时保存生效、变更写日志：

| 开关                 | 作用                                               |
| -------------------- | -------------------------------------------------- |
| 全局交易总开关       | 熔断：手动与策略下单全拦（止损不受影响，保命优先） |
| 自动交易总开关       | 关闭后策略不入场、不信号卖出，实例启用状态保留     |
| 方向控制             | 双向 / 只买不卖 / 只卖不买                         |
| 禁止新开仓           | 只允许平仓 / 减仓                                  |
| 禁止策略卖出已有仓位 | 拦信号卖出，止损仍生效                             |
| 禁止止损卖出         | 危险开关，默认关，开启需二次确认                   |
| 仓位上限             | 单笔最大保证金、最大持仓名义价值（0 = 不限制）     |
| 每日最大亏损停机     | 达到上限自动关闭自动交易并告警（0 = 不限制）       |
| GARCH 波动率动态仓位 | 数学风控，默认关；按目标年化波动率缩放仓位，只降不升 |
| Kelly 仓位上限       | 数学风控，默认关；半 Kelly 上限封顶单笔仓位        |
| VaR/CVaR 事前限额    | 数学风控，默认关；单笔 VaR 超限额拦截入场           |

手动交易只受全局总开关约束，其余开关只管策略自动下单。被拦截的下单会写活动日志并注明原因，不静默吞掉。数学风控三开关默认全部关闭，关闭时定仓与入场行为与引入前完全一致；开启前建议先在历史回测里对照验证。

## 项目结构

```text
btc-gushi-strategy/
├── web/admin/          # React 前端（页面 / 组件 / 服务 / 样式，一文件一组件）
│   └── math-models/    # 数据模型 tab 面板
├── src/
│   ├── strategies/     # 策略：葛氏、MACD+KDJ、OU 均值回归、core 抽象
│   ├── math-models/    # 数学模型：GARCH / Kelly / VaR / EVT / 卡尔曼 / OU / 绩效指标
│   ├── indicators/     # 指标计算（MA / MACD / KDJ / RSI / ATR 等）
│   ├── live/           # 实盘运行：信号评估、持仓同步、止损
│   ├── exchange/       # OKX REST / WebSocket 适配、交易规则、周期定义
│   ├── control/        # 全局设置与下单前守卫
│   ├── backtest/       # 历史回测引擎与 CSV 解析
│   ├── dashboard/      # 后端服务：API、状态推送、鉴权
│   ├── persistence/    # PostgreSQL 存储
│   ├── ai/             # LangChain 策略审核（默认关闭）
│   ├── config/         # 策略与运行配置
│   ├── data/           # K 线类型与数据加载
│   ├── risk/           # 止损与冷却
│   └── utils/          # 代理等工具
├── scripts/dev.mjs     # 开发启动（先后端后前端）
├── docs/               # 方案与清单文档
├── .env.example        # 环境变量模板
└── package.json
```

## 脚本命令

| 命令                        | 说明                                     |
| --------------------------- | ---------------------------------------- |
| `npm run dev`               | 开发启动：后端健康检查通过后启动前端     |
| `npm run build`             | 类型检查 + 构建后端与前端（前端生产产物默认混淆、去注释） |
| `npm run build:web:plain`   | 构建未混淆前端产物（排错对照用，仍去注释） |
| `npm run start`             | 构建并由后端托管前端（18787）            |
| `npm test`                  | 类型检查 + 策略 / 回测 / 数学模型 / AI 审核回归测试 |
| `npm run backtest -- <csv>` | 命令行 CSV 回测                          |
| `npm run okx-live`          | 仅命令行实盘策略（无界面）               |

## 安全提醒

- **真实资金风险**：只跑实盘，策略可能亏损；先关自动验页面与开关拦截，再小仓位验证下单 / 平仓 / 止损，最后再开自动。
- **密钥安全**：API Key 只放本地 `.env`，不要写进源码、前端或日志，不要提交到 git；建议开启 IP 白名单、只给必要权限。
- **前端混淆**：production 构建默认混淆业务代码（变量名/字符串打乱、适度控制流平坦化）并剥离 JS/CSS/HTML 全部注释、不发布 sourcemap；dev 不混淆、保留注释调试。关闭开关：`OBFUSCATE=false npm run build:web` 或 `npm run build:web:plain`。公开库 chunk（react-vendor / chart）不混淆。混淆只提高阅读门槛、不防逆向，业务 chunk 体积约涨至 2 倍（gzip 约 2 倍），启动与运行有少量额外开销；密钥安全仍靠不进前端 + 后端鉴权。
- **本地使用**：后台默认只监听 `127.0.0.1`；如需对外访问，务必设置 `DASHBOARD_TOKEN` 并自行评估暴露风险。
- **回测不代表未来**：历史回测含手续费与滑点、口径偏保守，但不构成投资建议。

## 文档索引

完整索引见 [docs/README.md](docs/README.md)。

| 文档 | 内容 |
| ---- | ---- |
| [数学方法融入方案](docs/数学方法融入方案.md) | GARCH / Kelly / VaR / EVT / 卡尔曼 / OU 等数学方法融入设计 |
| [数学方法第一批验收](docs/数学方法第一批验收.md) | 第一批（风控与评价指标）验收记录 |
| [数学方法第二批验收](docs/数学方法第二批验收.md) | 第二批（卡尔曼 / OU 策略实例）验收记录 |
| [策略代码优化清单](docs/策略代码优化清单.md) | 策略代码优化项与处理状态 |
| [冗余清理清单](docs/冗余清理清单.md) | 死代码 / 别名 / 依赖冗余审计与清理分档 |
| [T01 架构方案](docs/T01架构方案.md) | 八层单向架构方案（先观察后干预） |
| [T01-P0 验收清单](docs/T01-P0验收清单.md) | T01 P0 阶段验收清单 |
| [回测面板与 KDJ 副图评估](docs/回测面板与KDJ副图评估.md) | 回测面板与 KDJ 副图评估结论 |

## 许可证

私有项目，未经许可不得使用、复制或分发。
