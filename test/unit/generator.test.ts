import { describe, expect, test } from 'vitest';
import { buildBaseline } from '../../src/generator/baseline.ts';
import { checkRequest } from '../../src/generator/check.ts';
import { generateCases, GENERATORS, type GenerateOptions } from '../../src/generator/index.ts';
import { SchemaRegistry } from '../../src/schema/registry.ts';
import { fill, sample } from '../../src/schema/sample.ts';
import type { Endpoint, Param, RequestPlan, Schema, TestCase } from '../../src/types.ts';

const registry = new SchemaRegistry({});
const param = (name: string, where: Param['in'], schema: Schema, required = where === 'path'): Param => ({ name, in: where, required, schema, style: where === 'query' ? 'form' : 'simple', explode: where === 'query' });
const endpoint = (id: string, extra: Partial<Endpoint> = {}): Endpoint => {
  const [method, path] = id.split(' ') as [Endpoint['method'], string];
  return { id, method, path, params: [], auth: 'none', security: [], responses: {}, certainty: 'spec', ...extra };
};
const withBody = (properties: Record<string, Schema>, required: string[] = [], extra: Record<string, unknown> = {}) =>
  endpoint('POST /things', { body: { required: true, mediaType: 'application/json', schema: { type: 'object', required, properties, ...extra } } });

function baselineOf(e: Endpoint, options = {}): RequestPlan {
  const built = buildBaseline(e, registry, options);
  if ('reason' in built) throw new Error(built.reason);
  return built.plan;
}
const generate = (e: Endpoint, options: Partial<GenerateOptions> = {}) => generateCases(e, baselineOf(e), { registry, maxCases: 500, pathMethods: [e.method], otherIds: {}, ...options });
const from = (e: Endpoint, generator: string, options: Partial<GenerateOptions> = {}): TestCase[] => generate(e, options).cases.filter((c) => c.generator === generator);
const show = (cases: TestCase[]) => cases.map((c) => [c.name, c.expect]);
/** What the changed field holds in each case. */
const values = (cases: TestCase[], key: string) => cases.map((c) => ((c.request.body as { value: Record<string, unknown> }).value ?? {})[key]);

describe('baseline', () => {
  const e = endpoint('POST /shops/{shopId}/items', {
    params: [param('shopId', 'path', { type: 'integer' }), param('q', 'query', { type: 'string' }), param('lang', 'query', { enum: ['en', 'de'] }, true), param('X-Trace', 'header', { type: 'string', format: 'uuid' }, true)],
    body: { required: true, mediaType: 'application/json', schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, price: { type: 'number' } } }, example: { name: 'Lamp', price: 12.5 } },
  });

  test('is a valid request with required parameters and the whole body', () => {
    const plan = baselineOf(e);
    expect(plan).toMatchObject({ method: 'POST', path: '/shops/{shopId}/items', pathParams: { shopId: { value: '1' } }, query: [['lang', 'en']], credentials: 'valid' });
    expect(plan.body).toEqual({ kind: 'json', mediaType: 'application/json', value: { name: '{{unique}}', price: 12.5 } });
    expect(checkRequest(plan, e, registry)).toEqual({ valid: true });
  });

  test('can hold only what is required, or the documented example word for word', () => {
    expect(baselineOf(e, { requiredOnly: true }).body).toMatchObject({ value: { name: '{{unique}}' } });
    expect(baselineOf(e, { documented: true }).body).toMatchObject({ value: { name: 'Lamp', price: 12.5 } });
  });

  test('a documented example keeps its nulls and empty lists, and gains no fields it leaves out', () => {
    const example = { shopId: 'shop-1', couponId: null, tags: [] };
    const nullable = { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] };
    const order = withBody({ shopId: { type: 'string' }, couponId: nullable, tags: { type: 'array', items: { type: 'string' } }, giftId: { type: 'string' } }, ['shopId', 'couponId']);
    order.body!.example = example;
    expect(baselineOf(order, { documented: true }).body).toMatchObject({ value: example });
    expect(Object.keys((baselineOf(order, { documented: true }).body as { value: object }).value)).toEqual(Object.keys(example));
  });

  test('says which field could not be built', () => {
    const impossible = withBody({ a: { type: 'string', minLength: 3, maxLength: 1 } }, ['a']);
    expect(buildBaseline(impossible, registry)).toEqual({ reason: expect.stringContaining('"a"') });
  });

  test('form bodies are marked as forms', () => {
    const form = endpoint('POST /login', { body: { required: true, mediaType: 'application/x-www-form-urlencoded', schema: { type: 'object', properties: { n: { type: 'integer' } } } } });
    expect(baselineOf(form).body).toEqual({ kind: 'form', mediaType: 'application/x-www-form-urlencoded', value: { n: 1 } });
  });
});

