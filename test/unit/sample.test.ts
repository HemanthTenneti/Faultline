import { describe, expect, test } from 'vitest';
import { SchemaRegistry } from '../../src/schema/registry.ts';
import { fill, sample } from '../../src/schema/sample.ts';
import { listFields, removeAt, setAt } from '../../src/schema/fields.ts';
import { formEntries, fromText, toEntries } from '../../src/schema/wire.ts';
import type { Endpoint, Param, Schema } from '../../src/types.ts';

const ref = (name: string) => ({ $ref: `faultline:doc#/components/schemas/${name}` });
const registry = new SchemaRegistry({
  openapi: '3.1.0',
  components: {
    schemas: {
      Node: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, parent: ref('Node'), children: { type: 'array', items: ref('Node') } } },
      Forever: { type: 'object', required: ['next'], properties: { next: ref('Forever') } },
      User: {
        type: 'object',
        required: ['id', 'email', 'password'],
        properties: { id: { type: 'integer', readOnly: true }, email: { type: 'string', format: 'email' }, password: { type: 'string', writeOnly: true }, address: ref('Address') },
      },
      Address: { type: 'object', required: ['city'], properties: { city: { type: 'string', maxLength: 5 }, zip: { type: 'string' } } },
      Cat: { type: 'object', required: ['kind', 'lives'], properties: { kind: { const: 'cat' }, lives: { type: 'integer', maximum: 9 } } },
      Dog: { type: 'object', required: ['kind'], properties: { kind: { const: 'dog' } } },
    },
  },
});
const build = (schema: Schema, options = {}) => {
  const result = sample(schema, registry, options);
  if ('reason' in result) throw new Error(result.reason);
  return result.value;
};
const isValid = (schema: Schema, value: unknown) => registry.validate(schema, value, 'request');

describe('sample values', () => {
  test.each<[string, Schema]>([
    ['email', { type: 'string', format: 'email' }],
    ['uuid', { type: 'string', format: 'uuid' }],
    ['date', { type: 'string', format: 'date' }],
    ['date-time', { type: 'string', format: 'date-time' }],
    ['time', { type: 'string', format: 'time' }],
    ['uri', { type: 'string', format: 'uri' }],
    ['ipv4', { type: 'string', format: 'ipv4' }],
    ['ipv6', { type: 'string', format: 'ipv6' }],
    ['hostname', { type: 'string', format: 'hostname' }],
    ['short string', { type: 'string', maxLength: 3 }],
    ['long string', { type: 'string', minLength: 40 }],
    ['long email', { type: 'string', format: 'email', minLength: 60, maxLength: 60 }],
    ['pattern', { type: 'string', pattern: '^[A-Z]{3}-\\d{4}$' }],
    ['pattern with a length', { type: 'string', pattern: '^[a-z]+$', minLength: 5, maxLength: 6 }],
    ['pattern that needs no u flag', { type: 'string', pattern: '^[\\w-.]+$' }],
    ['range', { type: 'integer', minimum: 18, maximum: 20 }],
    ['exclusive range', { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 }],
    ['multiple', { type: 'integer', minimum: 7, multipleOf: 5 }],
    ['negative', { type: 'integer', maximum: -4 }],
    ['nullable', { type: ['null', 'string'] }],
    ['unique items', { type: 'array', minItems: 3, uniqueItems: true, items: { type: 'integer' } }],
    ['map', { type: 'object', minProperties: 2, additionalProperties: { type: 'integer' } }],
    ['merged parts', { allOf: [ref('Address'), { type: 'object', required: ['extra'], properties: { extra: { type: 'boolean' } } }] }],
    ['one of', { oneOf: [ref('Cat'), ref('Dog')] }],
    ['any of beside properties', { type: 'object', required: ['a'], properties: { a: { type: 'string' } }, anyOf: [{ required: ['b'], properties: { b: { type: 'integer' } } }] }],
    ['no type', { minimum: 5 }],
    ['circular', ref('Node')],
  ])('a valid %s', (_name, schema) => {
    const value = build(schema);
    expect(isValid(schema, fill(value, 0))).toEqual({ valid: true });
    expect(isValid(schema, fill(value, 46655))).toEqual({ valid: true });
  });

  test('values that are often unique change on every send, even when the docs give an example', () => {
    const value = build({ type: 'object', properties: { name: { type: 'string', examples: ['Ada'] }, email: { type: 'string', format: 'email' }, id: { type: 'string', format: 'uuid' }, plan: { enum: ['free'] } } }) as Record<string, string>;
    const [first, second] = [fill(value, 1), fill(value, 2)];
    for (const key of ['name', 'email', 'id']) expect(first[key]).not.toBe(second[key]);
    expect(first.plan).toBe('free');
  });

  test('documented examples are used when they are valid, and ignored when not', () => {
    expect(build({ type: 'integer', examples: [42] })).toBe(42);
    expect(build({ type: 'integer', maximum: 10, examples: [42] })).not.toBe(42);
    expect(build({ type: 'integer', default: 7 })).toBe(7);
    expect(build({ type: 'string', examples: ['Ada'] }, { documented: true })).toBe('Ada');
  });

  test('required only, and no read-only fields', () => {
    expect(Object.keys(build(ref('User')) as object)).toEqual(['email', 'password', 'address']);
    expect(Object.keys(build(ref('User'), { requiredOnly: true }) as object)).toEqual(['email', 'password']);
  });

  test('leaves optional fields out when they exclude each other', () => {
    const schema = { type: 'object', required: ['kind'], properties: { kind: { enum: ['x'] }, a: { type: 'integer' }, b: { type: 'integer' } }, oneOf: [{ required: ['a'] }, { required: ['b'] }] };
    expect(build(schema)).toEqual({ kind: 'x', a: 1 });
  });

  test('says why when no valid value exists', () => {
    expect(sample(ref('Forever'), registry)).toHaveProperty('reason');
    expect(sample({ type: 'string', minLength: 5, maxLength: 2 }, registry)).toHaveProperty('reason');
    expect(sample({ type: 'string', minLength: 1e9 }, registry)).toHaveProperty('reason');
  });
});

