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

/** The side of one request in the cross-section. */
export const BLOCK = 12;
/** How far a block drops for each level. At the highest level it leaves its layer. */
export const DROP = 4;
export const HEIGHT = BLOCK + 3 * DROP;
const RIM = 3;

/** SVG path data for one endpoint: a layer of rock with a block for each request, which drops where the API failed. */
export function blocks(points: TracePoint[]): { width: number; solid: string; gaps: string; drops: { tone: Tone; d: string }[] } {
  const box = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}z`;
  let solid = '';
  let gaps = '';
  let start: number | undefined;
  const drops: { tone: Tone; d: string }[] = [];
  const endLayer = (i: number) => {
    if (start !== undefined) solid += box(start * BLOCK, 0, (i - start) * BLOCK, BLOCK);
    start = undefined;
  };
  for (const [i, { level, tone }] of points.entries()) {
    const x = i * BLOCK;
    if (!level && tone !== 'unclear') {
      start ??= i;
      continue;
    }
    endLayer(i);
    // This case told us nothing.
    if (!level) gaps += box(x + RIM, BLOCK / 2 - 1, BLOCK - 2 * RIM, 2);
    // Hollow blocks need a person to check them. The inner box turns the other way, which cuts it out.
    else drops.push({ tone, d: box(x, level * DROP, BLOCK - 1, BLOCK) + (tone === 'review' ? `M${x + RIM} ${level * DROP + RIM}v${BLOCK - 2 * RIM}h${BLOCK - 1 - 2 * RIM}v-${BLOCK - 2 * RIM}z` : '') });
  }
  endLayer(points.length);
  return { width: Math.max(1, points.length) * BLOCK, solid, gaps, drops };
}
/** A layer is as long as its share of the longest one, but short ones are not blown up. */
export const widthOf = (cases: number, longest: number): string => `min(${((100 * Math.max(1, cases)) / Math.max(1, longest)).toFixed(2)}%, ${Math.max(1, cases) * 14}px)`;
