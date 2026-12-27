import { useEffect, useState, type FormEvent } from 'react';
import type { DocsInput } from '../../../src/types.ts';
import { ApiError, inspect, startSample } from '../api.ts';
import { Problem } from '../Problem.tsx';
import { Strata } from '../Strata.tsx';
import type { Inspected, Sample } from '../types.ts';

const MAX_FILE = 40e6;

export function DocsStep({ onRead }: { onRead: (docs: DocsInput, api: Inspected, sample?: Sample) => void }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [dragging, setDragging] = useState(false);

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
    const over = (event: DragEvent) => {
      event.preventDefault();
      setDragging(true);
    };
    // Without a related target, the pointer has left the window.
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer?.files[0];
      if (file) void readFile(file);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  });

  return (
    <div className="home">
      <div className="wide">
        <h1 tabIndex={-1}>Find out what breaks your API</h1>
        <p className="lead">Faultline reads the docs of an API, sends every endpoint input it should refuse, and shows where the API crashes or lets it through.</p>
        <Problem error={error} />
        <form onSubmit={readUrl} noValidate>
          <label htmlFor="docs">Web address of the docs</label>
          <div className="ask">
            <input id="docs" type="url" inputMode="url" autoComplete="url" spellCheck={false} placeholder="https://example.com/openapi.json" value={url} onChange={(event) => setUrl(event.target.value)} aria-describedby="docs-help" />
            <button className="primary" disabled={Boolean(busy)}>Read docs</button>
          </div>
          <p id="docs-help" className="quiet">An OpenAPI, Swagger or RAML file works best. Postman, Insomnia and Bruno collections, browser recordings (HAR), Markdown files and ordinary docs pages work too, and so do links to files on GitHub.</p>
        </form>
        <div className="actions">
          <label className="button">
            Choose a file
            <input type="file" className="hidden" disabled={Boolean(busy)} onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void readFile(file);
            }} />
          </label>
          <button type="button" onClick={() => void trySample()} disabled={Boolean(busy)}>Try the sample API</button>
          <span className="quiet">You can also drop a file anywhere. The sample runs on this computer and has bugs planted in it.</span>
        </div>
        <p role="status" className="status">{dragging ? 'Drop the file to read it.' : busy}</p>
      </div>
      <Strata open={dragging} />
    </div>
  );
}
