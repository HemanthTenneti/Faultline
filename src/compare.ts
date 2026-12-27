import { UsageError } from './prepare.ts';
import type { ComparedFinding, Comparison, EarlierScan, Finding } from './types.ts';

/** The scan reports these once per endpoint, on whichever case shows them first. */
const SHARED = new Set<Finding['kind']>(['undocumented-status', 'contract-mismatch', 'leak']);

type EarlierCase = EarlierScan['endpoints'][number]['cases'][number];
/** The same for the same test in every scan. */
export const caseKey = (endpoint: string, { generator, name }: Pick<EarlierCase, 'generator' | 'name'>): string => `${endpoint}\n${generator}\n${name}`;

function findingsOf(scan: EarlierScan): Map<string, { found: ComparedFinding; test: string }> {
  const all = new Map<string, { found: ComparedFinding; test: string }>();
  for (const { endpoint, cases } of scan.endpoints) {
    for (const testCase of cases) {
      const test = caseKey(endpoint.id, testCase);
      for (const { kind, severity, status, explanation } of testCase.findings) {
        const key = SHARED.has(kind) ? `${endpoint.id}\n${kind}\n${explanation}` : `${test}\n${kind}`;
        if (!all.has(key)) all.set(key, { test, found: { endpoint: endpoint.id, test: testCase.name, severity, status, explanation } });
      }
    }
  }
  return all;
}

export function compare(before: EarlierScan, after: EarlierScan): Comparison {
  const [old, now] = [findingsOf(before), findingsOf(after)];
  const clear = new Set(after.endpoints.flatMap(({ endpoint, cases }) => cases.filter((c) => c.outcome !== 'inconclusive').map((c) => caseKey(endpoint.id, c))));
  const gone = [...old].filter(([key]) => !now.has(key)).map(([, value]) => value);
  const fixed = gone.filter(({ test }) => clear.has(test));
  return {
    with: before.startedAt,
    fresh: [...now].filter(([key]) => !old.has(key)).map(([, { found }]) => found),
    fixed: fixed.map(({ found }) => found),
    remaining: old.size - gone.length,
    unchecked: gone.length - fixed.length,
  };
}

/** Whether a scan can be compared with an earlier one that nobody chose. */
export const isComparable = (earlier: EarlierScan, now: EarlierScan): boolean => !earlier.stoppedEarly && earlier.baseUrl === now.baseUrl && earlier.api.title === now.api.title;

/** The cases to send again. */
export const failedCases = (scan: EarlierScan): Set<string> => new Set(scan.endpoints.flatMap(({ endpoint, cases }) => cases.filter((c) => c.findings.length).map((c) => caseKey(endpoint.id, c))));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const hasTexts = (value: unknown, ...names: string[]): boolean => isObject(value) && names.every((name) => typeof value[name] === 'string');

/** Reads a report.json that Faultline wrote. */
export function readReport(text: string): EarlierScan {
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    // Reported below.
  }
  const isCase = (c: unknown) => isObject(c) && hasTexts(c, 'name', 'generator', 'outcome') && Array.isArray(c.findings) && c.findings.every((f) => hasTexts(f, 'kind', 'severity', 'status', 'explanation'));
  const isEndpoint = (e: unknown) => isObject(e) && hasTexts(e.endpoint, 'id') && Array.isArray(e.cases) && e.cases.every(isCase);
  if (!isObject(report) || report.schemaVersion !== 1 || !hasTexts(report, 'startedAt', 'baseUrl') || !hasTexts(report.api, 'title') || !Array.isArray(report.endpoints) || !report.endpoints.every(isEndpoint)) {
    throw new UsageError('This file is not a report that this version of Faultline can read.', 'Use the report.json of an earlier scan.');
  }
  return report as unknown as EarlierScan;
}
