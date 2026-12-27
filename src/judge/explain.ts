import type { Endpoint, Expectation, FindingKind, TestCase } from '../types.ts';

const EXPECTED: Record<Expectation, string> = {
  reject: 'A 4xx error that says what is wrong with the request',
  accept: 'A 2xx success, because the docs allow this request',
  'no-crash': 'Any answer below 500',
  'not-found': '404 Not Found',
  unauthorized: '401 Unauthorized or 403 Forbidden',
  forbidden: '401, 403 or 404, because the record belongs to someone else',
  'method-not-allowed': '405 Method Not Allowed',
};
export const expectedFor = (expectation: Expectation): string => EXPECTED[expectation];

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.+$/, '')}.`;

/** "age: 17, just below the minimum of 18" reads as "with age set to 17, …" in most sentences; keep it quoted. */
const what = (testCase: TestCase): string => (testCase.generator === 'baseline' ? 'a valid request' : `this input (${testCase.name})`);

/** One plain-English sentence for a finding. */
export function explain(kind: FindingKind, testCase: TestCase, endpoint: Endpoint, status: number, detail = ''): string {
  switch (kind) {
    case 'server-error':
      return sentence(
        [502, 503, 504].includes(status)
          ? `The server answered ${status} to ${what(testCase)}, which may come from a proxy in front of the API rather than the API itself`
          : `The server crashed with a ${status} error when it was sent ${what(testCase)}`,
      );
    case 'auth-bypass':
      return sentence(`The API answered normally to a request with ${testCase.request.credentials === 'none' ? 'no credentials' : 'expired or invalid credentials'}, although the docs say it needs a login`);
    case 'api-down':
      return sentence(`The API stopped answering after ${what(testCase)}, so this request may have taken it down`);
    case 'no-response':
      return sentence(`The API did not answer when it was sent ${what(testCase)}, although it still answered other requests`);
    case 'validation-gap':
      return sentence(`The API accepted a request that breaks its own docs: ${detail || testCase.name}`);
    case 'contract-mismatch':
      return sentence(`The response does not match what the docs promise: ${detail}`);
    case 'leak':
      return sentence(`The response shows ${detail}, which tells an attacker how the server works inside`);
    case 'baseline-failed':
      return sentence(`A valid request built from the docs was refused with ${status}, so the other results for this endpoint mean little`);
    case 'over-strict':
      return sentence(`The API refused a value the docs allow (${testCase.name})`);
    case 'undocumented-status':
      return sentence(`The API answered ${status}, which the docs for this endpoint do not mention`);
    case 'wrong-status':
      return sentence(
        testCase.expect === 'method-not-allowed'
          ? `The API answered 404 to ${testCase.request.method} on a path that exists; 405 would tell the caller that only the method is wrong`
          : `The API answered ${status} for a record that does not exist, so callers cannot tell that it is missing`,
      );
    case 'undocumented-method':
      return sentence(`${testCase.request.method} works on ${endpoint.path}, although the docs do not list it`);
    case 'injection':
      return sentence(detail || `The server crashed when a text field held ${what(testCase)}, which can mean the text is run as code or a query`);
    case 'possible-idor':
      return sentence("The API returned a record that belongs to another user; check whether it is meant to be public");
  }
}
