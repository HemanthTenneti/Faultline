import type { CaseResult, Finding, ScanResult } from '../types.ts';
import { byWeight, labelOf, requestText, responseText } from './common.ts';
import { fails, type FailOn } from './summary.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;' };
/** XML has no way at all to write most control characters, or half of a surrogate pair. */
const legal = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
const attribute = (text: string): string => legal(text).replace(/[&<>"\n]/g, (char) => ENTITIES[char]!);
const body = (text: string): string => legal(text).replace(/[&<>]/g, (char) => ENTITIES[char]!);

const describe = (testCase: CaseResult, findings: Finding[]): string =>
  [...findings.map((f) => `${labelOf(f)}. ${f.explanation} Expected: ${f.expected}.${f.evidence ? ` Seen: ${f.evidence}` : ''}`), '', requestText(testCase), '', responseText(testCase), '', testCase.curl].join('\n');

/** For the test page of a CI service. A test fails there exactly when it would make the scan exit with 1. */
export function toJunit(result: ScanResult, failOn: FailOn, onlyNew = false): string {
  const fresh = new Set(result.comparison?.fresh.filter((f) => fails(f, failOn)).map((f) => `${f.endpoint}\n${f.test}`));
  const total = { tests: 0, failures: 0, skipped: 0 };
  const suites = result.endpoints.map(({ endpoint, cases, note }) => {
    const own = { tests: 0, failures: 0, skipped: 0 };
    const test = (name: string, inside: string, seconds = 0) => {
      own.tests++;
      return `    <testcase classname="${attribute(endpoint.id)}" name="${attribute(name)}" time="${seconds}">${inside}</testcase>`;
    };
    const skipped = (why: string) => {
      own.skipped++;
      return `<skipped message="${attribute(why)}"></skipped>`;
    };
    const tests = cases.map((testCase) => {
      const findings = [...testCase.findings].sort(byWeight);
      const [worst] = findings;
      const counts = onlyNew ? fresh.has(`${endpoint.id}\n${testCase.name}`) : findings.some((f) => fails(f, failOn));
      let inside = '';
      if (worst && counts) {
        own.failures++;
        inside = `<failure type="${worst.kind}" message="${attribute(worst.explanation)}">${body(describe(testCase, findings))}</failure>`;
      } else if (worst) inside = `<system-out>${body(describe(testCase, findings))}</system-out>`;
      else if (testCase.outcome === 'inconclusive') inside = skipped(testCase.note ?? 'No clear answer.');
      return test(testCase.name, inside, (testCase.response?.durationMs ?? 0) / 1000);
    });
    if (!cases.length) tests.push(test('not tested', skipped(note ?? 'Skipped.')));
    for (const key of ['tests', 'failures', 'skipped'] as const) total[key] += own[key];
    return `  <testsuite name="${attribute(endpoint.id)}" tests="${own.tests}" failures="${own.failures}" skipped="${own.skipped}">\n${tests.join('\n')}\n  </testsuite>`;
  });
  if (result.stoppedEarly) suites.push(`  <testsuite name="Faultline" tests="1" errors="1">\n    <testcase classname="Faultline" name="the scan finishes" time="0"><error message="${attribute(result.stoppedEarly)}"></error></testcase>\n  </testsuite>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${attribute(`Faultline: ${result.api.title}`)}" tests="${total.tests + (result.stoppedEarly ? 1 : 0)}" failures="${total.failures}" errors="${result.stoppedEarly ? 1 : 0}" skipped="${total.skipped}" time="${result.durationMs / 1000}">\n${suites.join('\n')}\n</testsuites>\n`;
}
