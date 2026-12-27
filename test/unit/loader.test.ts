import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { extractFromHtml } from '../../src/loader/html.ts';
import { loadApi, LoaderError } from '../../src/loader/index.ts';
import { assertAddressAllowed } from '../../src/loader/source.ts';
import type { ApiModel, Endpoint } from '../../src/types.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const read = (name: string) => readFileSync(fixture(name), 'utf8');
const endpoint = (api: ApiModel, id: string): Endpoint => {
  const found = api.endpoints.find((e) => e.id === id);
  if (!found) throw new Error(`${id} not in ${api.endpoints.map((e) => e.id).join(', ')}`);
  return found;
};

let server: Server | undefined;
afterEach(() => server?.close());
/** Serves fixed bodies by path; anything else is a 404. */
async function serve(routes: Record<string, string>): Promise<string> {
  server = createServer((req, res) => {
    const body = routes[req.url ?? ''];
    if (body === undefined) return void res.writeHead(404).end('nope');
    res.writeHead(200, { 'content-type': body.trimStart().startsWith('<') ? 'text/html' : 'text/plain' }).end(body);
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const spec = JSON.stringify({ openapi: '3.1.0', info: { title: 'Found', version: '1' }, paths: { '/x': { get: { responses: { 200: { description: 'ok' } } } } } });

describe('spec versions', () => {
  test.each([['swagger2', '2.0'], ['openapi30', '3.0.3'], ['openapi31', '3.1.0'], ['openapi32', '3.2.0']])(
    '%s gives the same endpoints as OpenAPI 3.1',
    async (name, version) => {
      const api = await loadApi(fixture(`shop-${name}.yaml`));
      const reference = await loadApi(fixture('shop-openapi31.yaml'));
      expect(api.source).toMatchObject({ kind: 'openapi', specVersion: version });
      expect(api.endpoints).toEqual(reference.endpoints);
      expect(api.servers).toEqual(['https://api.shop.test/v1']);
      const schemas = (api.document.components as { schemas: unknown }).schemas;
      expect(schemas).toEqual((reference.document.components as { schemas: unknown }).schemas);
      expect(api.warnings).toEqual([]);
    },
  );

  test('reads parameters, body, security and responses', async () => {
    const api = await loadApi(fixture('shop-openapi30.yaml'));
    expect(endpoint(api, 'GET /items').params).toEqual([
      { name: 'limit', in: 'query', required: false, style: 'form', explode: true, schema: { type: 'integer', minimum: 1, maximum: 50 } },
    ]);
    const post = endpoint(api, 'POST /items');
    expect(post.auth).toBe('required');
    expect(post.security).toEqual([[{ type: 'apiKey', in: 'header', name: 'X-Key' }]]);
    expect(post.body).toMatchObject({ required: true, mediaType: 'application/json', schema: { $ref: 'faultline:doc#/components/schemas/Item' } });
    expect(endpoint(api, 'GET /items').auth).toBe('none');
    const get = endpoint(api, 'GET /items/{id}');
    expect(get.params[0]).toMatchObject({ name: 'id', in: 'path', required: true });
    expect(Object.keys(get.responses)).toEqual(['200', '404']);
  });

  test.each(['openapi.yaml', 'swagger.yaml'])('follows references to other files: multi/%s', async (name) => {
    const api = await loadApi(fixture(`multi/${name}`));
    const body = endpoint(api, 'POST /pets').body;
    expect(body?.required).toBe(true);
    const ref = (body?.schema as { $ref: string }).$ref.replace('faultline:doc#/', '');
    const target = ref.split('/').reduce<any>((node, key) => node[key.replaceAll('~1', '/').replaceAll('~0', '~')], api.document);
    expect(target.required).toEqual(['name']);
  });

  test('reads a reference that holds a plain "%"', async () => {
    const text = JSON.stringify({ openapi: '3.0.0', info: { title: 'x', version: '1' }, paths: { '/a': { get: { parameters: [{ $ref: '#/components/parameters/50%' }], responses: {} } } }, components: { parameters: { '50%': { name: 'q', in: 'query', schema: { type: 'string' } } } } });
    expect(endpoint(await loadApi({ name: 'x.json', text }), 'GET /a').params).toMatchObject([{ name: 'q' }]);
  });

  test('accepts an unquoted version number', async () => {
    const api = await loadApi({ name: 's.yaml', text: 'swagger: 2.0\ninfo: {title: T, version: 1}\npaths: {/a: {get: {responses: {200: {description: ok}}}}}' });
    expect(api.endpoints.map((e) => e.id)).toEqual(['GET /a']);
  });

  test('keeps a spec that has a broken parameter, with a warning', async () => {
    const api = await loadApi({ name: 's.json', text: JSON.stringify({ swagger: '2.0', info: { title: 'T', version: '1' }, paths: { '/a': { get: { parameters: [{ name: 'q' }], responses: { 200: { description: 'ok' } } } } } }) });
    expect(api.endpoints).toHaveLength(1);
    expect(api.warnings.join()).toContain('q');
  });

  test('treats Swagger 2.0 form fields as a URL-encoded form', async () => {
    const api = await loadApi({ name: 's.json', text: JSON.stringify({ swagger: '2.0', info: { title: 'T', version: '1' }, paths: { '/a': { post: { parameters: [{ name: 'q', in: 'formData', type: 'string', required: true }], responses: { 200: { description: 'ok' } } } } } }) });
    expect(endpoint(api, 'POST /a')).toMatchObject({ body: { mediaType: 'application/x-www-form-urlencoded' } });
    expect(endpoint(api, 'POST /a').unsupported).toBeUndefined();
  });

  test('marks file uploads and newer methods as unsupported', async () => {
    const api = await loadApi({ name: 's.json', text: JSON.stringify({ openapi: '3.2.0', info: { title: 'T', version: '1' }, paths: { '/a': { query: { responses: {} }, post: { requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } }, responses: { 200: { description: 'ok' } } } } } }) });
    expect(endpoint(api, 'POST /a').unsupported).toMatch(/multipart/);
    expect(api.warnings.join()).toMatch(/QUERY \/a/);
  });

  test('an empty security requirement makes credentials optional', async () => {
    const make = (security: unknown) => loadApi({ name: 's.json', text: JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, security: [{ b: [] }], components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } }, paths: { '/a': { get: { ...(security ? { security } : {}), responses: { 200: { description: 'ok' } } } } } }) });
    expect((await make(undefined)).endpoints[0]).toMatchObject({ auth: 'required', security: [[{ type: 'bearer' }]] });
    expect((await make([])).endpoints[0]).toMatchObject({ auth: 'none', security: [] });
    expect((await make([{ b: [] }, {}])).endpoints[0]!.auth).toBe('optional');
  });
});

