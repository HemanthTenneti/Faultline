import type { CaseResult, Severity } from '../types.ts';

export type Tone = 'pass' | 'unclear' | Severity | 'review';
export interface TracePoint {
  /** 0 is calm; 3 is a high-severity finding. */
  level: 0 | 1 | 2 | 3;
  tone: Tone;
}
export const LEVEL = { high: 3, medium: 2, low: 1 } as const;

/** One point per case. The height is the severity of its worst finding. */
export function tracePoints(cases: Pick<CaseResult, 'findings' | 'outcome'>[]): TracePoint[] {
  return cases.map(({ findings, outcome }) => {
    const [worst] = [...findings].sort((a, b) => LEVEL[b.severity] - LEVEL[a.severity] || a.status.localeCompare(b.status));
    if (!worst) return { level: 0, tone: outcome === 'inconclusive' ? 'unclear' : 'pass' };
    return { level: LEVEL[worst.severity], tone: worst.status === 'needs-review' ? 'review' : worst.severity };
  });
}

export const STEP = 7;
export const HEIGHT = 40;
const MIDDLE = 27;

/** SVG path data: a calm line that jumps at each finding, as a seismograph would draw it. */
export function tracePaths(points: TracePoint[]): { width: number; calm: string; spikes: { tone: Tone; path: string }[] } {
  const spikes = points.flatMap(({ level, tone }, i) => {
    if (!level) return [];
    const x = i * STEP;
    return [{ tone, path: `M${x} ${MIDDLE}L${x + 2} ${MIDDLE - level * 8}L${x + 5} ${MIDDLE + level * 3}L${x + STEP} ${MIDDLE}` }];
  });
  let calm = '';
  let drawing = false;
  for (const [i, { level, tone }] of points.entries()) {
    const x = i * STEP;
    if (level) drawing = false;
    // A gap in the line: this case told us nothing.
    else if (tone === 'unclear') [calm, drawing] = [`${calm}M${x + 3} ${MIDDLE}h1`, false];
    else [calm, drawing] = [`${calm}${drawing ? '' : `M${x} ${MIDDLE}`}H${x + STEP}`, true];
  }
  return { width: Math.max(1, points.length) * STEP, calm, spikes };
}
