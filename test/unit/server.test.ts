import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { startUi, type UiServer } from '../../src/server/index.ts';
import type { ScanEvent } from '../../src/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'faultline-ui-'));
writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Faultline</title>');
let ui: UiServer;
let origin: string;
let token: string;
beforeEach(async () => {
  ui = await startUi({ uiDir: dir });
  const url = new URL(ui.url);
  [origin, token] = [url.origin, url.hash.replace('#token=', '')];
});
afterEach(() => ui.close());

const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-faultline-token': token, ...headers }, body: JSON.stringify(body) });
const sample = async () => (await (await post('/api/sample')).json()) as { docs: { name: string; text: string }; baseUrl: string; bearer: string; otherIds: Record<string, string> };
const options = (s: Awaited<ReturnType<typeof sample>>, extra = {}) => ({ docs: s.docs, baseUrl: s.baseUrl, credentials: { bearer: s.bearer }, rate: 1000, timeoutMs: 5000, maxCases: 200, readOnly: false, include: [], exclude: [], params: {}, otherIds: {}, ...extra });
const events = async (response: Response) => (await response.text()).trim().split('\n').map((line) => JSON.parse(line) as ScanEvent | { type: 'error'; error: string });
/** fetch() does not allow a Host header, so this goes one level lower. */
const raw = (headers: Record<string, string>, path = '/api/sample', method = 'POST') =>
  new Promise<number>((done, failed) => request(`${origin}${path}`, { method, headers }, (res) => void (res.resume(), done(res.statusCode!))).on('error', failed).end());

describe('who may use it', () => {
  test('only this machine can reach it, and the token is long and in the fragment', () => {
    expect(new URL(ui.url).hostname).toBe('127.0.0.1');
    expect(token.length).toBeGreaterThanOrEqual(32);
  });

  test.each(['/api/inspect', '/api/plan', '/api/scan', '/api/sample'])('%s refuses a missing or wrong token', async (path) => {
    expect((await post(path, {}, { 'x-faultline-token': '' })).status).toBe(403);
    expect((await post(path, {}, { 'x-faultline-token': 'x'.repeat(token.length) })).status).toBe(403);
  });

  test('reports need the token too', async () => expect((await fetch(`${origin}/api/report/html`)).status).toBe(403));

  test('refuses a foreign Host, even for the page, so that a rebound name cannot reach it', async () => {
    expect(await raw({ 'x-faultline-token': token, host: 'evil.example' })).toBe(403);
    expect(await raw({ host: 'evil.example' }, '/', 'GET')).toBe(403);
    expect(await raw({ host: new URL(origin).host }, '/', 'GET')).toBe(200);
  });

  test('refuses a foreign Origin, and accepts its own', async () => {
    expect(await raw({ 'x-faultline-token': token, origin: 'https://evil.example' })).toBe(403);
    expect(await raw({ 'x-faultline-token': token, origin: 'null' })).toBe(403);
    expect(await raw({ 'x-faultline-token': token, origin })).toBe(200);
  });

  test('the page may only load its own files and may not be framed', async () => {
    const policy = (await fetch(origin)).headers.get('content-security-policy')!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('unsafe-eval');
  });
});

describe('reading docs', () => {
  test('describes the endpoints without their schemas', async () => {
    const { docs } = await sample();
    const api = (await (await post('/api/inspect', { docs })).json()) as { title: string; endpoints: object[]; document?: unknown };
    expect(api.title).toBe('Faultline sample shop');
    expect(api.document).toBeUndefined();
    expect(api.endpoints).toContainEqual({ id: 'DELETE /users/{id}', summary: 'Delete a user', auth: 'required', certainty: 'spec' });
  });

  test.each(['/etc/hosts', './package.json', 'file:///etc/hosts'])('never reads %s from this machine', async (docs) => {
    const response = await post('/api/inspect', { docs });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('http') });
  });

  test('an uploaded spec cannot pull in files from this machine', async () => {
    writeFileSync(join(dir, 'secret.json'), '{"type":"object","title":"TOP-SECRET"}');
    const text = JSON.stringify({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: { '/a': { post: { requestBody: { content: { 'application/json': { schema: { $ref: join(dir, 'secret.json') } } } }, responses: {} } } } });
    const response = await post('/api/plan', { ...options(await sample()), docs: { name: 'x.json', text } });
    expect(await response.text()).not.toContain('TOP-SECRET');
  });

  test('unreadable docs give a message and a next step', async () => {
    const response = await post('/api/inspect', { docs: { name: 'x.txt', text: 'hello' } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String), suggestion: expect.any(String) });
  });

  test.each([[{}], [{ docs: 5 }], [{ docs: { name: 'x' } }], [[]]])('odd input %j is refused, not a crash', async (body) => expect((await post('/api/inspect', body)).status).toBe(400));
});

