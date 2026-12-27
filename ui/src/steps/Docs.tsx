import { useEffect, useState, type FormEvent } from 'react';
import type { TracePoint } from '../../../src/reporter/trace.ts';
import type { DocsInput } from '../../../src/types.ts';
import { ApiError, inspect, startSample } from '../api.ts';
import { Problem } from '../Problem.tsx';
import { Trace } from '../Trace.tsx';
import type { Inspected, Sample } from '../types.ts';

const MAX_FILE = 40e6;
const calm = (n: number): TracePoint[] => Array.from({ length: n }, () => ({ level: 0, tone: 'pass' }));
const EXAMPLE: TracePoint[] = [...calm(22), { level: 3, tone: 'high' }, ...calm(9), { level: 2, tone: 'medium' }, { level: 2, tone: 'medium' }, ...calm(17), { level: 3, tone: 'review' }, ...calm(12), { level: 1, tone: 'low' }, ...calm(24)];

export function DocsStep({ onRead }: { onRead: (docs: DocsInput, api: Inspected, sample?: Sample) => void }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(undefined);
    try {
      await work();
    } catch (problem) {
      setError(problem);
      setBusy(undefined);
    }
  };
  const readUrl = (event: FormEvent) => {
    event.preventDefault();
    void run('Reading the docs…', async () => {
      const typed = url.trim();
      if (!typed) throw new ApiError('Enter the address of the docs first.');
      const address = /^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`;
      onRead(address, await inspect(address));
    });
  };
  const readFile = (file: File) =>
    run(`Reading ${file.name}…`, async () => {
      if (file.size > MAX_FILE) throw new ApiError(`${file.name} is larger than 40 MB.`, 'Use the spec file itself, not a page that shows it.');
      const docs = { name: file.name, text: await file.text() };
      onRead(docs, await inspect(docs));
    });
  const trySample = () =>
    run('Starting the sample API…', async () => {
      const sample = await startSample();
      onRead(sample.docs, await inspect(sample.docs), sample);
    });

  // The whole window takes a dropped file. Without this the browser would open it and leave the page.
  useEffect(() => {
    const over = (event: DragEvent) => event.preventDefault();
    const drop = (event: DragEvent) => {
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (file) void readFile(file);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  });

  return (
    <>
      <h1 tabIndex={-1}>Find out what breaks your API</h1>
      <p className="lead">Faultline reads the docs of an API, sends every endpoint input it should refuse, and shows where the API crashes or lets it through.</p>
      <Problem error={error} />
      <form onSubmit={readUrl} className="stack" noValidate>
        <label htmlFor="docs">Web address of the docs</label>
        <div className="row">
          <input id="docs" type="url" inputMode="url" autoComplete="url" spellCheck={false} placeholder="https://example.com/openapi.json" value={url} onChange={(event) => setUrl(event.target.value)} aria-describedby="docs-help" />
          <button className="primary" disabled={Boolean(busy)}>Read docs</button>
        </div>
        <p id="docs-help" className="quiet">An OpenAPI or Swagger file works best. An ordinary docs page works too, if it lists its endpoints.</p>
      </form>
      <p>
        <label className="button">
          Choose a file
          <input type="file" className="hidden" accept=".json,.yaml,.yml,.html,.htm,.txt" disabled={Boolean(busy)} onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void readFile(file);
          }} />
        </label>{' '}
        <span className="quiet">or drop one anywhere on this page.</span>
      </p>
      <p role="status" className="status">{busy}</p>

      <section className="sheet">
        <Trace points={EXAMPLE} label="Example of a scan: a flat line with a few jumps" />
        <p>This is what a scan looks like. Each step along the line is one request, and the line jumps where the API gets it wrong. Higher is worse. A dashed jump is something for you to check.</p>
        <p>
          <button type="button" onClick={() => void trySample()} disabled={Boolean(busy)}>Try the sample API</button>{' '}
          <span className="quiet">It runs on this computer and has bugs planted in it.</span>
        </p>
      </section>
    </>
  );
}
