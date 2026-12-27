import { useMemo, useRef, useState } from 'react';
import { comparedWith, comparisonCounts, count, duration, endpointLine, failing, labelOf, MEANINGS, NOTICE, requestText, responseText, byWeight, skipped, testDataLines, tested, unclear, verdict } from '../../../src/reporter/common.ts';
import type { SlimEndpointResult, SlimResult } from '../../../src/reporter/json.ts';
import { PATTERNS_NOTE, PATTERNS_TITLE, patternCount, patternOf, patterns } from '../../../src/reporter/patterns.ts';
import { tracePoints } from '../../../src/reporter/trace.ts';
import type { CaseResult, Comparison, Finding } from '../../../src/types.ts';
import { downloadReport } from '../api.ts';
import { Layers } from '../Layers.tsx';
import { Problem } from '../Problem.tsx';
import { Tally, TONES, toneOf, type Tone } from '../Tally.tsx';

interface Item {
  key: string;
  id: string;
  testCase: CaseResult;
  /** Worst first. */
  findings: Finding[];
  isNew: boolean;
}
const DOWNLOADS = [['html', 'Web page', 'To read or share'], ['pdf', 'PDF', 'To print or attach'], ['md', 'Markdown', 'For an issue or a wiki'], ['json', 'JSON', 'For other programs']] as const;
type Format = (typeof DOWNLOADS)[number][0];
const PAGE = 100;
const MEANING = new Map(MEANINGS);

