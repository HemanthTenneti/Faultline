import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { main } from '../../src/cli/index.ts';
import { compare, readReport } from '../../src/compare.ts';
import { plan } from '../../src/engine.ts';
import { buildReports } from '../../src/reporter/index.ts';
import { toLatex } from '../../src/reporter/latex.ts';
import { startUi, type UiServer } from '../../src/server/index.ts';
import { api, body, defaults, run, spec, type Answer, type Call } from './tiny-api.ts';

const docs = spec({ '/things': { post: { requestBody: body({ name: { type: 'string' }, size: { type: 'integer' } }, ['name']), responses: {} } }, '/ping': { get: { responses: {} } } });
/** Correct, except that it crashes when a listed field is null, or "name" is missing. */
const answer = (fields: string[], { method, path, json, type }: Call): Answer => {
  if (method === 'GET' && path === '/ping') return [200, {}];
  if (method !== 'POST' || path !== '/things') return [405];
  if (type !== 'application/json' || typeof json !== 'object' || json === null) return [400, {}];
  if (fields.some((field) => json[field] === null || (field === 'name' && json[field] === undefined))) return [500, {}];
  return typeof json.name === 'string' && (json.size === undefined || Number.isInteger(json.size)) ? [201, { id: 1 }] : [400, {}];
};
const broken = (fields: string[]) => api((call) => answer(fields, call));
const crashes = (list: { test: string; severity: string }[]) => list.filter((f) => f.severity === 'high').map((f) => f.test).sort();

describe('comparing two scans', () => {
  test('tells new, fixed and remaining failures apart', async () => {
    const before = await run(docs, (await broken(['name'])).baseUrl);
    const after = await run(docs, (await broken(['size'])).baseUrl);
    const found = compare(readReport(buildReports(before).json), after);
    expect(found.with).toBe(before.startedAt);
    expect(crashes(found.fixed)).toEqual(expect.arrayContaining(['name: missing']));
    expect(crashes(found.fresh)).toEqual([expect.stringContaining('size')]);
    expect(found.fresh[0]).toMatchObject({ endpoint: 'POST /things' });
    expect(compare(before, before)).toMatchObject({ fresh: [], fixed: [], unchecked: 0 });
    expect(compare(before, before).remaining).toBeGreaterThan(0);
  });

  test('a failure whose case did not run again is not called fixed', async () => {
    const before = await run(docs, (await broken(['name'])).baseUrl);
    const after = await run(docs, (await broken([])).baseUrl, { include: ['GET /ping'] });
    const found = compare(before, after);
    expect(found.fixed).toEqual([]);
    expect(found.unchecked).toBeGreaterThan(0);
  });

  test('every report shows it, and text from the API stays harmless', async () => {
    const before = await run(docs, (await broken(['name'])).baseUrl);
    const after = await run(docs, (await broken(['size'])).baseUrl);
    after.comparison = compare(before, after);
    after.comparison.fresh[0]!.test = '<b>\\input{x}';
    const { html, markdown, json } = buildReports(after);
    for (const text of [html, markdown, toLatex(after)]) expect(text).toMatch(/Since the scan (?:of|on)/);
    expect(html).not.toContain('<b>');
    expect(toLatex(after)).not.toContain('\\input{x}');
    expect(JSON.parse(json).comparison.fixed.length).toBeGreaterThan(0);
  });

  test.each(['', '{}', '[]', '{"schemaVersion":1}', '{"schemaVersion":1,"startedAt":"x","endpoints":[{"cases":[{"findings":[{}]}]}]}', '{"schemaVersion":2,"endpoints":[]}'])('a file that is not a report is refused: %s', (text) => {
    expect(() => readReport(text)).toThrow(/not a report/);
  });
});

test('a retest sends the valid requests and only the cases that failed', async () => {
  const before = await run(docs, (await broken(['name'])).baseUrl);
  const failed = before.endpoints.flatMap((e) => e.cases.filter((c) => c.findings.length)).length;
  const { baseUrl } = await broken([]);
  const after = await run(docs, baseUrl, { retest: before });
  const cases = after.endpoints.flatMap((e) => e.cases);
  expect(cases.filter((c) => c.generator !== 'baseline')).toHaveLength(failed);
  expect(cases.filter((c) => c.generator === 'baseline')).toHaveLength(2);
  expect(after.endpoints.every((e) => e.omittedCases === 0)).toBe(true);
  expect(after.notTested.join()).toMatch(/Only the cases that failed/);
  expect(compare(before, after)).toMatchObject({ fresh: [], remaining: 0, unchecked: 0 });
  const planned = await plan({ ...defaults, docs, baseUrl, retest: before });
  expect(planned.endpoints.flatMap((e) => e.cases)).toHaveLength(failed + 2);
  expect(planned.endpoints.every((e) => e.omitted === 0)).toBe(true);
});

