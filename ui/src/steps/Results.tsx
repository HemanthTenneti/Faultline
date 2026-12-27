import { useMemo, useState } from 'react';
import { byWeight, count, duration, endpointLine, labelOf, MEANINGS, NOTICE, requestText, responseText, skipped, testDataLines, tested, unclear, verdict } from '../../../src/reporter/common.ts';
import type { SlimEndpointResult, SlimResult } from '../../../src/reporter/json.ts';
import { tracePoints } from '../../../src/reporter/trace.ts';
import type { CaseResult, Finding } from '../../../src/types.ts';
import { downloadReport } from '../api.ts';
import { Problem } from '../Problem.tsx';
import { Trace } from '../Trace.tsx';

type Tone = 'high' | 'medium' | 'low' | 'review';
interface Item {
  id: string;
  testCase: CaseResult;
  findings: Finding[];
}
const GROUPS: [tone: Tone, title: string][] = [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['review', 'Needs review']];
const DOWNLOADS = [['html', 'Web page'], ['md', 'Markdown'], ['json', 'JSON']] as const;
const PAGE = 30;
const toneOf = (finding: Finding): Tone => (finding.status === 'needs-review' ? 'review' : finding.severity);
const MEANING = new Map(MEANINGS);

export function ResultsStep({ result, onAgain }: { result: SlimResult; onAgain: () => void }) {
  const [error, setError] = useState<unknown>();
  const { summary } = result;
  const endpoints = useMemo(() => tested(result), [result]);
  const groups = useMemo(() => {
    const found: Record<Tone, Item[]> = { high: [], medium: [], low: [], review: [] };
    for (const { endpoint, cases } of endpoints) {
      for (const testCase of cases) {
        const findings = [...testCase.findings].sort(byWeight);
        // Each case is listed once, under its worst finding.
        if (findings[0]) found[toneOf(findings[0])].push({ id: endpoint.id, testCase, findings });
      }
    }
    return found;
  }, [endpoints]);
  // Lesser findings of a case are shown with its worst one. Say so, or the counts seem to disagree with the report.
  const inside = useMemo(() => {
    const more: Record<Tone, number> = { high: 0, medium: 0, low: 0, review: 0 };
    for (const { findings } of Object.values(groups).flat()) for (const finding of findings.slice(1)) more[toneOf(finding)]++;
    return more;
  }, [groups]);
  const left = skipped(result);
  const testData = testDataLines(result);

  return (
    <>
      <h1 tabIndex={-1}>{verdict(result)}</h1>
      <p className="lead">{count(summary.casesRun, 'case')} on {count(summary.endpointsTested, 'endpoint')} of {result.api.title}, in {duration(result.durationMs)}.</p>
      {result.stoppedEarly ? <p className="alert">{result.stoppedEarly} These results are partial.</p> : null}
      {result.credentialsRefused ? <p className="alert">The login was refused by every endpoint that needs one. Check that it is still valid.</p> : null}
      <Problem error={error} />
      <div className="actions">
        <span id="save">Save the report as</span>
        {DOWNLOADS.map(([format, name]) => <button key={format} type="button" aria-describedby="save" onClick={() => void downloadReport(format).catch(setError)}>{name}</button>)}
        <button type="button" onClick={onAgain}>Change settings and scan again</button>
      </div>
      <p className="quiet">{NOTICE}</p>

      {GROUPS.map(([tone, title]) => (groups[tone].length ? <Group key={tone} tone={tone} title={title} items={groups[tone]} inside={inside[tone]} /> : null))}

      <section>
        <h2>Every endpoint</h2>
        <p className="quiet">Each step along a line is one request. The line jumps where something went wrong, and dashed jumps need a person to check them.</p>
        <ul className="record">{endpoints.map((e) => <EndpointRow key={e.endpoint.id} result={e} />)}</ul>
      </section>
      {left.length ? <section><h2>Skipped endpoints</h2><ul>{left.map((e) => <li key={e.endpoint.id}><span className="id">{e.endpoint.id}</span> <span className="quiet">{e.note}</span></li>)}</ul></section> : null}
      {testData.length ? <section><h2>Test data</h2><ul>{testData.map((text) => <li key={text}>{text}</li>)}</ul></section> : null}
      {result.notTested.length ? <section><h2>Not tested</h2><ul>{result.notTested.map((text) => <li key={text}>{text}</li>)}</ul></section> : null}
    </>
  );
}

function EndpointRow({ result }: { result: SlimEndpointResult }) {
  const points = useMemo(() => tracePoints(result.cases), [result]);
  const notes = unclear(result);
  return (
    <li>
      <div>
        <span className="id">{result.endpoint.id}</span>
        <p className="quiet">{endpointLine(result)}{result.note ? ` ${result.note}` : ''}</p>
        {notes.length ? (
          <details className="plain">
            <summary>Why some were inconclusive</summary>
            <ul>{notes.map(([note, n]) => <li key={note}>{count(n, 'case')}: {note}</li>)}</ul>
          </details>
        ) : null}
      </div>
      <Trace points={points} label={endpointLine(result)} />
    </li>
  );
}

function Group({ tone, title, items, inside }: { tone: Tone; title: string; items: Item[]; inside: number }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <section>
      <h2 className={tone}>{title} <span className="count">{items.length.toLocaleString('en-US')}</span></h2>
      <p className="quiet">{MEANING.get(title)}{inside ? ` ${inside} more ${inside === 1 ? 'is' : 'are'} listed with other findings of the same case.` : ''}</p>
      {items.slice(0, shown).map((item) => <Case key={item.testCase.caseId} tone={tone} item={item} />)}
      {items.length > shown ? <p><button type="button" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, items.length - shown)} more</button></p> : null}
    </section>
  );
}

function Case({ tone, item: { id, testCase, findings } }: { tone: Tone; item: Item }) {
  const [open, setOpen] = useState(false);
  const [first, ...others] = findings as [Finding, ...Finding[]];
  return (
    <details className={tone} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><span className="id">{id}</span> {testCase.name}<span className="why">{first.explanation}</span></summary>
      {open ? (
        <div className="body">
          <p>Expected: {first.expected}.{first.evidence ? ` Seen: ${first.evidence}` : ''}</p>
          {others.map((f) => <p key={f.kind + f.explanation}><strong>{labelOf(f)}.</strong> {f.explanation} Expected: {f.expected}.</p>)}
          <h3>Request</h3>
          <pre tabIndex={0}>{requestText(testCase)}</pre>
          <h3>Response</h3>
          <pre tabIndex={0}>{responseText(testCase)}</pre>
          <h3>To repeat it in a terminal</h3>
          <pre tabIndex={0}>{testCase.curl}</pre>
          <Copy text={testCase.curl} />
        </div>
      ) : null}
    </details>
  );
}

function Copy({ text }: { text: string }) {
  const [state, setState] = useState<'Copy command' | 'Copied' | 'Select the text to copy it'>('Copy command');
  const copy = () => navigator.clipboard.writeText(text).then(() => setState('Copied'), () => setState('Select the text to copy it'));
  return <p><button type="button" onClick={() => void copy()} aria-live="polite">{state}</button></p>;
}
