import { describe, expect, test } from 'vitest';
import { plan, UsageError } from '../../src/engine.ts';
import type { Method } from '../../src/types.ts';
import { api, body, defaults, idParam, of, run, spec, users, usersApi, type Answer, type Call } from './tiny-api.ts';

const methodsOf = (calls: Call[]) => [...new Set(calls.map((c) => c.method))].sort();

describe('methods', () => {
  test.each([[['GET']], [['POST']], [['DELETE']], [['PUT']], [['DELETE', 'POST']]] as [Method[]][])('only %j is sent, whatever the test', async (methods) => {
    const { baseUrl, calls } = await api(usersApi().handler);
    const result = await run(spec(users), baseUrl, { methods, params: { id: '1' } });
    expect(methodsOf(calls)).toEqual([...methods].sort());
    expect(result.endpoints.map((e) => e.endpoint.method).every((m) => methods.includes(m))).toBe(true);
    expect(result.notTested.join()).toContain('--method');
    const planned = await plan({ ...defaults, docs: spec(users), baseUrl, methods });
    expect(planned.endpoints.flatMap((e) => e.cases.map((c) => c.request.method)).every((m) => methods.includes(m))).toBe(true);
  });

  test('a write without a record to use is skipped, and says how to get one', async () => {
    const { baseUrl, calls } = await api(usersApi().handler);
    const result = await run(spec(users), baseUrl, { methods: ['DELETE'] });
    // The calls themselves hold bodies of a megabyte, which take minutes to compare.
    expect(calls.length).toBe(0);
    expect(of(result, 'DELETE /users/{id}').note).toMatch(/--create-test-data.*--param/);
  });

  test('methods that no endpoint has are refused', async () => {
    await expect(run(spec(users), 'http://127.0.0.1:1', { methods: ['PATCH'] })).rejects.toThrow(/--method/);
  });
});

describe('creating test data', () => {
  test('makes records for a scan of DELETE only, and tests nothing but DELETE', async () => {
    const { handler, records } = usersApi();
    const { baseUrl, calls } = await api(handler);
    const result = await run(spec(users), baseUrl, { methods: ['DELETE'], createTestData: true });
    expect(methodsOf(calls)).toEqual(['DELETE', 'POST']);
    expect(calls.filter((c) => c.method === 'POST').every((c) => c.path === '/users' && typeof c.json.name === 'string')).toBe(true);
    expect(result.endpoints.map((e) => [e.endpoint.id, e.baseline])).toEqual([['DELETE /users/{id}', 'passed']]);
    expect(result.testData).toEqual({ setup: [{ id: 'POST /users' }] });
    expect(records.get(1)).toEqual({ id: 1, name: 'original' });
  });

  const shop = spec({
    '/products': { post: { requestBody: body({ name: { type: 'string' } }, ['name']), responses: {} } },
    '/coupons': { post: { requestBody: body({ name: { type: 'string' } }), responses: {} } },
    '/shops': { post: { requestBody: body({ name: { type: 'string' } }), responses: {} } },
    '/shops/{shopId}/orders': { parameters: [idParam('shopId')], post: { requestBody: body({ productId: { type: 'integer' } }, ['productId']), responses: {} } },
    '/shops/{shopId}/orders/{id}': { parameters: [idParam('shopId'), idParam()], delete: { responses: {} } },
  });
  const shopHandler = ({ method, path, json }: Call): Answer => {
    if (method === 'DELETE') return path === '/shops/5/orders/9' ? [204] : [404];
    if (path === '/products') return [201, { id: 7 }];
    if (path === '/shops') return [201, { id: 5 }];
    return path === '/shops/5/orders' && json?.productId === 7 ? [201, { id: 9 }] : [400, {}];
  };

  test('first makes what the record itself needs, and nothing else', async () => {
    const { baseUrl, calls } = await api(shopHandler);
    const result = await run(shop, baseUrl, { methods: ['DELETE'], createTestData: true });
    expect(of(result, 'DELETE /shops/{shopId}/orders/{id}').baseline).toBe('passed');
    expect(result.testData!.setup.map((s) => s.id).sort()).toEqual(['POST /products', 'POST /shops', 'POST /shops/{shopId}/orders']);
    expect(calls.some((c) => c.path === '/coupons')).toBe(false);
  });

  test('works with --include as well, but --exclude wins', async () => {
    const { baseUrl, calls } = await api(shopHandler);
    const included = await run(shop, baseUrl, { include: ['DELETE *'], createTestData: true });
    expect(included.endpoints[0]!.baseline).toBe('passed');
    calls.length = 0;
    const excluded = await run(shop, baseUrl, { methods: ['DELETE'], exclude: ['POST /shops'], createTestData: true });
    expect(calls.some((c) => c.path === '/shops')).toBe(false);
    expect(excluded.endpoints[0]!.baseline).toBe('skipped');
  });

  test('says when a record could not be made', async () => {
    const { baseUrl } = await api(({ method }) => (method === 'POST' ? [403] : [404]));
    const result = await run(spec(users), baseUrl, { methods: ['DELETE'], createTestData: true });
    expect(result.testData!.setup).toEqual([{ id: 'POST /users', problem: expect.stringContaining('403') }]);
  });

  test('a dry run lists the requests that make records', async () => {
    const planned = await plan({ ...defaults, docs: spec(users), baseUrl: 'http://127.0.0.1:1', methods: ['DELETE'], createTestData: true });
    expect(planned.endpoints.map((e) => [e.id, e.cases[0]!.generator])).toEqual([['POST /users', 'setup'], ['DELETE /users/{id}', 'baseline']]);
    expect(planned.endpoints[0]!.cases).toHaveLength(1);
  });
});

