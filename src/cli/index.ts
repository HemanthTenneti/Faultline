import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { compare, isComparable, readReport } from '../compare.ts';
import { inspect, LoaderError, plan, scan, UsageError } from '../engine.ts';
import { byWeight, comparedWith, comparisonCounts, count, duration, labelOf, skipped, testDataLines, tested, verdict } from '../reporter/common.ts';
import { buildReports } from '../reporter/index.ts';
import { toJunit } from '../reporter/junit.ts';
import { PATTERNS_TITLE, patternCount, patterns } from '../reporter/patterns.ts';
import { findLatex, LatexError, toPdf } from '../reporter/pdf.ts';
import { exitCode, type FailOn } from '../reporter/summary.ts';
import { roughly, Timing } from '../timing.ts';
import { METHODS, type Credentials, type EarlierScan, type Method, type Plan, type ScanEvent, type ScanOptions, type ScanResult } from '../types.ts';
import { startUi } from '../server/index.ts';
import { looksLikeProduction } from './safety.ts';

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  /** True if a person is watching in a terminal. */
  interactive: boolean;
  /** Whether each stream shows colours. */
  color?: { out: boolean; err: boolean };
  cwd: string;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Opens an address in the browser. */
  open?: (url: string) => void;
}

const PRODUCTION_WAIT_MS = 5000;
const CERTAINTY = {
  openapi: 'These come from a machine-readable spec, so they are reliable.',
  html: 'These were read from written documentation, so types and required fields are guesses.',
  requests: 'These come from example requests, so types and required fields are guesses.',
};
const specName = (version?: string) => (version ? ` (${/^\d/.test(version) ? `${version.startsWith('2') ? 'Swagger' : 'OpenAPI'} ${version}` : version})` : '');
const FILES = { html: 'report.html', markdown: 'report.md', json: 'report.json' } as const;

const number = (check: (n: number) => boolean, wanted: string) => (text: string) => {
  const n = Number(text);
  if (!text.trim() || !check(n)) throw new InvalidArgumentError(`It must be ${wanted}.`);
  return n;
};
const methods = (value: string, previous: Method[]): Method[] => {
  const names = value.split(',').map((name) => name.trim().toUpperCase()).filter(Boolean);
  const wrong = names.find((name) => !(METHODS as readonly string[]).includes(name));
  if (!names.length || wrong !== undefined) throw new InvalidArgumentError(`${wrong ? `"${wrong}" is not a method that Faultline can send. ` : ''}Use ${METHODS.join(', ')}, with commas between them.`);
  return [...new Set([...previous, ...(names as Method[])])];
};
const collect = (value: string, previous: string[]) => [...previous, value];
const pairs = (value: string, previous: Record<string, string>) => {
  const at = value.indexOf('=');
  if (at < 1 || at === value.length - 1) throw new InvalidArgumentError('It must look like name=value, for example id=42 or /users:id=42.');
  return { ...previous, [value.slice(0, at)]: value.slice(at + 1) };
};
const userAndPassword = (value: string) => {
  if (!value.includes(':')) throw new InvalidArgumentError('It must look like user:password.');
  return value;
};

interface ScanFlags {
  baseUrl?: string;
  bearer?: string;
  apiKey?: string;
  apiKeyHeader?: string;
  basic?: string;
  rate: number;
  dryRun?: true;
  readOnly?: true;
  method: Method[];
  excludeMethod: Method[];
  createTestData?: true;
  cleanUp?: true;
  include: string[];
  exclude: string[];
  param: Record<string, string>;
  otherId: Record<string, string>;
  maxCases: number;
  timeout: number;
  out: string;
  json?: true;
  pdf?: true;
  failOn: FailOn;
  junit?: string;
  compare?: string;
  retest?: true;
  yes?: true;
}

