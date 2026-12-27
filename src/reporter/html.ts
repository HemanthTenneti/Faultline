import type { CaseResult, Finding } from '../types.ts';
import { byWeight, count, duration, endpointLine, failing, labelOf, MEANINGS, NOTICE, requestText, responseText, skipped, testDataLines, tested, unclear, verdict, when } from './common.ts';
import type { SlimEndpointResult as EndpointResult, SlimResult as ScanResult } from './json.ts';
import { HEIGHT, tracePaths, tracePoints } from './trace.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const e = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
const toneOf = (finding: Finding): string => (finding.status === 'needs-review' ? 'review' : finding.severity);

const STYLE = `
:root{--paper:#eef2f1;--sheet:#fff;--ink:#16292d;--quiet:#4a6063;--line:#c9d4d3;--calm:#6d8588;--high:#a6261b;--medium:#8a5a00;--low:#2a5b82;--review:#6a4b9c;color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 "Avenir Next","Segoe UI Variable Text","Segoe UI",Roboto,sans-serif}
main{max-width:64rem;margin:0 auto;padding:3rem 1.5rem 5rem}
h1{font-size:clamp(1.75rem,4.5vw,2.75rem);line-height:1.15;font-weight:600;letter-spacing:-.02em;margin:.25rem 0 1rem;max-width:22ch;text-wrap:balance}
h2{font-size:1.25rem;font-weight:600;margin:3.5rem 0 .25rem;overflow-wrap:anywhere}
p{margin:0 0 .75rem;max-width:72ch;overflow-wrap:anywhere}
a{color:inherit;text-underline-offset:.2em}
a:focus-visible,summary:focus-visible{outline:3px solid var(--low);outline-offset:2px}
.quiet{color:var(--quiet)}
.alert{border-left:4px solid var(--high);background:var(--sheet);padding:.75rem 1rem}
.counts{display:flex;flex-wrap:wrap;gap:.5rem 2.25rem;margin:1.75rem 0;padding:0}
.counts div{display:flex;flex-direction:column-reverse}
.counts dt{color:var(--quiet);font-size:.9rem}
.counts dd{margin:0;font-size:1.6rem;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums}
.record{background:var(--sheet);margin:2rem 0;padding:.25rem 1.25rem;list-style:none}
.record li{display:grid;grid-template-columns:minmax(10rem,17rem) 1fr;gap:1.25rem;align-items:center;border-top:1px solid var(--line);min-height:3.25rem}
.record li:first-child{border-top:0}
.record a{overflow-wrap:anywhere;font-size:.95rem}
.trace{display:block;height:${HEIGHT}px;width:100%;overflow:visible}
.trace path{fill:none;stroke:var(--calm);stroke-width:1.5;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.trace .high{stroke:var(--high);stroke-width:2.25}.trace .medium{stroke:var(--medium);stroke-width:2}.trace .low{stroke:var(--low);stroke-width:2}.trace .review{stroke:var(--review);stroke-width:2;stroke-dasharray:3 2}
.high,.high .label{color:var(--high)}.medium,.medium .label{color:var(--medium)}.low,.low .label{color:var(--low)}.review,.review .label{color:var(--review)}
details{background:var(--sheet);border-left:4px solid var(--line);margin:.5rem 0;color:var(--ink)}
details.high{border-color:var(--high)}details.medium{border-color:var(--medium)}details.low{border-color:var(--low)}details.review{border-color:var(--review)}
details:is(.high,.medium,.low,.review){color:var(--ink)}
summary{cursor:pointer;padding:.7rem 1rem;overflow-wrap:anywhere}
summary .label{font-weight:600;margin-right:.35rem}
summary .why{display:block;color:var(--quiet)}
.body{padding:0 1rem 1rem}
.body h3{font-size:.95rem;font-weight:600;margin:1rem 0 .25rem}
pre{margin:0;padding:.75rem;background:var(--paper);font:13px/1.5 ui-monospace,"SF Mono",Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:26rem;overflow:auto}
ul.plain{padding-left:1.1rem;margin:.25rem 0 1rem;max-width:72ch;overflow-wrap:anywhere}
@media(max-width:40rem){main{padding-top:1.75rem}.record li{grid-template-columns:1fr;gap:0;padding:.6rem 0}.record{padding:.25rem 1rem}}
@media print{body{background:#fff}details{break-inside:avoid}}
`;

