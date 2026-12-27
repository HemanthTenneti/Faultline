import { describe, expect, test } from 'vitest';
import type { Inspected } from '../../ui/src/types.ts';
import { documentedServer, firstSettings, toOptions, withChange, type Settings } from '../../ui/src/settings.ts';

const api: Inspected = { title: 'T', version: '1', source: { kind: 'openapi', location: 'https://docs.x.test/openapi.json', foundBy: '' }, servers: ['/v1'], warnings: [], endpoints: [{ id: 'GET /a', auth: 'none', certainty: 'spec' }, { id: 'POST /b', auth: 'none', certainty: 'spec', unsupported: 'Files.' }] };
const read = (change: Partial<Settings>) => toOptions({ ...firstSettings(api), ...change }, 'https://x', api);

describe('settings form', () => {
  test('fills in the documented server, but never one that looks like production', () => {
    expect(documentedServer(api)).toBe('https://docs.x.test/v1');
    expect(firstSettings(api).baseUrl).toBe('https://docs.x.test/v1');
    const production = { ...api, servers: ['https://api.example.com'] };
    expect([documentedServer(production), firstSettings(production).baseUrl]).toEqual(['https://api.example.com', '']);
    expect(documentedServer({ ...api, servers: ['https://{region}.x.com'] })).toBeUndefined();
  });

  test('builds the options of a scan', () => {
    expect(read({ auth: 'basic', user: 'ada', password: 'pw', params: 'id=4\n\n/users:id = 5 ', timeout: '3', left: new Set(['POST /b']) })).toEqual({
      options: expect.objectContaining({ baseUrl: 'https://docs.x.test/v1', credentials: { basic: 'ada:pw' }, params: { id: '4', '/users:id': '5' }, timeoutMs: 3000, include: [], exclude: ['POST /b'] }),
    });
  });

  test.each([
    [{ baseUrl: '' }, 'baseUrl'], [{ baseUrl: 'localhost:3000' }, 'baseUrl'], [{ baseUrl: 'https://api.example.com' }, 'confirmed'], [{ auth: 'bearer' }, 'bearer'], [{ auth: 'apiKey' }, 'apiKey'], [{ auth: 'basic' }, 'user'],
    [{ rate: '0' }, 'rate'], [{ rate: '' }, 'rate'], [{ timeout: 'x' }, 'timeout'], [{ maxCases: '1.5' }, 'maxCases'], [{ params: 'oops' }, 'params'], [{ otherIds: 'id=' }, 'otherIds'], [{ left: new Set(['GET /a']) }, 'left'],
  ] as [Partial<Settings>, string][])('%j is explained at the field', (change, field) => {
    const result = read(change);
    expect('problems' in result && Object.keys(result.problems)).toEqual([field]);
  });

  test('accepting one production address does not accept the next', () => {
    const accepted = { ...firstSettings(api), baseUrl: 'https://api.mine.com', confirmed: true };
    expect(withChange(accepted, 'baseUrl', 'https://api.other.com')).toMatchObject({ baseUrl: 'https://api.other.com', confirmed: false });
    expect(withChange(accepted, 'rate', '2')).toMatchObject({ rate: '2', confirmed: true });
  });

  test('credentials of another kind are not sent', () => expect(read({ bearer: 'left-over' })).toMatchObject({ options: { credentials: {} } }));
});