describe('clean-up', () => {
  test('removes every record of a scan of POST only, and no other', async () => {
    const { handler, records } = usersApi();
    const { baseUrl, calls } = await api(handler);
    const result = await run(spec(users), baseUrl, { methods: ['POST'], cleanUp: true });
    expect([...records.keys()]).toEqual([1]);
    expect(methodsOf(calls)).toEqual(['DELETE', 'POST']);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/users/1')).toBe(false);
    expect(result.testData!.cleanUp).toEqual({ removed: calls.filter((c) => c.method === 'DELETE').length, left: [] });
    expect(result.testData!.cleanUp!.removed).toBeGreaterThan(1);
    expect(result.endpoints.map((e) => e.endpoint.id)).toEqual(['POST /users']);
  });

  test('works together with creating test data', async () => {
    const { handler, records } = usersApi();
    const { baseUrl } = await api(handler);
    await run(spec(users), baseUrl, { methods: ['PUT'], createTestData: true, cleanUp: true });
    expect([...records.values()]).toEqual([{ id: 1, name: 'original' }]);
  });

  test('never removes a record that was there before, even if a create returns it', async () => {
    const { baseUrl, calls } = await api(({ method, path }) => (method === 'POST' ? [200, { id: 1 }] : method === 'GET' && path === '/users' ? [200, [{ id: 1 }]] : [204]));
    await run(spec(users), baseUrl, { methods: ['GET', 'POST'], cleanUp: true });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    calls.length = 0;
    // Without a list, only the repeated ID gives it away.
    await run(spec(users), baseUrl, { methods: ['POST'], cleanUp: true });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('removes the newest first, and tries again what was refused', async () => {
    const { handler } = usersApi();
    let refused = false;
    const { baseUrl, calls } = await api((call) => (call.method === 'DELETE' && !refused ? ((refused = true), [409]) : handler(call)));
    const result = await run(spec(users), baseUrl, { methods: ['POST'], cleanUp: true, maxCases: 5 });
    const deleted = calls.filter((c) => c.method === 'DELETE').map((c) => Number(c.path.split('/').pop()));
    expect(deleted.slice(0, -1)).toEqual([...deleted.slice(0, -1)].sort((a, b) => b - a));
    expect(deleted.at(-1)).toBe(deleted[0]);
    expect(result.testData!.cleanUp!.left).toEqual([]);
  });

  test('names what it could not remove, and why', async () => {
    const { handler } = usersApi();
    const { baseUrl } = await api((call) => (call.method === 'DELETE' ? [500] : call.path === '/logs' ? [202] : handler(call)));
    const logs = { '/logs': { post: { requestBody: body({ text: { type: 'string' } }), responses: {} } } };
    const failed = await run(spec({ ...users, ...logs }), baseUrl, { methods: ['POST'], cleanUp: true });
    expect(failed.testData!.cleanUp!.removed).toBe(0);
    expect(failed.testData!.cleanUp!.left).toContainEqual({ what: '/users/101', why: expect.stringContaining('500') });
    expect(failed.testData!.cleanUp!.left).toContainEqual({ what: 'POST /logs', why: expect.stringContaining('no way to remove') });
    const { delete: _delete, ...rest } = users['/users/{id}'];
    const without = await run(spec({ ...users, '/users/{id}': rest }), baseUrl, { methods: ['POST'], cleanUp: true });
    expect(without.testData!.cleanUp!.left[0]).toMatchObject({ what: expect.stringMatching(/^\/users\/\d+$/), why: expect.stringContaining('no DELETE') });
  });

  test('--exclude also holds for clean-up', async () => {
    const { baseUrl, calls } = await api(usersApi().handler);
    const result = await run(spec(users), baseUrl, { methods: ['POST'], exclude: ['DELETE /users/*'], cleanUp: true });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(result.testData!.cleanUp!.left[0]!.why).toContain('excluded');
  });

  test('a cancelled scan is still cleaned up', async () => {
    const { handler, records } = usersApi();
    const stop = new AbortController();
    const { baseUrl } = await api((call, calls) => (calls.length === 12 && stop.abort(), handler(call)));
    const result = await run(spec(users), baseUrl, { cleanUp: true }, undefined, stop.signal);
    expect(result.stoppedEarly).toContain('cancelled');
    // The answer to the request that was under way is lost, and with it the ID.
    expect([...records.keys()].filter((id) => id !== 1).length).toBeLessThanOrEqual(1);
    expect(result.testData!.cleanUp!.removed).toBeGreaterThan(0);
  });

  test('does not claim a record is gone because its DELETE was not found', async () => {
    const { handler } = usersApi();
    const { baseUrl } = await api((call) => (call.method === 'DELETE' ? [404] : handler(call)));
    const result = await run(spec(users), baseUrl, { methods: ['POST'], cleanUp: true });
    expect(result.testData!.cleanUp!.removed).toBe(0);
    expect(result.testData!.cleanUp!.left[0]!.why).toContain('404');
  });

  test('a record that went away with another one counts as removed', async () => {
    const shop = spec({
      '/shops': { post: { requestBody: body({ name: { type: 'string' } }), responses: {} } },
      '/shops/{shopId}': { parameters: [idParam('shopId')], delete: { responses: {} } },
      '/shops/{shopId}/orders': { parameters: [idParam('shopId')], post: { requestBody: body({ note: { type: 'string' } }), responses: {} } },
      '/shops/{shopId}/orders/{id}': { parameters: [idParam('shopId'), idParam()], delete: { responses: {} } },
    });
    const shops = new Map<string, Set<string>>();
    let next = 0;
    const { baseUrl } = await api(({ method, path }) => {
      const [, , shopId, , orderId] = path.split('/');
      if (method === 'POST' && path === '/shops') return shops.set(String(++next), new Set()), [201, { id: next }];
      const orders = shops.get(shopId ?? '');
      if (!orders) return [404];
      if (method === 'POST') return orders.add(String(++next)), [201, { id: next }];
      if (orderId) return orders.has(orderId) ? [409] : [404];
      return shops.delete(shopId!), [204];
    });
    const result = await run(shop, baseUrl, { methods: ['POST'], cleanUp: true, maxCases: 3 });
    expect(shops.size).toBe(0);
    expect(result.testData!.cleanUp!.left).toEqual([]);
  });

  test('gives up when the API has stopped answering', async () => {
    const { handler } = usersApi();
    let deletes = 0;
    const { baseUrl } = await api((call) => (call.method === 'DELETE' ? (deletes++, 'drop') : handler(call)));
    const result = await run(spec(users), baseUrl, { methods: ['POST'], cleanUp: true });
    expect(deletes).toBe(3);
    expect(result.testData!.cleanUp!.left.length).toBeGreaterThan(3);
  });
});

test('a read-only scan cannot create or remove records', async () => {
  for (const option of [{ createTestData: true }, { cleanUp: true }]) await expect(run(spec(users), 'http://127.0.0.1:1', { readOnly: true, ...option })).rejects.toThrow(UsageError);
});
