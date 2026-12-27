import { describe, expect, test } from 'vitest';
import { judge } from '../../src/judge/index.ts';
import { findLeaks } from '../../src/judge/leaks.ts';
import { SchemaRegistry } from '../../src/schema/registry.ts';
import type { Endpoint, Exchange, Expectation, Finding, Method, Schema, TestCase } from '../../src/types.ts';

const registry = new SchemaRegistry({});
const json = (schema: Schema) => ({ mediaTypes: { 'application/json': schema } });
const user = { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } };

const endpoint = (extra: Partial<Endpoint> = {}): Endpoint => ({
  id: 'GET /users/{id}', method: 'GET', path: '/users/{id}', auth: 'required', security: [], certainty: 'spec',
  params: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' }, style: 'simple', explode: false }],
  responses: { 200: json(user), 204: { mediaTypes: {} }, '4XX': { mediaTypes: {} }, 501: { mediaTypes: {} } },
  ...extra,
});
const testCase = (expect: Expectation, generator = 'wrong-types', extra: Partial<TestCase> = {}): TestCase => ({
  id: 'x', name: 'x', generator, expect, request: { method: 'GET' as Method, path: '/users/{id}', pathParams: {}, query: [], headers: {}, credentials: 'valid' }, ...extra,
});
const reply = (status: number, body = '', type = 'application/json', sent = ''): Exchange => ({
  request: { method: 'GET', url: `http://x/users/1?q=${sent}`, headers: {}, ...(sent ? { body: sent } : {}) },
  response: { status, headers: type ? { 'content-type': type } : {}, body, truncated: false, durationMs: 1 },
});
const run = (c: TestCase, exchange: Exchange, e = endpoint()) => judge(c, exchange, e, registry);
const brief = (findings: Finding[]) => findings.map((f) => `${f.kind} ${f.severity} ${f.status}`);
const good = JSON.stringify({ id: 1 });