describe('finding a spec behind a docs page', () => {
  const pages: [string, string, string][] = [
    ['Swagger UI', '<script>window.ui = SwaggerUIBundle({ url: "/hidden/spec.json", dom_id: "#x" })</script>', '/hidden/spec.json'],
    ['Swagger UI list', '<script>SwaggerUIBundle({ urls: [{url: "/hidden/spec.json", name: "a"}] })</script>', '/hidden/spec.json'],
    ['Redoc', '<redoc spec-url="/hidden/spec.json"></redoc>', '/hidden/spec.json'],
    ['Redoc init', '<script>Redoc.init("/hidden/spec.json", {}, el)</script>', '/hidden/spec.json'],
    ['Scalar', '<script id="api-reference" data-url="/hidden/spec.json"></script>', '/hidden/spec.json'],
    ['RapiDoc', '<rapi-doc spec-url="/hidden/spec.json"></rapi-doc>', '/hidden/spec.json'],
    ['Stoplight Elements', '<elements-api apiDescriptionUrl="/hidden/spec.json"></elements-api>', '/hidden/spec.json'],
    ['service-desc link', '<link rel="service-desc" href="/hidden/spec.json">', '/hidden/spec.json'],
    ['download link', '<a href="/hidden/spec.json">Download the OpenAPI file</a>', '/hidden/spec.json'],
    ['usual address', '<p>Welcome</p>', '/v3/api-docs'],
  ];
  test.each(pages)('%s', async (_name, html, at) => {
    const base = await serve({ '/docs': `<!doctype html><html><body>${html}</body></html>`, [at]: spec });
    const api = await loadApi(`${base}/docs`);
    expect(api).toMatchObject({ title: 'Found', source: { kind: 'openapi', location: base + at } });
    expect(api.endpoints[0]).toMatchObject({ id: 'GET /x', certainty: 'spec' });
  });

  test('reads the address from a linked swagger-initializer.js', async () => {
    const base = await serve({ '/ui/': '<html><script src="./swagger-initializer.js"></script></html>', '/ui/swagger-initializer.js': 'window.ui = SwaggerUIBundle({ url: "../deep/spec.json" })', '/deep/spec.json': spec });
    expect((await loadApi(`${base}/ui/`)).title).toBe('Found');
  });

  test('finds a spec address held in a variable, preferring the same site', async () => {
    const routes: Record<string, string> = { '/': '<html><script src="./swagger-initializer.js"></script></html>', '/api/v3/openapi.json': spec };
    const base = await serve(routes);
    routes['/swagger-initializer.js'] = `const all = "a=http://127.0.0.1:9/other.json,b=${base}/api/v3/openapi.json"; const u = all.split(","); window.ui = SwaggerUIBundle({ url: u });`;
    expect((await loadApi(`${base}/`)).source.location).toBe(`${base}/api/v3/openapi.json`);
  });

  test('finds a spec address passed to fetch', async () => {
    const base = await serve({ '/': '<html><script>fetch("/odd/spec.json").then(j => SwaggerUIBundle({ spec: j }))</script></html>', '/odd/spec.json': spec });
    expect((await loadApi(`${base}/`)).title).toBe('Found');
  });

  test('reads a spec embedded in the page or its script', async () => {
    const base = await serve({ '/a': `<html><script>const __redoc_state = {"menu":{},"spec":{"data":${spec}}};</script></html>`, '/b/': '<html><script src="swagger-ui-init.js"></script></html>', '/b/swagger-ui-init.js': `var options = {\n "swaggerDoc": ${spec},\n "customOptions": {} };` });
    expect((await loadApi(`${base}/a`)).title).toBe('Found');
    expect((await loadApi(`${base}/b/`)).title).toBe('Found');
  });

  test('explains a page that needs JavaScript', async () => {
    const base = await serve({ '/': read('docs/javascript-only.html') });
    const error = await loadApi(`${base}/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LoaderError);
    expect((error as LoaderError).suggestion).toMatch(/openapi\.json/);
    expect((error as LoaderError).suggestion).toContain('Webpage, Complete');
  });

  test('says how to read a page that only lets browsers in', async () => {
    const server = createServer((_req, res) => void res.writeHead(403, { 'cf-mitigated': 'challenge' }).end('Just a moment...'));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const error = (await loadApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`).catch((e: unknown) => e)) as LoaderError;
    server.close();
    expect(error.message).toContain('only lets browsers in');
    expect(error.suggestion).toContain('Webpage, Complete');
  });
});

