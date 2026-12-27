import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { credentialsFor, secretsOf } from '../../src/runner/credentials.ts';
import { buildRequest, send } from '../../src/runner/http.ts';
import { RateLimiter } from '../../src/runner/rate-limiter.ts';
import { whyNoConnection } from '../../src/network.ts';
import { redactText, redactResponse } from '../../src/runner/redact.ts';
import { ResourcePool } from '../../src/runner/resource-pool.ts';
import type { Endpoint, Method, RequestPlan, SecurityScheme } from '../../src/types.ts';

test('connection problems are said in words', async () => {
  // Nothing listens on port 1. "localhost" is two addresses, and that error has no message of its own.
  for (const host of ['127.0.0.1', 'localhost']) {
    const { error } = await send({ method: 'GET', url: `http://${host}:1/`, headers: {} }, { timeoutMs: 2000 });
    expect(error).toEqual({ kind: 'network', message: 'Nothing is listening at this address (ECONNREFUSED)' });
  }
  expect(whyNoConnection(Object.assign(new Error('getaddrinfo ENOTFOUND x.invalid'), { code: 'ENOTFOUND' }))).toBe('There is no server with this name (ENOTFOUND)');
  expect(whyNoConnection(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))).toBe('Its security certificate is not trusted: self-signed certificate');
  expect(whyNoConnection(Object.assign(new Error('odd'), { code: 'EODD' }))).toBe('odd (EODD)');
  expect(whyNoConnection(new Error(''))).toBe('The connection failed');
});

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  vi.useRealTimers();
});
async function serve(handler: RequestListener): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const endpoint = (id: string, security: SecurityScheme[][] = [], extra: Partial<Endpoint> = {}): Endpoint => {
  const [method, path] = id.split(' ') as [Method, string];
  const params = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name: name!, in: 'path' as const, required: true, schema: {}, style: 'simple' as const, explode: false }));
  return { id, method, path, params, auth: security.length ? 'required' : 'none', security, responses: {}, certainty: 'spec', ...extra };
};
const plan = (extra: Partial<RequestPlan> = {}): RequestPlan => ({ method: 'GET', path: '/a', pathParams: {}, query: [], headers: {}, credentials: 'valid', ...extra });
const options = { timeoutMs: 2000 };

test('the limiter keeps requests at least 1000 / rate ms apart', async () => {
  vi.useFakeTimers();
  const limiter = new RateLimiter(5);
  const times: number[] = [];
  const start = Date.now();
  const all = (async () => {
    for (let i = 0; i < 4; i++) {
      await limiter.wait();
      times.push(Date.now() - start);
    }
  })();
  await vi.runAllTimersAsync();
  await all;
  expect(times).toEqual([0, 200, 400, 600]);
});