describe('on the command line', () => {
  const cli = async (args: string[], cwd: string) => {
    let out = '';
    let err = '';
    const code = await main(args, { out: (t) => void (out += t), err: (t) => void (err += t), env: {}, interactive: false, cwd, sleep: async () => {} });
    return { code, out, err };
  };
  const setup = async (fields: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'faultline-'));
    writeFileSync(join(dir, 'api.json'), docs.text);
    const state = { fields };
    const { baseUrl } = await api((call) => answer(state.fields, call));
    return { dir, state, args: ['scan', 'api.json', '--base-url', baseUrl, '--rate', '1000'] };
  };

  test('a second scan says what changed, and its exit code stays the same', async () => {
    const { dir, state, args } = await setup(['name', 'size']);
    expect((await cli(args, dir)).out).not.toContain('Since the scan');
    state.fields = ['size'];
    const { out, code } = await cli(args, dir);
    expect(out).toMatch(/Since the scan of .*: 0 new, [1-9]\d* fixed, [1-9]\d* still there/);
    expect(code).toBe(1);
    const other = await setup([]);
    expect((await cli([...args.slice(0, 3), other.args[3]!, '--rate', '1000'], dir)).out).not.toContain('Since the scan');
  });

  test('a scan that stopped early is no measure for the next one', async () => {
    const { dir, args } = await setup(['name']);
    await cli(args, dir);
    const file = join(dir, 'faultline-report/report.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), stoppedEarly: 'The scan was cancelled.' }));
    expect((await cli(args, dir)).out).not.toContain('Since the scan');
  });

  test('--compare counts only new failures for the exit code', async () => {
    const { dir, state, args } = await setup(['name']);
    await cli([...args, '--out', 'main'], dir);
    expect((await cli([...args, '--compare', 'main/report.json'], dir)).code).toBe(0);
    state.fields = ['name', 'size'];
    expect((await cli([...args, '--compare', 'main/report.json'], dir)).code).toBe(1);
    const wrong = await cli([...args, '--compare', 'none.json'], dir);
    expect([wrong.code, wrong.err]).toEqual([2, expect.stringContaining('none.json')]);
  });

  test('--retest leaves the full report alone', async () => {
    const { dir, state, args } = await setup(['name', 'size']);
    const missing = await cli([...args, '--retest'], dir);
    expect([missing.code, missing.err]).toEqual([2, expect.stringContaining('full scan')]);
    await cli(args, dir);
    const full = readFileSync(join(dir, 'faultline-report/report.json'), 'utf8');
    state.fields = [];
    const { out, code } = await cli([...args, '--retest'], dir);
    expect(code).toBe(0);
    expect(out).toMatch(/0 new, [1-9]\d* fixed, 0 still there/);
    expect(readFileSync(join(dir, 'faultline-report/report.json'), 'utf8')).toBe(full);
    expect(existsSync(join(dir, 'faultline-report/retest/report.html'))).toBe(true);
  });
});

describe('in the browser', () => {
  let ui: UiServer;
  afterEach(() => ui.close());

  test('a second scan is compared with the first, and a retest uses the last full scan', async () => {
    ui = await startUi();
    const url = new URL(ui.url);
    const { baseUrl } = await broken(['name']);
    const scan = async (extra = {}) => {
      const response = await fetch(`${url.origin}/api/scan`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-faultline-token': url.hash.replace('#token=', '') }, body: JSON.stringify({ docs, baseUrl, credentials: {}, rate: 1000, timeoutMs: 5000, maxCases: 200, ...extra }) });
      return response.ok ? JSON.parse((await response.text()).trim().split('\n').at(-1)!).result : response.json();
    };
    expect((await scan({ retest: true })).error).toMatch(/no earlier scan/i);
    const first = await scan();
    expect(first.comparison).toBeUndefined();
    const again = await scan({ retest: true });
    expect(again.comparison).toMatchObject({ with: first.startedAt, fresh: [], fixed: [], unchecked: 0 });
    expect((await scan({ retest: true })).comparison.with).toBe(first.startedAt);
    expect((await scan()).comparison.with).toBe(first.startedAt);
  });
});
