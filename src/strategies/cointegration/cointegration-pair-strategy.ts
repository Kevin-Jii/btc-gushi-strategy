/**
 * 协整配对策略（数学远期批，新策略类型，默认停用、只做回测研究）。
 *
 * 定位与安全边界：
 * - 类型 id = cointegration-pair，enabledByDefault=false、liveTrading=false；
 *   未接入实盘执行引擎与策略实例表单，任何路径都不会据此下真单；
 * - 双标的对冲仓（多 A 空 β·B 或反向）需要多标的并行引擎支撑，
 *   方案见 docs/多标的并行引擎方案.md；引擎落地并单独验收前保持停用。
 *
 * 信号口径（与 OU 一致的穿越触发，避免深水区反复喊单）：
 * - 协整判定通过且 z 向下穿越 −entryZ：做多价差（多 A / 空 β 份 B）；
 * - z 向上穿越 +entryZ：做空价差（空 A / 多 β 份 B）；
 * - 持仓中 |z| 回到 exitZ 以内离场；|z| 超过 stopZ 判定协整破裂止损离场；
 * - 协整未通过绝不开仓（价差可能单边漂移，对冲变裸奔）。
 * 本文件只出信号与权重，不下单、不碰账户。
 */
import { CointegrationModel, type CointegrationSnapshot } from "../../math-models/cointegration.js";

/** 协整配对策略类型描述：注册信息集中一处，默认停用明示。 */
export const COINTEGRATION_PAIR_DESCRIPTOR = {
  type: "cointegration-pair",
  name: "协整配对 · 双标的价差",
  /** 默认停用：新类型先回测研究，启用需多标的引擎落地后单独验收。 */
  enabledByDefault: false,
  /** 实盘交易开关：恒 false，执行引擎未接入本类型。 */
  liveTrading: false,
} as const;

/** 协整配对参数（事前定版，未按任何数据调参）。 */
export interface CointegrationPairConfig {
  /** 协整估计窗口（根）：OLS/ADF/z 都在最近这么多根上算。 */
  lookbackBars: number;
  /** 入场 z 阈值：|z| 穿越它开仓。 */
  entryZ: number;
  /** 离场 z 阈值：|z| 回到它以内平仓。 */
  exitZ: number;
  /** 止损 z 阈值：|z| 超过它判定协整破裂平仓。 */
  stopZ: number;
  /** 半衰期上限（根）：回归太慢的价差不开仓。 */
  maxHalfLifeBars: number;
}

/** 默认参数：窗口 180 根、2σ 入场、0.5σ 离场、3.5σ 止损、半衰期 ≤60 根。 */
export const defaultCointegrationPairConfig: CointegrationPairConfig = {
  lookbackBars: 180,
  entryZ: 2,
  exitZ: 0.5,
  stopZ: 3.5,
  maxHalfLifeBars: 60,
};

/** 配对持仓方向：long-spread=多 A 空 B，short-spread=空 A 多 B。 */
export type PairPositionSide = "long-spread" | "short-spread";

/** 一次配对信号评估：动作 + 对冲权重 + 判定依据。 */
export interface CointegrationPairSignal {
  action: "open-long-spread" | "open-short-spread" | "close" | "hold" | "none";
  /** A 腿权重（占配对名义价值比例，带符号）。 */
  weightA: number;
  /** B 腿权重（占配对名义价值比例，带符号，与 A 反向）。 */
  weightB: number;
  snapshot: CointegrationSnapshot | null;
  reason: string;
}

/** 协整配对策略评估器：纯函数式静态入口，无状态。 */
export class CointegrationPairStrategy {
  /**
   * 评估截至当前根的配对信号。
   * @param closesA/closesB 两标的已收盘价（等长升序，含当前根）。
   * @param position 当前配对持仓方向；无持仓传 null。
   */
  public static evaluate(
    closesA: number[],
    closesB: number[],
    position: PairPositionSide | null,
    config: CointegrationPairConfig = defaultCointegrationPairConfig,
  ): CointegrationPairSignal {
    const windowA = closesA.slice(-config.lookbackBars);
    const windowB = closesB.slice(-config.lookbackBars);
    const snapshot = CointegrationModel.analyze(windowA, windowB);
    if (!snapshot) {
      return { action: "none", weightA: 0, weightB: 0, snapshot: null, reason: "协整样本不足（需至少 60 根双标的对齐数据），无信号" };
    }
    // 对冲权重归一：|wA|+|wB|=1，多价差 wA>0、wB<0，空价差反号。
    const denom = 1 + Math.abs(snapshot.beta);
    const longWeights = { weightA: 1 / denom, weightB: -snapshot.beta / denom };
    const { zScore, prevZScore } = snapshot;

    if (position) {
      if (Math.abs(zScore) >= config.stopZ) {
        return { action: "close", weightA: 0, weightB: 0, snapshot, reason: `协整配对止损离场：|z|=${Math.abs(zScore).toFixed(2)} ≥ ${config.stopZ}σ，判定协整破裂` };
      }
      if (Math.abs(zScore) <= config.exitZ) {
        return { action: "close", weightA: 0, weightB: 0, snapshot, reason: `协整配对回归离场：z=${zScore.toFixed(2)} 回到 ±${config.exitZ}σ 以内` };
      }
      const weights = position === "long-spread" ? longWeights : { weightA: -longWeights.weightA, weightB: -longWeights.weightB };
      return { action: "hold", ...weights, snapshot, reason: `协整配对持有：z=${zScore.toFixed(2)}，未到离场/止损阈值` };
    }

    const halfLifeOk = snapshot.halfLifeBars !== null && snapshot.halfLifeBars <= config.maxHalfLifeBars;
    if (!snapshot.cointegrated || !halfLifeOk) {
      return {
        action: "none", weightA: 0, weightB: 0, snapshot,
        reason: !snapshot.cointegrated
          ? `协整未通过不开仓：${snapshot.reason}`
          : `半衰期 ${snapshot.halfLifeBars === null ? "无" : `${snapshot.halfLifeBars.toFixed(1)} 根`} 超过上限 ${config.maxHalfLifeBars} 根，不开仓`,
      };
    }
    if (prevZScore > -config.entryZ && zScore <= -config.entryZ) {
      return { action: "open-long-spread", ...longWeights, snapshot, reason: `协整配对做多价差：z ${prevZScore.toFixed(2)}→${zScore.toFixed(2)} 穿越 −${config.entryZ}σ（多 A / 空 ${snapshot.beta.toFixed(3)} 份 B）` };
    }
    if (prevZScore < config.entryZ && zScore >= config.entryZ) {
      return { action: "open-short-spread", weightA: -longWeights.weightA, weightB: -longWeights.weightB, snapshot, reason: `协整配对做空价差：z ${prevZScore.toFixed(2)}→${zScore.toFixed(2)} 穿越 +${config.entryZ}σ（空 A / 多 ${snapshot.beta.toFixed(3)} 份 B）` };
    }
    return { action: "none", weightA: 0, weightB: 0, snapshot, reason: `协整配对无信号：z=${zScore.toFixed(2)}，等待穿越 ±${config.entryZ}σ` };
  }
}
