import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach } from 'vitest';
import { scan } from '../../src/engine.ts';
import type { ScanEvent, ScanOptions, ScanResult } from '../../src/types.ts';

export interface Call { method: string; path: string; query: string; body: string; json?: any; auth?: string; type?: string }
export type Answer = [status: number, body?: unknown, headers?: Record<string, string>] | 'drop';

export let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});
/** A tiny API. Returns its address and every request it saw. */
export async function api(handler: (call: Call, calls: Call[]) => Answer): Promise<{ baseUrl: string; calls: Call[] }> {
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

export const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'integer' } });
export const body = (properties: object, required: string[] = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', required, properties } } } });
export const spec = (paths: object, extra: object = {}) => ({ name: 'spec.json', text: JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths, ...extra }) });
export const ok = { 200: { description: 'ok' } };
export const defaults: Omit<ScanOptions, 'docs' | 'baseUrl'> = { credentials: {}, rate: 5000, timeoutMs: 1000, maxCases: 200, readOnly: false, include: [], exclude: [], params: {}, otherIds: {}, methods: [], createTestData: false, cleanUp: false };
export const run = (docs: ScanOptions['docs'], baseUrl: string, options: Partial<ScanOptions> = {}, onEvent?: (e: ScanEvent) => void, signal?: AbortSignal) =>
  scan({ ...defaults, docs, baseUrl, ...options }, onEvent, signal, { sleep: async () => {} });
export const of = (result: ScanResult, id: string) => result.endpoints.find((e) => e.endpoint.id === id)!;
export const kinds = (result: ScanResult) => result.endpoints.flatMap((e) => e.cases.flatMap((c) => c.findings.map((f) => `${e.endpoint.id} ${f.kind} ${f.status}`)));

export const users = {
  '/users': { get: { responses: {} }, post: { requestBody: body({ name: { type: 'string' }, age: { type: 'integer', minimum: 0 } }, ['name']), responses: {} } },
  '/users/{id}': { parameters: [idParam()], get: { responses: {} }, put: { requestBody: body({ name: { type: 'string' } }), responses: {} }, delete: { responses: {} } },
};
/** A correct users API that starts with record 1. */
export function usersApi() {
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