describe('each row of the judging table', () => {
  test.each<[string, TestCase, Exchange, string[], Partial<Endpoint>?]>([
    ['crash on bad input', testCase('reject'), reply(500), ['server-error high confirmed']],
    ['crash on any expectation', testCase('unauthorized', 'auth'), reply(500), ['server-error high confirmed']],
    ['crash that may come from a proxy', testCase('reject'), reply(503), ['server-error medium needs-review']],
    ['501 for a wrong method is fine', testCase('method-not-allowed', 'wrong-method'), reply(501), []],
    ['501 elsewhere is a crash', testCase('reject'), reply(501), ['server-error high confirmed']],
    ['success without credentials', testCase('unauthorized', 'auth'), reply(200, good), ['auth-bypass high confirmed']],
    ['dropped request', testCase('reject'), { ...reply(0), response: undefined, error: { kind: 'network', message: 'reset' } } as unknown as Exchange, ['no-response medium confirmed']],
    ['timeout', testCase('no-crash'), { ...reply(0), response: undefined, error: { kind: 'timeout', message: '10 s' } } as unknown as Exchange, ['no-response medium confirmed']],
    ['success for invalid input', testCase('reject'), reply(200, good), ['validation-gap medium confirmed']],
    ['body does not match the schema', testCase('no-crash'), reply(200, '{"id":"1"}'), ['contract-mismatch medium confirmed']],
    ['body is not the documented type', testCase('no-crash'), reply(200, '<p>hi</p>', 'text/html'), ['contract-mismatch medium confirmed']],
    ['body is not JSON', testCase('no-crash'), reply(200, '{oops'), ['contract-mismatch medium confirmed']],
    ['stack trace', testCase('reject'), reply(400, '{"error":"Error: x\\n    at run (/srv/app.js:10:5)"}'), ['leak medium confirmed']],
    ['server path', testCase('reject'), reply(400, 'cannot open /var/www/site/config.php'), ['leak low needs-review']],
    ['valid request refused', testCase('accept', 'baseline'), reply(400), ['baseline-failed medium needs-review']],
    ['valid limit refused', testCase('accept', 'boundaries'), reply(422), ['over-strict low confirmed']],
    ['undocumented status', testCase('no-crash'), reply(202, good), ['undocumented-status low confirmed']],
    ['crash after an injection probe', testCase('no-crash', 'injection'), reply(500), ['injection high needs-review']],
    ['database error after an injection probe', testCase('no-crash', 'injection'), reply(400, 'SQLITE_ERROR: near "x": syntax error'), ['injection high needs-review']],
    ['script returned as HTML', testCase('no-crash', 'injection'), reply(400, '<p><script>alert(1)</script></p>', 'text/html', '<script>alert(1)</script>'), ['injection medium needs-review']],
    ['script returned as JSON is harmless', testCase('no-crash', 'injection'), reply(400, '"<script>alert(1)</script>"'), []],
    ["another user's record", testCase('forbidden', 'auth'), reply(200, good), ['possible-idor high needs-review']],
    ['success for a missing ID', testCase('not-found', 'missing-resource'), reply(200, good), ['wrong-status medium confirmed']],
    ['success when deleting a missing ID', testCase('not-found', 'missing-resource'), reply(204, '', ''), ['wrong-status low needs-review'], { method: 'DELETE' }],
    ['success for a missing parent ID', testCase('not-found', 'missing-resource'), reply(204, '', ''), ['wrong-status low needs-review'], { path: '/users/{id}/posts' }],
    ['undocumented method works', testCase('method-not-allowed', 'wrong-method'), reply(200, 'x', 'text/plain'), ['undocumented-method medium needs-review']],
    ['404 instead of 405', testCase('method-not-allowed', 'wrong-method'), reply(404), ['wrong-status low confirmed'], { path: '/users', params: [] }],
  ])('%s', (_name, c, exchange, expected, extra) => {
    const { findings, verdict } = run(c, exchange, endpoint(extra));
    expect(brief(findings)).toEqual(expected);
    if (!expected.length) expect(verdict).toBe('pass');
    for (const finding of findings) {
      expect(finding.explanation).toMatch(/^[A-Z"].*\.$/);
      expect(finding.expected).toBeTruthy();
    }
  });
});

describe('what counts as a pass', () => {
  const verdict = (expectation: Expectation, status: number, extra: Partial<TestCase> = {}, e: Partial<Endpoint> = {}) => run(testCase(expectation, 'wrong-types', extra), reply(status, status === 200 ? good : ''), endpoint(e)).verdict;

  test.each<[Expectation, Record<number, string>]>([
    ['reject', { 400: 'pass', 422: 'pass', 415: 'pass', 413: 'pass', 401: 'inconclusive', 403: 'inconclusive', 404: 'inconclusive', 409: 'inconclusive', 429: 'inconclusive', 302: 'inconclusive', 200: 'fail' }],
    ['accept', { 200: 'pass', 204: 'pass', 400: 'fail', 422: 'fail', 404: 'inconclusive', 409: 'inconclusive', 301: 'inconclusive' }],
    ['no-crash', { 200: 'pass', 302: 'pass', 400: 'pass', 429: 'inconclusive', 500: 'fail' }],
    ['not-found', { 404: 'pass', 400: 'pass', 410: 'pass', 429: 'inconclusive', 302: 'inconclusive', 200: 'fail' }],
    ['unauthorized', { 401: 'pass', 403: 'pass', 404: 'inconclusive', 400: 'inconclusive', 302: 'inconclusive', 200: 'fail' }],
    ['forbidden', { 401: 'pass', 403: 'pass', 404: 'pass', 400: 'inconclusive', 200: 'fail' }],
    ['method-not-allowed', { 405: 'pass', 401: 'pass', 403: 'pass', 404: 'inconclusive', 400: 'inconclusive', 200: 'fail' }],
  ])('%s', (expectation, statuses) => {
    expect(Object.fromEntries(Object.keys(statuses).map((s) => [s, verdict(expectation, Number(s))]))).toEqual(statuses);
  });

  test('404 is a fair refusal when the path itself was changed', () => {
    expect(verdict('reject', 404, { field: { in: 'path', pointer: '/id', label: 'id', schema: {}, required: true } })).toBe('pass');
  });

  test('a request that could not be sent is inconclusive, with the reason', () => {
    const result = run(testCase('reject'), { request: reply(0).request, error: { kind: 'not-sent', message: 'invalid header' } });
    expect(result).toMatchObject({ verdict: 'inconclusive', findings: [], note: expect.stringContaining('invalid header') });
  });
});

describe('fairness', () => {
  test('findings that rest on guessed documentation need review, crashes do not', () => {
    const guessed = endpoint({ certainty: 'guessed' });
    expect(brief(run(testCase('reject'), reply(200, good), guessed).findings)).toEqual(['validation-gap medium needs-review']);
    expect(brief(run(testCase('no-crash'), reply(200, '{}'), guessed).findings)).toEqual(['contract-mismatch medium needs-review']);
    expect(brief(run(testCase('reject'), reply(500), guessed).findings)).toEqual(['server-error high confirmed']);
  });

  test('a schema that cannot be read never causes a finding', () => {
    expect(run(testCase('no-crash'), reply(200, '{}'), endpoint({ responses: { 200: json({ type: 'strnig' }) } })).findings).toEqual([]);
  });

  test('a cut-off body is not checked against the schema, but leaks in it are found', () => {
    const exchange = reply(200, '{"id": 1, "log": "Traceback (most recent call last)');
    exchange.response!.truncated = true;
    expect(brief(run(testCase('no-crash'), exchange).findings)).toEqual(['leak medium confirmed']);
  });

  test('nothing documented means nothing to contradict', () => {
    expect(run(testCase('no-crash'), reply(418, 'teapot', 'text/plain'), endpoint({ responses: {} })).findings).toEqual([]);
    expect(run(testCase('no-crash'), reply(418, 'x', 'text/plain'), endpoint({ responses: { default: { mediaTypes: {} } } })).findings).toEqual([]);
  });

  test('similar media types match', () => {
    const problem = endpoint({ responses: { 200: json(user) } });
    expect(run(testCase('no-crash'), reply(200, good, 'application/json; charset=utf-8'), problem).findings).toEqual([]);
    expect(run(testCase('no-crash'), reply(200, good, 'application/vnd.api+json'), problem).findings).toEqual([]);
  });

  test('HEAD and 204 have no body to check', () => {
    expect(run(testCase('no-crash'), reply(200, '', ''), endpoint({ method: 'HEAD' })).findings).toEqual([]);
  });

  test('the explanation names the field and the broken rule', () => {
    const c = testCase('reject', 'boundaries', { name: 'age: 17, just below the minimum of 18', violation: '"age" must be >= 18', field: { in: 'body', pointer: '/age', label: 'age', schema: {}, required: true } });
    const [finding] = run(c, reply(200, good)).findings;
    expect(finding!.explanation).toContain('"age" must be >= 18');
  });
});

describe('leaks', () => {
  test.each([
    ['Node', 'TypeError: x\n    at Object.run (/srv/x.js:1:2)'],
    ['Python', 'Traceback (most recent call last):\n  File "/x.py", line 3'],
    ['Java', 'at com.acme.Shop.buy(Shop.java:42)'],
    ['.NET', '   at Acme.Shop.Buy(Int32 id) in C:\\src\\Shop.cs:line 42'],
    ['PHP', 'Fatal error: Uncaught Error in /x/index.php:3'],
    ['Go', 'goroutine 1 [running]:'],
    ['Ruby', "app/models/user.rb:10:in `find'"],
  ])('stack trace from %s', (_name, body) => expect(findLeaks(body, '')[0]?.type).toBe('stack'));

  test.each([
    'ERROR: syntax error at or near "x"', 'You have an error in your SQL syntax', 'SQLITE_CONSTRAINT: UNIQUE', "Unclosed quotation mark after the character string ''", 'ORA-00933: SQL command', 'E11000 duplicate key error', 'duplicate key value violates unique constraint "u"',
  ])('database error: %s', (body) => expect(findLeaks(body, '')[0]?.type).toBe('database'));

  test.each([['letters', 'a'.repeat(1_000_000)], ['"at"', 'at '.repeat(300_000)], ['warnings', 'Warning: in '.repeat(80_000)], ['calls', 'at a('.repeat(150_000)], ['capitals', `ER_${'A'.repeat(900_000)}a`]])('a long answer full of %s is searched quickly', (_name, text) => {
    const start = performance.now();
    expect(findLeaks(text, '')).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  test('ordinary answers are not leaks', () => {
    for (const body of ['{"path":"/Users/42"}', '{"url":"https://x.test/app/home"}', '{"error":"email is required"}', '{"error":"Invalid date at position 4"}', '{"next":"/app/settings"}']) expect(findLeaks(body, ''), body).toEqual([]);
  });

  test('text that Faultline sent is not a leak when it comes back', () => {
    expect(findLeaks('unknown name "SQLITE_ERROR"', '{"name":"SQLITE_ERROR"}')).toEqual([]);
  });
});
