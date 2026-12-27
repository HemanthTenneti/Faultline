import type { CaseResult, Finding } from '../types.ts';
import { MARK, tokens } from './brand.ts';
import { byWeight, comparedWith, comparisonLines, count, duration, endpointLine, failing, labelOf, MEANINGS, NOTICE, requestText, responseText, skipped, testDataLines, tested, unclear, verdict, when } from './common.ts';
import { PATTERNS_NOTE, PATTERNS_TITLE, patternCount, patterns } from './patterns.ts';
import type { SlimEndpointResult as EndpointResult, SlimResult as ScanResult } from './json.ts';
import { blocks, HEIGHT, tracePoints, widthOf } from './trace.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const e = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
const toneOf = (finding: Pick<Finding, 'status' | 'severity'>): string => (finding.status === 'needs-review' ? 'review' : finding.severity);

const STYLE = `${tokens()}
*,::before,::after{box-sizing:border-box}
html{background:var(--ground)}
body{margin:0;color:var(--ink);font:16px/1.55 "Archivo Variable",Archivo,system-ui,"Segoe UI",Roboto,sans-serif}
.deep{background:var(--deep);color:var(--ink)}
.wide{max-width:80rem;margin-inline:auto;padding-inline:clamp(1.25rem,5vw,4rem)}
.cut{padding-block:1.6rem 7rem;clip-path:polygon(0 0,100% 0,100% calc(100% - 4.5rem),46% calc(100% - 4.5rem),calc(46% - 1.7rem) 100%,0 100%)}
.name{display:flex;align-items:center;gap:.65rem;font-size:1.25rem;font-weight:750;font-stretch:118%;letter-spacing:-.02em;margin:0 0 2.75rem}
.name svg{width:2.1rem;height:2.1rem}
h1{font-size:clamp(2.1rem,5vw,3.75rem);line-height:1.04;font-weight:750;font-stretch:118%;letter-spacing:-.025em;margin:0 0 1.1rem;max-width:18ch;text-wrap:balance}
h2{font-size:1.45rem;line-height:1.2;font-weight:700;font-stretch:112%;letter-spacing:-.012em;margin:3.25rem 0 .5rem;overflow-wrap:anywhere}
p{margin:0 0 .75rem;max-width:66ch;overflow-wrap:anywhere}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.25em}
a:focus-visible,summary:focus-visible,pre:focus-visible{outline:3px solid var(--low);outline-offset:2px}
.quiet{color:var(--quiet)}
.id,pre{font-family:"JetBrains Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-variant-ligatures:none}
.id{font-size:.875em;font-weight:600;overflow-wrap:anywhere}h2.id{font-size:1.2rem;letter-spacing:0;font-stretch:100%}
.alert{border-radius:8px;background:var(--surface);box-shadow:inset 5px 0 var(--high);padding:.9rem 1.1rem .9rem 1.4rem}
.counts{display:flex;flex-wrap:wrap;gap:1rem 2.5rem;margin:2rem 0 1.5rem;padding:0}
.counts div{display:flex;flex-direction:column-reverse}
.counts dd{margin:0;font-size:clamp(2.4rem,5vw,3.6rem);font-weight:750;font-stretch:115%;letter-spacing:-.03em;line-height:1;color:var(--quiet);font-variant-numeric:tabular-nums}
.layers{list-style:none;margin:1.25rem 0 1rem;padding:0}
.layers li{display:grid;grid-template-columns:minmax(8rem,17rem) 1fr;gap:1.25rem;align-items:center;min-height:2rem}
.layers .id{font-weight:400;line-height:1.3}
.layer{display:block;height:${HEIGHT}px;overflow:visible}
.counts .high,p .high,.high .label{color:var(--high)}.counts .medium,p .medium,.medium .label{color:var(--medium)}.counts .low,p .low,.low .label{color:var(--low)}.counts .review,p .review,.review .label{color:var(--review)}
details{border-bottom:1.5px solid var(--line)}
section>details:first-of-type{border-top:1.5px solid var(--line)}
summary{cursor:pointer;padding:.8rem .25rem .8rem 1.9rem;list-style:none;position:relative;overflow-wrap:anywhere}
summary::-webkit-details-marker{display:none}
summary::before{content:"";position:absolute;left:.4rem;top:1.15rem;width:.55rem;height:.55rem;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(-45deg)}
[open]>summary::before{transform:rotate(45deg)}
summary:hover{background:var(--surface)}
.label{font-weight:700;margin-right:.35rem}
.why{display:block;color:var(--quiet)}
.body{padding:.75rem .25rem 1.25rem 1.9rem}
.body h3{font-size:.95rem;font-weight:700;margin:1.2rem 0 .35rem}
pre{margin:0;padding:.9rem 1rem;border-radius:8px;background:var(--surface);font-size:13px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:26rem;overflow:auto}
ul.plain{padding-left:1.1rem;margin:.25rem 0 1rem;max-width:66ch;overflow-wrap:anywhere}
.kinds{list-style:none;padding:0;margin:.75rem 0 1rem;max-width:66ch}.kinds li{padding:.6rem 0;border-bottom:1.5px solid var(--line)}.kinds .quiet{display:block}
.end{padding-block:1.75rem 5rem}
@media(max-width:40rem){.layers li{grid-template-columns:1fr;gap:.3rem;margin-bottom:.7rem}.body{padding-left:.25rem}}
@media print{*{print-color-adjust:exact;-webkit-print-color-adjust:exact}details{break-inside:avoid}pre{max-height:none}}
`;