function trace(endpoint: EndpointResult): string {
  const { width, calm, spikes } = tracePaths(tracePoints(endpoint.cases));
  const found = endpoint.cases.filter((c) => c.findings.length).length;
  return `<svg class="trace" viewBox="0 0 ${width} ${HEIGHT}" preserveAspectRatio="none" style="max-width:${width}px" role="img" aria-label="${e(`${count(endpoint.cases.length, 'case')}, ${found} with findings`)}"><path d="${calm}"/>${spikes.map(({ tone, path }) => `<path class="${tone}" d="${path}"/>`).join('')}</svg>`;
}

function caseHtml(testCase: CaseResult): string {
  const [first, ...rest] = [...testCase.findings].sort(byWeight) as [Finding, ...Finding[]];
  const finding = (f: Finding) => `<p>${f === first ? '' : `<span class="${toneOf(f)}">${e(labelOf(f))}.</span> ${e(f.explanation)} `}Expected: ${e(f.expected)}.${f.evidence ? ` Seen: ${e(f.evidence)}` : ''}</p>`;
  return `<details class="${toneOf(first)}"><summary><span class="label">${e(labelOf(first))}</span> ${e(testCase.name)}<span class="why">${e(first.explanation)}</span></summary>
<div class="body">${finding(first)}${rest.map(finding).join('')}
<h3>Request</h3><pre tabindex="0">${e(requestText(testCase))}</pre>
<h3>Response</h3><pre tabindex="0">${e(responseText(testCase))}</pre>
<h3>To repeat it</h3><pre tabindex="0">${e(testCase.curl)}</pre></div></details>`;
}

const list = (title: string, items: string[]): string => (items.length ? `<h2>${title}</h2><ul class="plain">${items.map((item) => `<li>${item}</li>`).join('')}</ul>` : '');

/** One self-contained page. It has no scripts, and its policy forbids the browser to run or load any. */
export function toHtml(result: ScanResult): string {
  const { summary, api } = result;
  const endpoints = tested(result);
  const counts: [string, number, string][] = [['High', summary.high, 'high'], ['Medium', summary.medium, 'medium'], ['Low', summary.low, 'low'], ['Needs review', summary.needsReview, 'review'], ['Inconclusive', summary.inconclusive, ''], ['Cases run', summary.casesRun, '']];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${e(api.title)}: Faultline report</title><style>${STYLE}</style></head><body><main>
<p class="quiet">Faultline report for ${e(api.title)}</p>
<h1>${e(verdict(result))}</h1>
<p>Tested at ${e(result.baseUrl)} on ${e(when(result.startedAt))}, in ${duration(result.durationMs)}. Docs: ${e(api.source.location)}.</p>
${result.stoppedEarly ? `<p class="alert">${e(result.stoppedEarly)} These results are partial.</p>` : ''}
${result.credentialsRefused ? '<p class="alert">The supplied credentials were refused by every endpoint that needs them. Check that they are still valid.</p>' : ''}
<dl class="counts">${counts.map(([label, n, tone]) => `<div><dt>${label}</dt><dd class="${n ? tone : ''}">${n.toLocaleString('en-US')}</dd></div>`).join('')}</dl>
<p class="quiet">${NOTICE}</p>
${endpoints.length ? `<ul class="record">${endpoints.map((endpoint, i) => `<li><a href="#e${i}">${e(endpoint.endpoint.id)}</a>${trace(endpoint)}</li>`).join('')}</ul><p class="quiet">Each line is one endpoint and each step along it is one request. The line jumps where something went wrong, and higher means more severe. Dashed jumps need a person to check them.</p>` : ''}
${endpoints
  .map((endpoint, i) => {
    const notes = unclear(endpoint);
    return `<section id="e${i}"><h2>${e(endpoint.endpoint.id)}</h2>${endpoint.endpoint.summary ? `<p>${e(endpoint.endpoint.summary)}</p>` : ''}<p class="quiet">${e(endpointLine(endpoint))}</p>${endpoint.note ? `<p class="alert">${e(endpoint.note)}</p>` : ''}
${failing(endpoint).map(caseHtml).join('\n')}
${notes.length ? `<details><summary>Inconclusive cases</summary><div class="body"><ul class="plain">${notes.map(([note, n]) => `<li>${count(n, 'case')}: ${e(note)}</li>`).join('')}</ul></div></details>` : ''}</section>`;
  })
  .join('\n')}
${list('Skipped endpoints', skipped(result).map((s) => `${e(s.endpoint.id)}: ${e(s.note ?? '')}`))}
${list('Test data', testDataLines(result).map(e))}
${list('Not tested', result.notTested.map(e))}
${list('Notes about the docs', api.warnings.map(e))}
${list('How to read this report', MEANINGS.map(([label, meaning]) => `<strong>${label}.</strong> ${meaning}`))}
</main></body></html>
`;
}
