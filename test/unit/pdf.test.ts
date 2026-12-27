import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { block, latex, toLatex } from '../../src/reporter/latex.ts';
import { findLatex, LatexError, toPdf } from '../../src/reporter/pdf.ts';
import { summarise } from '../../src/reporter/summary.ts';
import type { CaseResult, Endpoint, ScanResult } from '../../src/types.ts';

const HOSTILE = String.raw`\input{/etc/passwd} \write18{touch x} \end{document} }{ %comment $x^2$ #1 & ~ _ ^^41 ''--` + '`"<<>>\u0000\u001b[2J\u202e😀 हिन्दी é \ud800 ' + 'w'.repeat(3000);
const endpoint = (id: string, summary?: string): Endpoint => ({ id, method: 'POST', path: id.split(' ')[1]!, params: [], auth: 'none', security: [], responses: {}, certainty: 'spec', ...(summary ? { summary } : {}) });
const failure = (name: string, text: string): CaseResult => ({
  caseId: name, name, generator: 'wrong-types', request: { method: 'POST', url: `http://x/${text}`, headers: { [text]: text }, body: text }, curl: text,
  response: { status: 500, headers: { 'x-secret-header': 'left-out' }, body: text, truncated: false, durationMs: 3 }, outcome: 'fail',
  findings: [{ kind: 'server-error', severity: 'high', status: 'confirmed', explanation: `Crashed. ${text}`, expected: text, evidence: text }, { kind: 'leak', severity: 'medium', status: 'needs-review', explanation: text, expected: 'less' }],
});
const scan = (text: string, title = text): ScanResult => {
  const endpoints: ScanResult['endpoints'] = [
    { endpoint: endpoint(`POST /users/${text}`, text), baseline: 'passed', note: text, omittedCases: 0, cases: [failure(text, text), { ...failure('unclear', 'x'), findings: [], outcome: 'inconclusive', note: text }, { ...failure('fine', 'x'), findings: [], outcome: 'pass' }] },
    { endpoint: endpoint('POST /files'), baseline: 'skipped', note: text, omittedCases: 0, cases: [] },
  ];
  return { schemaVersion: 1, startedAt: '2026-01-02T03:04:05.000Z', durationMs: 61_000, baseUrl: text, api: { title, version: '1', source: { kind: 'openapi', location: text, foundBy: 'the file' }, servers: [], warnings: [text] }, endpoints, notTested: [text], stoppedEarly: text, credentialsRefused: true, summary: summarise(endpoints) };
};
/** What is left of escaped text once Faultline's own two commands are taken out. */
const rest = (text: string) => text.replace(/\\U\{[\dA-F]+\}/g, '').replace(/\\B /g, '');

