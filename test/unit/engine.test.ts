import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { plan, scan, UsageError } from '../../src/engine.ts';
import { exitCode } from '../../src/reporter/summary.ts';
import type { ScanEvent, ScanOptions, ScanResult } from '../../src/types.ts';

interface Call { method: string; path: string; query: string; body: string; json?: any; auth?: string; type?: string }
type Answer = [status: number, body?: unknown, headers?: Record<string, string>] | 'drop';

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});
/** A tiny API. Returns its address and every request it saw. */
async function api(handler: (call: Call, calls: Call[]) => Answer): Promise<{ baseUrl: string; calls: Call[] }> {
  const calls: Call[] = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const [path, query = ''] = req.url!.split('?');
      const call: Call = { method: req.method!, path: path!, query, body, type: req.headers['content-type'], auth: req.headers.authorization } as Call;
      try {
        call.json = JSON.parse(body);
      } catch {
        // Not JSON.
      }
      calls.push(call);
      const answer = handler(call, calls);
      if (answer === 'drop') return void res.destroy();
      const [status, value, headers = {}] = answer;
      res.writeHead(status, { ...(value === undefined ? {} : { 'content-type': 'application/json' }), ...headers }).end(value === undefined ? '' : JSON.stringify(value));
    });
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'integer' } });
const body = (properties: object, required: string[] = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', required, properties } } } });
const spec = (paths: object, extra: object = {}) => ({ name: 'spec.json', text: JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths, ...extra }) });
const ok = { 200: { description: 'ok' } };
const defaults: Omit<ScanOptions, 'docs' | 'baseUrl'> = { credentials: {}, rate: 5000, timeoutMs: 1000, maxCases: 200, readOnly: false, include: [], exclude: [], params: {}, otherIds: {} };
const run = (docs: ScanOptions['docs'], baseUrl: string, options: Partial<ScanOptions> = {}, onEvent?: (e: ScanEvent) => void, signal?: AbortSignal) =>
  scan({ ...defaults, docs, baseUrl, ...options }, onEvent, signal, { sleep: async () => {} });
const of = (result: ScanResult, id: string) => result.endpoints.find((e) => e.endpoint.id === id)!;
const kinds = (result: ScanResult) => result.endpoints.flatMap((e) => e.cases.flatMap((c) => c.findings.map((f) => `${e.endpoint.id} ${f.kind} ${f.status}`)));

const users = {
  '/users': { get: { responses: {} }, post: { requestBody: body({ name: { type: 'string' }, age: { type: 'integer', minimum: 0 } }, ['name']), responses: {} } },
  '/users/{id}': { parameters: [idParam()], get: { responses: {} }, put: { requestBody: body({ name: { type: 'string' } }), responses: {} }, delete: { responses: {} } },
};
/** A correct users API that starts with record 1. */
function usersApi() {
  const records = new Map<number, any>([[1, { id: 1, name: 'original' }]]);
  let next = 100;
  return {
    records,
    handler: ({ method, path, body: text, json, type }: Call): Answer => {
      const id = /^\/users\/(\d+)$/.exec(path)?.[1];
      if (method === 'POST' && path === '/users') {
        if (!json || type !== 'application/json' || typeof json.name !== 'string' || (json.age !== undefined && !(Number.isInteger(json.age) && json.age >= 0))) return [400, { error: 'bad' }];
        records.set(++next, { ...json, id: next });
        return [201, records.get(next)];
      }
      if (method === 'GET' && path === '/users') return [200, [...records.values()]];
      if (path === '/users') return [405];
      if (path.startsWith('/users/') && !id) return [404];
      const record = records.get(Number(id));
      if (!record) return [404];
      if (method === 'GET') return [200, record];
      if (method === 'DELETE') return records.delete(Number(id)), [204];
      if (method === 'PUT') {
        if (!json || typeof json !== 'object' || Array.isArray(json) || type !== 'application/json' || (json.name !== undefined && typeof json.name !== 'string')) return [400, { error: text.slice(0, 5) }];
        return [200, Object.assign(record, json, { id: Number(id) })];
      }
      return [405];
    },
  };
}

