import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { UsageError } from '../prepare.ts';
import type { ScanResult } from '../types.ts';
import { toLatex } from './latex.ts';

type Env = Record<string, string | undefined>;
export interface Latex {
  name: string;
  path: string;
}
/** All three read Unicode. The text in a report comes from the API, so none of them may run commands. */
const PROGRAMS: { name: string; args: string[]; runs: number }[] = [
  { name: 'tectonic', args: ['--untrusted', '--chatter', 'minimal', 'report.tex'], runs: 1 },
  // The second run fills in the bookmarks.
  { name: 'xelatex', args: ['-no-shell-escape', '-interaction=nonstopmode', '-halt-on-error', 'report.tex'], runs: 2 },
  { name: 'lualatex', args: ['--no-shell-escape', '--interaction=nonstopmode', '--halt-on-error', 'report.tex'], runs: 2 },
];
/** Tectonic downloads its fonts and packages the first time, which can take minutes. */
const TIMEOUT_MS = 300_000;

/** The report could not become a PDF. `tex` is its source, to find out why. */
export class LatexError extends Error {
  readonly tex: string;
  constructor(message: string, tex: string) {
    super(message);
    this.tex = tex;
  }
}

/** The LaTeX program to use. Throws advice if there is none. */
export function findLatex(env: Env): Latex {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const { name } of PROGRAMS) {
    for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
      if (!dir) continue;
      const path = join(dir, name + suffix);
      try {
        accessSync(path, constants.X_OK);
        return { name, path };
      } catch {
        // Not here.
      }
    }
  }
  throw new UsageError('No LaTeX program was found, and a PDF report needs one.', 'Install Tectonic (on a Mac: brew install tectonic; elsewhere: https://tectonic-typesetting.github.io), or use the web report. XeLaTeX and LuaLaTeX work too.');
}

const run = (path: string, args: string[], cwd: string, env: Env, signal: AbortSignal): Promise<{ code: number | null; output: string }> =>
  new Promise((done, failed) => {
    let output = '';
    const child = spawn(path, args, { cwd, env, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    const read = (chunk: Buffer) => void (output = (output + chunk.toString()).slice(-20_000));
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', failed);
    child.on('close', (code) => done({ code, output }));
  });

export async function toPdf(result: ScanResult, { env, timeoutMs = TIMEOUT_MS }: { env: Env; timeoutMs?: number }): Promise<Buffer> {
  const { name, path } = findLatex(env);
  const { args, runs } = PROGRAMS.find((program) => program.name === name)!;
  const tex = toLatex(result);
  const dir = await mkdtemp(join(tmpdir(), 'faultline-pdf-'));
  const signal = AbortSignal.timeout(timeoutMs);
  // LaTeX has no use for the credentials. The other two keep it from reading or writing outside its folder.
  const childEnv = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('FAULTLINE_'))), openin_any: 'p', openout_any: 'p' };
  try {
    await writeFile(join(dir, 'report.tex'), tex);
    for (let i = 0; i < runs; i++) {
      const { code, output } = await run(path, args, dir, childEnv, signal);
      if (code !== 0) throw new LatexError(`${name} could not make the PDF: ${/^(?:! |error: ).*/m.exec(output)?.[0] ?? (output.trim().split('\n').at(-1) || `it ended with code ${code}`)}`, tex);
    }
    return await readFile(join(dir, 'report.pdf')).catch(() => {
      throw new LatexError(`${name} wrote no PDF.`, tex);
    });
  } catch (error) {
    if (signal.aborted) throw new LatexError(`${name} took longer than ${Math.max(1, Math.round(timeoutMs / 1000))} s, so it was stopped.`, tex);
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