describe('validation', () => {
  test('requests may omit read-only fields and responses may omit write-only ones', () => {
    const user = ref('User');
    expect(registry.validate(user, { email: 'a@b.co', password: 'x' }, 'request').valid).toBe(true);
    expect(registry.validate(user, { email: 'a@b.co', password: 'x' }, 'response').valid).toBe(false);
    expect(registry.validate(user, { id: 1, email: 'a@b.co' }, 'response').valid).toBe(true);
    expect(registry.validate({ type: 'array', items: user }, [{ id: 1, email: 'nope' }], 'response')).toMatchObject({ valid: false, errors: [expect.stringContaining('email')] });
  });

  test('a schema that cannot be compiled is unknown, not a failure', () => {
    expect(registry.validate({ $ref: 'faultline:doc#/nowhere' }, 1, 'request')).toHaveProperty('unknown');
    expect(registry.validate({ type: 'strnig' }, 1, 'request')).toHaveProperty('unknown');
  });
});

describe('fields', () => {
  const endpoint: Endpoint = {
    id: 'POST /u/{id}', method: 'POST', path: '/u/{id}', auth: 'none', security: [], responses: {}, certainty: 'spec',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' }, style: 'simple', explode: false }],
    body: { required: true, mediaType: 'application/json', schema: { type: 'object', required: ['user'], properties: { user: ref('User'), tags: { type: 'array', items: { type: 'string' } }, id: { type: 'integer', readOnly: true } } } },
  };

  test('lists nested fields with their location, without read-only ones', () => {
    const body = { user: { email: 'e', password: 'p', address: { city: 'c' } }, tags: ['t'] };
    expect(listFields(endpoint, registry, body).map((f) => [f.in, f.pointer, f.label, f.required])).toEqual([
      ['path', '/id', 'id', true],
      ['body', '', 'body', true],
      ['body', '/user', 'user', true],
      ['body', '/user/email', 'user.email', true],
      ['body', '/user/password', 'user.password', true],
      ['body', '/user/address', 'user.address', false],
      ['body', '/user/address/city', 'user.address.city', true],
      ['body', '/user/address/zip', 'user.address.zip', false],
      ['body', '/tags', 'tags', false],
      ['body', '/tags/0', 'tags[0]', false],
    ]);
  });

  test('setAt and removeAt copy instead of changing the original', () => {
    const value = { a: { 'x/y': [1, 2] } };
    expect(setAt(value, '/a/x~1y/0', 9)).toEqual({ a: { 'x/y': [9, 2] } });
    expect(removeAt(value, '/a/x~1y')).toEqual({ a: {} });
    expect(setAt(value, '', 5)).toBe(5);
    expect(value).toEqual({ a: { 'x/y': [1, 2] } });
  });
});

describe('text on the wire', () => {
  const param = (schema: Schema, extra: Partial<Param> = {}): Param => ({ name: 'p', in: 'query', required: false, schema, style: 'form', explode: true, ...extra });

  test.each<[string, Param, unknown, [string, string][]]>([
    ['number', param({ type: 'integer' }), 5, [['p', '5']]],
    ['repeated list', param({ type: 'array', items: { type: 'integer' } }), [1, 2], [['p', '1'], ['p', '2']]],
    ['comma list', param({ type: 'array', items: { type: 'integer' } }, { explode: false }), [1, 2], [['p', '1,2']]],
    ['pipe list', param({ type: 'array', items: { type: 'string' } }, { explode: false, style: 'pipeDelimited' }), ['a', 'b'], [['p', 'a|b']]],
    ['deep object', param({ type: 'object', properties: { a: { type: 'integer' } } }, { style: 'deepObject' }), { a: 1 }, [['p[a]', '1']]],
    ['spread object', param({ type: 'object', properties: { a: { type: 'integer' } } }), { a: 1 }, [['a', '1']]],
    ['text', param({ type: 'string' }), '5', [['p', '5']]],
    ['boolean', param({ type: 'boolean' }), true, [['p', 'true']]],
  ])('%s goes out and comes back', (_name, parameter, value, entries) => {
    expect(toEntries(parameter, value)).toEqual(entries);
    expect(fromText(parameter, [...entries, ['other', 'x']], registry)).toEqual(value);
  });

  test('forms write nested values with brackets', () => {
    expect(formEntries({ a: 1, list: ['x', 'y'], home: { city: 'Oslo', at: [{ n: 2 }] }, none: {}, empty: [], no: null })).toEqual([
      ['a', '1'], ['list', 'x'], ['list', 'y'], ['home[city]', 'Oslo'], ['home[at][0][n]', '2'], ['no', ''],
    ]);
  });

  test('text that is not of the documented type stays text', () => {
    expect(fromText(param({ type: 'integer' }), [['p', 'abc']], registry)).toBe('abc');
    expect(fromText(param({ type: 'integer' }), [['p', '']], registry)).toBe('');
    expect(fromText(param({ type: 'integer' }), [], registry)).toBeUndefined();
  });
});