describe('real records', () => {
  test('a correct API gets no findings, and records that existed before are untouched', async () => {
    const { handler, records } = usersApi();
    const { baseUrl, calls } = await api(handler);
    const result = await run(spec(users), baseUrl);
    expect(kinds(result)).toEqual([]);
    expect(result.endpoints.map((e) => [e.endpoint.id, e.baseline])).toEqual([['GET /users', 'passed'], ['POST /users', 'passed'], ['GET /users/{id}', 'passed'], ['PUT /users/{id}', 'passed'], ['DELETE /users/{id}', 'passed']]);
    expect(records.get(1)).toEqual({ id: 1, name: 'original' });
    expect(calls.some((c) => ['PUT', 'DELETE'].includes(c.method) && c.path === '/users/1')).toBe(false);
    expect(exitCode(result, 'high')).toBe(0);
  });

  test('a write to an odd ID is only sent if a GET says it does not exist', async () => {
    const { handler } = usersApi();
    // This API reads "1.5" as 1, as parseInt would.
    const { baseUrl, calls } = await api((call) => handler({ ...call, path: call.path.replace(/^\/users\/(\d+)\.\d+$/, '/users/$1') }));
    const result = await run(spec(users), baseUrl);
    expect(calls.some((c) => c.method !== 'GET' && c.path === '/users/1.5')).toBe(false);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/users/2147483000')).toBe(true);
    expect(of(result, 'DELETE /users/{id}').cases.find((c) => c.name.includes('decimal'))).toMatchObject({ outcome: 'inconclusive', note: expect.stringContaining('does not exist') });
  });

  test('without a record of its own, a write is skipped with advice', async () => {
    const { baseUrl, calls } = await api(({ method }) => (method === 'GET' ? [200, [{ id: 1 }]] : [200, {}]));
    const { post: _post, ...list } = users['/users'];
    const docs = spec({ '/users': list, '/users/{id}': users['/users/{id}'], '/settings': { put: { requestBody: body({}), responses: {} } } });
    const result = await run(docs, baseUrl);
    expect(of(result, 'DELETE /users/{id}')).toMatchObject({ baseline: 'skipped', note: expect.stringContaining('--param') });
    expect(of(result, 'PUT /settings')).toMatchObject({ baseline: 'skipped', note: expect.stringContaining('existing data') });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const own = await run(docs, baseUrl, { params: { id: '55' }, include: ['PUT /users/*'] });
    expect(of(own, 'PUT /users/{id}').baseline).toBe('passed');
    expect(calls.some((c) => c.method === 'PUT' && c.path === '/users/55')).toBe(true);
  });

  test('fields that name another collection get a real ID', async () => {
    const { baseUrl, calls } = await api(({ method, path, json }) => {
      if (path === '/products') return [201, { id: 'p-7' }];
      if (method === 'POST') return json?.productId === 'p-7' ? [201, { id: 1 }] : [400, {}];
      return [404];
    });
    const docs = spec({
      '/orders': { post: { requestBody: body({ productId: { type: 'string' } }, ['productId']), responses: {} } },
      '/products': { post: { requestBody: body({ name: { type: 'string' } }), responses: {} } },
    });
    const result = await run(docs, baseUrl);
    expect(of(result, 'POST /orders').baseline).toBe('passed');
    expect(calls.findIndex((c) => c.path === '/products')).toBe(0);
  });

  test('--param that fits several paths is refused, and can name its path', async () => {
    const docs = spec({ '/users/{id}': users['/users/{id}'], '/shops/{id}': { parameters: [idParam()], get: { responses: {} } } });
    await expect(run(docs, 'http://127.0.0.1:1', { params: { id: '5' } })).rejects.toThrow(UsageError);
    const { baseUrl, calls } = await api(() => [200, {}]);
    await run(docs, baseUrl, { params: { '/shops:id': '5' }, include: ['GET *'] });
    expect(calls.some((c) => c.path === '/shops/5')).toBe(true);
  });
});