describe('credentials', () => {
  const bearer: SecurityScheme = { type: 'bearer' };
  const key: SecurityScheme = { type: 'apiKey', in: 'header', name: 'X-Shop-Key' };
  const show = (e: Endpoint, credentials: object, mode: 'valid' | 'none' | 'invalid' = 'valid') => credentialsFor(e, credentials, mode).map((c) => [c.in, c.name, c.value]);

  test('the first documented alternative that was supplied in full is used', () => {
    const e = endpoint('GET /a', [[bearer, key], [key]]);
    expect(show(e, { apiKey: 'k' })).toEqual([['header', 'X-Shop-Key', 'k']]);
    expect(show(e, { apiKey: 'k', bearer: 't' })).toEqual([['header', 'authorization', 'Bearer t'], ['header', 'X-Shop-Key', 'k']]);
  });

  test('a header name given by the user wins; keys can also go in the query or a cookie', () => {
    expect(show(endpoint('GET /a', [[key]]), { apiKey: 'k', apiKeyHeader: 'X-Mine' })).toEqual([['header', 'X-Mine', 'k']]);
    expect(show(endpoint('GET /a', [[{ type: 'apiKey', in: 'query', name: 'key' }]]), { apiKey: 'k' })).toEqual([['query', 'key', 'k']]);
    expect(show(endpoint('GET /a', [[{ type: 'apiKey', in: 'cookie', name: 'sid' }]]), { apiKey: 'k' })).toEqual([['header', 'cookie', 'sid=k']]);
  });

  test('without documented security, everything supplied is sent in its usual place', () => {
    expect(show(endpoint('GET /a'), { apiKey: 'k', basic: 'me:pw' })).toEqual([['header', 'authorization', `Basic ${btoa('me:pw')}`], ['header', 'X-API-Key', 'k']]);
    expect(show(endpoint('GET /a'), {})).toEqual([]);
  });

  test('none sends nothing; invalid sends an expired token in the documented place', () => {
    const e = endpoint('GET /a', [[bearer]]);
    expect(show(e, { bearer: 't' }, 'none')).toEqual([]);
    const [[, , value]] = show(e, { bearer: 't' }, 'invalid') as [string[]];
    const payload = JSON.parse(atob(value!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    expect(new Date(payload.exp * 1000).getUTCFullYear()).toBe(2001);
    expect(show(endpoint('GET /a', [[key]]), {}, 'invalid')).toEqual([['header', 'X-Shop-Key', 'faultline-invalid-key']]);
  });
});

describe('requests', () => {
  test('puts every part in its place and escapes it', () => {
    const e = endpoint('POST /shops/{id}');
    const { request } = buildRequest(plan({ method: 'POST', path: '/shops/{id}', pathParams: { id: { value: 'a/b c' } }, query: [['q', "' &x"], ['f[a]', '1']], headers: { 'X-T': '1' }, body: { kind: 'json', mediaType: 'application/json', value: { a: 1 } } }), e, 'http://x.test/v1/', {});
    expect(request).toMatchObject({ method: 'POST', url: "http://x.test/v1/shops/a%2Fb%20c?q='%20%26x&f%5Ba%5D=1", body: '{"a":1}' });
    expect(request.headers).toMatchObject({ 'X-T': '1', 'content-type': 'application/json', accept: 'application/json, */*;q=0.5' });
  });

  test('forms are URL-encoded', () => {
    const { request } = buildRequest(plan({ method: 'POST', body: { kind: 'form', mediaType: 'application/x-www-form-urlencoded', value: { a: 'x y', b: [1, 2] } } }), endpoint('POST /a'), 'http://x', {});
    expect(request.body).toBe('a=x+y&b=1&b=2');
  });

  test('the version shown in reports hides credentials, and the curl command names the variable', () => {
    const e = endpoint('GET /a', [[{ type: 'bearer' }]]);
    const built = buildRequest(plan(), e, 'http://x', { bearer: 's3cret-token' });
    expect(built.request.headers.authorization).toBe('Bearer s3cret-token');
    expect(built.shown.headers.authorization).toBe('***');
    expect(built.curl).toContain('-H "authorization: Bearer $FAULTLINE_BEARER"');
    expect(JSON.stringify([built.shown, built.curl])).not.toContain('s3cret');
    const query = buildRequest(plan(), endpoint('GET /a', [[{ type: 'apiKey', in: 'query', name: 'key' }]]), 'http://x', { apiKey: 's3cret' });
    expect(query.request.url).toBe('http://x/a?key=s3cret');
    expect(query.shown.url).toBe('http://x/a?key=***');
    expect(query.curl).toContain('$FAULTLINE_API_KEY');
  });

  test('curl commands quote what a shell would change', () => {
    const { curl } = buildRequest(plan({ method: 'POST', body: { kind: 'json', mediaType: 'application/json', value: { a: "it's $HOME" } } }), endpoint('POST /a'), 'http://x', {});
    expect(curl).toContain(`--data-raw '{"a":"it'\\''s $HOME"}'`);
  });

  test('curl commands never let text from the docs run in a shell', () => {
    const key = (where: 'query' | 'header' | 'cookie', name: string): SecurityScheme[][] => [[{ type: 'apiKey', in: where, name }]];
    const path = '/a$(id)`id`"\\';
    const curl = (security: SecurityScheme[][]) => buildRequest(plan({ path }), endpoint(`GET ${path}`, security), 'http://x', { apiKey: 's3cret' }).curl;
    expect(curl(key('query', 'k'))).toContain('"http://x/a\\$(id)\\`id\\`\\"\\\\?k=$FAULTLINE_API_KEY"');
    expect(curl(key('header', 'X$(id)'))).toContain('-H "X\\$(id): $FAULTLINE_API_KEY"');
    expect(curl(key('cookie', 's$(id)'))).toContain('-H "cookie: s\\$(id)=$FAULTLINE_API_KEY"');
  });

  test.each([0.5, 1004.9999999999999, 5_000_000_000])('a timeout of %d ms works', async (timeoutMs) => {
    const url = await serve((_req, res) => void res.end('ok'));
    const { response, error } = await send({ method: 'GET', url, headers: {} }, { timeoutMs });
    expect(response?.status ?? error?.kind).toBe(timeoutMs < 1 && error ? 'timeout' : 200);
  });

  test('redirects are reported, not followed', async () => {
    const seen: string[] = [];
    const url = await serve((req, res) => void (seen.push(req.url!), res.writeHead(302, { location: '/other' }).end()));
    const exchange = await send({ method: 'GET', url: `${url}/a`, headers: {} }, options);
    expect(exchange.response).toMatchObject({ status: 302, headers: { location: '/other' } });
    expect(seen).toEqual(['/a']);
  });

  test('bodies are cut at 1 MB, and padding is sent but not kept', async () => {
    let size = 0;
    const url = await serve((req, res) => void (req.on('data', (d: Buffer) => (size += d.length)), req.on('end', () => res.end('x'.repeat(3_000_000)))));
    const exchange = await send({ method: 'POST', url, headers: {}, body: '{}' }, { ...options, padTo: 2_000_000 });
    expect(exchange.response).toMatchObject({ status: 200, truncated: true });
    expect(exchange.response!.body.length).toBe(1_048_576);
    expect([size, exchange.request.body]).toEqual([2_000_000, '{}']);
  });

  test('errors are values, never exceptions', async () => {
    const url = await serve((req, res) => void (req.url === '/drop' ? res.destroy() : undefined));
    expect((await send({ method: 'GET', url: `${url}/drop`, headers: {} }, options)).error?.kind).toBe('network');
    expect((await send({ method: 'GET', url: `${url}/slow`, headers: {} }, { timeoutMs: 100 })).error?.kind).toBe('timeout');
    expect((await send({ method: 'GET', url, headers: { 'x-a': 'line\nbreak' } }, options)).error?.kind).toBe('not-sent');
  });
});

describe('redaction', () => {
  test('hides secrets that come back, secret fields and cookies', () => {
    const secrets = secretsOf({ bearer: 'abc123token', basic: 'me:hunter22' });
    expect(redactText('you sent abc123token', secrets)).toBe('you sent ***');
    expect(redactText('hunter22', secrets)).toBe('***');
    const response = redactResponse({ status: 200, headers: { 'set-cookie': 'sid=9', 'content-type': 'application/json' }, body: '{"accessToken": "x\\"y", "name":"Ada","user_password":"p", "secret": 5}', truncated: false, durationMs: 1 }, secrets);
    expect(response.headers).toEqual({ 'set-cookie': '***', 'content-type': 'application/json' });
    expect(JSON.parse(response.body)).toEqual({ accessToken: '***', name: 'Ada', user_password: '***', secret: '***' });
  });

  test('hides everything below a secret name, and leaves the rest', () => {
    const body = (text: string) => redactResponse({ status: 200, headers: {}, body: text, truncated: false, durationMs: 1 }, []).body;
    expect(JSON.parse(body('{"tokens":["abcd1234"],"list":[{"secret":{"value":"hunter22","on":true}}],"name":"Ada"}'))).toEqual({ tokens: ['***'], list: [{ secret: { value: '***', on: true } }], name: 'Ada' });
    expect(body('{"token": "x", "cut": "o')).toBe('{"token": "***", "cut": "o');
    expect(body('{ "name": "Ada" }')).toBe('{ "name": "Ada" }');
    expect(() => body(`${'['.repeat(400_000)}${']'.repeat(400_000)}`)).not.toThrow();
  });

  test('stays fast on a long text full of quotes', () => {
    const start = performance.now();
    redactResponse({ status: 200, headers: {}, body: JSON.stringify(['"'.repeat(60_000)]), truncated: false, durationMs: 1 }, []);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test('very short secrets do not blank out ordinary text', () => {
    expect(redactText('a banana', secretsOf({ bearer: 'a' }))).toBe('a banana');
  });
});

describe('resource pool', () => {
  const api = ['GET /users', 'POST /users', 'GET /users/{userId}', 'GET /users/{userId}/orders', 'GET /users/{userId}/orders/{id}', 'GET /products/{id}'].map((id) => endpoint(id));
  const answer = (body: unknown, headers = {}) => ({ status: 200, headers, body: JSON.stringify(body), truncated: false, durationMs: 1 });
  const pool = (params = {}) => new ResourcePool(api, params);
  const byId = (id: string) => api.find((e) => e.id === id) ?? endpoint(id);
  const idFor = (p: ResourcePool, id: string, own = false) => p.pathFor(byId(id), own);

  test('finds IDs by parameter name, then the usual names, then Location', () => {
    for (const [body, headers] of [[{ userId: 7, id: 1 }], [{ user_id: 7, id: 1 }], [{ id: 7 }], [{ _id: 7 }], [{ uuid: 7 }], [{ data: { id: 7 } }], [{}, { location: 'http://x/users/7' }]] as [unknown, object?][]) {
      const p = pool();
      p.learn(byId('POST /users'), {}, answer(body, headers));
      expect(idFor(p, 'GET /users/{userId}'), JSON.stringify(body)).toEqual({ userId: '7' });
    }
  });

  test('reads lists at the top or under one property', () => {
    for (const body of [[{ id: 3 }, { id: 4 }], { items: [{ id: 3 }], total: 1 }]) {
      const p = pool();
      p.learn(byId('GET /users'), {}, answer(body));
      expect(idFor(p, 'GET /users/{userId}')).toEqual({ userId: '3' });
      expect(idFor(p, 'DELETE /users/{userId}', true)).toBeUndefined();
    }
  });

  test('a nested record keeps the parent it belongs to', () => {
    const p = pool();
    p.learn(byId('POST /users'), {}, answer({ id: 1 }));
    p.learn(byId('POST /users'), {}, answer({ id: 2 }));
    p.learn(byId('POST /users/{userId}/orders'), { userId: '2' }, answer({ id: 50 }));
    expect(idFor(p, 'GET /users/{userId}/orders/{id}')).toEqual({ userId: '2', id: '50' });
  });

  test('deleted records are not used again', () => {
    const p = pool();
    p.learn(byId('POST /users'), {}, answer({ id: 1 }));
    p.learn(byId('POST /users'), {}, answer({ id: 2 }));
    const first = idFor(p, 'DELETE /users/{userId}', true)!;
    p.forget('/users/{userId}', first);
    expect(idFor(p, 'DELETE /users/{userId}', true)).toEqual({ userId: '2' });
  });

  test('deleting a nested record leaves the one with the same ID under another parent', () => {
    const p = pool();
    for (const userId of ['1', '2']) p.learn(byId('POST /users/{userId}/orders'), { userId }, answer({ id: 5 }));
    p.forget('/users/{userId}/orders/{id}', { userId: '2', id: '5' });
    expect(idFor(p, 'GET /users/{userId}/orders/{id}')).toEqual({ userId: '1', id: '5' });
  });

  test('a Location that cannot be decoded is used as it is', () => {
    const p = pool();
    p.learn(byId('POST /users'), {}, answer({}, { location: '/users/50%' }));
    expect(idFor(p, 'GET /users/{userId}')).toEqual({ userId: '50%' });
  });

  test('--param wins, can name its path, and counts as allowed for writes', () => {
    expect(idFor(pool({ '/users:userId': '9' }), 'DELETE /users/{userId}', true)).toEqual({ userId: '9' });
    expect(idFor(pool({ '/users:id': '9' }), 'GET /products/{id}')).toBeUndefined();
  });

  test('a field named after another collection gets an ID from it', () => {
    const p = pool({ regionId: 'eu' });
    p.learn(byId('POST /users'), {}, answer({ id: 12 }));
    expect([p.reference('userId'), p.reference('user_id'), p.reference('regionId'), p.reference('name')]).toEqual([12, 12, 'eu', undefined]);
  });
});
