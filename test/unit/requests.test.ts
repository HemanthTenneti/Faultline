import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { buildBaseline } from '../../src/generator/baseline.ts';
import { loadApi } from '../../src/loader/index.ts';
import { SchemaRegistry } from '../../src/schema/registry.ts';
import type { ApiModel } from '../../src/types.ts';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../fixtures/requests/${name}`, import.meta.url)), 'utf8');
/** Named without an ending, so that only the content can tell the format. */
const load = (text: string, name = 'upload') => loadApi({ name, text });
const ids = (api: ApiModel) => api.endpoints.map((e) => e.id);
const get = (api: ApiModel, id: string) => api.endpoints.find((e) => e.id === id)!;
const post = (path: string, body: string, type = 'application/json') => load(`POST http://localhost:4000${path}\nContent-Type: ${type}\n\n${body}`);

const FILES = ['shop.postman.json', 'shop.insomnia4.json', 'shop.insomnia5.yaml', 'shop.har', 'shop.http', 'shop.hurl', 'paper.bru', 'shop.bruno.json', 'calls.sh'];

describe('files with example requests', () => {
  test.each(FILES)('%s: secrets are left behind, and everything is a guess', async (name) => {
    const text = read(name);
    expect(text).toContain('PLANTED-SECRET');
    const api = await load(text);
    expect(JSON.stringify(api)).not.toContain('PLANTED-SECRET');
    expect(api.source.kind).toBe('requests');
    expect(api.endpoints.length).toBeGreaterThan(0);
    expect(api.endpoints.every((e) => e.certainty === 'guessed')).toBe(true);
  });

  test('Postman: folders, variables, paths, bodies and inherited logins', async () => {
    const api = await load(read('shop.postman.json'));
    expect(api).toMatchObject({ title: 'Paper shop', servers: ['https://api.paper.example'], source: { foundBy: 'reading a Postman collection' } });
    expect(ids(api)).toEqual(['GET /v1/papers', 'GET /v1/papers/{paperId}', 'GET /v1/papers/{paper}/sheets/{sheet}', 'POST /v1/papers', 'POST /v1/papers/{id}/picture', 'POST /v1/login', 'GET /v1/report']);

    const list = get(api, 'GET /v1/papers');
    expect(list).toMatchObject({ summary: 'List papers', auth: 'required', security: [[{ type: 'bearer' }]] });
    expect(list.params.map((p) => [p.in, p.name, p.schema, p.example, p.required])).toEqual([['query', 'page', { type: 'integer' }, 1, false], ['query', 'colour', { type: 'string' }, 'white', false], ['header', 'X-Shop', { type: 'string' }, 'main', false]]);
    expect(get(api, 'GET /v1/papers/{paperId}').params).toMatchObject([{ in: 'path', example: 42 }]);
    expect(get(api, 'GET /v1/papers/{paper}/sheets/{sheet}').params.map((p) => p.example)).toEqual([42, 'a4']);
    expect(get(api, 'POST /v1/papers').body).toEqual({
      required: false,
      mediaType: 'application/json',
      schema: { type: 'object', properties: { name: { type: 'string' }, weight: { type: 'number' }, sheets: { type: 'integer' }, owner: { type: 'string', format: 'email' }, tags: { type: 'array', items: { type: 'string' } }, supplier: { type: 'object', properties: { id: { type: 'integer' } } } } },
      example: { name: 'Laid', weight: 90.5, tags: ['cream'], supplier: { id: 3 } },
    });
    expect(get(api, 'POST /v1/papers/{id}/picture').unsupported).toContain('multipart/form-data');
    expect(get(api, 'POST /v1/login')).toMatchObject({ auth: 'none', body: { mediaType: 'application/x-www-form-urlencoded', schema: { properties: { user: {}, password: { type: 'string' } } }, example: { user: 'ada' } } });
    expect(get(api, 'GET /v1/report')).toMatchObject({ params: [], security: [[{ type: 'apiKey', in: 'header', name: 'X-Report-Key' }, { type: 'apiKey', in: 'query', name: 'api_key' }]] });
    expect(api.warnings.join('\n')).toMatch(/weather\.example/);
    expect(api.warnings.join('\n')).toMatch(/GraphQL/);
  });

  test.each([['shop.insomnia4.json', 'GET /papers/{ids_paper}'], ['shop.insomnia5.yaml', 'GET /papers/{paper}']])('Insomnia: %s', async (name, id) => {
    const api = await load(read(name));
    expect(api).toMatchObject({ title: 'Paper shop', servers: ['http://localhost:4000'] });
    expect(ids(api)).toEqual([id, 'POST /login']);
    expect(get(api, id)).toMatchObject({ auth: 'required', security: [[{ type: 'bearer' }]], params: [{ in: 'path', example: 42 }, { in: 'query', name: 'full', schema: { type: 'boolean' } }] });
    expect(get(api, 'POST /login')).toMatchObject({ auth: 'none', body: { example: { user: 'ada' } } });
  });

  test('Insomnia: a design document is read as the spec it holds', async () => {
    const spec = 'openapi: 3.1.0\ninfo: { title: Inside, version: "1" }\npaths:\n  /x:\n    get: { responses: { 200: { description: ok } } }\n';
    const four = await load(JSON.stringify({ _type: 'export', __export_format: 4, resources: [{ _id: 'spc_1', _type: 'api_spec', contents: spec }] }));
    const five = await load(`type: spec.insomnia.rest/5.0\nname: Shop\nspec:\n  contents: |\n${spec.replace(/^/gm, '    ')}`);
    for (const api of [four, five]) expect([api.title, ids(api), api.source.kind]).toEqual(['Inside', ['GET /x'], 'openapi']);
  });

  test('HAR: keeps the API calls, merges repeats and names the other hosts', async () => {
    const api = await load(read('shop.har'));
    expect(api.servers).toEqual(['https://api.shop.example']);
    expect(ids(api)).toEqual(['GET /papers/{id}', 'POST /papers']);
    expect(get(api, 'GET /papers/{id}').params.map((p) => `${p.in} ${p.name}`)).toEqual(['path id', 'query full', 'header X-Shop']);
    expect(get(api, 'POST /papers')).toMatchObject({ security: [[{ type: 'apiKey', in: 'cookie', name: 'session' }]], body: { schema: { properties: { name: { type: 'string' }, weight: { type: 'integer' } } }, example: { name: 'Laid' } } });
    expect(api.warnings.join('\n')).toContain('stats.example');
  });

  test('.http files: variables, split queries, scripts and requests without a method', async () => {
    const api = await load(read('shop.http'), '/tmp/my shop.http');
    expect(api.title).toBe('my shop');
    expect(ids(api)).toEqual(['GET /papers', 'POST /papers', 'GET /papers/{id}', 'POST /login']);
    expect(get(api, 'GET /papers')).toMatchObject({ summary: 'List papers', security: [[{ type: 'bearer' }]], params: [{ name: 'page' }, { name: 'colour' }] });
    expect(get(api, 'POST /papers')).toMatchObject({ summary: 'addPaper', security: [[{ type: 'apiKey', in: 'header', name: 'X-Api-Key' }]], body: { example: { name: 'Laid', weight: 90 } } });
    expect(get(api, 'POST /login').body).toMatchObject({ mediaType: 'application/x-www-form-urlencoded', example: { user: 'ada' } });
  });

  test('Hurl: entries, sections and captured values', async () => {
    const api = await load(read('shop.hurl'));
    expect(ids(api)).toEqual(['POST /papers', 'GET /papers/{paper}', 'POST /login']);
    expect(get(api, 'POST /papers')).toMatchObject({ auth: 'required', body: { example: { name: 'Laid', weight: 90 } } });
    expect(get(api, 'GET /papers/{paper}').params).toMatchObject([{ in: 'path', name: 'paper' }, { in: 'query', name: 'full' }]);
    expect(get(api, 'POST /login').body).toMatchObject({ example: { user: 'ada' } });
  });

  test('Bruno: one request, and an exported collection', async () => {
    const one = await load(read('paper.bru'));
    expect(one.servers).toEqual([]);
    expect(one.warnings.join('\n')).toContain('baseUrl');
    expect(one.endpoints).toMatchObject([{ id: 'POST /papers/{shop}', summary: 'Add a paper', auth: 'required', params: [{ name: 'shop', example: 7 }, { name: 'draft', in: 'query' }, { name: 'X-Shop', in: 'header' }], body: { example: { name: 'Laid', weight: 90 } } }]);
    const all = await load(read('shop.bruno.json'));
    expect([all.title, all.servers, ids(all)]).toEqual(['Paper shop', ['http://localhost:4000'], ['GET /papers/{id}', 'POST /login']]);
  });

  test('curl commands in a script', async () => {
    const api = await load(read('calls.sh'));
    expect(ids(api)).toEqual(['GET /papers/{id}', 'POST /papers', 'POST /pictures']);
    expect(get(api, 'GET /papers/{id}')).toMatchObject({ security: [[{ type: 'bearer' }]], params: [{ example: 42 }, { name: 'full' }] });
    expect(get(api, 'POST /pictures')).toMatchObject({ security: [[{ type: 'basic' }]], unsupported: expect.stringContaining('multipart') });
  });

  test('a token inside a path, a body or a header with an ordinary name is not kept', async () => {
    const jwt = `eyJ${'a1B2'.repeat(8)}.eyJ${'c3D4'.repeat(8)}.sig`;
    const api = await load(`POST http://ada:hunter22@localhost:4000/reset/${'k9X2'.repeat(8)}/done\nX-Context: ${jwt}\nContent-Type: application/json\n\n{"note": "${jwt}", "list": [{"accessToken": "abc", "n": 1}]}`);
    expect(ids(api)).toEqual(['POST /reset/{id}/done']);
    expect(JSON.stringify(api)).not.toMatch(/eyJ|k9X2|hunter22|"abc"/);
    expect(get(api, 'POST /reset/{id}/done')).toMatchObject({ security: [[{ type: 'basic' }]], body: { example: { list: [{ n: 1 }] } } });
  });

  test('bodies that are not objects, are broken or are empty', async () => {
    expect((await post('/a', '[1, 2]')).endpoints[0]!.body).toMatchObject({ schema: { type: 'array', items: { type: 'integer' } }, example: [1, 2] });
    expect((await post('/a', '{"a": ')).endpoints[0]!).toMatchObject({ body: { mediaType: 'application/json', schema: {} } });
    expect((await post('/a', '{"a": 1 2}')).endpoints[0]!.body).toEqual({ required: false, mediaType: 'application/json', schema: {} });
    expect((await post('/a', '')).endpoints[0]!.body).toBeUndefined();
    expect((await post('/a', '<a/>', 'application/xml')).endpoints[0]!.unsupported).toContain('application/xml');
  });

  test('comments and trailing commas in a JSON body', async () => {
    expect((await post('/a', '{\n  // the name\n  "url": "http://x.example/a", /* old */\n  "n": 1,\n}')).endpoints[0]!.body).toMatchObject({ example: { url: 'http://x.example/a', n: 1 } });
  });

  test('text full of unclosed quotes and comments stays quick', async () => {
    const start = performance.now();
    for (const piece of ['\\"', '/* ', '{{', '"a" ']) await post('/a', `{"a": "${piece.repeat(50_000)}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test('explains files it knows but cannot use', async () => {
    await expect(load(JSON.stringify({ info: { schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] }))).rejects.toThrow(/no requests/i);
    await expect(load(JSON.stringify({ id: '1', name: 'Old', order: [], requests: [{ method: 'GET', url: 'http://x/a' }] }))).rejects.toMatchObject({ suggestion: expect.stringContaining('v2.1') });
    await expect(load('type Query {\n  papers: [Paper]\n}')).rejects.toThrow(/GraphQL/);
    await expect(load('asyncapi: 3.0.0\ninfo: { title: x }\nchannels: {}')).rejects.toThrow(/AsyncAPI/);
    await expect(load('<?xml version="1.0"?><wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"></wsdl:definitions>')).rejects.toThrow(/SOAP/);
    await expect(load('syntax = "proto3";\nservice Papers { rpc Get (A) returns (B); }')).rejects.toThrow(/gRPC/);
    await expect(load('{"hello": 1}')).rejects.toThrow(/does not know/i);
  });

  test('the second try at a valid request uses the optional values from the example', async () => {
    const api = await load(read('shop.postman.json'));
    const list = get(api, 'GET /v1/papers');
    const registry = new SchemaRegistry(api.document);
    expect(buildBaseline(list, registry)).toMatchObject({ plan: { query: [], headers: {} } });
    expect(buildBaseline(list, registry, { documented: true })).toMatchObject({ plan: { query: [['page', '1'], ['colour', 'white']], headers: { 'X-Shop': 'main' } } });
  });
});