describe('the valid request', () => {
  test('is retried with only the required fields, then with the documented examples', async () => {
    const { baseUrl } = await api(({ json }) => (json?.note === undefined && json?.name !== undefined ? [200, {}] : [400, {}]));
    const required = await run(spec({ '/a': { post: { requestBody: body({ name: { type: 'string' }, note: { type: 'string' } }, ['name']), responses: {} } } }), baseUrl);
    expect(of(required, 'POST /a').baseline).toBe('passed');
    server!.close();
    const second = await api(({ json }) => (json?.city === 'Oslo' ? [200, {}] : [422, {}]));
    const example = await run(spec({ '/a': { post: { requestBody: body({ city: { type: 'string', example: 'Oslo' } }, ['city']), responses: {} } } }), second.baseUrl);
    expect(of(example, 'POST /a').baseline).toBe('passed');
  });

  test.each([404, 409])('falls back to the documented example when made-up references are refused with %i', async (refusal) => {
    const { baseUrl } = await api(({ json }) => (json?.shopId === 'shop-1' ? [200, {}] : [refusal, {}]));
    const docs = spec({ '/orders': { post: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['shopId'], properties: { shopId: { type: 'string' } } }, example: { shopId: 'shop-1' } } } }, responses: {} } } });
    expect(of(await run(docs, baseUrl), 'POST /orders').baseline).toBe('passed');
  });

  test('if it is refused, passing cases are inconclusive but crashes still count', async () => {
    const { baseUrl } = await api(({ json, body: text }) => (text && json === undefined ? [500, {}] : [400, {}]));
    const result = await run(spec({ '/a': { post: { requestBody: body({ n: { type: 'integer', minimum: 1 } }, ['n']), responses: {} } } }), baseUrl);
    const { baseline, cases } = of(result, 'POST /a');
    expect(baseline).toBe('failed');
    expect(kinds(result).sort()).toEqual(['POST /a baseline-failed needs-review', 'POST /a server-error confirmed']);
    expect(cases.some((c) => c.outcome === 'pass')).toBe(false);
    expect(exitCode(result, 'high')).toBe(1);
  });

  test('if it crashes, that is the only finding', async () => {
    const { baseUrl, calls } = await api(() => [500, {}]);
    const result = await run(spec({ '/a': { post: { requestBody: body({ n: { type: 'integer' } }), responses: {} } } }), baseUrl);
    expect(kinds(result)).toEqual(['POST /a server-error confirmed']);
    expect(calls).toHaveLength(2);
  });

  test('a guessed ID that is not found is not called a failure', async () => {
    const { baseUrl } = await api(() => [404, {}]);
    const result = await run(spec({ '/users/{id}': { parameters: [idParam()], get: { responses: {} } } }), baseUrl);
    expect(of(result, 'GET /users/{id}')).toMatchObject({ baseline: 'failed', note: expect.stringContaining('--param') });
    expect(kinds(result)).toEqual([]);
    expect(exitCode(result, 'high')).toBe(2);
  });

  test('a redirect points at the base URL', async () => {
    const { baseUrl } = await api(() => [301, undefined, { location: 'https://x.test/a' }]);
    const result = await run(spec({ '/a': { get: { responses: ok } } }), baseUrl);
    expect(of(result, 'GET /a').note).toContain('base URL');
  });
});

describe('credentials', () => {
  const secured = spec({ '/a': { get: { parameters: [{ name: 'n', in: 'query', schema: { type: 'integer' } }], responses: {} } }, '/b': { get: { responses: {} } } }, { security: [{ b: [] }], components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } } });

  test('auth cases run last, after every other case', async () => {
    const { baseUrl, calls } = await api(({ auth }) => (auth === 'Bearer good-token' ? [200, {}] : [401, {}]));
    const result = await run(secured, baseUrl, { credentials: { bearer: 'good-token' } });
    const firstBad = calls.findIndex((c) => c.auth !== 'Bearer good-token');
    expect(calls.slice(firstBad)).toHaveLength(4);
    expect(calls.slice(firstBad).every((c) => c.auth !== 'Bearer good-token')).toBe(true);
    expect(result.credentialsRefused).toBe(false);
    expect(JSON.stringify(result)).not.toContain('good-token');
  });

  test('without credentials the other cases are skipped, with a hint', async () => {
    const { baseUrl, calls } = await api(() => [401, {}]);
    const result = await run(secured, baseUrl);
    expect(of(result, 'GET /a')).toMatchObject({ baseline: 'failed', note: expect.stringContaining('credentials') });
    expect(calls.filter((c) => c.path === '/a')).toHaveLength(3);
    expect(kinds(result)).toEqual([]);
  });

  test('credentials that are refused everywhere are reported, and the exit code is 2', async () => {
    const { baseUrl } = await api(() => [401, {}]);
    const result = await run(secured, baseUrl, { credentials: { bearer: 'expired-token' } });
    expect(result.credentialsRefused).toBe(true);
    expect(exitCode(result, 'high')).toBe(2);
  });
});