describe('reading endpoints out of HTML', () => {
  test('finds badges, code blocks, headings and parameter tables', () => {
    const { endpoints } = extractFromHtml(read('docs/handwritten-tables.html'), 'https://acme.test/docs');
    expect(endpoints.map((e) => e.id)).toEqual(['GET /users', 'POST /users', 'GET /users/{id}']);
    expect(endpoints.every((e) => e.certainty === 'guessed' && e.auth === 'unknown')).toBe(true);
    expect(endpoints[0]!.params).toMatchObject([{ name: 'page', in: 'query', required: false, schema: { type: 'integer' } }]);
    expect(endpoints[1]!.body?.schema).toEqual({ type: 'object', required: ['email'], properties: { email: { type: 'string', format: 'email' }, age: { type: 'integer' } } });
    expect(endpoints[1]!.body?.example).toBeUndefined();
    expect(endpoints[2]!.params).toMatchObject([{ name: 'id', in: 'path', required: true }]);
  });

  test('finds curl examples with bodies and query strings', () => {
    const { endpoints, servers } = extractFromHtml(read('docs/handwritten-curl.html'), 'https://acme.test/docs');
    expect(endpoints.map((e) => e.id)).toEqual(['POST /v2/orders', 'GET /v2/orders']);
    expect(endpoints[0]!.body).toMatchObject({ example: { sku: 'A1', qty: 2 }, schema: { type: 'object', properties: { sku: { type: 'string' }, qty: { type: 'integer' } } } });
    expect(endpoints[1]!.params).toMatchObject([{ name: 'status', in: 'query', required: false, example: 'open' }]);
    expect(servers).toEqual(['https://api.acme.test']);
  });
});

