import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadApi } from '../../src/loader/index.ts';
import type { ApiModel } from '../../src/types.ts';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../fixtures/docs/${name}`, import.meta.url)), 'utf8');
const load = (text: string) => loadApi({ name: 'upload', text });
const ids = (api: ApiModel) => api.endpoints.map((e) => e.id);
const get = (api: ApiModel, id: string) => api.endpoints.find((e) => e.id === id)!;

describe('API Blueprint', () => {
  test('resources, actions, parameters, attributes and bodies', async () => {
    const api = await load(read('shop.apib'));
    expect(api).toMatchObject({ title: 'Paper shop', servers: ['https://api.paper.example/v1'], source: { kind: 'html', foundBy: 'reading an API Blueprint' } });
    expect(ids(api)).toEqual(['GET /papers', 'POST /papers', 'PATCH /papers/{id}', 'DELETE /papers/{id}']);
    expect(get(api, 'GET /papers')).toMatchObject({
      summary: 'List papers',
      params: [{ in: 'query', name: 'page', required: false, schema: { type: 'number' }, example: 1 }, { in: 'query', name: 'colour', required: true, schema: { type: 'string', enum: ['white', 'cream'] } }],
    });
    expect(get(api, 'GET /papers').body).toBeUndefined();
    expect(get(api, 'POST /papers')).toMatchObject({
      auth: 'required',
      security: [[{ type: 'bearer' }]],
      body: {
        required: true,
        schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, size: { type: 'object', required: ['width'], properties: { width: { type: 'number' } } }, tags: { type: 'array', items: { type: 'string' } } } },
        example: { name: 'Laid', size: { width: 210 } },
      },
    });
    expect(get(api, 'PATCH /papers/{id}')).toMatchObject({ params: [{ in: 'path', name: 'id', schema: { type: 'number' }, example: 42 }], body: { schema: { required: ['name'], properties: { name: { type: 'string' }, weight: { type: 'number' } } } } });
    expect(get(api, 'DELETE /papers/{id}').params.map((p) => `${p.in} ${p.name}`)).toEqual(['path id', 'query force']);
    expect(JSON.stringify(api)).not.toContain('PLANTED');
  });

  test('the short form, with the method first', async () => {
    const api = await load('FORMAT: 1A\n\n# GET /papers\n+ Response 200\n\n# POST /papers\n+ Request (application/json)\n\n        {"name": "Laid"}\n\n+ Response 201 (application/json)\n\n        {"id": 1}\n');
    expect(ids(api)).toEqual(['GET /papers', 'POST /papers']);
    expect(get(api, 'POST /papers').body).toMatchObject({ example: { name: 'Laid' } });
  });
});

test('Sphinx: HTTP directives with their fields and example requests', async () => {
  const api = await load(read('shop.rst'));
  expect(api).toMatchObject({ title: 'Paper shop', source: { kind: 'html', foundBy: 'reading Sphinx HTTP docs' } });
  expect(ids(api)).toEqual(['GET /papers/{paper_id}/sheets', 'POST /papers']);
  expect(get(api, 'GET /papers/{paper_id}/sheets')).toMatchObject({
    summary: 'The sheets of a paper.',
    auth: 'required',
    params: [{ in: 'path', name: 'paper_id', schema: { type: 'integer' } }, { in: 'query', name: 'sort', required: false, schema: { type: 'string' } }, { in: 'query', name: 'limit', required: true, schema: { type: 'integer' } }],
  });
  expect(get(api, 'POST /papers')).toMatchObject({ body: { required: true, schema: { required: ['name'], properties: { name: { type: 'string' }, weight: { type: 'number' } } }, example: { name: 'Laid', weight: 90 } } });
});

test.each(['shop.apidoc.js', 'shop.apidoc.json'])('apiDoc: %s', async (name) => {
  const api = await load(read(name));
  expect(api.source).toMatchObject({ kind: 'html', foundBy: 'reading apiDoc comments' });
  expect(ids(api)).toEqual(['GET /papers/{id}', 'POST /papers']);
  expect(get(api, 'GET /papers/{id}')).toMatchObject({ summary: 'Read a paper', auth: 'required', params: [{ in: 'path', name: 'id', schema: { type: 'number' } }, { in: 'query', name: 'view', required: false, schema: { type: 'string', enum: ['full', 'short'] } }] });
  expect(get(api, 'GET /papers/{id}').params).toHaveLength(2);
  expect(get(api, 'POST /papers').body).toEqual({
    required: true,
    mediaType: 'application/json',
    schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 2, maxLength: 40 }, weight: { type: 'number', minimum: 1, maximum: 500 }, size: { type: 'object', required: ['width'], properties: { width: { type: 'number' } } } } },
    example: { name: 'Laid', size: { width: 210 } },
  });
});

test('a comment cannot change the objects of Faultline itself', async () => {
  await load('/**\n * @openapi\n * /a:\n *   get: { responses: { 200: { description: ok } } }\n * __proto__:\n *   planted: true\n */\n/**\n * @openapi\n * __proto__:\n *   planted: true\n */');
  expect(({} as { planted?: boolean }).planted).toBeUndefined();
});

test('text made to be slow to read is read quickly', async () => {
  const space = ' '.repeat(50_000);
  const start = performance.now();
  for (const text of [`# x\n{{<${space}x`, `FORMAT: 1A\n# ${space}x\n## a${space}[`, `x\n.. http:get:: /a\n\n   :query ${space}:`, `/**\n * @api {get} /a b\n * @apiParam {${space}\n */`]) await load(text).catch(() => {});
  expect(performance.now() - start).toBeLessThan(2000);
});

test('OpenAPI in code comments is put together and read as a spec', async () => {
  const api = await load(read('shop.jsdoc.js'));
  expect(api.source).toMatchObject({ kind: 'openapi', foundBy: 'the @openapi comments in the code' });
  expect(ids(api)).toEqual(['GET /papers/{id}', 'DELETE /papers/{id}', 'POST /papers']);
  expect(get(api, 'POST /papers')).toMatchObject({ certainty: 'spec', body: { required: true } });
});
