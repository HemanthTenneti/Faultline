import type { Finding, FindingKind } from '../types.ts';
import { byWeight, count } from './common.ts';
import type { SlimResult } from './json.ts';

/** Fewer than this many are quicker to read one by one. */
const LEAST = 3;
const MOST = 5;

/** What was sent, by generator. */
const SENT: Record<string, string> = {
  baseline: 'Valid requests',
  'missing-required': 'Requests without a required field',
  'unknown-fields': 'Fields the docs do not mention',
  'null-values': 'Null values',
  'wrong-types': 'Values of the wrong type',
  'empty-values': 'Empty values',
  boundaries: 'Values on and around the limits',
  'bad-formats': 'Badly formatted values',
  'malformed-body': 'Broken request bodies',
  'missing-resource': 'Requests for records that do not exist',
  auth: 'Requests without a valid login',
  injection: 'Injection probes',
  'wrong-method': 'Methods the docs do not list',
};
const HAPPENED: Partial<Record<FindingKind, string>> = {
  'server-error': 'crash the server',
  'no-response': 'get no answer',
  'validation-gap': 'are accepted, although the docs forbid them',
  'over-strict': 'are refused, although the docs allow them',
  'baseline-failed': 'are refused',
  'undocumented-method': 'work',
  injection: 'may run as code or as a query',
  'wrong-status': 'get the wrong status',
};
/** The same whatever was sent. */
const ANSWERS: Partial<Record<FindingKind, string>> = {
  'auth-bypass': 'Endpoints answer without a valid login',
  'contract-mismatch': 'Answers do not have the form the docs describe',
  'undocumented-status': 'Answers have a status the docs do not mention',
  leak: 'Answers show how the server works inside',
  'possible-idor': 'Records of another user can be opened',
};

export interface Pattern extends Pick<Finding, 'severity' | 'status'> {
  text: string;
  cases: number;
  endpoints: number;
}

export const patternOf = ({ kind }: Pick<Finding, 'kind'>, generator: string): string => ANSWERS[kind] ?? `${SENT[generator] ?? `Cases of "${generator}"`} ${HAPPENED[kind] ?? 'cause trouble'}`;

/** Failures of the same kind often have one cause, so they are counted together. */
export function patterns(result: SlimResult): Pattern[] {
  const found = new Map<string, { text: string; finding: Finding; cases: number; endpoints: Set<string> }>();
  for (const { endpoint, cases } of result.endpoints) {
    for (const { generator, findings } of cases) {
      for (const text of new Set(findings.map((f) => patternOf(f, generator)))) {
        const finding = findings.filter((f) => patternOf(f, generator) === text).sort(byWeight)[0]!;
        const same = found.get(text) ?? { text, finding, cases: 0, endpoints: new Set<string>() };
        found.set(text, { text, finding: byWeight(same.finding, finding) > 0 ? finding : same.finding, cases: same.cases + 1, endpoints: same.endpoints.add(endpoint.id) });
      }
    }
  }
  return [...found.values()]
    .filter(({ cases }) => cases >= LEAST)
    .sort((a, b) => byWeight(a.finding, b.finding) || b.cases - a.cases)
    .slice(0, MOST)
    .map(({ text, finding: { severity, status }, cases, endpoints }) => ({ text, severity, status, cases, endpoints: endpoints.size }));
}

export const PATTERNS_TITLE = 'What goes wrong most';
export const PATTERNS_NOTE = 'Failures of the same kind often have one cause, so start here.';
export const patternCount = ({ cases, endpoints }: Pattern): string => `${count(cases, 'case')} on ${count(endpoints, 'endpoint')}`;