describe('generators', () => {
  test('missing-required: each required field, never a path parameter', () => {
    const e = endpoint('POST /a/{id}', {
      params: [param('id', 'path', { type: 'integer' }), param('v', 'query', { type: 'integer' }, true), param('w', 'query', { type: 'integer' })],
      body: { required: true, mediaType: 'application/json', schema: { type: 'object', required: ['name', 'home'], properties: { name: { type: 'string' }, note: { type: 'string' }, home: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } } } } },
    });
    const cases = from(e, 'missing-required');
    expect(show(cases)).toEqual([['v: missing', 'reject'], ['name: missing', 'reject'], ['home: missing', 'reject'], ['home.city: missing', 'reject']]);
    expect(cases[0]!.request.query).toEqual([]);
    expect(cases[1]!.request.body).toMatchObject({ value: { note: '{{unique}}', home: { city: '{{unique}}' } } });
    expect(cases[1]!.violation).toContain('name');
  });

  test('unknown-fields: rejected only if the docs forbid extra fields', () => {
    const e = withBody({ open: { type: 'object', properties: { a: { type: 'integer' } } }, closed: { type: 'object', additionalProperties: false, properties: { a: { type: 'integer' } } } });
    expect(show(from(e, 'unknown-fields'))).toEqual([
      ['body: an extra field the docs do not mention', 'no-crash'],
      ['open: an extra field the docs do not mention', 'no-crash'],
      ['closed: an extra field the docs do not mention', 'reject'],
    ]);
    expect(from(e, 'unknown-fields')[2]!.request.body).toMatchObject({ value: { closed: { a: 1, faultlineUnexpected: 'unexpected' } } });
  });

  test('null-values: rejected unless the field is nullable', () => {
    const cases = from(withBody({ a: { type: 'integer' }, b: { type: ['integer', 'null'] } }), 'null-values');
    expect(show(cases)).toEqual([['body: null', 'reject'], ['a: null', 'reject'], ['b: null', 'no-crash']]);
  });

  test('wrong-types: values of another type', () => {
    const e = withBody({ s: { type: 'string' }, n: { type: 'number' }, i: { type: 'integer' }, b: { type: 'boolean' }, l: { type: 'array', items: { type: 'integer' } }, o: { type: 'object', properties: {} } });
    const cases = from(e, 'wrong-types');
    expect(cases.every((c) => c.expect === 'reject')).toBe(true);
    expect(cases.map((c) => c.name)).toEqual([
      'body: a list instead of an object',
      's: a number instead of text',
      's: an object instead of text',
      'n: text instead of a number',
      'i: text instead of a number',
      'i: a decimal instead of a whole number',
      'b: text instead of true or false',
      'l: an object instead of a list',
      'l[0]: text instead of a number',
      'l[0]: a decimal instead of a whole number',
      'o: a list instead of an object',
    ]);
    expect(values(cases.slice(1, 7), 's').slice(0, 2)).toEqual([12345, {}]);
    expect(values(cases, 'i')[5]).toBe(1.5);
  });

  test('wrong-types: a number is fine where a URL takes any text', () => {
    const e = endpoint('GET /a', { params: [param('q', 'query', { type: 'string' }), param('n', 'query', { type: 'integer' })] });
    expect(show(from(e, 'wrong-types'))).toEqual([['n: text instead of a number', 'reject'], ['n: a decimal instead of a whole number', 'reject']]);
  });

  test('empty-values: rejected only if the docs set a minimum', () => {
    const e = { ...withBody({ free: { type: 'string' }, set: { type: 'string', minLength: 1 }, l: { type: 'array', items: {}, minItems: 1 }, o: { type: 'object', minProperties: 1, properties: { a: { type: 'integer' } } } }), params: [param('id', 'path', { type: 'string' })] };
    const cases = from(e, 'empty-values');
    expect(show(cases)).toEqual([['body: empty object', 'no-crash'], ['free: empty text', 'no-crash'], ['set: empty text', 'reject'], ['l: empty list', 'reject'], ['o: empty object', 'reject']]);
  });

  test('boundaries: on, below and above each limit', () => {
    const cases = from(withBody({ age: { type: 'integer', minimum: 18, maximum: 99, examples: [50] } }), 'boundaries');
    expect(values(cases, 'age')).toEqual([17, 18, 19, 98, 99, 100]);
    expect(cases.map((c) => c.expect)).toEqual(['reject', 'accept', 'no-crash', 'no-crash', 'accept', 'reject']);
    expect(cases[0]!.name).toBe('age: 17, just below the minimum of 18');

    const price = from(withBody({ price: { type: 'number', exclusiveMinimum: 0, maximum: 5 } }), 'boundaries');
    expect(values(price, 'price')).toEqual([-0.01, 0, 0.01, 4.99, 5, 5.01]);
    expect(price.map((c) => c.expect)).toEqual(['reject', 'reject', 'no-crash', 'no-crash', 'accept', 'reject']);
  });

  test('boundaries: numbers and text without limits get extreme values', () => {
    expect(values(from(withBody({ n: { type: 'integer' } }), 'boundaries'), 'n')).toEqual([0, -1, 9007199254740992, 1e308]);
    const [long] = from(withBody({ s: { type: 'string' } }), 'boundaries');
    expect([long!.name, long!.expect, (values([long!], 's')[0] as string).length]).toEqual(['s: 10,000 characters', 'no-crash', 10_000]);
  });

  test('boundaries: lengths of text and lists, kept valid in every other way', () => {
    const cases = from(withBody({ code: { type: 'string', pattern: '^[A-Z]+$', minLength: 2, maxLength: 6, examples: ['ABCD'] }, l: { type: 'array', items: { type: 'integer' }, maxItems: 2 } }), 'boundaries');
    const lengths = (key: string) => values(cases.filter((c) => c.field?.label === key), key).map((v) => (v as string).length);
    expect(lengths('code')).toEqual([1, 2, 3, 5, 6, 7]);
    expect(lengths('l')).toEqual([2, 3]);
    expect(cases.filter((c) => c.field?.label === 'code').map((c) => c.expect)).toEqual(['reject', 'accept', 'no-crash', 'no-crash', 'accept', 'reject']);
    expect(values(cases, 'code').filter(Boolean).every((v) => /^[A-Z]+$/.test(v as string))).toBe(true);
  });

  test('boundaries: values too large to build are left out and counted; path parameters only for GET', () => {
    const result = generate(withBody({ s: { type: 'string', maxLength: 5_000_000 } }));
    expect(result.omitted).toBe(3);
    const params = [param('id', 'path', { type: 'integer' })];
    expect(from(endpoint('GET /a/{id}', { params }), 'boundaries').length).toBeGreaterThan(0);
    expect(from(endpoint('DELETE /a/{id}', { params }), 'boundaries')).toEqual([]);
  });

  test('bad-formats', () => {
    const e = withBody({
      email: { type: 'string', format: 'email' }, day: { type: 'string', format: 'date' }, at: { type: 'string', format: 'date-time' }, id: { type: 'string', format: 'uuid' }, link: { type: 'string', format: 'uri' },
      ip: { type: 'string', format: 'ipv4' }, plan: { enum: ['free', 'pro'] }, level: { enum: [1, 2] }, code: { type: 'string', pattern: '^[A-Z]+$' },
    });
    const cases = from(e, 'bad-formats');
    expect(cases.map((c) => [c.field!.label, (c.request.body as { value: Record<string, unknown> }).value[c.field!.label]])).toEqual([
      ['email', 'not-an-email'], ['day', '2024-02-30'], ['at', '2024-13-01T25:00:00Z'], ['id', 'not-a-uuid'], ['link', 'not a uri'], ['ip', '999.1.1.1'],
      ['plan', 'faultline-invalid-value'], ['level', 3], ['code', '!'],
    ]);
    expect(cases.every((c) => c.expect === 'reject')).toBe(true);
  });

  test('malformed-body', () => {
    const cases = from(withBody({ a: { type: 'string' } }, ['a']), 'malformed-body');
    expect(show(cases)).toEqual([['body: broken JSON', 'reject'], ['body: sent as text/plain', 'reject'], ['body: missing', 'reject'], ['body: padded to 2 MB', 'no-crash']]);
    expect(cases.map((c) => c.request.body)).toEqual([
      { kind: 'raw', text: '{"a":"{{unique}}"', mediaType: 'application/json' },
      { kind: 'raw', text: '{"a":"{{unique}}"}', mediaType: 'text/plain' },
      undefined,
      { kind: 'raw', text: '{"a":"{{unique}}"}', mediaType: 'application/json', padTo: 2 * 1024 * 1024 },
    ]);
    const optional = withBody({ a: { type: 'string' } });
    optional.body!.required = false;
    expect(show(from(optional, 'malformed-body'))[2]).toEqual(['body: missing', 'no-crash']);
  });

  test('missing-resource: only for parameters that look like IDs', () => {
    const e = endpoint('GET /a/{userId}/{slug}/{key}/{n}', { params: [param('userId', 'path', { type: 'string' }), param('slug', 'path', { type: 'string' }), param('key', 'path', { type: 'string', format: 'uuid' }), param('n', 'path', { type: 'integer' })] });
    const cases = from(e, 'missing-resource');
    expect(show(cases)).toEqual([['userId: an ID that does not exist', 'not-found'], ['key: an ID that does not exist', 'not-found'], ['n: an ID that does not exist', 'not-found']]);
    expect(cases.map((c) => c.request.pathParams[c.field!.label]!.value)).toEqual(['faultline-missing', '00000000-0000-4000-8000-000000000000', '2147483000']);
  });

  test('auth: only where the docs require it, and other users\' IDs only for GET', () => {
    const params = [param('id', 'path', { type: 'integer' })];
    const e = endpoint('GET /orders/{id}', { params, auth: 'required', security: [[{ type: 'bearer' }]] });
    expect(show(from(e, 'auth'))).toEqual([['no credentials', 'unauthorized'], ['expired or invalid credentials', 'unauthorized']]);
    const other = from(e, 'auth', { otherIds: { '/orders:id': '77' } })[2]!;
    expect([other.name, other.expect, other.request.pathParams.id!.value]).toEqual(["id: another user's record", 'forbidden', '77']);
    // The number checks try 2 as well, just above the minimum. That must not swallow the access check.
    const limited = { ...e, params: [param('id', 'path', { type: 'integer', minimum: 1 })] };
    for (const id of ['1', '2']) expect(from(limited, 'auth', { otherIds: { id } }).map((c) => c.expect)).toContain('forbidden');
    expect(from(e, 'auth', { otherIds: { '/users:id': '77' } })).toHaveLength(2);
    expect(from({ ...e, id: 'DELETE /orders/{id}', method: 'DELETE' }, 'auth', { otherIds: { id: '77' } })).toHaveLength(2);
    expect(from({ ...e, auth: 'optional' }, 'auth')).toEqual([]);
  });

  test('injection: probes in text fields, never expected to be more than harmless', () => {
    const cases = from(withBody({ s: { type: 'string' }, n: { type: 'integer' }, e: { type: 'string', enum: ['a'] } }), 'injection');
    expect(values(cases, 's')).toEqual(["' OR '1'='1", "'", { $ne: null }, '<script>alert(1)</script>']);
    expect(cases.every((c) => c.expect === 'no-crash')).toBe(true);
    const query = from(endpoint('GET /a', { params: [param('q', 'query', { type: 'string' })] }), 'injection');
    expect(query.map((c) => c.request.query[0]![1])).toContain('{"$ne":null}');
  });

  test('wrong-method: once per path, writes only on an ID that does not exist', () => {
    const params = [param('id', 'path', { type: 'integer' })];
    const options = { pathMethods: ['GET', 'DELETE'] as Endpoint['method'][] };
    const cases = from(endpoint('GET /a/{id}', { params }), 'wrong-method', options);
    expect(cases.map((c) => [c.request.method, c.request.pathParams.id!.value, c.expect])).toEqual(['POST', 'PUT', 'PATCH'].map((m) => [m, '2147483000', 'method-not-allowed']));
    expect(from(endpoint('DELETE /a/{id}', { params }), 'wrong-method', options)).toEqual([]);
    expect(from(withBody({}), 'wrong-method').map((c) => [c.request.method, c.request.body])).toEqual([['GET', undefined]]);
  });
});

