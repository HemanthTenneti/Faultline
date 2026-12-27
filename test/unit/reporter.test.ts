import { parse } from 'node-html-parser';
import { describe, expect, test } from 'vitest';
import { verdict } from '../../src/reporter/common.ts';
import { patterns } from '../../src/reporter/patterns.ts';
import { toJunit } from '../../src/reporter/junit.ts';
import { GENERATORS } from '../../src/generator/index.ts';
import { buildReports } from '../../src/reporter/index.ts';
import { exitCode, summarise } from '../../src/reporter/summary.ts';
import { tracePoints } from '../../src/reporter/trace.ts';
import type { CaseResult, Endpoint, EndpointResult, Finding, ScanResult } from '../../src/types.ts';

const EVIL = '</code></pre><script>alert("x")</script><img src=x onerror=alert(1)> ``` | `a`';
const finding = (extra: Partial<Finding> = {}): Finding => ({ kind: 'server-error', severity: 'high', status: 'confirmed', explanation: 'The server crashed with a 500 error.', expected: 'A 4xx error', ...extra });
const testCase = (name: string, findings: Finding[] = [], extra: Partial<CaseResult> = {}): CaseResult => ({
  caseId: name, name, generator: 'wrong-types', request: { method: 'POST', url: 'http://x/users', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }, curl: "curl -X POST 'http://x/users'",
  response: { status: findings.length ? 500 : 200, headers: {}, body: '{"error":"boom"}', truncated: false, durationMs: 3 }, outcome: findings.length ? 'fail' : 'pass', findings, ...extra,
});
const endpoint = (id: string): Endpoint => ({ id, method: 'POST', path: id.split(' ')[1]!, params: [], auth: 'none', security: [], responses: { 200: { mediaTypes: { 'application/json': { type: 'object' } } } }, certainty: 'spec' });
const result = (endpoints: EndpointResult[], extra: Partial<ScanResult> = {}): ScanResult => ({
  schemaVersion: 1, startedAt: '2026-01-02T03:04:05.000Z', durationMs: 61_000, baseUrl: 'http://x', api: { title: 'Shop', version: '1', source: { kind: 'openapi', location: 'shop.yaml', foundBy: 'the file' }, servers: [], warnings: [] },
  endpoints, notTested: ['Access to records of other users.'], credentialsRefused: false, summary: summarise(endpoints), ...extra,
});
const sample = result([
  { endpoint: endpoint('POST /users'), baseline: 'passed', omittedCases: 4, cases: [testCase('valid request'), testCase('email: missing', [finding(), finding({ kind: 'leak', severity: 'medium', explanation: 'The response shows a stack trace.', evidence: 'at x.js:1:2' })]), testCase('age: null', [finding({ kind: 'validation-gap', severity: 'medium', status: 'needs-review' })]), testCase('b', [], { outcome: 'inconclusive', note: 'Too many requests.' })] },
  { endpoint: endpoint('POST /files'), baseline: 'skipped', note: 'File uploads are not supported.', omittedCases: 0, cases: [] },
]);

test('the headline says when every earlier failure is fixed, and only then', () => {
  const clean = [{ endpoint: endpoint('POST /a'), baseline: 'passed' as const, omittedCases: 0, cases: [testCase('c')] }];
  const fixed = { endpoint: 'POST /a', test: 'c', severity: 'high' as const, status: 'confirmed' as const, explanation: 'x' };
  const comparison = { with: '2026-01-01T00:00:00.000Z', fresh: [], fixed: [fixed], remaining: 0, unchecked: 0 };
  expect(verdict(result(clean, { comparison }))).toBe('The earlier failure is fixed');
  expect(verdict(result(clean, { comparison: { ...comparison, fixed: [fixed, fixed] } }))).toBe('All 2 earlier failures are fixed');
  expect(verdict(result(clean, { comparison: { ...comparison, unchecked: 1 } }))).toBe('No failures found');
  expect(verdict(result(clean, { comparison: { ...comparison, fixed: [] } }))).toBe('No failures found');
});

