import type { Endpoint, Exchange, Finding, FindingKind, Outcome, ReceivedResponse, Severity, TestCase } from '../types.ts';
import type { SchemaRegistry } from '../schema/registry.ts';
import { expectedFor, explain } from './explain.ts';
import { findLeaks } from './leaks.ts';

export interface Judgement {
  /** Whether the API did what this case expects. Findings about the response body do not change it. */
  verdict: Outcome;
  note?: string;
  findings: Finding[];
}

const LEAK_NAMES = { stack: 'a stack trace', database: 'a database error', path: 'a file path on the server' };
const SCRIPT = '<script>alert(1)</script>';

/** Compares one response with the documentation. Has no side effects and never sends anything. */
export function judge(testCase: TestCase, exchange: Exchange, endpoint: Endpoint, registry: SchemaRegistry): Judgement {
  const { response, error, request } = exchange;
  const status = response?.status ?? 0;
  const findings: Finding[] = [];
  const add = (kind: FindingKind, severity: Severity, confirmed: boolean, extra: { detail?: string; expected?: string; evidence?: string } = {}) => {
    findings.push({
      kind,
      severity,
      status: confirmed ? 'confirmed' : 'needs-review',
      explanation: explain(kind, testCase, endpoint, status, extra.detail),
      expected: extra.expected ?? expectedFor(testCase.expect),
      ...(extra.evidence ? { evidence: extra.evidence } : {}),
    });
  };
  const inconclusive = (note: string): Judgement => ({ verdict: 'inconclusive', note, findings });

  if (!response) {
    if (error?.kind === 'not-sent') return inconclusive(`The request could not be sent: ${error.message}`);
    const { body } = testCase.request;
    if (body?.kind === 'raw' && body.padTo && error?.kind === 'network') return inconclusive('The server closed the connection during a large upload, which is a common way to refuse one.');
    add('no-response', 'medium', true, { ...(error ? { evidence: error.message } : {}) });
    return { verdict: 'fail', findings };
  }

  // Types and required fields that were guessed from a web page may be wrong.
  const documented = endpoint.certainty === 'spec';
  const requestText = `${safeDecode(request.url)}\n${request.body ?? ''}\n${Object.values(request.headers).join('\n')}`;
  const leaks = findLeaks(response.body, requestText);
  const probe = testCase.generator === 'injection';
  const databaseError = leaks.find((leak) => leak.type === 'database');
  const crashed = status >= 500 && !(status === 501 && testCase.expect === 'method-not-allowed');

  if (probe && (crashed || databaseError)) {
    add('injection', 'high', false, databaseError ? { detail: 'A database error came back after a probe, which can mean the text is run as part of a query', evidence: databaseError.evidence } : {});
  } else if (crashed) {
    const proxy = [502, 503, 504].includes(status);
    add('server-error', proxy ? 'medium' : 'high', !proxy, { ...(testCase.expect === 'no-crash' ? {} : { expected: expectedFor(testCase.expect) }) });
  }
  if (probe && isHtml(response) && response.body.includes(SCRIPT)) {
    add('injection', 'medium', false, { detail: 'A script tag came back unchanged in an HTML page, where a browser would run it', expected: 'The text escaped, or no HTML', evidence: SCRIPT });
  }
  for (const leak of probe && databaseError ? leaks.filter((l) => l !== databaseError && l.type === 'stack') : leaks) {
    add('leak', leak.type === 'path' ? 'low' : 'medium', leak.type !== 'path', { detail: LEAK_NAMES[leak.type], expected: 'An error message without internal details', evidence: leak.evidence });
  }
  if (crashed) return { verdict: 'fail', findings };

  // The docs say nothing about a method they do not list.
  if (testCase.expect !== 'method-not-allowed' && status !== 429) checkContract();

  if (status >= 300 && status < 400 && testCase.expect !== 'no-crash') return inconclusive(`The API answered with a redirect (${status}), which Faultline does not follow.`);
  const success = status >= 200 && status < 300;
  const pass: Judgement = { verdict: 'pass', findings };
  const fail = (): Judgement => ({ verdict: 'fail', findings });
  const unclear = () => inconclusive(status === 429 ? 'The API said there were too many requests.' : `The API answered ${status}, which may have nothing to do with what was tested.`);

  switch (testCase.expect) {
    case 'no-crash':
      return status === 429 ? unclear() : pass;
    case 'reject': {
      if (success) {
        add('validation-gap', 'medium', documented, testCase.violation ? { detail: testCase.violation } : {});
        return fail();
      }
      const fair404 = status === 404 && testCase.field?.in === 'path';
      return [401, 403, 404, 409, 429].includes(status) && !fair404 ? unclear() : pass;
    }
    case 'accept':
      if (success) return pass;
      if (testCase.generator === 'baseline') {
        if (status === 429) return unclear();
        add('baseline-failed', 'medium', false, { expected: 'A 2xx success' });
        return fail();
      }
      if (status !== 400 && status !== 422) return unclear();
      add('over-strict', 'low', documented);
      return fail();
    case 'not-found': {
      if (!success) return status === 429 ? unclear() : pass;
      const plainRead = endpoint.method === 'GET' && testCase.field !== undefined ? endpoint.path.endsWith(`{${testCase.field.label}}`) : endpoint.method === 'GET' && endpoint.path.endsWith('}');
      add('wrong-status', plainRead ? 'medium' : 'low', plainRead);
      return fail();
    }
    case 'unauthorized':
      if (success) add('auth-bypass', 'high', documented);
      return success ? fail() : [401, 403].includes(status) ? pass : unclear();
    case 'forbidden':
      if (success) add('possible-idor', 'high', false);
      return success ? fail() : [401, 403, 404].includes(status) ? pass : unclear();
    case 'method-not-allowed':
      if (success) {
        add('undocumented-method', 'medium', false);
        return fail();
      }
      if (status === 404 && !endpoint.path.includes('{')) {
        add('wrong-status', 'low', documented);
        return fail();
      }
      return [405, 501, 401, 403].includes(status) ? pass : unclear();
  }

  function checkContract(): void {
    if (!Object.keys(endpoint.responses).length) return;
    const match = endpoint.responses[status] ?? endpoint.responses[`${String(status)[0]}XX`] ?? endpoint.responses.default;
    if (!match) {
      add('undocumented-status', 'low', documented, { expected: `One of the documented statuses: ${Object.keys(endpoint.responses).join(', ')}` });
      return;
    }
    const types = Object.entries(match.mediaTypes);
    if (!types.length || endpoint.method === 'HEAD' || status === 204 || status === 304) return;
    const mismatch = (detail: string, evidence?: string) => add('contract-mismatch', 'medium', documented, { detail, expected: `The documented ${types.map(([type]) => type).join(' or ')} response for status ${status}`, ...(evidence ? { evidence } : {}) });

    if (!response!.body) {
      if (types.some(([, schema]) => schema !== undefined)) mismatch('the body is empty');
      return;
    }
    const actual = mediaTypeOf(response!);
    const found = types.find(([type]) => matches(type, actual));
    if (!found) {
      mismatch(actual ? `it is ${actual}, not ${types.map(([type]) => type).join(' or ')}` : 'it has no Content-Type');
      return;
    }
    const [, schema] = found;
    if (schema === undefined || response!.truncated || !isJson(actual)) return;
    let value: unknown;
    try {
      value = JSON.parse(response!.body);
    } catch {
      mismatch('the body is not valid JSON');
      return;
    }
    const check = registry.validate(schema, value, 'response');
    if (check.valid === false) mismatch(check.errors[0]!.replace(/^must/, 'the body must'), check.errors.slice(0, 3).join('; '));
  }
}

function safeDecode(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}
const mediaTypeOf = (response: ReceivedResponse): string => (response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
const isJson = (type: string): boolean => /[/+]json$/.test(type);
const isHtml = (response: ReceivedResponse): boolean => /html/.test(mediaTypeOf(response));
const matches = (documented: string, actual: string): boolean => {
  const wanted = documented.split(';')[0]!.trim().toLowerCase();
  return wanted === actual || wanted === '*/*' || (wanted.endsWith('/*') && actual.startsWith(wanted.slice(0, -1))) || (isJson(wanted) && isJson(actual));
};
