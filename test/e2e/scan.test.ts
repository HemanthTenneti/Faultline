import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startSampleApi, type SampleApi } from '../../src/sample-api/start.ts';
import type { CaseResult, Finding, FindingKind, ScanResult } from '../../src/types.ts';

/** The built command, as a user would run it. */
const BIN = new URL('../../dist/cli/bin.js', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'faultline-e2e-'));
let api: SampleApi;
let docs: string;

const run = (args: string[]): Promise<{ code: number; out: string; err: string }> =>
  new Promise((done) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('FAULTLINE_')));
    execFile(process.execPath, [BIN, ...args], { cwd: dir, env, maxBuffer: 64e6 }, (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }));
  });

beforeAll(async () => {
  api = await startSampleApi();
  docs = join(dir, 'openapi.json');
  writeFileSync(docs, api.docs.text);
});
afterAll(() => api.close());

describe('a full scan of the sample API', () => {
  let result: ScanResult;
  let code: number;
  let before: string;

  const cases = (id: string): CaseResult[] => result.endpoints.find((e) => e.endpoint.id === id)!.cases;
  const findings = (id: string, kind: FindingKind): (Finding & { name: string })[] => cases(id).flatMap((c) => c.findings.filter((f) => f.kind === kind).map((f) => ({ ...f, name: c.name })));

  beforeAll(async () => {
    before = JSON.stringify(api.originals());
    const other = Object.entries(api.otherIds).flatMap(([name, id]) => ['--other-id', `${name}=${id}`]);
    const scan = await run(['scan', docs, '--base-url', api.baseUrl, '--bearer', api.bearer, ...other, '--rate', '2000', '--out', 'full']);
    code = scan.code;
    result = JSON.parse(readFileSync(join(dir, 'full/report.json'), 'utf8')) as ScanResult;
  }, 60_000);

  test('exits 1, because it found high-severity bugs', () => expect(code).toBe(1));

  test('finishes, and every other endpoint accepts its valid request', () => {
    expect(result.stoppedEarly).toBeUndefined();
    expect(result.endpoints.filter((e) => e.baseline !== 'passed').map((e) => e.endpoint.id)).toEqual(['GET /reports/daily']);
  });

  test('finds the crash when email is missing, and its stack trace', () => {
    expect(findings('POST /users', 'server-error').filter((f) => f.name.startsWith('email'))).toContainEqual(expect.objectContaining({ severity: 'high', status: 'confirmed' }));
    expect(findings('POST /users', 'leak')).toContainEqual(expect.objectContaining({ evidence: expect.stringContaining('at ') }));
  });

  test('finds that the age limits are not enforced', () => {
    const names = findings('POST /users', 'validation-gap').filter((f) => f.name.startsWith('age')).map((f) => f.name);
    expect(names.length).toBeGreaterThanOrEqual(2);
  });

  test('finds that an unknown user ID crashes', () => expect(findings('GET /users/{id}', 'server-error')).toContainEqual(expect.objectContaining({ severity: 'high', name: expect.stringContaining('id') })));

  test('finds that age comes back as text', () => expect(findings('GET /users/{id}', 'contract-mismatch')).toContainEqual(expect.objectContaining({ severity: 'medium', explanation: expect.stringContaining('age') })));

  test('finds that any user can read any order, for a person to review', () => expect(findings('GET /orders/{id}', 'possible-idor')).toEqual([expect.objectContaining({ severity: 'high', status: 'needs-review' })]));

  test('finds that users can be deleted without a token', () => expect(findings('DELETE /users/{id}', 'auth-bypass').map((f) => [f.severity, f.status])).toEqual([['high', 'confirmed'], ['high', 'confirmed']]));

  test('finds the database error in search, for a person to review', () => {
    const found = findings('GET /search', 'injection');
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => f.status === 'needs-review')).toBe(true);
  });

  test('reports the endpoint that always fails once', () => {
    expect(result.endpoints.find((e) => e.endpoint.id === 'GET /reports/daily')).toMatchObject({ baseline: 'failed', cases: [{ findings: [{ kind: 'server-error', severity: 'high' }] }] });
  });

  test('raises no medium or high finding for the endpoint that is written properly', () => {
    expect(cases('POST /products').length).toBeGreaterThan(20);
    expect(cases('POST /products').flatMap((c) => c.findings.filter((f) => f.severity !== 'low').map((f) => [c.name, f.explanation]))).toEqual([]);
  });

  test('leaves the records that existed before the scan as they were', () => expect(JSON.stringify(api.originals())).toBe(before));

  test('writes three reports that name the bugs and hide the token', () => {
    expect(readdirSync(join(dir, 'full')).sort()).toEqual(['report.html', 'report.json', 'report.md']);
    for (const file of ['report.html', 'report.json', 'report.md']) {
      const text = readFileSync(join(dir, 'full', file), 'utf8');
      expect(text).toContain('/reports/daily');
      expect(text).not.toContain(api.bearer);
    }
  });
});

test('--dry-run sends nothing', async () => {
  const before = api.requestCount();
  const { code, out } = await run(['scan', docs, '--base-url', api.baseUrl, '--dry-run', '--out', 'dry']);
  expect([code, api.requestCount(), existsSync(join(dir, 'dry'))]).toEqual([0, before, false]);
  expect(out).toContain('POST /users');
});

test('refuses to run without --base-url', async () => {
  const { code, err } = await run(['scan', docs]);
  expect(code).toBe(2);
  expect(err).toContain('--base-url');
});

test('exits 2 when the token is refused everywhere', async () => {
  const { code, out } = await run(['scan', docs, '--base-url', api.baseUrl, '--bearer', 'not-the-token', '--include', '/orders*', '--rate', '2000', '--out', 'refused']);
  expect(code).toBe(2);
  expect(out).toContain('refused');
});

test('exits 0 for the endpoint without bugs', async () => {
  const { code } = await run(['scan', docs, '--base-url', api.baseUrl, '--bearer', api.bearer, '--include', 'POST /products', '--rate', '2000', '--fail-on', 'medium', '--out', 'clean']);
  expect(code).toBe(0);
});

test('example requests are enough to find crashes, without a spec', async () => {
  writeFileSync(join(dir, 'shop.http'), `@host = ${api.baseUrl}

### Add a user
POST {{host}}/users
Content-Type: application/json
Authorization: Bearer {{token}}

{ "name": "Ada", "email": "ada@example.com", "age": 36 }

### Read a user
GET {{host}}/users/1
Authorization: Bearer {{token}}
`);
  const { code } = await run(['scan', 'shop.http', '--base-url', api.baseUrl, '--bearer', api.bearer, '--rate', '2000', '--out', 'examples']);
  const { endpoints } = JSON.parse(readFileSync(join(dir, 'examples/report.json'), 'utf8')) as ScanResult;
  const crashes = endpoints.flatMap((e) => e.cases.filter((c) => c.findings.some((f) => f.kind === 'server-error')).map((c) => `${e.endpoint.id}, ${c.name}`));
  expect(crashes).toEqual(expect.arrayContaining(['POST /users, email: null', 'GET /users/{id}, id: an ID that does not exist']));
  expect(code).toBe(1);
}, 60_000);