describe('when things go wrong', () => {
  const search = spec({ '/s': { get: { parameters: [{ name: 'n', in: 'query', schema: { type: 'integer' } }], responses: {} } } });

  test('a crash that does not happen again needs review', async () => {
    let crashed = false;
    const { baseUrl } = await api(({ query }) => (query === 'n=0' && !crashed ? ((crashed = true), [500, {}]) : [200, {}]));
    const result = await run(search, baseUrl, { maxCases: 500 });
    const finding = of(result, 'GET /s').cases.find((c) => c.name.startsWith('n: 0'))!.findings[0]!;
    expect(finding).toMatchObject({ kind: 'server-error', status: 'needs-review', explanation: expect.stringContaining('again') });
  });

  test('429 is retried twice, then inconclusive', async () => {
    let refused = 0;
    const { baseUrl, calls } = await api(({ query }) => (query === 'n=0' ? [429, {}, { 'retry-after': '1' }] : query === 'n=-1' && refused++ < 2 ? [429, {}] : [200, {}]));
    const result = await run(search, baseUrl);
    expect(calls.filter((c) => c.query === 'n=0')).toHaveLength(3);
    const outcome = (start: string) => of(result, 'GET /s').cases.find((c) => c.name.startsWith(start))!.outcome;
    expect([outcome('n: 0'), outcome('n: -1')]).toEqual(['inconclusive', 'pass']);
  });

  test('one dropped request is a finding; the scan goes on', async () => {
    const { baseUrl } = await api(({ query }) => (query === 'n=0' ? 'drop' : [200, {}]));
    const result = await run(search, baseUrl);
    expect(kinds(result).filter((k) => k.includes('no-response'))).toEqual(['GET /s no-response confirmed']);
    expect(result.stoppedEarly).toBeUndefined();
  });

  test('if the API stops answering, the first request that failed is named and a partial result is returned', async () => {
    let down = false;
    const { baseUrl } = await api(({ query }) => (query === 'n=0' || down ? ((down = true), 'drop') : [200, {}]));
    const result = await run(search, baseUrl);
    expect(result.stoppedEarly).toContain('stopped answering');
    expect(kinds(result).filter((k) => /api-down|no-response/.test(k))).toEqual(['GET /s api-down needs-review']);
    expect(of(result, 'GET /s').cases.find((c) => c.findings.some((f) => f.kind === 'api-down'))!.name).toContain('n: 0');
    expect(exitCode(result, 'never')).toBe(2);
  });

  test('an API that never answers is unreachable, not broken', async () => {
    const result = await run(search, 'http://127.0.0.1:1');
    expect(result.stoppedEarly).toContain('Could not reach');
    expect(kinds(result)).toEqual([]);
    expect(exitCode(result, 'high')).toBe(2);
  });

  test('cancelling stops at once and keeps what was done', async () => {
    const controller = new AbortController();
    const { baseUrl, calls } = await api(() => (calls.length === 3 && controller.abort(), [200, {}]));
    const result = await run(search, baseUrl, {}, undefined, controller.signal);
    expect(result.stoppedEarly).toContain('cancelled');
    expect(calls.length).toBeLessThanOrEqual(4);
  });
});

describe('choosing what to send', () => {
  test('--read-only sends only GET and HEAD', async () => {
    const { baseUrl, calls } = await api(usersApi().handler);
    const result = await run(spec(users), baseUrl, { readOnly: true });
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(['GET']));
    expect(of(result, 'POST /users')).toMatchObject({ baseline: 'skipped', note: expect.stringContaining('read-only') });
  });

  test('--include and --exclude match the method and path, and exclude wins', async () => {
    const { baseUrl } = await api(usersApi().handler);
    const ids = async (options: Partial<ScanOptions>) => (await run(spec(users), baseUrl, options)).endpoints.map((e) => e.endpoint.id);
    expect(await ids({ include: ['/users'] })).toEqual(['GET /users', 'POST /users']);
    expect(await ids({ include: ['GET *'], exclude: ['*{id}*'] })).toEqual(['GET /users']);
    await expect(ids({ include: ['/nothing'] })).rejects.toThrow(UsageError);
  });

  test("another user's IDs are only tried when given, and otherwise listed as not tested", async () => {
    const { baseUrl } = await api(({ path }) => [200, path === '/o/77' ? { id: 77 } : { id: 1 }]);
    const docs = spec({ '/o': { get: { responses: {} } }, '/o/{id}': { parameters: [idParam()], get: { security: [{ k: [] }], responses: {} } } }, { components: { securitySchemes: { k: { type: 'http', scheme: 'bearer' } } } });
    expect((await run(docs, baseUrl)).notTested.join()).toContain('--other-id');
    expect(kinds(await run(docs, baseUrl, { otherIds: { id: '77' } }))).toContain('GET /o/{id} possible-idor needs-review');
  });

  test('the same undocumented status is reported once per endpoint', async () => {
    const { baseUrl } = await api(({ query }) => (query ? [418, {}] : [200, {}]));
    const result = await run(spec({ '/s': { get: { parameters: [{ name: 'n', in: 'query', schema: { type: 'integer' } }], responses: ok } } }), baseUrl);
    expect(kinds(result).filter((k) => k.includes('undocumented-status'))).toHaveLength(1);
  });

  test('a base URL without the path of the documented server gives a warning', async () => {
    const { baseUrl } = await api(() => [404]);
    const result = await run(spec({ '/a': { get: { responses: {} } } }, { servers: [{ url: 'https://api.test/v1' }] }), baseUrl);
    expect(result.api.warnings.join()).toContain('/v1');
  });

  test('a missing or odd base URL is refused', async () => {
    for (const baseUrl of ['', 'localhost:3000', 'ftp://x']) await expect(run(spec(users), baseUrl)).rejects.toThrow(UsageError);
  });

  test('events tell the story of the scan', async () => {
    const { baseUrl } = await api(usersApi().handler);
    const events: ScanEvent[] = [];
    const result = await run(spec(users), baseUrl, {}, (e) => events.push(e));
    expect(events[0]).toEqual({ type: 'started', endpoints: result.endpoints.map((e) => e.endpoint.id) });
    expect(events.at(-1)).toEqual({ type: 'finished', result });
    const cases = events.filter((e) => e.type === 'case').length;
    expect(cases).toBe(result.summary.casesRun);
    expect(events.reduce((n, e) => n + (e.type === 'endpoint' ? e.plannedCases : 0), 0)).toBe(cases);
  });
});