function toOptions(docs: string, flags: ScanFlags, { env, cwd }: Io): ScanOptions {
  const credentials: Credentials = {};
  const bearer = flags.bearer ?? env.FAULTLINE_BEARER;
  const apiKey = flags.apiKey ?? env.FAULTLINE_API_KEY;
  const apiKeyHeader = flags.apiKeyHeader ?? env.FAULTLINE_API_KEY_HEADER;
  const basic = flags.basic ?? env.FAULTLINE_BASIC;
  if (bearer) credentials.bearer = bearer;
  if (apiKey) credentials.apiKey = apiKey;
  if (apiKeyHeader) credentials.apiKeyHeader = apiKeyHeader;
  if (basic) credentials.basic = userAndPassword(basic);
  return {
    docs: fromCwd(docs, cwd),
    baseUrl: flags.baseUrl ?? '',
    credentials,
    rate: flags.rate,
    timeoutMs: flags.timeout * 1000,
    maxCases: flags.maxCases,
    readOnly: flags.readOnly ?? false,
    methods: chosenMethods(flags),
    createTestData: flags.createTestData ?? false,
    cleanUp: flags.cleanUp ?? false,
    include: flags.include,
    exclude: flags.exclude,
    params: flags.param,
    otherIds: flags.otherId,
  };
}
function chosenMethods({ method, excludeMethod }: ScanFlags): Method[] {
  if (!excludeMethod.length) return method;
  const left = (method.length ? method : METHODS).filter((name) => !excludeMethod.includes(name));
  if (!left.length) throw new UsageError('No method is left after --method and --exclude-method.', 'Leave one of them out.');
  return left;
}
const fromCwd = (docs: string, cwd: string) => (/^[a-z][a-z\d+.-]*:\/\//i.test(docs) || isAbsolute(docs) ? docs : resolve(cwd, docs));

/** Text from the docs or the API could otherwise move the cursor or clear the screen. */
const safe = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** The terminal's own red, yellow, blue and magenta, so that they fit its theme. */
const COLORS = { high: 31, medium: 33, low: 34, review: 35 } as const;
type Paint = (color: keyof typeof COLORS, text: string) => string;
const painter = (on: boolean | undefined): Paint => (color, text) => (on ? `\u001b[1;${COLORS[color]}m${text}\u001b[0m` : text);

/** The report to compare with: the one that was asked for, or else the one that this scan replaces. */
async function earlierScan({ compare: file, retest }: ScanFlags, out: string, cwd: string): Promise<EarlierScan | undefined> {
  if (file && retest) throw new UsageError('--compare and --retest cannot be used together.', '--retest already compares with the last full scan.');
  const path = file ? resolve(cwd, file) : join(out, FILES.json);
  const text = await readFile(path, 'utf8').catch(() => undefined);
  if (text === undefined) {
    if (file) throw new UsageError(`Could not read ${file}.`, 'Pass the report.json of an earlier scan.');
    if (retest) throw new UsageError(`There is no report in ${out} to start from.`, 'Run a full scan first, without --retest.');
    return undefined;
  }
  try {
    return readReport(text);
  } catch (error) {
    if (file || retest) throw error;
    return undefined;
  }
}

async function guardProduction(baseUrl: string, confirmed: boolean, io: Io): Promise<boolean> {
  if (!looksLikeProduction(baseUrl)) return true;
  const bar = '!'.repeat(72);
  const title = painter(io.color?.err)('high', `THIS LOOKS LIKE A PRODUCTION API: ${new URL(baseUrl).host}`);
  io.err(`\n${bar}\n  ${title}\n  Faultline sends broken and hostile input and creates records.\n  Use a test server unless you own this API and accept that.\n${bar}\n\n`);
  if (confirmed) return true;
  if (!io.interactive) {
    io.err('Stopped. Pass --yes if you really mean to test this address.\n');
    return false;
  }
  io.err(`Starting in ${PRODUCTION_WAIT_MS / 1000} seconds. Press Ctrl+C to stop.\n`);
  await io.sleep(PRODUCTION_WAIT_MS);
  return !io.signal?.aborted;
}

const pace = (cases: number, rate: number): string => `${roughly(cases / rate)} at ${rate} a second`;

function progress(io: Io, rate: number): (event: ScanEvent) => void {
  let endpoints = 0;
  let done = 0;
  const timing = new Timing();
  return (event) => {
    timing.add(event, Date.now());
    if (event.type === 'started') {
      endpoints = event.endpoints.length;
      if (timing.total / rate >= 60) io.err(`${count(timing.total, 'request')} to send, which takes ${pace(timing.total, rate)}. --rate changes the speed.\n`);
    }
    if (event.type === 'endpoint') {
      done++;
      if (!io.interactive) io.err(`[${done}/${endpoints}] ${safe(event.id)}${event.plannedCases ? `, ${count(event.plannedCases, 'case')}` : ', skipped'}\n`);
    }
    if (event.type === 'cleaning' && !io.interactive) io.err(`Removing ${count(event.records, 'test record')}\n`);
    const left = timing.left(Date.now());
    if (io.interactive && event.type !== 'started') io.err(`\r\u001b[K${event.type === 'finished' ? '' : event.type === 'cleaning' ? `Removing ${count(event.records, 'test record')}` : `Endpoint ${done} of ${endpoints}, ${count(timing.judged, 'request')} judged${left && `, ${left}`}`}`);
  };
}

function printResult(result: ScanResult, reportDir: string, others: string[], paint: Paint): string {
  const { summary } = result;
  const tally = ([['high', summary.high, 'high'], ['medium', summary.medium, 'medium'], ['low', summary.low, 'low'], ['review', summary.needsReview, 'to review']] as const).map(([color, n, name]) => (n ? paint(color, `${n} ${name}`) : `${n} ${name}`)).join(', ');
  const lines = [`${verdict(result)}.`, `${tally}. ${count(summary.casesRun, 'case')} on ${count(summary.endpointsTested, 'endpoint')} in ${duration(result.durationMs)}.`];
  if (result.stoppedEarly) lines.push('', safe(result.stoppedEarly));
  if (result.credentialsRefused) lines.push('', 'The supplied credentials were refused by every endpoint that needs them.');
  if (!summary.endpointsTested) for (const { endpoint, note } of skipped(result).slice(0, 5)) if (note) lines.push('', safe(`${endpoint.id}: ${note}`));
  if (result.comparison) lines.push('', `${comparedWith(result.comparison)}: ${comparisonCounts(result.comparison)}.`);
  const repeated = patterns(result);
  if (repeated.length) lines.push('', `${PATTERNS_TITLE}:`, ...repeated.map((p) => `  ${paint(p.status === 'needs-review' ? 'review' : p.severity, labelOf(p))}  ${safe(p.text)}: ${patternCount(p)}`));
  const testData = testDataLines(result);
  if (testData.length) lines.push('', ...testData.map(safe));
  const top = tested(result).flatMap((e) => e.cases.flatMap((c) => c.findings.map((finding) => ({ finding, name: c.name, id: e.endpoint.id })))).sort((a, b) => byWeight(a.finding, b.finding));
  if (top.length) lines.push('');
  for (const { finding, name, id } of top.slice(0, 10)) lines.push(`  ${paint(finding.status === 'needs-review' ? 'review' : finding.severity, labelOf(finding))}  ${safe(`${id}, ${name}`)}`, `      ${safe(finding.explanation)}`);
  if (top.length > 10) lines.push(`  and ${top.length - 10} more in the report.`);
  lines.push('', `Report: ${safe(join(reportDir, FILES.html))} (also ${others.slice(0, -1).join(', ')} and ${others.at(-1)})`, '');
  return lines.join('\n');
}

function printPlan({ endpoints }: Plan, rate: number): string {
  const total = endpoints.reduce((n, e) => n + e.cases.length, 0);
  const lines = endpoints.flatMap((e) => {
    if (e.skipped) return [`${e.id}`, `  skipped: ${e.skipped}`, ''];
    const note = e.cases[0]?.note;
    return [`${e.id}, ${count(e.cases.length, 'request')}${e.omitted ? `, ${e.omitted} left out` : ''}`, ...(note ? [`  ${note}`] : []), ...e.cases.map((c) => `  ${c.request.method.padEnd(6)} ${c.request.url}${c.request.body === undefined ? '' : ` ${c.request.body.length > 100 ? `${c.request.body.slice(0, 100)}…` : c.request.body}`}  (${c.name})`), ''];
  });
  return [...lines, `${count(total, 'request')} planned${total / rate >= 60 ? `, which takes ${pace(total, rate)}` : ''}. Nothing was sent to the API.`, ''].join('\n');
}

/** Runs one command and returns the exit code: 0 fine, 1 failures found, 2 the command could not do its job. */
export async function main(args: string[], io: Io): Promise<number> {
  let code = 0;
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  const program = new Command('faultline')
    .description('Reads the docs of an API, tests every endpoint with input that should fail, and reports what broke.')
    .version(version)
    .exitOverride()
    .configureOutput({ writeOut: io.out, writeErr: io.err })
    .showHelpAfterError('Run with --help to see every option.');

  program
    .command('scan')
    .description('test an API and write a report')
    .argument('<docs>', 'API docs: a file, a folder or a URL (OpenAPI, RAML, Postman, HAR, Markdown, a web page and more)')
    .option('-b, --base-url <url>', 'address of the API to test (required)')
    .option('--bearer <token>', 'bearer token (or FAULTLINE_BEARER)')
    .option('--api-key <key>', 'API key (or FAULTLINE_API_KEY)')
    .option('--api-key-header <name>', 'header for the API key (or FAULTLINE_API_KEY_HEADER)')
    .option('--basic <user:password>', 'basic auth (or FAULTLINE_BASIC)', userAndPassword)
    .option('--rate <n>', 'most requests per second', number((n) => n > 0, 'a number above 0'), 5)
    .option('--dry-run', 'list the requests without sending any')
    .option('--read-only', 'send only GET and HEAD requests')
    .option('--method <list>', 'send only these methods, such as POST,PUT (repeatable)', methods, [])
    .option('--exclude-method <list>', 'never send these methods (repeatable)', methods, [])
    .option('--create-test-data', 'send the create requests that a test needs, even if --method or --include leaves them out')
    .option('--clean-up', 'at the end, delete every record the scan made, even if --method leaves DELETE out')
    .option('--include <pattern>', 'only these endpoints, such as "POST /users*" (repeatable)', collect, [])
    .option('--exclude <pattern>', 'not these endpoints (repeatable)', collect, [])
    .option('--param <name=value>', 'a real value for a parameter, such as id=42 or /users:id=42 (repeatable)', pairs, {})
    .option('--other-id <name=value>', "ID of another user's record, to test access (repeatable)", pairs, {})
    .option('--max-cases <n>', 'most cases per endpoint', number((n) => Number.isInteger(n) && n > 0, 'a whole number above 0'), 200)
    .option('--timeout <seconds>', 'longest wait for a response', number((n) => n > 0, 'a number above 0'), 10)
    .option('-o, --out <dir>', 'folder for the reports', 'faultline-report')
    .option('--pdf', 'also write the report as a PDF (needs LaTeX, such as Tectonic)')
    .option('--json', 'also print the result as JSON')
    .option('--junit <file>', 'also write the result as JUnit XML, for the test page of a CI service')
    .addOption(new Option('--fail-on <severity>', 'lowest severity that gives exit code 1').choices(['high', 'medium', 'low', 'never']).default('high'))
    .option('--compare <file>', 'compare with the report.json of an earlier scan, and let only new failures set the exit code')
    .option('--retest', 'send only what failed in the last full scan, to see if it is fixed')
    .option('-y, --yes', 'do not stop at an address that looks like production')
    .action(async (docs: string, flags: ScanFlags) => {
      const options = toOptions(docs, flags, io);
      const out = resolve(io.cwd, flags.out);
      const earlier = await earlierScan(flags, out, io.cwd);
      if (flags.retest) options.retest = earlier!;
      if (flags.dryRun) {
        const planned = await plan(options);
        const { document: _document, ...api } = planned.api;
        io.out(flags.json ? `${JSON.stringify({ ...planned, api: { ...api, endpoints: undefined } }, null, 2)}\n` : safe(printPlan(planned, options.rate) + (options.cleanUp ? 'A real scan also deletes the records it made.\n' : '')));
        return;
      }
      if (!options.baseUrl) throw new UsageError('No base URL was given, so there is nothing to test.', 'Pass the address of the API to test, for example --base-url http://localhost:3000');
      if (URL.canParse(options.baseUrl) && !(await guardProduction(options.baseUrl, flags.yes ?? false, io))) {
        code = 2;
        return;
      }
      if (flags.pdf) findLatex(io.env);
      const result = await scan(options, progress(io, options.rate), io.signal);
      if (earlier && (flags.compare || flags.retest || isComparable(earlier, result))) result.comparison = compare(earlier, result);
      const reports = buildReports(result);
      // The full report stays, so that the next retest starts from it again.
      const dir = flags.retest ? join(out, 'retest') : out;
      await mkdir(dir, { recursive: true });
      await Promise.all((Object.keys(FILES) as (keyof typeof FILES)[]).map((format) => writeFile(join(dir, FILES[format]), reports[format])));
      if (flags.junit) {
        const file = resolve(io.cwd, flags.junit);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, toJunit(result, flags.failOn, flags.compare !== undefined));
      }
      let pdfProblem: LatexError | undefined;
      if (flags.pdf) {
        io.err('Making the PDF. The first one can take a few minutes, because Tectonic downloads its fonts.\n');
        try {
          await writeFile(join(dir, 'report.pdf'), await toPdf(result, { env: io.env }));
        } catch (error) {
          if (!(error instanceof LatexError)) throw error;
          pdfProblem = error;
          await writeFile(join(dir, 'report.tex'), error.tex);
        }
      }
      const others = [FILES.markdown, FILES.json, ...(flags.pdf && !pdfProblem ? ['report.pdf'] : [])];
      const text = printResult(result, relative(io.cwd, dir) || '.', others, painter(flags.json ? io.color?.err : io.color?.out));
      if (flags.json) {
        io.err(text);
        io.out(reports.json);
      } else io.out(text);
      code = exitCode(result, flags.failOn, flags.compare !== undefined);
      if (pdfProblem) {
        io.err(safe(`${pdfProblem.message}\nThe other reports are fine. The LaTeX source is in report.tex.\n`));
        code = 2;
      }
    });

  program
    .command('routes')
    .description('show which endpoints the docs describe, without testing them')
    .argument('<docs>', 'API docs: a file, a folder or a URL (OpenAPI, RAML, Postman, HAR, Markdown, a web page and more)')
    .option('--json', 'print JSON')
    .action(async (docs: string, flags: { json?: true }) => {
      const { document: _document, ...api } = await inspect(fromCwd(docs, io.cwd));
      if (flags.json) return io.out(`${JSON.stringify(api, null, 2)}\n`);
      const width = Math.min(50, Math.max(0, ...api.endpoints.map((e) => e.id.length)));
      const lines = [
        `${api.title} ${api.version}`.trim(),
        `${count(api.endpoints.length, 'endpoint')} from ${api.source.location}${api.source.foundBy === 'given directly' ? '' : `, found via ${api.source.foundBy}`}${specName(api.source.specVersion)}.`,
        CERTAINTY[api.source.kind],
        '',
        ...api.endpoints.map((e) => `  ${e.id.padEnd(width)}  ${e.unsupported ? `[skipped: ${e.unsupported}]` : (e.summary ?? '')}`.trimEnd()),
        ...(api.warnings.length ? ['', 'Notes:', ...api.warnings.map((w) => `  ${w}`)] : []),
        '',
      ];
      io.out(safe(lines.join('\n')));
    });

  program
    .command('ui')
    .description('open the browser interface')
    .option('--port <n>', 'port to use (default: any free one)', number((n) => Number.isInteger(n) && n > 0 && n < 65_536, 'a port number'))
    .option('--no-open', 'print the address without opening it')
    .action(async ({ port, open }: { port?: number; open: boolean }) => {
      const server = await startUi(port ? { port } : {});
      io.out(`Faultline is ready at ${server.url}\nThe address holds a key, so do not share it. Press Ctrl+C to stop.\n`);
      if (open) io.open?.(server.url);
      if (!io.signal?.aborted) await new Promise<void>((stop) => io.signal?.addEventListener('abort', () => stop(), { once: true }));
      await server.close();
    });

  try {
    await program.parseAsync(args, { from: 'user' });
    return code;
  } catch (error) {
    // Commander uses 1 for its own errors, which here would mean "failures found".
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    if (error instanceof UsageError || error instanceof LoaderError) io.err(safe(`${error.message}\n${error.suggestion}\n`));
    else if (error instanceof InvalidArgumentError || (error as NodeJS.ErrnoException).code) io.err(safe(`${(error as Error).message}\n`));
    else io.err(`Faultline itself failed. Please report this:\n${(error as Error).stack ?? String(error)}\n`);
    return 2;
  }
}
