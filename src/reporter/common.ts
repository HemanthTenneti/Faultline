import type { CaseResult, ComparedFinding, Comparison, Finding, TestData } from '../types.ts';
import type { SlimEndpointResult as EndpointResult, SlimResult as ScanResult } from './json.ts';
import { LEVEL } from './trace.ts';

export const NOTICE = 'This report holds real responses from the API. Passwords, tokens and cookies are hidden where they could be recognised, but check it before you share it.';

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export { count };

export const labelOf = (finding: Pick<Finding, 'severity' | 'status'>): string => (finding.status === 'needs-review' ? `Needs review (${finding.severity})` : finding.severity.charAt(0).toUpperCase() + finding.severity.slice(1));

/** Confirmed and severe first. */
const weight = (finding: Finding): number => LEVEL[finding.severity] + (finding.status === 'confirmed' ? 4 : 0);
export const byWeight = (a: Finding, b: Finding): number => weight(b) - weight(a);
const worst = (findings: Finding[]): number => Math.max(0, ...findings.map(weight));

/** The cases with findings, worst first. */
export const failing = (endpoint: EndpointResult): CaseResult[] => endpoint.cases.filter((c) => c.findings.length).sort((a, b) => worst(b.findings) - worst(a.findings));

/** Tested endpoints, worst first. */
export const tested = (result: ScanResult): EndpointResult[] =>
  result.endpoints.filter((e) => e.baseline !== 'skipped').map((e) => ({ e, weight: worst(e.cases.flatMap((c) => c.findings)) })).sort((a, b) => b.weight - a.weight).map(({ e }) => e);

export const skipped = (result: ScanResult): EndpointResult[] => result.endpoints.filter((e) => e.baseline === 'skipped');

/** The result in one sentence. */
export function verdict({ summary, endpoints, comparison }: ScanResult): string {
  const severity = (['high', 'medium', 'low'] as const).find((s) => summary[s]);
  if (severity) {
    const affected = endpoints.filter((e) => e.cases.some((c) => c.findings.some((f) => f.status === 'confirmed' && f.severity === severity))).length;
    return `${count(summary[severity], `${severity}-severity failure`)} in ${affected} of ${count(summary.endpointsTested, 'endpoint')}`;
  }
  if (!endpoints.some((e) => e.baseline === 'passed')) return 'No endpoint accepted a valid request, so nothing could be tested properly';
  if (comparison?.fixed.length && !comparison.fresh.length && !comparison.remaining && !comparison.unchecked) return comparison.fixed.length === 1 ? 'The earlier failure is fixed' : `All ${comparison.fixed.length.toLocaleString('en-US')} earlier failures are fixed`;
  return summary.needsReview ? `No failures found, but ${count(summary.needsReview, 'result needs', 'results need')} a person to look` : 'No failures found';
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const when = (iso: string): string => new Date(iso).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

/** Why cases were inconclusive, most common first. */
export function unclear(endpoint: EndpointResult): [note: string, count: number][] {
  const notes = new Map<string, number>();
  for (const c of endpoint.cases) if (c.outcome === 'inconclusive') notes.set(c.note ?? 'No clear answer.', (notes.get(c.note ?? 'No clear answer.') ?? 0) + 1);
  return [...notes].sort((a, b) => b[1] - a[1]);
}

export function endpointLine(endpoint: EndpointResult): string {
  const passed = endpoint.cases.filter((c) => c.outcome === 'pass').length;
  const parts = [`${count(endpoint.cases.length, 'case')}`, `${passed} passed`, `${endpoint.cases.filter((c) => c.outcome === 'fail').length} with findings`];
  const inconclusive = endpoint.cases.filter((c) => c.outcome === 'inconclusive').length;
  if (inconclusive) parts.push(`${inconclusive} inconclusive`);
  if (endpoint.omittedCases) parts.push(`${endpoint.omittedCases} left out by the case limit or for their size`);
  return `${parts.join(', ')}.`;
}

const SHOWN = 20;
/** What the scan created to test with, and what became of it. */
export function testDataLines({ testData }: { testData?: TestData }): string[] {
  if (!testData) return [];
  const lines: string[] = [];
  const made = testData.setup.filter((s) => !s.problem).map((s) => s.id);
  if (made.length) lines.push(`Created test data with ${made.join(', ')}. Only the valid request was sent there.`);
  for (const { id, problem } of testData.setup) if (problem) lines.push(`Could not create test data with ${id}. ${problem}`);
  if (testData.cleanUp) {
    const { removed, left } = testData.cleanUp;
    lines.push(removed || left.length ? `Removed ${count(removed, 'record')} that this scan made.` : 'No record of this scan was left to remove.');
    const reasons = new Map<string, string[]>();
    for (const { what, why } of left) reasons.set(why, [...(reasons.get(why) ?? []), what]);
    for (const [why, what] of reasons) lines.push(`Not removed: ${what.slice(0, SHOWN).join(', ')}${what.length > SHOWN ? ` and ${what.length - SHOWN} more` : ''}. Reason: ${why.replace(/\.$/, '')}.`);
  }
  return lines;
}

export const comparedWith = ({ with: date }: Comparison): string => `Since the scan of ${when(date)}`;
export const comparisonCounts = ({ fresh, fixed, remaining, unchecked }: Comparison): string => `${fresh.length} new, ${fixed.length} fixed, ${remaining} still there${unchecked ? `, ${unchecked} not checked again` : ''}`;
/** What changed since the earlier scan. */
export function comparisonLines({ comparison }: { comparison?: Comparison }): string[] {
  if (!comparison) return [];
  const lines = (label: string, list: ComparedFinding[]) => [...list.slice(0, SHOWN).map((f) => `${label}: ${f.endpoint}, ${f.test} (${labelOf(f).toLowerCase()})`), ...(list.length > SHOWN ? [`and ${list.length - SHOWN} more that are ${label.toLowerCase()}`] : [])];
  return [`${comparisonCounts(comparison)}.`, ...lines('New', comparison.fresh), ...lines('Fixed', comparison.fixed)];
}

export const requestText = ({ request }: CaseResult): string => [`${request.method} ${request.url}`, ...Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`), ...(request.body === undefined ? [] : ['', request.body])].join('\n');

export function responseText({ response, error }: CaseResult): string {
  if (!response) return `No response: ${error ?? 'unknown reason'}`;
  return [`${response.status} after ${response.durationMs} ms`, ...Object.entries(response.headers).map(([name, value]) => `${name}: ${value}`), '', response.body || '(empty body)', ...(response.truncated ? ['… (shortened)'] : [])].join('\n');
}

export const MEANINGS: [label: string, meaning: string][] = [
  ['High', 'The API crashed, or let someone in without a login.'],
  ['Medium', 'The API accepted input its docs forbid, answered in a form the docs do not describe, or showed internal details.'],
  ['Low', 'A small difference between the API and its docs.'],
  ['Needs review', 'Faultline saw something suspicious but cannot be sure. A person should check it.'],
  ['Inconclusive', 'The answer says nothing either way, for example because the API refused the request for another reason.'],
];