describe('layouts seen on real sites', () => {
  test('lowercase badges, placeholders in capitals and one-column tables', () => {
    const { endpoints } = extractFromHtml(
      `<html><h2>List comments</h2><div><span class="label">get</span><span>/repos/{owner}/comments</span></div>
       <table><caption>Path parameters</caption><tr><th>Name, Type, Description</th></tr>
       <tr><td><code>owner</code> <span>string</span> <span>Required</span><p>The account owner.</p></td></tr></table>
       <table><caption>Query parameters</caption><tr><th>Name, Type, Description</th></tr>
       <tr><td><code>per_page</code> <span>integer</span><p>Results per page.</p></td></tr></table>
       <div><code>curl -L https://api.x.test/repos/OWNER/comments</code></div></html>`,
      'https://x.test',
    );
    expect(endpoints.map((e) => e.id)).toEqual(['GET /repos/{owner}/comments']);
    expect(endpoints[0]!.params).toMatchObject([{ name: 'owner', in: 'path' }, { name: 'per_page', in: 'query', required: false, schema: { type: 'integer' } }]);
  });

  test('a table above the endpoint line belongs to the endpoint in the same section', () => {
    const table = (name: string) => `<h3>Parameters</h3><table><tr><th>Name</th><th>Type</th></tr><tr><td>${name}</td><td>string</td></tr></table><h3>Code samples</h3><h4>Shell</h4>`;
    const { endpoints } = extractFromHtml(
      `<html><h2>List cats</h2>${table('breed')}<pre>curl https://x.test/cats</pre><h2>List dogs</h2>${table('size')}<pre>curl https://x.test/dogs</pre>
       <h2>GET /birds</h2>${table('wings')}</html>`,
      'https://x.test',
    );
    expect(endpoints.map((e) => [e.id, e.params.map((p) => p.name)])).toEqual([['GET /cats', ['breed']], ['GET /dogs', ['size']], ['GET /birds', ['wings']]]);
  });

  test('fields laid out without tables, with limits and allowed values', () => {
    const { endpoints, servers } = extractFromHtml(read('docs/rendered-fields.html'), 'https://docs.zoo.test');
    // Not the ones that sentences mention, the shortened path in the first curl, or the footer.
    expect(endpoints.map((e) => e.id)).toEqual(['GET /api/v1/zoos/{zoo_id}/animals', 'POST /api/v1/zoos/{zoo_id}/animals', 'POST /api/v1/photos', 'GET /api/v1/keepers']);
    const [list, add, photo, keepers] = endpoints as [Endpoint, Endpoint, Endpoint, Endpoint];
    expect(list.params).toMatchObject([
      { name: 'zoo_id', in: 'path', required: true, schema: { type: 'integer', minimum: 1, maximum: 2147483647 } },
      { name: 'diet', in: 'query', required: false, schema: { type: 'string', enum: ['any', 'meat', 'plants'] } },
      { name: 'cursor', in: 'query', required: false, schema: { type: ['string', 'null'], maxLength: 40 } },
    ]);
    expect([list.auth, list.security, keepers.auth]).toEqual(['required', [[{ type: 'bearer' }]], 'unknown']);
    expect(add.params.map((p) => p.name)).toEqual(['zoo_id']);
    expect(add.body).toMatchObject({
      required: true,
      schema: {
        required: ['name', 'keepers'],
        properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, zoo_id: { type: 'integer' }, keepers: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 5 }, tag: { type: ['integer', 'string', 'null'] } },
      },
      example: { name: 'Leo', keepers: [3] },
    });
    expect(photo.unsupported).toContain('multipart/form-data');
    expect(servers).toEqual(['https://api.zoo.test']);
  });

  test('sentences count when nothing else names an endpoint', () => {
    const { endpoints } = extractFromHtml('<p>Call <code>GET /cats</code> to list cats, or <code>POST /cats</code> to add one.</p>', 'https://x.test');
    expect(endpoints.map((e) => e.id)).toEqual(['GET /cats', 'POST /cats']);
  });

  test('a response example does not become the request example', () => {
    const { endpoints } = extractFromHtml('<h2>POST /cats</h2><h3>Body</h3><table><tr><th>Name</th><th>Type</th></tr><tr><td>name</td><td>string</td></tr></table><pre>{"id": 1, "status": "ok"}</pre>', 'https://x.test');
    expect(endpoints[0]!.body?.example).toBeUndefined();
  });

  test('nested fields become objects and lists, whichever row comes first', () => {
    const row = (name: string, type: string, required: string) => `<tr><td>${name}</td><td>${type}</td><td>${required}</td></tr>`;
    const rows = [row('address.city', 'string', 'yes'), row('address', 'object', 'yes'), row('tags[].name', 'string', 'yes'), row('items', 'array', 'no'), row('items.sku', 'string', 'no'), row('codes[]', 'integer', 'no'), row('constructor.x', 'string', 'no')];
    const api = extractFromHtml(`<h2>POST /users</h2><table><tr><th>Name</th><th>Type</th><th>Required</th></tr>${rows.join('')}</table>`, 'http://x');
    const text = { type: 'string' };
    expect(endpoint(api, 'POST /users').body!.schema).toEqual({
      type: 'object',
      required: ['address'],
      properties: {
        address: { type: 'object', required: ['city'], properties: { city: text } },
        tags: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: text } } },
        items: { type: 'array', items: { type: 'object', properties: { sku: text } } },
        codes: { type: 'array', items: { type: 'integer' } },
        constructor: { type: 'object', properties: { x: text } },
      },
    });
  });

  test('real IDs in example paths become parameters', () => {
    const { endpoints } = extractFromHtml('<table><tr><td>GET</td><td><a>/posts/1</a></td></tr><tr><td>GET</td><td><a>/posts/1/comments</a></td></tr></table>', 'https://x.test');
    expect(endpoints.map((e) => e.id)).toEqual(['GET /posts/{id}', 'GET /posts/{id}/comments']);
    expect(endpoints[0]!.params[0]).toMatchObject({ schema: { type: 'integer' }, example: '1' });
  });
});

describe('safety', () => {
  test('a remote spec cannot make Faultline read a local file', async () => {
    const secret = fixture('multi/schemas.yaml');
    const text = JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths: { '/a': { post: { requestBody: { content: { 'application/json': { schema: { $ref: `${secret}#/Pet` } } } }, responses: { 200: { description: 'ok' } } } } } });
    const base = await serve({ '/openapi.json': text });
    const api = await loadApi(`${base}/openapi.json`);
    expect(JSON.stringify(api.document)).not.toContain('"name":{"type":"string"}');
    expect(api.warnings.join()).toMatch(/reference/i);
  });

  test('a public document may not lead to a private address', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '192.168.0.4', '172.20.0.1', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
      expect(() => assertAddressAllowed(address, true), address).toThrow(LoaderError);
      expect(() => assertAddressAllowed(address, false)).not.toThrow();
    }
    expect(() => assertAddressAllowed('93.184.216.34', true)).not.toThrow();
  });

  test('explains a missing file', async () => {
    await expect(loadApi('./no-such-file.yaml')).rejects.toThrow(/no-such-file\.yaml/);
  });
});
