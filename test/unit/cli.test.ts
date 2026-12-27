import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { main, type Io } from '../../src/cli/index.ts';

let dir: string;
let server: Server | undefined;
let calls: string[];
let auth: (string | undefined)[];
/** What the API answers when "n" is not an integer. */
let status: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'faultline-'));
  [calls, auth, status] = [[], [], 400];
  writeFileSync(join(dir, 'api.json'), JSON.stringify({ openapi: '3.1.0', info: { title: 'Tiny', version: '1' }, paths: { '/a': { get: { summary: 'Read a', parameters: [{ name: 'n', in: 'query', schema: { type: 'integer' } }], responses: {} } } } }));
});
afterEach(() => server?.close());
async function serve(): Promise<string> {
  server = createServer((req, res) => void (calls.push(req.url!), auth.push(req.headers.authorization), res.writeHead(/^\/a(\?n=-?\d+)?$/.test(req.url!) ? 200 : status, { connection: 'close' }).end()));
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function cli(args: string[], env: Record<string, string> = {}, interactive = false, color?: Io['color']) {
  let out = '';
  let err = '';
  const code = await main(args, { out: (t) => void (out += t), err: (t) => void (err += t), env, interactive, cwd: dir, sleep: async () => {}, ...(color && { color }) });
  return { code, out, err };
}
const spec = () => join(dir, 'api.json');

describe('scan', () => {
  test('colours severities only where the terminal shows colours, and never lets the API add its own codes', async () => {
    status = 500;
    writeFileSync(join(dir, 'api.json'), JSON.stringify({ openapi: '3.1.0', info: { title: 'Tiny', version: '1' }, paths: { '/a\u001b[2J': { get: { responses: {} } } } }));
    const url = await serve();
    const args = ['scan', spec(), '--base-url', url, '--rate', '1000'];
    expect((await cli(args)).out).not.toContain('\u001b');
    const { out } = await cli(args, {}, false, { out: true, err: false });
    expect(out).toContain('\u001b[1;31mHigh\u001b[0m');
    expect(out.replace(/\u001b\[(1;3\d|0)m/g, '')).not.toContain('\u001b');
    const json = await cli([...args, '--json'], {}, false, { out: true, err: false });
    expect(json.out + json.err).not.toContain('\u001b');
  });

  test('writes three reports and exits 0 when nothing is wrong', async () => {
    const { code, out } = await cli(['scan', spec(), '--base-url', await serve(), '--rate', '1000']);
    expect([code, readdirSync(join(dir, 'faultline-report')).sort()]).toEqual([0, ['report.html', 'report.json', 'report.md']]);
    expect(out).toContain('No failures found');
    expect(out).toContain('report.html');
  });

  test('--junit writes one more file, also in a folder that does not exist yet', async () => {
    status = 500;
    expect((await cli(['scan', spec(), '--base-url', await serve(), '--rate', '1000', '--junit', 'ci/faultline.xml'])).code).toBe(1);
    expect(readFileSync(join(dir, 'ci/faultline.xml'), 'utf8')).toContain('<failure type="server-error"');
  });

  test('exits 1 on a confirmed high-severity failure, unless told not to', async () => {
    status = 500;
    const url = await serve();
    const { code, out } = await cli(['scan', spec(), '--base-url', url, '--rate', '1000', '--out', 'r']);
    expect(code).toBe(1);
    expect(out).toContain('GET /a');
    expect((await cli(['scan', spec(), '--base-url', url, '--rate', '1000', '--fail-on', 'never'])).code).toBe(0);
  });

  test('--pdf checks for LaTeX before it sends anything, and keeps the other reports if LaTeX fails', async () => {
    const url = await serve();
    const latex = (script: string) => {
      const bin = mkdtempSync(join(tmpdir(), 'faultline-bin-'));
      writeFileSync(join(bin, 'tectonic'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return { PATH: `${bin}:/bin:/usr/bin` };
    };
    const args = ['scan', spec(), '--base-url', url, '--rate', '1000', '--pdf'];
    const none = await cli(args, { PATH: '/nowhere' });
    expect([none.code, calls, none.err]).toEqual([2, [], expect.stringContaining('brew install tectonic')]);
    const made = await cli(args, latex('printf "%%PDF-fake" > report.pdf'));
    expect([made.code, readdirSync(join(dir, 'faultline-report')).sort(), made.out]).toEqual([0, ['report.html', 'report.json', 'report.md', 'report.pdf'], expect.stringContaining('report.pdf')]);
    const failed = await cli([...args, '--out', 'f'], latex('echo "! Broken."; exit 1'));
    expect([failed.code, readdirSync(join(dir, 'f')).sort(), failed.err]).toEqual([2, ['report.html', 'report.json', 'report.md', 'report.tex'], expect.stringContaining('! Broken.')]);
    expect(failed.out).not.toContain('report.pdf');
  });

  test('refuses to run without --base-url', async () => {
    const { code, err } = await cli(['scan', spec()]);
    expect(code).toBe(2);
    expect(err).toContain('--base-url');
  });

  test('--dry-run lists requests and sends none, but still wants a base URL', async () => {
    const { code, out } = await cli(['scan', spec(), '--base-url', await serve(), '--dry-run']);
    expect([code, calls]).toEqual([0, []]);
    expect(out).toMatch(/GET +http:\/\/127\.0\.0\.1:\d+\/a\?n=not-a-number/);
    expect((await cli(['scan', spec(), '--dry-run'])).code).toBe(2);
  });

  test('says how long a slow scan will take, before it starts and in a dry run', async () => {
    const url = await serve();
    expect((await cli(['scan', spec(), '--base-url', url, '--dry-run', '--rate', '0.01'])).out).toMatch(/\d+ requests planned, which takes about \d+ min at 0\.01 a second/);
    expect((await cli(['scan', spec(), '--base-url', url, '--dry-run'])).out).toMatch(/requests planned\. Nothing/);
    expect((await cli(['scan', spec(), '--base-url', url, '--rate', '1000'])).err).not.toContain('a second');
  });

  test('an address that looks like production is refused without a terminal, unless --yes is given', async () => {
    const refused = await cli(['scan', spec(), '--base-url', 'https://api.example.invalid']);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('PRODUCTION');
    expect(refused.err).toContain('--yes');
    const allowed = await cli(['scan', spec(), '--base-url', 'https://api.example.invalid', '--yes']);
    expect(allowed.err).toContain('PRODUCTION');
    expect(allowed.err + allowed.out).toContain('Could not reach');
  });

  test('--json prints only the result on standard output', async () => {
    const { out } = await cli(['scan', spec(), '--base-url', await serve(), '--rate', '1000', '--json']);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, api: { title: 'Tiny' } });
  });

  test('credentials come from flags or the environment, and flags win', async () => {
    const url = await serve();
    await cli(['scan', spec(), '--base-url', url, '--rate', '1000', '--max-cases', '1'], { FAULTLINE_BEARER: 'from-env' });
    await cli(['scan', spec(), '--base-url', url, '--rate', '1000', '--max-cases', '1', '--bearer', 'from-flag'], { FAULTLINE_BEARER: 'from-env' });
    expect([...new Set(auth)]).toEqual(['Bearer from-env', 'Bearer from-flag']);
  });

  test.each([
    [['--rate', '0']], [['--rate', 'fast']], [['--max-cases', '1.5']], [['--param', 'oops']], [['--fail-on', 'sometimes']], [['--basic', 'nocolon']], [['--nope']],
  ])('bad option %j exits 2 with a message', async (extra) => {
    const { code, err } = await cli(['scan', spec(), '--base-url', 'http://localhost:1', ...extra]);
    expect([code, err.length > 10]).toEqual([2, true]);
  });

  test('unreadable docs exit 2 with a next step', async () => {
    const { code, err } = await cli(['scan', join(dir, 'missing.yaml'), '--base-url', 'http://localhost:1']);
    expect([code, err.length > 20]).toEqual([2, true]);
    expect(err).not.toMatch(/\n\s+at /);
  });
});

test('routes lists what was read and how', async () => {
  const { code, out } = await cli(['routes', spec()]);
  expect(code).toBe(0);
  expect(out).toContain('GET /a');
  expect(out).toContain('Read a');
  expect(out).toContain('1 endpoint');
});

test('help exits 0, no command exits 2', async () => {
  expect((await cli(['--help'])).code).toBe(0);
  expect((await cli(['scan', '--help'])).out).toContain('--base-url');
  expect((await cli([])).code).toBe(2);
});

test('ui starts the interface, opens its address and stops on Ctrl+C', async () => {
  const controller = new AbortController();
  const opened: string[] = [];
  let out = '';
  const code = main(['ui'], { out: (t) => void (out += t), err: () => {}, env: {}, interactive: false, cwd: dir, sleep: async () => {}, signal: controller.signal, open: (url) => void opened.push(url) });
  await expect.poll(() => opened.length).toBe(1);
  expect(out).toContain(opened[0]);
  expect((await fetch(new URL('/api/report/html', opened[0]))).status).toBe(403);
  controller.abort();
  expect(await code).toBe(0);
  await expect(fetch(opened[0]!)).rejects.toThrow();
});

test('text from the docs cannot send control codes to the terminal', async () => {
  writeFileSync(join(dir, 'odd.json'), JSON.stringify({ openapi: '3.1.0', info: { title: 'Evil\u001b[2J\u009b1A\r', version: '1' }, paths: { '/a\u001b[1m': { get: { summary: 'x\u0007', responses: {} } } } }));
  const url = await serve();
  const all = [await cli(['routes', join(dir, 'odd.json')]), await cli(['scan', join(dir, 'odd.json'), '--base-url', url, '--dry-run']), await cli(['scan', join(dir, 'odd.json'), '--base-url', url, '--rate', '1000'])];
  for (const { out, err } of all) expect(out + err).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  expect(all[0]!.out).toContain('Evil');
});

describe('methods and test data', () => {
  const twoMethods = () => writeFileSync(spec(), JSON.stringify({ openapi: '3.1.0', info: { title: 'Tiny', version: '1' }, paths: { '/a': { get: { responses: {} }, post: { responses: {} } } } }));
  const planned = async (...args: string[]) => {
    twoMethods();
    const { code, out, err } = await cli(['scan', spec(), '--base-url', 'http://localhost:1', '--dry-run', ...args]);
    return { code, err, methods: [...new Set([...out.matchAll(/^ {2}([A-Z]+) +http/gm)].map(([, method]) => method))].sort() };
  };

  test.each([
    [['--method', 'post'], ['POST']],
    [['--method', 'GET, post'], ['GET', 'POST']],
    [['--method', 'GET', '--method', 'POST'], ['GET', 'POST']],
    [['--method', 'GET,POST', '--exclude-method', 'get'], ['POST']],
  ])('%j sends %j', async (args, wanted) => expect((await planned(...args)).methods).toEqual(wanted));

  test('--exclude-method also holds for methods the docs do not list', async () => {
    const { methods } = await planned('--exclude-method', 'POST,PUT,PATCH,DELETE');
    expect(methods).toEqual(['GET']);
  });

  test.each([[['--method', 'FETCH'], 'FETCH'], [['--method', ','], 'GET, HEAD'], [['--method', 'GET', '--exclude-method', 'GET'], 'No method is left'], [['--read-only', '--clean-up'], 'read-only']])('%j is refused with a reason', async (args, reason) => {
    const { code, err } = await planned(...args);
    expect(code).toBe(2);
    expect(err).toContain(reason);
  });

  test('the dry run says that clean-up would follow', async () => {
    twoMethods();
    expect((await cli(['scan', spec(), '--base-url', 'http://localhost:1', '--dry-run', '--clean-up'])).out).toContain('deletes the records it made');
  });

  test('if nothing could be tested, the terminal says why', async () => {
    writeFileSync(spec(), JSON.stringify({ openapi: '3.1.0', info: { title: 'Tiny', version: '1' }, paths: { '/a': { post: { responses: {} } }, '/a/{id}': { delete: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: {} } } } }));
    const { out } = await cli(['scan', spec(), '--base-url', await serve(), '--method', 'DELETE']);
    expect(out).toMatch(/DELETE \/a\/\{id\}.*--create-test-data/);
  });
});