describe('failures of the same kind', () => {
  const many = (id: string, names: string[], extra: Partial<Finding> = {}, generator = 'null-values'): EndpointResult => ({ endpoint: endpoint(id), baseline: 'passed', omittedCases: 0, cases: names.map((name) => testCase(name, [finding(extra)], { generator })) });

  test('are counted together, worst first', () => {
    const found = patterns(result([
      many('POST /a', ['a: null', 'b: null']),
      many('POST /b', ['a: null']),
      many('POST /c', ['x', 'y', 'z', 'q'], { kind: 'validation-gap', severity: 'medium' }, 'wrong-types'),
      many('POST /d', ['once'], {}, 'malformed-body'),
    ]));
    expect(found.map(({ text, cases, endpoints, severity, status }) => ({ text, cases, endpoints, severity, status }))).toEqual([
      { text: 'Null values crash the server', cases: 3, endpoints: 2, severity: 'high', status: 'confirmed' },
      { text: 'Values of the wrong type are accepted, although the docs forbid them', cases: 4, endpoints: 1, severity: 'medium', status: 'confirmed' },
    ]);
  });

  test('a generator that somebody added needs no entry here', () => {
    expect(patterns(result([many('POST /a', ['1', '2', '3'], {}, 'emoji')]))[0]!.text).toBe('Cases of "emoji" crash the server');
  });

  test('every generator and every kind of finding has words', () => {
    for (const { id } of GENERATORS) expect(patterns(result([many('POST /a', ['1', '2', '3'], {}, id)]))[0]!.text).not.toContain('"');
  });

  test('every report shows them', () => {
    const reports = buildReports(result([many('POST /a', ['a', 'b', 'c'])]));
    for (const text of [reports.html, reports.markdown]) expect(text).toMatch(/Null values crash the server.*3 cases on 1 endpoint/s);
  });
});

describe('JUnit', () => {
  test('a finding that fails the scan is a failure, and the rest is not', () => {
    const suites = parse(toJunit(sample, 'high')).querySelector('testsuites')!;
    expect([suites.getAttribute('tests'), suites.getAttribute('failures'), suites.getAttribute('skipped')]).toEqual(['5', '1', '2']);
    const failure = suites.querySelector('failure')!;
    expect(failure.getAttribute('message')).toContain('crashed with a 500');
    expect(failure.text).toContain("curl -X POST 'http://x/users'");
    expect(toJunit(sample, 'never')).not.toContain('<failure');
  });

  test('with --compare only new failures count', () => {
    const fresh = { endpoint: 'POST /users', test: 'email: missing', severity: 'high' as const, status: 'confirmed' as const, explanation: 'x' };
    const comparison = { with: '2026-01-01T00:00:00.000Z', fresh: [], fixed: [], remaining: 1, unchecked: 0 };
    expect(toJunit({ ...sample, comparison }, 'high', true)).not.toContain('<failure');
    expect(toJunit({ ...sample, comparison: { ...comparison, fresh: [fresh] } }, 'high', true)).toContain('<failure');
  });

  test('text from the API cannot break the file', () => {
    const evil = result([{ endpoint: endpoint('POST /a'), baseline: 'passed', omittedCases: 0, cases: [testCase(`${EVIL} ]]> \u0000\u001b\ud800 "`, [finding({ explanation: EVIL })], { curl: ']]>\u0007<x>' })] }]);
    const text = toJunit(evil, 'high');
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff]/);
    expect(text).not.toContain('<script');
    expect(parse(text).querySelectorAll('testcase')).toHaveLength(1);
  });

  test('a scan that stopped early is an error', () => expect(toJunit({ ...sample, stoppedEarly: 'The API stopped answering.' }, 'high')).toMatch(/<error message="The API stopped answering\."/));
});

describe('summary', () => {
  test('counts confirmed findings by severity, and the rest apart', () => {
    expect(sample.summary).toEqual({ endpointsTested: 1, endpointsSkipped: 1, casesRun: 4, inconclusive: 1, high: 1, medium: 1, low: 0, needsReview: 1 });
  });

  test('exit codes', () => {
    const of = (findings: Finding[], extra: Partial<ScanResult> = {}) => result([{ endpoint: endpoint('POST /a'), baseline: 'passed', omittedCases: 0, cases: [testCase('c', findings)] }], extra);
    expect(exitCode(of([]), 'high')).toBe(0);
    expect(exitCode(of([finding()]), 'high')).toBe(1);
    expect(exitCode(of([finding()]), 'never')).toBe(0);
    expect(exitCode(of([finding({ severity: 'low' })]), 'high')).toBe(0);
    expect(exitCode(of([finding({ severity: 'low' })]), 'low')).toBe(1);
    expect(exitCode(of([finding({ status: 'needs-review' })]), 'low')).toBe(0);
    expect(exitCode(of([], { stoppedEarly: 'x' }), 'high')).toBe(2);
    expect(exitCode(of([finding()], { stoppedEarly: 'x' }), 'high')).toBe(1);
  });
});