test('forms: values are judged as the text they are sent as', () => {
  const e = endpoint('POST /pay', { body: { required: true, mediaType: 'application/x-www-form-urlencoded', schema: { type: 'object', required: ['amount'], properties: { amount: { type: 'integer' }, note: { type: 'string' }, tags: { type: 'array', minItems: 1, items: { type: 'string' } }, home: { type: 'object', required: ['zip'], properties: { zip: { type: 'integer' } } } } } } });
  expect(checkRequest(baselineOf(e), e, registry)).toEqual({ valid: true });
  expect(show(from(e, 'wrong-types'))).toEqual([['amount: text instead of a number', 'reject'], ['amount: a decimal instead of a whole number', 'reject'], ['home.zip: text instead of a number', 'reject'], ['home.zip: a decimal instead of a whole number', 'reject']]);
  // An empty list is not sent at all, and leaving "tags" out is allowed.
  expect(show(from(e, 'empty-values')).find(([name]) => name === 'tags: empty list')).toEqual(['tags: empty list', 'no-crash']);
  expect(from(e, 'null-values')).toEqual([]);
  expect(from(e, 'malformed-body').map((c) => c.name)).toEqual(['body: sent as text/plain', 'body: missing']);
});

describe('case list', () => {
  const big = {
    ...withBody({ name: { type: 'string', minLength: 1, maxLength: 20 }, email: { type: 'string', format: 'email' }, age: { type: 'integer', minimum: 0, maximum: 9 }, tags: { type: 'array', items: { type: 'string' }, maxItems: 3 }, home: { type: 'object', required: ['zip'], properties: { zip: { type: 'string', pattern: '^\\d{5}$' } } } }, ['name', 'email']),
    params: [param('page', 'query', { type: 'integer', minimum: 1 })],
    auth: 'required' as const,
    security: [[{ type: 'bearer' as const }]],
  };

  test('every "reject" case breaks the documentation and every "accept" case follows it', () => {
    const { cases } = generate(big);
    expect(cases.length).toBeGreaterThan(40);
    for (const c of cases) {
      const check = checkRequest(c.request, big, registry);
      if (c.expect === 'reject') expect(check.valid, c.name).toBe(false);
      if (c.expect === 'accept') expect(check.valid, c.name).toBe(true);
    }
  });

  test('every case differs from the valid request in one part only', () => {
    const baseline = baselineOf(big);
    for (const c of generate(big).cases.filter((x) => x.generator !== 'wrong-method')) {
      const parts = (['method', 'pathParams', 'query', 'headers', 'body', 'credentials'] as const).filter((key) => JSON.stringify(c.request[key]) !== JSON.stringify(baseline[key]));
      expect(parts, c.name).toHaveLength(1);
    }
  });

  test('has no duplicates, unique ids, and is the same every time', () => {
    const { cases } = generate(big);
    expect(new Set(cases.map((c) => JSON.stringify(c.request))).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(generate(big).cases).toEqual(cases);
  });

  test('a limit takes cases from every generator in turn and reports the rest', () => {
    const all = generate(big);
    const few = generate(big, { maxCases: 12 });
    expect(few.cases).toHaveLength(12);
    expect(few.omitted).toBe(all.cases.length - 12);
    expect(new Set(few.cases.map((c) => c.generator)).size).toBeGreaterThanOrEqual(10);
  });

  test('there are twelve generators with a title', () => {
    expect(GENERATORS.map((g) => g.id)).toHaveLength(12);
    expect(GENERATORS.every((g) => g.title)).toBe(true);
  });

  test('placeholders are filled with a new value for each request', () => {
    const plan = baselineOf(big);
    expect(fill(plan, 1)).not.toEqual(fill(plan, 2));
  });
});

test('text for a pattern with a repeat inside a repeat is built with little work', () => {
  // The email pattern that zod writes into OpenAPI files.
  const pattern = "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$";
  const cpu = process.cpuUsage();
  for (const size of [253, 254, 255]) {
    const schema = { type: 'string', pattern, minLength: size, maxLength: size };
    const built = sample(schema, new SchemaRegistry({}));
    if ('value' in built) expect([String(built.value).length, new RegExp(pattern).test(String(built.value))]).toEqual([size, true]);
  }
  const { user, system } = process.cpuUsage(cpu);
  expect((user + system) / 1000).toBeLessThan(500);
});
