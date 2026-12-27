import type { EndpointResult, Finding, ScanResult, Severity, Summary } from '../types.ts';

export function summarise(endpoints: EndpointResult[]): Summary {
  const cases = endpoints.flatMap((e) => e.cases);
  const findings = cases.flatMap((c) => c.findings);
  const confirmed = (severity: Severity) => findings.filter((f) => f.status === 'confirmed' && f.severity === severity).length;
  return {
    endpointsTested: endpoints.filter((e) => e.baseline !== 'skipped').length,
    endpointsSkipped: endpoints.filter((e) => e.baseline === 'skipped').length,
    casesRun: cases.length,
    inconclusive: cases.filter((c) => c.outcome === 'inconclusive').length,
    high: confirmed('high'),
    medium: confirmed('medium'),
    low: confirmed('low'),
    needsReview: findings.filter((f) => f.status === 'needs-review').length,
  };
}

export type FailOn = Severity | 'never';
const RANK = { low: 1, medium: 2, high: 3, never: 4 } as const;
/** Whether a finding is reason enough for the scan to fail. */
export const fails = ({ status, severity }: Pick<Finding, 'status' | 'severity'>, failOn: FailOn): boolean => status === 'confirmed' && RANK[severity] >= RANK[failOn];

/** 1: confirmed findings at or above `failOn`. 2: the scan could not do its job. 0: neither. */
export function exitCode(result: ScanResult, failOn: FailOn, onlyNew = false): 0 | 1 | 2 {
  const findings = onlyNew ? (result.comparison?.fresh ?? []) : result.endpoints.flatMap((e) => e.cases.flatMap((c) => c.findings));
  if (findings.some((f) => fails(f, failOn))) return 1;
  const nothingWorked = !result.endpoints.some((e) => e.baseline === 'passed');
  return result.stoppedEarly || result.credentialsRefused || nothingWorked ? 2 : 0;
}