describe('reports', () => {
  test.each(['markdown', 'html'] as const)('%s has the summary, each failing case with its request, response, expectation and explanation, and what was not tested', (format) => {
    const text = buildReports(sample)[format];
    const plain = format === 'html' ? parse(text).textContent : text;
    for (const part of ['Shop', 'email: missing', 'http://x/users', '{"a":1}', 'boom', 'A 4xx error', 'The server crashed with a 500 error.', 'a stack trace', 'curl -X POST', 'File uploads are not supported.', 'Access to records of other users.', 'Too many requests.', '4 cases']) expect(plain, part).toContain(part);
    expect(plain.indexOf('Shop')).toBeLessThan(plain.indexOf('email: missing'));
    expect(plain).toMatch(/needs review/i);
  });

  test('hostile text cannot break out of either format', () => {
    const evil = result([{ endpoint: { ...endpoint(`POST /${EVIL}`), summary: EVIL }, baseline: 'passed', note: EVIL, omittedCases: 0, cases: [testCase(EVIL, [finding({ explanation: EVIL, evidence: EVIL, expected: EVIL })], { curl: EVIL, response: { status: 500, headers: { [EVIL]: EVIL }, body: EVIL, truncated: true, durationMs: 1 } })] }], { api: { ...sample.api, title: EVIL, warnings: [EVIL] }, stoppedEarly: EVIL, notTested: [EVIL], baseUrl: EVIL });
    const { html, markdown } = buildReports(evil);
    expect(html).not.toMatch(/<script|<img|onerror=[^&]*>/i);
    expect(parse(html).querySelectorAll('script, img')).toHaveLength(0);
    expect(html).toContain('Content-Security-Policy');
    // Outside code blocks, Markdown must not contain live HTML.
    const outside = markdown.replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, '');
    expect(outside).not.toMatch(/(?<!\\)<(script|img)/i);
  });

  test('JSON is complete enough for CI and leaves the schemas out', () => {
    const json = JSON.parse(buildReports(sample).json);
    expect(json).toMatchObject({ schemaVersion: 1, summary: { high: 1 }, endpoints: [{ endpoint: { id: 'POST /users', method: 'POST', path: '/users' }, cases: [{ name: 'valid request' }, { findings: [{ kind: 'server-error' }, { kind: 'leak' }] }, {}, {}] }, {}] });
    expect(json.endpoints[0].endpoint).not.toHaveProperty('responses');
  });

  test('test data and what is left of it are named', () => {
    const left = Array.from({ length: 23 }, (_, i) => ({ what: `/users/${i}`, why: 'its DELETE was answered with 500' }));
    const { html, markdown } = buildReports(result([], { testData: { setup: [{ id: 'POST /users' }, { id: 'POST /shops', problem: 'It was refused with 403.' }], cleanUp: { removed: 1, left } } }));
    for (const text of ['Removed 1 record that this scan made', 'Could not create test data with POST /shops', '/users/0, /users/1', 'and 3 more']) {
      expect(html).toContain(text);
      expect(markdown.replaceAll('\\', '')).toContain(text);
    }
    expect(buildReports(sample).html).not.toContain('Test data');
    expect(buildReports(result([], { testData: { setup: [], cleanUp: { removed: 0, left: [] } } })).markdown).toContain('No record of this scan was left to remove');
  });

  test('a clean scan says so', () => {
    const clean = result([{ endpoint: endpoint('POST /a'), baseline: 'passed', omittedCases: 0, cases: [testCase('valid request')] }]);
    expect(buildReports(clean).markdown).toContain('No failures found');
    expect(buildReports(clean).html).toContain('No failures found');
  });

  test('the trace spikes as high as the worst finding of each case', () => {
    expect(tracePoints(sample.endpoints[0]!.cases)).toEqual([
      { level: 0, tone: 'pass' }, { level: 3, tone: 'high' }, { level: 2, tone: 'review' }, { level: 0, tone: 'unclear' },
    ]);
  });
});
