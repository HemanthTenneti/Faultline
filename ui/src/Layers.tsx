import { memo, useState } from 'react';
import { blocks, HEIGHT, widthOf, type TracePoint } from '../../src/reporter/trace.ts';

export interface LayerRow {
  id: string;
  points: TracePoint[];
  /** Requests planned, while a scan runs. */
  planned?: number;
  label: string;
}
const MANY = 18;
const plain = (points: TracePoint[]) => points.every((p) => !p.level);

/** The cross-section: one layer for each endpoint. */
export function Layers({ rows, onPick, current }: { rows: LayerRow[]; onPick?: (id: string) => void; current?: string | undefined }) {
  const [all, setAll] = useState(false);
  const longest = Math.max(1, ...rows.map((r) => r.planned ?? r.points.length));
  // Rows without a finding say little, so a long list leaves them out at first.
  const shown = !onPick || all || rows.length <= MANY ? rows : rows.filter((r) => !plain(r.points));
  return (
    <>
      <ul className="layers">
        {shown.map((row, i) => (
          <li key={row.id} aria-current={row.id === current || undefined}>
            {onPick && !plain(row.points) ? <button type="button" className="link id" title={row.id} onClick={() => onPick(row.id)}>{row.id}</button> : <span className="id" title={row.id}>{row.id}</span>}
            <Layer points={row.points} longest={longest} length={row.planned ?? row.points.length} bed={(i % 3) + 1} label={row.label} />
          </li>
        ))}
      </ul>
      {shown.length < rows.length ? <p><button type="button" onClick={() => setAll(true)}>Show {rows.length - shown.length} endpoints without findings</button></p> : null}
    </>
  );
}

const Layer = memo(function Layer({ points, longest, length, bed, label }: { points: TracePoint[]; longest: number; length: number; bed: number; label: string }) {
  const { solid, gaps, drops } = blocks(points);
  const { width } = blocks(Array.from({ length }, () => ({ level: 0, tone: 'pass' }) as const));
  return (
    <svg className="layer" viewBox={`0 0 ${width} ${HEIGHT}`} preserveAspectRatio="none" style={{ width: widthOf(length, longest) }} role="img" aria-label={label}>
      <path d={solid} fill={`var(--bed${bed})`} />
      <path d={gaps} fill="var(--line)" />
      {drops.map(({ tone, d }) => <path key={d} className="drop" d={d} fill={`var(--${tone})`} />)}
    </svg>
  );
});
