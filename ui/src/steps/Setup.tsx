import { memo, useCallback, useDeferredValue, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DocsInput, Method, ScanOptions } from '../../../src/types.ts';
import { roughly } from '../../../src/timing.ts';
import { plan } from '../api.ts';
import { Problem } from '../Problem.tsx';
import { documentedServer, isChosen, isProduction, methodOf, methodsOf, toOptions, withChange, type Problems, type Settings } from '../settings.ts';
import type { Inspected, Planned } from '../types.ts';

interface Props {
  docs: DocsInput;
  api: Inspected;
  isSample: boolean;
  settings: Settings;
  onChange: (settings: Settings) => void;
  failure: unknown;
  onStart: (options: ScanOptions) => void;
}

const LOGINS = [['none', 'No login'], ['bearer', 'Token'], ['apiKey', 'API key'], ['basic', 'User name and password']] as const;
const count = (n: number, one: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`;

export function SetupStep({ docs, api, isSample, settings, onChange, failure, onStart }: Props) {
  const [problems, setProblems] = useState<Problems>({});
  const [error, setError] = useState<unknown>(failure);
  const [preview, setPreview] = useState<Planned>();
  const [planning, setPlanning] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    onChange(withChange(settings, key, value));
    if (problems[key]) setProblems({ ...problems, [key]: undefined });
  };

  const server = documentedServer(api);
  const production = isProduction(settings.baseUrl.trim());
  const usable = useMemo(() => api.endpoints.filter((e) => !e.unsupported), [api]);
  const chosen = usable.filter((e) => isChosen(e, settings)).length;
  const methods = useMemo(() => methodsOf(api), [api]);
  const sent = methods.filter((method) => !settings.leftMethods.has(method) && (!settings.readOnly || method === 'GET' || method === 'HEAD'));
  const setMethod = (method: Method, on: boolean) => {
    const left = new Set(settings.leftMethods);
    if (on) left.delete(method); else left.add(method);
    set('leftMethods', left);
  };
  const needLogin = usable.filter((e) => e.auth === 'required').length;

  const check = (): ScanOptions | undefined => {
    const result = toOptions(settings, docs, api);
    if ('options' in result) return result.options;
    setProblems(result.problems);
    if (result.problems.rate || result.problems.timeout || result.problems.maxCases || result.problems.params || result.problems.otherIds) form.current?.querySelector('details')?.setAttribute('open', '');
    requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus());
    return undefined;
  };
  const start = (event: FormEvent) => {
    event.preventDefault();
    const options = check();
    if (options) onStart(options);
  };
  const showPlan = async () => {
    const options = check();
    if (!options) return;
    setPlanning(true);
    setError(undefined);
    try {
      setPreview(await plan(options));
      dialog.current?.showModal();
    } catch (problem) {
      setError(problem);
    } finally {
      setPlanning(false);
    }
  };

  if (!usable.length) {
    return (
      <div className="wide setup">
        <div className="intro">
          <h1 tabIndex={-1}>Nothing to test in {api.title}</h1>
          <p className="lead">{api.endpoints.length ? `Faultline cannot test any of the ${count(api.endpoints.length, 'endpoint')} in these docs.` : 'These docs describe no endpoints.'} Go back to Docs and read another file or address.</p>
          {api.endpoints.length ? <ul>{api.endpoints.slice(0, 20).map((e) => <li key={e.id}><span className="id">{e.id}</span> {e.unsupported}</li>)}</ul> : null}
        </div>
      </div>
    );
  }

  /** A text field with its label, help and problem tied together. */
  const field = (key: 'baseUrl' | 'bearer' | 'apiKey' | 'apiKeyHeader' | 'user' | 'password' | 'rate' | 'timeout' | 'maxCases', label: string, help?: ReactNode, extra: object = {}) => (
    <div className="field">
      <label htmlFor={key}>{label}</label>
      <input id={key} value={settings[key]} onChange={(event) => set(key, event.target.value)} spellCheck={false} autoComplete="off" aria-invalid={problems[key] ? true : undefined} aria-describedby={`${key}-help`} {...extra} />
      <p id={`${key}-help`} className={problems[key] ? 'wrong' : 'quiet'}>{problems[key] ?? help}</p>
    </div>
  );
  const lines = (key: 'params' | 'otherIds', label: string, help: string) => (
    <div className="field">
      <label htmlFor={key}>{label}</label>
      <textarea id={key} rows={3} value={settings[key]} onChange={(event) => set(key, event.target.value)} spellCheck={false} aria-invalid={problems[key] ? true : undefined} aria-describedby={`${key}-help`} />
      <p id={`${key}-help`} className={problems[key] ? 'wrong' : 'quiet'}>{problems[key] ?? help}</p>
    </div>
  );

  return (
    <form ref={form} onSubmit={start} noValidate className="wide setup">
      <div className="intro">
      <h1 tabIndex={-1}>{api.title}</h1>
      <p className="lead">
        {count(api.endpoints.length, 'endpoint')} found. {api.source.kind === 'openapi' ? 'They come from a spec, so types and rules are reliable.' : `They ${api.source.kind === 'html' ? 'were read from written documentation' : 'come from example requests'}, so types and required fields are guesses. Check the list below.`}
      </p>
      <Problem error={error} />
      {api.warnings.length ? (
        <details>
          <summary>{count(api.warnings.length, 'note')} about the docs</summary>
          <ul className="body">{api.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </details>
      ) : null}
      </div>

      <div className="settings">
      <section>
        <h2>Where to send requests</h2>
        {field('baseUrl', 'Address of the API', isSample ? 'The sample API is running here, on this computer.' : 'Use a test server. Faultline sends broken and hostile input, and creates records.', { type: 'url', inputMode: 'url', placeholder: 'http://localhost:3000' })}
        {server && server !== settings.baseUrl.trim() ? <p><button type="button" onClick={() => set('baseUrl', server)}>Use {server}</button> <span className="quiet">The docs name this address.</span></p> : null}
        {production ? (
          <div className="alert">
            <p><strong>This looks like a production API.</strong> A scan can create records, trigger emails and slow the API down for real users.</p>
            <label className="check">
              <input type="checkbox" checked={settings.confirmed} onChange={(event) => set('confirmed', event.target.checked)} aria-invalid={problems.confirmed ? true : undefined} aria-describedby={problems.confirmed ? 'confirmed-help' : undefined} />
              I am allowed to test this address and accept what it may do
            </label>
            {problems.confirmed ? <p id="confirmed-help" className="wrong">{problems.confirmed}</p> : null}
          </div>
        ) : null}
        <label className="check">
          <input type="checkbox" checked={settings.readOnly} onChange={(event) => set('readOnly', event.target.checked)} />
          Only read: send no request that could change data
        </label>
        <fieldset>
          <legend>Kinds of request to send</legend>
          <div className="choices">
            {methods.map((method) => (
              <label key={method} className="chip">
                <input type="checkbox" checked={!settings.leftMethods.has(method)} onChange={(event) => setMethod(method, event.target.checked)} />
                <span className="id">{method}</span> <span className="quiet count">{usable.filter((e) => methodOf(e) === method).length}</span>
              </label>
            ))}
          </div>
          <p className="quiet">GET reads, POST usually creates, PUT and PATCH change, DELETE removes.</p>
        </fieldset>
      </section>

      <section>
        <h2>Test records</h2>
        <label className="check">
          <input type="checkbox" checked={settings.createTestData && !settings.readOnly} disabled={settings.readOnly} onChange={(event) => set('createTestData', event.target.checked)} aria-describedby="create-help" />
          Create test records when a test needs one
        </label>
        <p id="create-help" className="quiet">Matters if you left POST out above. Without it, changing and deleting can only be tested on IDs that you give under Advanced.</p>
        <label className="check">
          <input type="checkbox" checked={settings.cleanUp && !settings.readOnly} disabled={settings.readOnly} onChange={(event) => set('cleanUp', event.target.checked)} aria-describedby="clean-help" />
          Delete the records this scan makes when it ends
        </label>
        <p id="clean-help" className="quiet">{settings.readOnly ? 'A read-only scan makes no records.' : 'Works even if you left DELETE out above. The results name anything that could not be removed.'}</p>
      </section>

      <section>
        <h2>Login</h2>
        <fieldset>
          <legend className="quiet">{needLogin ? `${count(needLogin, 'endpoint')} need${needLogin === 1 ? 's' : ''} a login. Without one, only access is tested there.` : 'The docs do not say that a login is needed.'}</legend>
          <div className="choices">
            {LOGINS.map(([value, label]) => (
              <label key={value} className="chip">
                <input type="radio" name="auth" value={value} checked={settings.auth === value} onChange={() => set('auth', value)} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        {settings.auth === 'bearer' ? field('bearer', 'Token', 'Kept in memory only, and hidden in reports.', { type: 'password' }) : null}
        {settings.auth === 'apiKey' ? <>{field('apiKey', 'API key', 'Kept in memory only, and hidden in reports.', { type: 'password' })}{field('apiKeyHeader', 'Header name', 'Leave empty to use the one from the docs.', { placeholder: 'X-API-Key' })}</> : null}
        {settings.auth === 'basic' ? <>{field('user', 'User name')}{field('password', 'Password', 'Kept in memory only, and hidden in reports.', { type: 'password' })}</> : null}
      </section>

      <EndpointList api={api} settings={settings} onChange={onChange} problem={chosen ? undefined : problems.left} chosen={chosen} usable={usable.length} />

      <details>
        <summary>Advanced</summary>
        <div className="body">
          <div className="columns">
            {field('rate', 'Requests per second', 'Lower is gentler on the server.', { inputMode: 'decimal' })}
            {field('timeout', 'Seconds to wait for an answer', undefined, { inputMode: 'decimal' })}
            {field('maxCases', 'Most requests per endpoint', undefined, { inputMode: 'numeric' })}
          </div>
          {lines('params', 'Known values', 'Real IDs to use, one per line, such as id=42 or /users:id=42.')}
          {lines('otherIds', 'Records of another user', 'IDs that your login should not be able to open, one per line, such as /orders:id=7.')}
        </div>
      </details>

      </div>

      <aside className="summary deep" aria-labelledby="summary-title">
        <h2 id="summary-title">This scan</h2>
        <p className="big"><b className="count">{chosen.toLocaleString('en-US')}</b> of {count(usable.length, 'endpoint')}</p>
        <ul>
          <li>{sent.length ? `Sends ${sent.join(', ')}` : 'No kind of request is chosen'}</li>
          <li>{settings.auth === 'none' ? 'Sends no login' : `Logs in with ${settings.auth === 'bearer' ? 'a token' : settings.auth === 'apiKey' ? 'an API key' : 'a user name and password'}`}</li>
          <li>{settings.readOnly ? 'Changes nothing' : settings.cleanUp ? 'Creates records, then deletes them' : sent.includes('POST') || settings.createTestData ? 'Creates records and leaves them there' : 'Changes only records you name'}</li>
          {settings.rate.trim() ? <li>At most {settings.rate} requests a second</li> : null}
        </ul>
        <p className="actions">
          <button className="primary">Start scan</button>
          <button type="button" onClick={() => void showPlan()} disabled={planning}>{planning ? 'Planning…' : 'Preview requests'}</button>
        </p>
      </aside>

      <dialog ref={dialog} aria-labelledby="preview-title" onClose={() => setPreview(undefined)}>
        {preview ? <Preview plan={preview} rate={Number(settings.rate)} onClose={() => dialog.current?.close()} /> : null}
      </dialog>
    </form>
  );
}

function EndpointList({ api, settings, onChange, problem, chosen, usable }: { api: Inspected; settings: Settings; onChange: (settings: Settings) => void; problem: string | undefined; chosen: number; usable: number }) {
  const [filter, setFilter] = useState('');
  const wanted = useDeferredValue(filter.trim().toLowerCase());
  const shown = useMemo(() => api.endpoints.filter((e) => !wanted || `${e.id} ${e.summary ?? ''}`.toLowerCase().includes(wanted)), [api, wanted]);
  const latest = useRef(settings);
  latest.current = settings;

  const setMany = useCallback((ids: string[], on: boolean) => {
    const left = new Set(latest.current.left);
    for (const id of ids) if (on) left.delete(id); else left.add(id);
    onChange({ ...latest.current, left });
  }, [onChange]);
  const toggle = useCallback((id: string, on: boolean) => setMany([id], on), [setMany]);
  const ids = shown.filter((e) => !e.unsupported).map((e) => e.id);

  return (
    <section>
      <h2>Endpoints to test</h2>
      <p className={problem ? 'wrong' : 'quiet'} role="status">{problem ?? `${chosen} of ${usable} chosen`}</p>
      <div className="row">
        <input type="search" aria-label="Filter endpoints" placeholder="Filter, such as users or POST" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <button type="button" onClick={() => setMany(ids, true)}>Choose {wanted ? 'these' : 'all'}</button>
        <button type="button" onClick={() => setMany(ids, false)}>Clear {wanted ? 'these' : 'all'}</button>
      </div>
      {shown.length ? (
        <ul className="endpoints" tabIndex={0} aria-label="Endpoints">
          {shown.map((e) => <EndpointRow key={e.id} endpoint={e} on={!settings.left.has(e.id)} methodOff={settings.leftMethods.has(methodOf(e))} onToggle={toggle} />)}
        </ul>
      ) : <p>No endpoint matches “{filter}”.</p>}
    </section>
  );
}

const EndpointRow = memo(function EndpointRow({ endpoint: { id, summary, unsupported }, on, methodOff, onToggle }: { endpoint: Inspected['endpoints'][number]; on: boolean; methodOff: boolean; onToggle: (id: string, on: boolean) => void }) {
  return (
    <li>
      <label className="check">
        <input type="checkbox" checked={on && !unsupported && !methodOff} disabled={Boolean(unsupported) || methodOff} onChange={(event) => onToggle(id, event.target.checked)} />
        <span><span className="id">{id}</span> <span className="quiet">{unsupported ? `Cannot be tested. ${unsupported}` : methodOff ? `Left out, because ${methodOf({ id })} is switched off above.` : summary}</span></span>
      </label>
    </li>
  );
});

function Preview({ plan: { endpoints }, rate, onClose }: { plan: Planned; rate: number; onClose: () => void }) {
  const total = endpoints.reduce((sum, e) => sum + e.cases.length, 0);
  return (
    <>
      <h2 id="preview-title">{count(total, 'request')} planned</h2>
      <p>{`This takes ${roughly(total / rate)} at ${rate} a second.`}</p>
      <p className="quiet">Nothing has been sent. A scan may send a few more, to look up IDs, repeat a crash or delete its own records.</p>
      <div className="scroll" tabIndex={0} role="group" aria-label="Planned requests">
        {endpoints.map((e) => (e.skipped ? <p key={e.id}><span className="id">{e.id}</span> <span className="quiet">Skipped. {e.skipped}</span></p> : <PlannedEndpoint key={e.id} endpoint={e} />))}
      </div>
      <p className="actions"><button type="button" className="primary" onClick={onClose}>Close</button></p>
    </>
  );
}

function PlannedEndpoint({ endpoint }: { endpoint: Planned['endpoints'][number] }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><span className="id">{endpoint.id}</span> <span className="quiet">{count(endpoint.cases.length, 'request')}</span></summary>
      {open ? <ul className="body">{endpoint.cases.map((c, i) => <li key={i}>{c.name}<code>{`${c.request.method} ${c.request.url}`}{c.request.body === undefined ? '' : `\n${c.request.body.slice(0, 300)}`}</code></li>)}</ul> : null}
    </details>
  );
}