describe('text in LaTeX', () => {
  test('nothing that LaTeX could read as a command survives', () => {
    expect(rest(latex(HOSTILE))).not.toMatch(/[\\{}%$#&~_^"'`<>\u0080-\uffff-]/);
    for (const row of block(HOSTILE).split('\n')) expect(rest(row.replace(/^\\(?:Row|More)\{(.*)\}$/, '$1').replaceAll('\\ ', ' '))).not.toMatch(/[\\{}%$#&~_^"'`<>\u0080-\uffff-]/);
  });
  test('keeps characters readable or names them', () => {
    expect(latex('One. Two')).toBe('One. Two');
    expect(latex('a_b')).toBe('a\\U{5F}\\B b');
    expect(latex('\u001b\u202e')).toBe(latex('[U+001B][U+202E]'));
    expect(latex('😀')).toBe('\\U{1F600}');
  });
  test('a code block keeps its spaces, wraps long lines, and stops at 1,500 characters or 40 lines', () => {
    expect(block('a\n  b')).toBe('\\Row{a}\n\\Row{\\ \\ b}');
    const rows = block('w'.repeat(5000)).split('\n');
    expect(rows.slice(0, -1).join('').replace(/\\Row\{|\}/g, '')).toHaveLength(1500);
    expect(rows.at(-1)).toContain('3,500 more characters');
    expect(block('a\n'.repeat(100)).split('\n')).toHaveLength(41);
  });
});

test('the document has the same parts as the web report, without response headers', () => {
  const tex = toLatex(scan('plain'));
  for (const part of ['1 high', 'Cross', 'plain', 'Needs review', 'Expected: plain', 'Request', 'Response', 'Skipped endpoints', 'Not tested', 'How to read this report', '1 case: plain']) expect(tex, part).toContain(part);
  expect(tex).not.toContain('secret');
});

/** A stand-in for LaTeX, so that these run without it. */
const fake = (script: string, name = 'tectonic') => {
  const dir = mkdtempSync(join(tmpdir(), 'faultline-fake-'));
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, name), 0o755);
  return { dir, env: { PATH: `${dir}:/bin:/usr/bin`, FAULTLINE_BEARER: 'secret-token' } };
};

describe('making the PDF', () => {
  test('finds the first LaTeX program on the PATH, and says how to get one', () => {
    expect(findLatex({ PATH: `/nowhere:${fake('', 'lualatex').dir}:${fake('', 'xelatex').dir}` }).name).toBe('xelatex');
    expect(() => findLatex({ PATH: '/nowhere' })).toThrow('No LaTeX program was found');
  });

  test('runs it in a folder that is removed again, with shell commands off and without the credentials', async () => {
    const { dir, env } = fake('pwd > "$0.cwd"; echo "$@" > "$0.args"; env > "$0.env"; printf "%%PDF-fake" > report.pdf');
    expect((await toPdf(scan('plain'), { env })).toString()).toBe('%PDF-fake');
    const wrote = (what: string) => readFileSync(join(dir, `tectonic.${what}`), 'utf8');
    expect(existsSync(wrote('cwd').trim())).toBe(false);
    expect(wrote('args')).toContain('--untrusted');
    expect(wrote('env')).toContain('openin_any=p');
    expect(wrote('env')).not.toContain('secret-token');
    const xe = fake('echo "$@" >> "$0.args"; printf "%%PDF-fake" > report.pdf', 'xelatex');
    await toPdf(scan('plain'), { env: xe.env });
    expect(readFileSync(join(xe.dir, 'xelatex.args'), 'utf8')).toContain('-no-shell-escape');
  });

  test('a failure gives the reason and the LaTeX source, and a hanging program is stopped', async () => {
    const failed = await toPdf(scan('plain'), fake('pwd > "$0.cwd"; echo "! Undefined control sequence."; exit 1')).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(LatexError);
    expect((failed as LatexError).message).toContain('Undefined control sequence');
    expect((failed as LatexError).tex).toContain('\\documentclass');
    const started = Date.now();
    await expect(toPdf(scan('plain'), { ...fake('exec sleep 30'), timeoutMs: 300 })).rejects.toThrow('took longer');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

/** Every LaTeX program on this machine. There is none in CI. */
const programs = (['tectonic', 'xelatex', 'lualatex'] as const).flatMap((name) => {
  try {
    return [[name, execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim()] as const];
  } catch {
    return [];
  }
});
test.skipIf(!programs.length).each(programs)('%s prints hostile text as plain text', async (name, path) => {
  const only = mkdtempSync(join(tmpdir(), 'faultline-only-'));
  writeFileSync(join(only, name), `#!/bin/sh\nexec "${path}" "$@"\n`);
  chmodSync(join(only, name), 0o755);
  const pdf = await toPdf(scan(HOSTILE), { env: { ...process.env, PATH: `${only}:/bin:/usr/bin:${path.slice(0, path.lastIndexOf('/'))}` } });
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  writeFileSync(join(only, 'r.pdf'), pdf);
  let text: string;
  try {
    text = execFileSync('pdftotext', ['-layout', join(only, 'r.pdf'), '-'], { encoding: 'utf8' });
  } catch {
    return;
  }
  expect(text).toContain('\\input{/etc/passwd}');
  expect(text).toContain('[U+1F600]');
  expect(text).not.toContain('root:');
}, 150_000);
