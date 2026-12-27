import { useEffect, useRef, useState } from 'react';
import type { SlimResult } from '../../../src/reporter/json.ts';
import { tracePoints, type TracePoint } from '../../../src/reporter/trace.ts';
import type { ScanOptions } from '../../../src/types.ts';
import { ApiError, runScan, stopScan } from '../api.ts';
import { Trace } from '../Trace.tsx';
import type { Progress } from '../types.ts';

interface Row {
  id: string;
  /** Undefined until the endpoint is reached. */
  planned?: number;
  points: TracePoint[];
  found: number;
}

export function ProgressStep({ title, options, confirmed, onDone, onFailed }: { title: string; options: ScanOptions; confirmed: boolean; onDone: (result: SlimResult) => void; onFailed: (error: unknown) => void }) {
  const [rows, setRows] = useState<Row[]>([]);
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
    const onEvents = (events: Progress[]) => {
      const next = new Map(latest);
      let id: string | undefined;
      for (const event of events) {
        if (event.type === 'started') for (const each of event.endpoints) next.set(each, { id: each, points: [], found: 0 });
        if (event.type === 'endpoint') next.set((id = event.id), { ...next.get(event.id)!, planned: event.plannedCases });
        if (event.type === 'case') {
          const row = next.get((id = event.endpointId))!;
          next.set(id, { ...row, points: [...row.points, ...tracePoints([event.result])], found: row.found + event.result.findings.length });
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
      if (id) setCurrent(id);
    };
    runScan(options, confirmed, onEvents, new AbortController().signal)
      .then(() => {
        if (!finished) onFailed(new ApiError('The scan ended without a result.', 'The terminal may show why.'));
      })
      .catch(onFailed);
  }, [options, confirmed, onDone, onFailed]);

  const reached = rows.filter((row) => row.planned !== undefined);
  const now = rows.find((row) => row.id === current);
  const sent = rows.reduce((sum, row) => sum + row.points.length, 0);
  const found = rows.reduce((sum, row) => sum + row.found, 0);
  return (
    <>
      <h1 tabIndex={-1}>Testing {title}</h1>
      <p role="status" className="lead">{cleaning !== undefined ? `Removing ${cleaning.toLocaleString('en-US')} test ${cleaning === 1 ? 'record' : 'records'}…` : rows.length ? `Endpoint ${reached.length} of ${rows.length}` : 'Reading the docs…'}</p>
      <progress aria-label="Endpoints tested" max={rows.length || 1} value={reached.length} />
      <p className="quiet">{sent.toLocaleString('en-US')} requests judged, {found.toLocaleString('en-US')} findings so far. Keep this page open.</p>

      <section className="sheet live">
        <h2>{now?.id ?? 'Starting'}</h2>
        <Trace points={now?.points ?? []} length={now?.planned ?? 1} label={`${now?.points.length ?? 0} of ${now?.planned ?? 0} requests judged, ${now?.found ?? 0} findings`} />
      </section>
      <p className="actions">
        <button type="button" disabled={stopping || cleaning !== undefined} onClick={() => {
          setStopping(true);
          stopScan().catch(onFailed);
        }}>{stopping ? 'Stopping…' : 'Stop and show results'}</button>
      </p>

      <ul className="record">
        {reached.filter((row) => row.points.length).reverse().map((row) => (
          <li key={row.id}>
            <span className="id">{row.id}</span>
            <Trace points={row.points} label={`${row.points.length} requests, ${row.found} findings`} />
          </li>
        ))}
      </ul>
    </>
  );
}
