import { memo } from 'react';
import { HEIGHT, tracePaths, type TracePoint } from '../../src/reporter/trace.ts';

/** One step per request. The line jumps where something went wrong. `length` keeps the scale fixed while a scan runs. */
export const Trace = memo(function Trace({ points, label, length }: { points: TracePoint[]; label: string; length?: number }) {
  const { width, calm, spikes } = tracePaths(points);
  const full = Math.max(width, (length ?? 0) * 7);
  return (
    <svg className="trace" viewBox={`0 0 ${full} ${HEIGHT}`} preserveAspectRatio="none" style={{ maxWidth: full }} role="img" aria-label={label}>
      <path d={calm} />
      {spikes.map(({ tone, path }) => (
        <path key={path} className={tone} d={path} />
      ))}
    </svg>
  );
});
