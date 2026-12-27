import { useEffect, useRef, useState } from 'react';
import type { SlimResult } from '../../../src/reporter/json.ts';
import { tracePoints, type TracePoint } from '../../../src/reporter/trace.ts';
import type { ScanOptions } from '../../../src/types.ts';
import { ApiError, runScan, stopScan } from '../api.ts';
import { Layers } from '../Layers.tsx';
import { NONE, Tally, toneOf } from '../Tally.tsx';
import type { Progress } from '../types.ts';

interface Row {
  id: string;
  /** Undefined until the endpoint is reached. */
  planned?: number;
  points: TracePoint[];
}

export function ProgressStep({ title, options, confirmed, retest, onDone, onFailed }: { title: string; options: ScanOptions; confirmed: boolean; retest: boolean; onDone: (result: SlimResult) => void; onFailed: (error: unknown) => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [found, setFound] = useState(NONE);
  const [current, setCurrent] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [cleaning, setCleaning] = useState<number>();
  const started = useRef(false);

  useEffect(() => {
    // React runs effects twice during development. A scan must start once.
    if (started.current) return;
    started.current = true;
    let finished = false;
    let latest = new Map<string, Row>();
    const counts = { ...NONE };
    const onEvents = (events: Progress[]) => {
      const next = new Map(latest);
      let id: string | undefined;
      for (const event of events) {
        if (event.type === 'started') for (const each of event.endpoints) next.set(each, { id: each, points: [] });
        if (event.type === 'endpoint') next.set((id = event.id), { ...next.get(event.id)!, planned: event.plannedCases });
        if (event.type === 'case') {
          const row = next.get((id = event.endpointId))!;
          next.set(id, { ...row, points: [...row.points, ...tracePoints([event.result])] });
          for (const finding of event.result.findings) counts[toneOf(finding)]++;
        }
        if (event.type === 'cleaning') setCleaning(event.records);
        if (event.type === 'finished' || event.type === 'error') {
          finished = true;
          if (event.type === 'finished') onDone(event.result);
          else onFailed(new ApiError(event.error));
          return;
        }
      }
      latest = next;
      setRows([...next.values()]);
      setFound({ ...counts });
      if (id) setCurrent(id);
    };
    runScan(options, { confirmed, retest }, onEvents, new AbortController().signal)
      .then(() => {
        if (!finished) onFailed(new ApiError('The scan ended without a result.', 'The terminal may show why.'));
      })
      .catch(onFailed);
  }, [options, confirmed, retest, onDone, onFailed]);

  const reached = rows.filter((row) => row.planned !== undefined).length;
  const sent = rows.reduce((sum, row) => sum + row.points.length, 0);
  const status = cleaning !== undefined ? `Removing ${cleaning.toLocaleString('en-US')} test ${cleaning === 1 ? 'record' : 'records'}…` : rows.length ? `Endpoint ${reached} of ${rows.length}` : 'Reading the docs…';
  return (
    <div className="cut deep live">
      <div className="wide">
        <div className="headline">
          <h1 tabIndex={-1}>{retest ? 'Testing the failures again' : `Testing ${title}`}</h1>
          <button type="button" disabled={stopping || cleaning !== undefined} onClick={() => {
            setStopping(true);
            stopScan().catch(onFailed);
          }}>{stopping ? 'Stopping…' : 'Stop and show results'}</button>
        </div>
        <p role="status" className="lead">{status}</p>
        <progress aria-label="Endpoints tested" max={rows.length || 1} value={reached} />
        <Tally counts={found} />
        <p className="quiet">{sent.toLocaleString('en-US')} requests judged. Keep this page open.</p>
        <Layers current={current} rows={rows.map(({ id, planned, points }) => ({ id, points, ...(planned ? { planned } : {}), label: `${points.length} of ${planned ?? 0} requests judged` }))} />
      </div>
    </div>
  );
}
