/**
 * EvolutionFitnessChart —— 代际最优/平均适应度曲线（SVG 折线）。
 * 职责：只展示后端回传的代际统计，不做任何计算口径加工；
 * 专业终端风格：细线、等宽数字、颜色只区分最优与平均。
 */
import { Component } from "react";
import type { ReactElement } from "react";
import type { EvolutionGenerationStat } from "../../../src/evolution/evolution-types.js";

interface EvolutionFitnessChartProps {
  stats: EvolutionGenerationStat[];
}

export class EvolutionFitnessChart extends Component<EvolutionFitnessChartProps> {
  public render(): ReactElement {
    const { stats } = this.props;
    if (stats.length === 0) {
      return <div className="small muted">暂无代际数据，启动进化后这里显示最优适应度曲线。</div>;
    }
    const width = 720;
    const height = 180;
    const padding = 36;
    const values = stats.flatMap((item) => [item.bestFitness, item.meanFitness]);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const x = (index: number): number =>
      padding + (stats.length === 1 ? 0 : (index / (stats.length - 1)) * (width - padding * 2));
    const y = (value: number): number =>
      height - padding - ((value - min) / span) * (height - padding * 2);
    const line = (pick: (item: EvolutionGenerationStat) => number): string =>
      stats.map((item, index) => `${x(index).toFixed(1)},${y(pick(item)).toFixed(1)}`).join(" ");
    return (
      <div>
        <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", height: "auto", display: "block" }} role="img" aria-label="代际适应度曲线">
          <line x1={padding} y1={height - padding} x2={width - padding} y2={height - padding} stroke="var(--border)" strokeWidth="1" />
          <line x1={padding} y1={padding} x2={padding} y2={height - padding} stroke="var(--border)" strokeWidth="1" />
          <polyline points={line((item) => item.meanFitness)} fill="none" stroke="var(--text-3)" strokeWidth="1.5" strokeDasharray="4 3" />
          <polyline points={line((item) => item.bestFitness)} fill="none" stroke="var(--accent)" strokeWidth="2" />
          {stats.map((item, index) => (
            <circle key={item.generation} cx={x(index)} cy={y(item.bestFitness)} r="3" fill="var(--accent)" />
          ))}
          <text x={padding} y={padding - 12} fill="var(--text-2)" fontSize="12" fontFamily="ui-monospace, monospace">
            {`最优 ${max.toFixed(1)}`}
          </text>
          <text x={padding} y={height - 10} fill="var(--text-2)" fontSize="12" fontFamily="ui-monospace, monospace">
            {`第 1 代`}
          </text>
          <text x={width - padding} y={height - 10} fill="var(--text-2)" fontSize="12" textAnchor="end" fontFamily="ui-monospace, monospace">
            {`第 ${stats.length} 代`}
          </text>
        </svg>
        <div className="small muted">实线=每代最优适应度，虚线=种群平均适应度（百分点量级，越大越好）。</div>
      </div>
    );
  }
}
