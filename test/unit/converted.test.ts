import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadApi } from '../../src/loader/index.ts';
import type { ApiModel } from '../../src/types.ts';

const file = (name: string) => fileURLToPath(new URL(`../fixtures/docs/${name}`, import.meta.url));
const ids = (api: ApiModel) => api.endpoints.map((e) => e.id);
const get = (api: ApiModel, id: string) => api.endpoints.find((e) => e.id === id)!;
/** Follows references, so that the shape can be compared. */
const plain = (api: ApiModel, value: unknown): any => {
  if (Array.isArray(value)) return value.map((item) => plain(api, item));
  if (typeof value !== 'object' || value === null) return value;
  const ref = (value as { $ref?: string }).$ref;
  if (ref) return plain(api, ref.split('#/')[1]!.split('/').reduce((node: any, part) => node[decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~')], api.document));
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plain(api, child)]));
};

describe('RAML', () => {
  test('1.0: types, traits, resource types, libraries and included files', async () => {
    const api = await loadApi(file('shop.raml'));
    expect(api).toMatchObject({ title: 'Paper shop', version: 'v2', servers: ['https://api.paper.example/v2'], source: { kind: 'openapi', specVersion: 'RAML 1.0' } });
    expect(ids(api)).toEqual(['GET /papers', 'POST /papers', 'GET /papers/{paperId}', 'PUT /papers/{paperId}', 'GET /papers/{paperId}/picture{ext}', 'POST /papers/orders']);
    expect(get(api, 'GET /papers')).toMatchObject({
      summary: 'List papers',
      auth: 'optional',
      certainty: 'spec',
      params: [{ in: 'query', name: 'page', required: false, schema: { type: 'integer' } }, { in: 'query', name: 'limit', required: false, schema: { type: 'integer', maximum: 50 } }],
    });
    const added = get(api, 'POST /papers');
    expect(added).toMatchObject({ auth: 'required', security: [[{ type: 'bearer' }]], body: { required: true, mediaType: 'application/json' } });
    expect(plain(api, added.body!.schema)).toMatchObject({
      type: 'object',
      required: ['name', 'tags'],
      properties: { name: { type: 'string', minLength: 2 }, weight: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } }, size: { required: ['width', 'unit'], properties: { unit: { enum: ['mm', 'inch'] } } }, finish: { enum: ['matt', 'gloss'] } },
    });
    expect(plain(api, added.responses['201']!.mediaTypes['application/json'])).toMatchObject({ required: ['name', 'tags'] });
    expect(get(api, 'GET /papers/{paperId}')).toMatchObject({ security: [[{ type: 'apiKey', in: 'header', name: 'X-Paper-Key' }]], params: [{ name: 'paperId', in: 'path', schema: { type: 'integer' }, example: 42 }] });
    const changed = get(api, 'PUT /papers/{paperId}').body!;
    expect(plain(api, changed.schema)).toMatchObject({ required: ['name'], properties: { name: { type: 'string', maxLength: 20 } } });
    expect(changed.example).toEqual({ name: 'Laid' });
    expect(get(api, 'POST /papers/orders').body).toMatchObject({ mediaType: 'application/x-www-form-urlencoded', schema: { required: ['paper'], properties: { note: { type: 'string' } } } });
    expect(api.warnings).toEqual([]);
  });

  test('0.8: named parameters are optional, and JSON Schemas are read', async () => {
    const api = await loadApi(file('shop.raml08.raml'));
    expect(get(api, 'GET /papers').params).toMatchObject([{ in: 'header', name: 'X-Shop', required: true }, { name: 'colour', required: false, schema: { type: 'string', enum: ['white', 'cream'] } }, { name: 'page', required: true }]);
    expect(plain(api, get(api, 'POST /papers').body!.schema)).toEqual({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } });
  });

  test('an uploaded file cannot open files on this computer', async () => {
    const secret = join(mkdtempSync(join(tmpdir(), 'faultline-')), 'secret.json');
    writeFileSync(secret, '{"type":"object","title":"PLANTED"}');
    const api = await loadApi({ name: 'x.raml', text: `#%RAML 1.0\ntitle: x\n/a:\n  post:\n    body:\n      application/json: { schema: !include ${secret} }\n` });
    expect(ids(api)).toEqual(['POST /a']);
    expect(JSON.stringify(api)).not.toContain('PLANTED');
    expect(api.warnings.join()).toContain('secret.json');
  });

  test('files that include each other come to an end, and a part of a document is explained', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'faultline-'));
    writeFileSync(join(dir, 'a.raml'), '#%RAML 1.0\ntitle: x\ntypes: !include b.raml\n/a:\n  get:\n');
    writeFileSync(join(dir, 'b.raml'), 'T: !include b.raml\n');
    expect(ids(await loadApi(join(dir, 'a.raml')))).toEqual(['GET /a']);
    // Ten files that each include the next one ten times would become 10^10 parts.
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.raml`), `x: ${'y'.repeat(20_000)}\n` + Array.from({ length: 10 }, (_, n) => `k${n}: !include f${i + 1}.raml\n`).join(''));
    writeFileSync(join(dir, 'c.raml'), '#%RAML 1.0\ntitle: x\ntypes: !include f0.raml\n/a:\n  get:\n');
    expect((await loadApi(join(dir, 'c.raml'))).warnings.join()).toMatch(/too large/);
    await expect(loadApi(file('common.raml'))).rejects.toThrow(/part of a RAML/);
  });
});

test('Google Discovery documents', async () => {
  const api = await loadApi(file('shop.discovery.json'));
  expect(api).toMatchObject({ title: 'Paper API', version: 'v1', servers: ['https://paper.example/shop/v1'], source: { kind: 'openapi', specVersion: 'Google Discovery' }, warnings: [] });
  expect(ids(api)).toEqual(['GET /ping', 'GET /papers', 'POST /papers', 'GET /papers/{papersId}/sheets/{sheetId}']);
  expect(get(api, 'GET /ping').auth).toBe('none');
  expect(get(api, 'GET /papers')).toMatchObject({
    summary: 'Lists papers.',
    auth: 'required',
    params: [{ name: 'colour', schema: { enum: ['white', 'cream'] } }, { name: 'ids', explode: true, schema: { type: 'array', items: { type: 'string' } } }, { name: 'maxResults', schema: { type: 'integer', minimum: 1, maximum: 100 } }],
  });
  expect(plain(api, get(api, 'POST /papers').body!.schema)).toMatchObject({ allOf: [{ properties: { weight: { type: 'string' }, sheets: { type: 'array', items: { properties: { width: { type: 'integer', minimum: 1 } } } } } }, { required: ['name'] }] });
});

describe('folders', () => {
  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'faultline-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  };
  const SPEC = (path: string) => `openapi: 3.0.3\ninfo: { title: x, version: "1" }\npaths: { ${path}: { get: { responses: { 200: { description: ok } } } } }\n`;

  test('a spec wins, nearest to the top, and the others are named', async () => {
    const dir = folder({ 'README.md': '`GET /readme`', 'docs/api/other.yaml': SPEC('/other'), 'docs/openapi.yaml': SPEC('/main'), 'examples/openapi.yaml': SPEC('/example'), 'a/tests/fixtures/openapi.yaml': SPEC('/test'), 'openapi-notes.yaml': 'openapi: yes', 'node_modules/x/openapi.yaml': SPEC('/dependency'), 'package.json': '{}' });
    const api = await loadApi(dir);
    expect(ids(api)).toEqual(['GET /main']);
    expect(api.source.location).toBe(join(dir, 'docs/openapi.yaml'));
    expect(api.warnings.join()).toMatch(/docs\/api\/other\.yaml/);
    expect(api.warnings.join()).not.toContain('node_modules');
  });

  test('comments with OpenAPI in several code files make one spec', async () => {
    const dir = folder({
      'src/a.js': '/**\n * @openapi\n * /a:\n *   get:\n *     responses: { 200: { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/A" } } } } }\n */',
      'src/models/a.ts': '/**\n * @openapi\n * components:\n *   schemas:\n *     A: { type: object }\n */',
    });
    expect(await loadApi(dir)).toMatchObject({ source: { kind: 'openapi' }, endpoints: [{ id: 'GET /a' }], warnings: [] });
  });

  test('a Bruno collection uses its environment', async () => {
    const dir = folder({
      'bruno.json': '{ "version": "1", "name": "Paper shop", "type": "collection" }',
      'environments/local.bru': 'vars {\n  host: http://localhost:4000\n}\n',
      'papers/list.bru': 'meta {\n  name: List\n}\n\nget {\n  url: {{host}}/papers?page=1\n}\n',
      'papers/add.bru': 'meta {\n  name: Add\n}\n\npost {\n  url: {{host}}/papers\n  body: json\n}\n\nbody:json {\n  { "name": "Laid" }\n}\n',
    });
    const api = await loadApi(dir);
    expect(api).toMatchObject({ title: 'Paper shop', servers: ['http://localhost:4000'], source: { kind: 'requests' } });
    expect(ids(api).sort()).toEqual(['GET /papers', 'POST /papers']);
  });

  test('written files are read together, each endpoint once', async () => {
    const dir = folder({ 'README.md': '# Shop\n`GET /papers`\n', 'docs/papers.md': '# Papers\n## `GET /papers`\n| Query parameter | Type |\n|---|---|\n| page | integer |\n## `POST /papers`\n', 'docs/notes.md': 'Nothing here.' });
    const api = await loadApi(dir);
    expect(api.source.kind).toBe('html');
    expect(ids(api).sort()).toEqual(['GET /papers', 'POST /papers']);
    expect(get(api, 'GET /papers').params).toMatchObject([{ name: 'page' }]);
  });

  test('a folder without documentation is explained', async () => {
    await expect(loadApi(folder({ 'a.txt': 'x' }))).rejects.toThrow(/No API documentation was found in/);
  });
});
