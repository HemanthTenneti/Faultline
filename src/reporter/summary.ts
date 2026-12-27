import type { EndpointResult, ScanResult, Severity, Summary } from '../types.ts';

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

/** 1: confirmed findings at or above `failOn`. 2: the scan could not do its job. 0: neither. */
export function exitCode(result: ScanResult, failOn: FailOn): 0 | 1 | 2 {
  const { high, medium, low } = result.summary;
  const counted = { never: 0, high, medium: high + medium, low: high + medium + low }[failOn];
  if (counted > 0) return 1;
  const nothingWorked = !result.endpoints.some((e) => e.baseline === 'passed');
  return result.stoppedEarly || result.credentialsRefused || nothingWorked ? 2 : 0;
}