test('a dry run lists every request and sends none', async () => {
  const { baseUrl, calls } = await api(() => [200, {}]);
  const planned = await plan({ ...defaults, docs: spec(users), baseUrl, credentials: { bearer: 'top-secret' } });
  expect(calls).toEqual([]);
  const get = planned.endpoints.find((e) => e.id === 'GET /users/{id}')!;
  expect(get.cases[0]).toMatchObject({ name: 'valid request', request: { method: 'GET', url: `${baseUrl}/users/1` }, note: expect.stringContaining('real scan') });
  expect(planned.endpoints.every((e) => e.cases.length > (e.id === 'GET /users' ? 0 : 1))).toBe(true);
  expect(JSON.stringify(planned)).not.toContain('top-secret');
});

describe('logins and addresses', () => {
  const secured = (name: string, where = 'header') =>
    spec({ '/a': { get: { parameters: [{ name, in: where, required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' }, 401: { description: 'no' } } } } }, { security: [{ k: [] }], components: { securitySchemes: { k: { type: 'apiKey', in: where, name: where === 'header' ? 'X-API-Key' : 'key' } } } });

  test.each([['X-API-Key', 'header'], ['x-api-key', 'header'], ['key', 'query']])('a key that is also listed as the parameter %s in the %s is sent once, and only as a login', async (name, where) => {
    const seen: string[] = [];
    const { baseUrl } = await api(({ query }) => [query === 'key=realkey' || seen.at(-1) === 'realkey' ? 200 : 401, {}]);
    server!.prependListener('request', (req) => void seen.push(String(req.headers['x-api-key'])));
    const result = await run(secured(name, where), baseUrl, { credentials: { apiKey: 'realkey' } });
    expect([of(result, 'GET /a').baseline, kinds(result)]).toEqual(['passed', []]);
  });

  test('a key in a redirect does not reach the report', async () => {
    const { baseUrl } = await api(({ query }) => [301, undefined, { location: `https://x.test/a?${query}` }]);
    const result = await run(secured('key', 'query'), baseUrl, { credentials: { apiKey: 'realkey' } });
    expect(of(result, 'GET /a').note).toContain('https://x.test/a?key=***');
    expect(JSON.stringify(result)).not.toContain('realkey');
  });

  test('a base URL with a password is refused, without repeating it', async () => {
    const error = await run(spec({ '/a': { get: { responses: ok } } }), 'http://admin:hunter22@localhost:1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(JSON.stringify(error) + (error as Error).message).not.toContain('hunter22');
  });
});

test('a status seen only in a discarded first try is still reported later', async () => {
  const { baseUrl } = await api(({ json }) => (json && typeof json.name === 'string' && json.nick === undefined ? [201, {}] : [400, {}]));
  const result = await run(spec({ '/a': { post: { requestBody: body({ name: { type: 'string' }, nick: { type: 'string' } }, ['name']), responses: { 201: { description: 'made' } } } } }), baseUrl);
  expect(of(result, 'POST /a').baseline).toBe('passed');
  expect(kinds(result)).toContain('POST /a undocumented-status confirmed');
});
