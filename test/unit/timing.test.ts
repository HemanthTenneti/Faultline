import { describe, expect, test } from 'vitest';
import { plan } from '../../src/engine.ts';
import { roughly, Timing } from '../../src/timing.ts';
import type { ScanEvent } from '../../src/types.ts';
import { api, body, defaults, run, spec, users, usersApi } from './tiny-api.ts';

test.each([[1, 'less than a minute'], [55, 'less than a minute'], [70, 'about 1 min'], [130, 'about 2 min'], [3500, 'about 58 min'], [3590, 'about 1 h'], [5400, 'about 1 h 30 min'], [90_000, 'about 25 h']])('%i seconds is %s', (seconds, text) => {
  expect(roughly(seconds)).toBe(text);
});

test('the started event says how many cases each endpoint probably has', async () => {
  const { baseUrl } = await api(usersApi().handler);
  const docs = spec({ ...users, '/upload': { post: { requestBody: { content: { 'image/png': { schema: {} } } }, responses: {} } }, '/things': { post: { requestBody: body({ name: { type: 'string' } }), responses: {} } } });
  const events: ScanEvent[] = [];
  await run(docs, baseUrl, {}, (event) => events.push(event));
  const started = events.find((e) => e.type === 'started')!;
  const planned = await plan({ ...defaults, docs, baseUrl });
  expect(started.endpoints).toEqual(planned.endpoints.map((e) => e.id));
  expect(started.cases).toEqual(planned.endpoints.map((e) => e.cases.length));
  expect(started.cases[started.endpoints.indexOf('POST /upload')]).toBe(0);
});

describe('time left', () => {
  const start = (...cases: number[]) => {
    const timing = new Timing();
    timing.add({ type: 'started', endpoints: cases.map((_, i) => `GET /${i}`), cases }, 0);
    return timing;
  };
  const judged = (timing: Timing, n: number) => {
    for (let i = 0; i < n; i++) timing.add({ type: 'case' }, 0);
  };

  test('follows the speed so far', () => {
    const timing = start(100, 500);
    timing.add({ type: 'endpoint', id: 'GET /0', plannedCases: 100 }, 0);
    judged(timing, 100);
    expect([timing.judged, timing.total]).toEqual([100, 600]);
    expect(timing.left(20_000)).toBe('about 2 min left');
  });

  test('a skipped or shorter endpoint makes it shorter', () => {
    const timing = start(100, 500, 100);
    timing.add({ type: 'endpoint', id: 'GET /0', plannedCases: 100 }, 0);
    judged(timing, 100);
    timing.add({ type: 'endpoint', id: 'GET /1', plannedCases: 0 }, 20_000);
    expect(timing.total).toBe(200);
    expect(timing.left(20_000)).toBe('less than a minute left');
  });

  test('says nothing before it knows the speed, or when nothing is left', () => {
    const timing = start(100);
    expect(timing.left(500)).toBe('');
    judged(timing, 5);
    expect(timing.left(1000)).toBe('');
    judged(timing, 100);
    expect(timing.left(60_000)).toBe('');
  });
});