describe('scanning', () => {
  test('streams progress, then serves the three reports', async () => {
    const s = await sample();
    expect((await fetch(`${origin}/api/report/html`, { headers: { 'x-faultline-token': token } })).status).toBe(404);
    const all = await events(await post('/api/scan', options(s, { include: ['*/products*'] })));
    expect(all[0]).toMatchObject({ type: 'started' });
    expect(all.at(-1)).toMatchObject({ type: 'finished', result: { summary: { high: 0 } } });
    expect(JSON.stringify(all)).not.toContain(s.bearer);
    for (const [format, type] of [['html', 'text/html'], ['md', 'text/markdown'], ['json', 'application/json']]) {
      const report = await fetch(`${origin}/api/report/${format}`, { headers: { 'x-faultline-token': token } });
      expect([report.status, report.headers.get('content-type'), report.headers.get('content-disposition')]).toEqual([200, expect.stringContaining(type!), expect.stringContaining('attachment')]);
      expect(await report.text()).toContain('/products');
    }
    const path = process.env.PATH;
    try {
      process.env.PATH = '/nowhere';
      const pdf = await fetch(`${origin}/api/report/pdf`, { headers: { 'x-faultline-token': token } });
      expect([pdf.status, await pdf.json()]).toEqual([400, { error: expect.stringContaining('LaTeX'), suggestion: expect.stringContaining('Tectonic') }]);
    } finally {
      process.env.PATH = path;
    }
    expect((await fetch(`${origin}/api/report/exe`, { headers: { 'x-faultline-token': token } })).status).toBe(404);
  });

  test('a plan lists requests and hides the token', async () => {
    const s = await sample();
    const text = await (await post('/api/plan', options(s))).text();
    expect(JSON.parse(text)).toMatchObject({ endpoints: expect.arrayContaining([expect.objectContaining({ id: 'POST /users' })]) });
    expect(JSON.parse(text).api.document).toBeUndefined();
    expect(text).not.toContain(s.bearer);
  });

  test('refuses an address that looks like production until that is confirmed', async () => {
    const s = await sample();
    const production = options(s, { baseUrl: 'https://api.example.invalid' });
    const refused = await post('/api/scan', production);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining('production') });
    const all = await events(await post('/api/scan', { ...production, confirmedProduction: true }));
    expect(all.at(-1)).toMatchObject({ type: 'finished', result: { stoppedEarly: expect.stringContaining('Could not reach') } });
  }, 30_000);

  test('runs one scan at a time, and stops when the page goes away', async () => {
    const s = await sample();
    const page = new AbortController();
    const slow = await fetch(`${origin}/api/scan`, { method: 'POST', signal: page.signal, headers: { 'content-type': 'application/json', 'x-faultline-token': token }, body: JSON.stringify(options(s, { rate: 2 })) });
    expect((await post('/api/scan', options(s))).status).toBe(409);
    page.abort();
    await slow.body?.cancel().catch(() => {});
    await expect.poll(async () => (await post('/api/scan', options(s, { include: ['GET /users'] }))).status, { timeout: 5000 }).toBe(200);
  });

  test('stopping a scan keeps what was found so far', async () => {
    const s = await sample();
    const response = await post('/api/scan', options(s, { rate: 2 }));
    expect((await post('/api/stop')).status).toBe(204);
    const all = await events(response);
    expect(all.at(-1)).toMatchObject({ type: 'finished', result: { stoppedEarly: expect.stringContaining('cancelled') } });
  });

  test.each([{ rate: 0 }, { rate: 'x' }, { baseUrl: 5 }, { include: 'all' }, { params: { id: 5 } }, { credentials: { bearer: 5 } }, { maxCases: -1 }, { timeoutMs: null }])('bad option %j is refused', async (bad) => {
    expect((await post('/api/scan', options(await sample(), bad))).status).toBe(400);
  });

  test('bad options are reported before the stream starts', async () => {
    const response = await post('/api/scan', options(await sample(), { include: ['/nothing'] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('No endpoint') });
  });
});

test('test data is made and removed, and odd methods are refused', async () => {
  const s = await sample();
  const all = await events(await post('/api/scan', options(s, { methods: ['DELETE'], createTestData: true, cleanUp: true })));
  expect(all.some((e) => e.type === 'cleaning')).toBe(true);
  const last = all.at(-1) as Extract<ScanEvent, { type: 'finished' }>;
  expect(last.result.testData).toMatchObject({ setup: [{ id: 'POST /users' }], cleanUp: { left: [] } });
  expect((await post('/api/plan', options(s, { methods: ['FETCH'] }))).status).toBe(400);
});
