import type { AddressInfo } from 'node:net';
import { createSampleApp, seed, TOKEN, type Store } from './app.ts';
import { openapi } from './openapi.ts';

export interface SampleApi {
  docs: { name: string; text: string };
  baseUrl: string;
  bearer: string;
  /** Records of another user, which the token should not be able to read. */
  otherIds: Record<string, string>;
  /** The records that were there at the start, as they are now. */
  originals(): Store;
  requestCount(): number;
  close(): Promise<void>;
}

/** Starts the sample API, reachable only from this machine. Port 0 picks a free one. */
export function startSampleApi(port = 0): Promise<SampleApi> {
  const store = seed();
  const first = seed();
  let requests = 0;
  return new Promise((started, failed) => {
    const server = createSampleApp(store).listen(port, '127.0.0.1', (error?: Error) => {
      if (error) return failed(error);
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const original = (name: keyof Store) => store[name].filter((row) => first[name].some((r) => r.id === row.id));
      started({
        docs: { name: 'openapi.json', text: JSON.stringify({ ...openapi, servers: [{ url: baseUrl }] }, null, 2) },
        baseUrl,
        bearer: TOKEN,
        otherIds: { '/orders:id': '2' },
        originals: () => ({ users: original('users'), products: original('products'), orders: original('orders') }),
        requestCount: () => requests,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
    server.on('request', () => requests++);
  });
}