const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true">${MARK.map(({ d, fill }) => `<path d="${d}" fill="var(--${fill})"/>`).join('')}</svg>`;

function layer(endpoint: EndpointResult, i: number, longest: number): string {
  const { width, solid, gaps, drops } = blocks(tracePoints(endpoint.cases));
  const found = endpoint.cases.filter((c) => c.findings.length).length;
  return `<svg class="layer" viewBox="0 0 ${width} ${HEIGHT}" preserveAspectRatio="none" style="width:${widthOf(endpoint.cases.length, longest)}" role="img" aria-label="${e(`${count(endpoint.cases.length, 'case')}, ${found} with findings`)}"><path d="${solid}" fill="var(--bed${(i % 3) + 1})"/><path d="${gaps}" fill="var(--line)"/>${drops.map(({ tone, d }) => `<path fill="var(--${tone})" d="${d}"/>`).join('')}</svg>`;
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
  const repeated = patterns(result);
  const longest = Math.max(1, ...endpoints.map((each) => each.cases.length));
  const counts: [string, number, string][] = [['High', summary.high, 'high'], ['Medium', summary.medium, 'medium'], ['Low', summary.low, 'low'], ['Needs review', summary.needsReview, 'review'], ['Inconclusive', summary.inconclusive, ''], ['Cases run', summary.casesRun, '']];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${e(api.title)}: Faultline report</title><style>${STYLE}</style></head><body><main>
<div class="cut deep"><div class="wide">
<p class="name">${LOGO}Faultline</p>
<h1>${e(verdict(result))}</h1>
<p>${e(api.title)}, tested at ${e(result.baseUrl)} on ${e(when(result.startedAt))}, in ${duration(result.durationMs)}. Docs: ${e(api.source.location)}.</p>
${result.stoppedEarly ? `<p class="alert">${e(result.stoppedEarly)} These results are partial.</p>` : ''}
${result.credentialsRefused ? '<p class="alert">The supplied credentials were refused by every endpoint that needs them. Check that they are still valid.</p>' : ''}
<dl class="counts">${counts.map(([label, n, tone]) => `<div><dt>${label}</dt><dd class="${n ? tone : ''}">${n.toLocaleString('en-US')}</dd></div>`).join('')}</dl>
${endpoints.length ? `<h2>Cross-section of your API</h2><p class="quiet">Each layer is an endpoint and each block is one request. A block drops where the API failed, and further is worse. Hollow blocks need a person to check them.</p><ul class="layers">${endpoints.map((endpoint, i) => `<li><a class="id" href="#e${i}">${e(endpoint.endpoint.id)}</a>${layer(endpoint, i, longest)}</li>`).join('')}</ul>` : ''}
</div></div>
<div class="wide end">
<p class="quiet">${NOTICE}</p>
${result.comparison ? list(e(comparedWith(result.comparison)), comparisonLines(result).map(e)) : ''}
${repeated.length ? `<h2>${PATTERNS_TITLE}</h2><p class="quiet">${PATTERNS_NOTE}</p><ul class="kinds">${repeated.map((p) => `<li class="${toneOf(p)}"><span class="label">${e(labelOf(p))}</span> ${e(p.text)} <span class="quiet">${patternCount(p)}</span></li>`).join('')}</ul>` : ''}
${endpoints
  .map((endpoint, i) => {
    const notes = unclear(endpoint);
    return `<section id="e${i}"><h2 class="id">${e(endpoint.endpoint.id)}</h2>${endpoint.endpoint.summary ? `<p>${e(endpoint.endpoint.summary)}</p>` : ''}<p class="quiet">${e(endpointLine(endpoint))}</p>${endpoint.note ? `<p class="alert">${e(endpoint.note)}</p>` : ''}
${failing(endpoint).map(caseHtml).join('\n')}
${notes.length ? `<details><summary>Inconclusive cases</summary><div class="body"><ul class="plain">${notes.map(([note, n]) => `<li>${count(n, 'case')}: ${e(note)}</li>`).join('')}</ul></div></details>` : ''}</section>`;
  })
  .join('\n')}
${list('Skipped endpoints', skipped(result).map((s) => `${e(s.endpoint.id)}: ${e(s.note ?? '')}`))}
${list('Test data', testDataLines(result).map(e))}
${list('Not tested', result.notTested.map(e))}
${list('Notes about the docs', api.warnings.map(e))}
${list('How to read this report', MEANINGS.map(([label, meaning]) => `<strong>${label}.</strong> ${meaning}`))}
</div></main></body></html>
`;
}