export function ResultsStep({ result, onAgain, onRetest }: { result: SlimResult; onAgain: () => void; onRetest: () => void }) {
  const [error, setError] = useState<unknown>();
  const [saving, setSaving] = useState(false);
  const [tone, setTone] = useState<Tone>();
  const [kind, setKind] = useState<string>();
  const [picked, setPicked] = useState<string>();
  const findingsHeading = useRef<HTMLHeadingElement>(null);
  const { summary } = result;
  const endpoints = useMemo(() => tested(result), [result]);
  const rows = useMemo(() => endpoints.map((e) => ({ id: e.endpoint.id, points: tracePoints(e.cases), label: endpointLine(e) })), [endpoints]);
  const items = useMemo(() => {
    const fresh = new Set(result.comparison?.fresh.map((f) => `${f.endpoint}\n${f.test}`));
    return endpoints.flatMap((e): Item[] => failing(e).map((testCase) => ({ key: `${e.endpoint.id} ${testCase.caseId}`, id: e.endpoint.id, testCase, findings: [...testCase.findings].sort(byWeight), isNew: fresh.has(`${e.endpoint.id}\n${testCase.name}`) })));
  }, [endpoints, result.comparison]);
  const wanted = useMemo(() => (tone || kind ? items.filter((item) => item.findings.some((f) => (tone ? toneOf(f) === tone : patternOf(f, item.testCase.generator) === kind))) : items), [items, tone, kind]);
  const repeated = useMemo(() => patterns(result), [result]);
  const left = skipped(result);
  const testData = testDataLines(result);
  const save = async (format: Format) => {
    setError(undefined);
    setSaving(format === 'pdf');
    try {
      await downloadReport(format);
    } catch (problem) {
      setError(problem);
    } finally {
      setSaving(false);
    }
  };
  const toFindings = () => {
    findingsHeading.current?.scrollIntoView();
    findingsHeading.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <div className="cut deep">
        <div className="wide">
          <div className="headline">
            <h1 tabIndex={-1}>{verdict(result)}</h1>
            <div className="actions">
              <SaveMenu busy={saving} onSave={(format) => void save(format)} />
              {items.length || result.comparison?.fixed.length ? <button type="button" onClick={onRetest}>Retest failures</button> : null}
              <button type="button" onClick={onAgain}>Scan again</button>
            </div>
          </div>
          <p className="lead">{count(summary.casesRun, 'case')} on {count(summary.endpointsTested, 'endpoint')} of {result.api.title}, in {duration(result.durationMs)}.</p>
          <p role="status" className={saving ? undefined : 'hidden'}>{saving ? 'Making the PDF. The first one can take a few minutes.' : ''}</p>
          {result.stoppedEarly ? <p className="alert">{result.stoppedEarly} These results are partial.</p> : null}
          {result.credentialsRefused ? <p className="alert">The login was refused by every endpoint that needs one. Check that it is still valid.</p> : null}
          <Problem error={error} />
          <Tally counts={{ high: summary.high, medium: summary.medium, low: summary.low, review: summary.needsReview }} picked={tone} onPick={(next) => {
            setTone(next);
            setKind(undefined);
            setPicked(undefined);
            if (next) toFindings();
          }} />
          {result.comparison ? <Changes comparison={result.comparison} /> : null}
          {rows.length ? (
            <section aria-labelledby="section-title">
              <h2 id="section-title">Cross-section of your API</h2>
              <p className="quiet">Each layer is an endpoint and each block is one request. A block drops where the API failed, and further is worse. Hollow blocks need a person to check them.</p>
              <Layers rows={rows} onPick={(id) => {
                setTone(undefined);
                setKind(undefined);
                setPicked(items.find((item) => item.id === id)?.key);
                toFindings();
              }} />
            </section>
          ) : null}
        </div>
      </div>

      <div className="wide">
        {repeated.length ? (
          <section>
            <h2>{PATTERNS_TITLE}</h2>
            <p className="quiet">{PATTERNS_NOTE}</p>
            <ul className="kinds">
              {repeated.map((each) => (
                <li key={each.text}>
                  <button type="button" className={`finding ${toneOf(each)}`} aria-pressed={kind === each.text} onClick={() => {
                    setKind(each.text);
                    setTone(undefined);
                    setPicked(undefined);
                    toFindings();
                  }}><span className="hidden">{labelOf(each)}: </span>{each.text} <span className="quiet">{patternCount(each)}</span></button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {items.length ? (
          <section className="findings-section">
            <h2 ref={findingsHeading} tabIndex={-1}>{tone ? `${TONES.find(([t]) => t === tone)![1]} findings` : (kind ?? 'Findings')}</h2>
            <p className="quiet">{tone || kind ? (
              <>{tone ? MEANING.get(TONES.find(([t]) => t === tone)![1]) : null} <button type="button" className="link" onClick={() => {
                setTone(undefined);
                setKind(undefined);
              }}>Show all findings</button></>
            ) : NOTICE}</p>
            <Findings key={tone ?? kind ?? 'all'} items={wanted} picked={picked} onPick={setPicked} />
          </section>
        ) : <p className="quiet notice">{NOTICE}</p>}

        <section>
          <h2>What was tested</h2>
          <ul className="facts">{endpoints.map((e) => <EndpointFacts key={e.endpoint.id} result={e} />)}</ul>
        </section>
        {left.length ? <section><h2>Skipped endpoints</h2><ul className="facts">{left.map((e) => <li key={e.endpoint.id}><span className="id">{e.endpoint.id}</span><p className="quiet">{e.note}</p></li>)}</ul></section> : null}
        {testData.length ? <section><h2>Test data</h2><ul>{testData.map((text) => <li key={text}>{text}</li>)}</ul></section> : null}
        {result.notTested.length ? <section><h2>Not tested</h2><ul>{result.notTested.map((text) => <li key={text}>{text}</li>)}</ul></section> : null}
      </div>
    </>
  );
}

/** What changed since the earlier scan. The new failures are marked in the list of findings. */
function Changes({ comparison }: { comparison: Comparison }) {
  const { fixed } = comparison;
  return (
    <div className="changes">
      <p><strong>{comparedWith(comparison)}:</strong> {comparisonCounts(comparison)}.</p>
      {fixed.length ? (
        <details className="plain" open={fixed.length <= 5}>
          <summary>What was fixed</summary>
          <ul>{fixed.map((f) => <li key={f.endpoint + f.test + f.explanation}><span className="id">{f.endpoint}</span> {f.test}</li>)}</ul>
        </details>
      ) : null}
    </div>
  );
}

function SaveMenu({ busy, onSave }: { busy: boolean; onSave: (format: Format) => void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = (focus: boolean) => {
    if (!menu.current?.open) return;
    menu.current.open = false;
    if (focus) menu.current.querySelector('summary')?.focus();
  };
  return (
    <details className="menu" ref={menu} onKeyDown={(event) => event.key === 'Escape' && close(true)} onBlur={(event) => event.currentTarget.contains(event.relatedTarget) || close(false)}>
      <summary className="primary">Save report</summary>
      <ul>
        {DOWNLOADS.map(([format, name, use]) => (
          <li key={format}><button type="button" disabled={busy} onClick={() => {
            close(true);
            onSave(format);
          }}><strong>{name}</strong> <span className="quiet">{use}</span></button></li>
        ))}
      </ul>
    </details>
  );
}

/** A list with the chosen finding beside it. On a phone, one or the other. */
function Findings({ items, picked, onPick }: { items: Item[]; picked: string | undefined; onPick: (key: string | undefined) => void }) {
  const [shown, setShown] = useState(PAGE);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLElement>(null);
  const item = items.find((i) => i.key === picked) ?? items[0];
  const groups = useMemo(() => {
    const found = new Map<string, Item[]>();
    for (const each of items.slice(0, shown)) found.set(each.id, [...(found.get(each.id) ?? []), each]);
    return [...found];
  }, [items, shown]);
  if (!item) return null;
  return (
    <div className={picked ? 'split picked' : 'split'}>
      <div className="list" ref={list}>
        {groups.map(([id, found]) => (
          <section key={id}>
            <h3 className="id">{id}</h3>
            <ul>
              {found.map((each) => (
                <li key={each.key}>
                  <button type="button" className={`finding ${toneOf(each.findings[0]!)}`} aria-current={each === item || undefined} onClick={() => {
                    onPick(each.key);
                    // Beside each other the list keeps the focus, so that the next finding is one key away.
                    requestAnimationFrame(() => list.current?.offsetParent === null && (detail.current?.focus(), detail.current?.scrollIntoView()));
                  }}>
                    <span className="hidden">{labelOf(each.findings[0]!)}: </span>{each.testCase.name}{each.isNew ? <strong className="new"> New</strong> : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {items.length > shown ? <p><button type="button" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, items.length - shown)} more</button></p> : null}
      </div>
      <article className="detail" ref={detail} tabIndex={-1} aria-label="Chosen finding">
        <p className="back"><button type="button" onClick={() => {
          onPick(undefined);
          requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[aria-current]')?.focus());
        }}>Back to the list</button></p>
        <Detail key={item.key} item={item} />
      </article>
    </div>
  );
}

function Detail({ item: { id, testCase, findings } }: { item: Item }) {
  const [first, ...others] = findings as [Finding, ...Finding[]];
  return (
    <>
      <p className={`tag ${toneOf(first)}`}>{labelOf(first)}</p>
      <h3 className="id title">{id}</h3>
      <p className="lead">{first.explanation}</p>
      <p>Expected: {first.expected}.{first.evidence ? ` Seen: ${first.evidence}` : ''}</p>
      {others.map((f) => <p key={f.kind + f.explanation}><strong className={toneOf(f)}>{labelOf(f)}.</strong> {f.explanation} Expected: {f.expected}.</p>)}
      <h4>Request</h4>
      <pre tabIndex={0}>{requestText(testCase)}</pre>
      <h4>Response</h4>
      <pre tabIndex={0}>{responseText(testCase)}</pre>
      <h4>Repeat it in a terminal</h4>
      <pre tabIndex={0}>{testCase.curl}</pre>
      <Copy text={testCase.curl} />
    </>
  );
}

function EndpointFacts({ result }: { result: SlimEndpointResult }) {
  const notes = unclear(result);
  return (
    <li>
      <span className="id">{result.endpoint.id}</span>
      <p className="quiet">{endpointLine(result)}{result.note ? ` ${result.note}` : ''}</p>
      {notes.length ? (
        <details className="plain">
          <summary>Why some were inconclusive</summary>
          <ul>{notes.map(([note, n]) => <li key={note}>{count(n, 'case')}: {note}</li>)}</ul>
        </details>
      ) : null}
    </li>
  );
}

function Copy({ text }: { text: string }) {
  const [state, setState] = useState<'Copy command' | 'Copied' | 'Select the text to copy it'>('Copy command');
  const copy = () => navigator.clipboard.writeText(text).then(() => setState('Copied'), () => setState('Select the text to copy it'));
  return <p><button type="button" onClick={() => void copy()} aria-live="polite">{state}</button></p>;
}
