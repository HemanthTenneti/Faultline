import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler } from 'express';
import { looksLikeProduction } from '../cli/safety.ts';
import { compare, isComparable } from '../compare.ts';
import { inspect, LoaderError, plan, scan, UsageError } from '../engine.ts';
import { buildReports } from '../reporter/index.ts';
import { LatexError, toPdf } from '../reporter/pdf.ts';
import { slim } from '../reporter/json.ts';
import { startSampleApi, type SampleApi } from '../sample-api/start.ts';
import type { ScanEvent, ScanResult } from '../types.ts';
import { readDocs, readOptions } from './options.ts';

export interface UiServer {
  /** The address to open. It holds the token, so treat it like a password. */
  url: string;
  close(): Promise<void>;
}

const REPORTS = {
  html: { format: 'html', type: 'text/html', file: 'report.html' },
  md: { format: 'markdown', type: 'text/markdown', file: 'report.md' },
  json: { format: 'json', type: 'application/json', file: 'report.json' },
} as const;
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Serves the browser interface to this machine only. Keeps the last result in memory and writes nothing. */
export async function startUi({ port = 0, uiDir = fileURLToPath(new URL('../ui', import.meta.url)) }: { port?: number; uiDir?: string } = {}): Promise<UiServer> {
  const token = randomBytes(24).toString('hex');
  let hosts: string[] = [];
  let running: AbortController | undefined;
  let last: ScanResult | undefined;
  /** The last scan that was not a retest. */
  let full: ScanResult | undefined;
  let sample: Promise<SampleApi> | undefined;

  const app = express().disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': POLICY, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
    const { host = '', origin } = req.headers;
    // Another website can point its own name at 127.0.0.1, or send requests here. Both give themselves away.
    if (!hosts.includes(host) || (origin !== undefined && !hosts.some((h) => origin === `http://${h}`))) return void res.status(403).json({ error: 'This address is only for the Faultline page itself.' });
    next();
  });
  app.use('/api', (req, res, next) => {
    const given = Buffer.from(req.get('x-faultline-token') ?? '');
    const wanted = Buffer.from(token);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return void res.status(403).json({ error: 'This page is not connected to Faultline any more.', suggestion: 'Open the address that "faultline ui" printed in the terminal.' });
    next();
  });
  app.use(express.json({ limit: '45mb' }));

  app.post('/api/inspect', async (req, res) => {
    const { document: _document, endpoints, ...api } = await inspect(readDocs(req.body));
    res.json({ ...api, endpoints: endpoints.map(({ id, summary, auth, certainty, unsupported }) => ({ id, summary, auth, certainty, unsupported })) });
  });

  app.post('/api/plan', async (req, res) => {
    const { api, endpoints } = await plan(readOptions(req.body));
    res.json({ api: { title: api.title, warnings: api.warnings }, endpoints });
  });

  app.post('/api/scan', async (req, res) => {
    const options = readOptions(req.body);
    if (URL.canParse(options.baseUrl) && looksLikeProduction(options.baseUrl) && req.body.confirmedProduction !== true) throw new UsageError('This looks like a production API.', 'Tick the box that says you accept this, or use a test server.');
    const earlier = full;
    if (req.body.retest === true) {
      if (!earlier) throw new UsageError('There is no earlier scan to repeat.', 'Run a full scan first.');
      options.retest = earlier;
    }
    if (running) return void res.status(409).json({ error: 'A scan is already running.', suggestion: 'Wait for it to finish, or stop it first.' });
    const controller = new AbortController();
    running = controller;
    res.on('close', () => controller.abort());
    // Nothing is written before the first event, so a wrong option can still be answered with an error.
    const send = (event: ScanEvent) => {
      if (!res.headersSent) res.type('application/x-ndjson');
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event.type === 'finished' ? { ...event, result: slim(event.result) } : event)}\n`);
    };
    try {
      // The comparison belongs to the result, so the last event waits for it.
      const result = await scan(options, (event) => event.type !== 'finished' && send(event), controller.signal);
      if (earlier && (options.retest || isComparable(earlier, result))) result.comparison = compare(earlier, result);
      last = result;
      if (!options.retest) full = result;
      send({ type: 'finished', result });
      res.end();
    } catch (error) {
      if (!res.headersSent) throw error;
      console.error(error);
      res.end(`${JSON.stringify({ type: 'error', error: 'Faultline itself failed. The terminal shows the details.' })}\n`);
    } finally {
      running = undefined;
    }
  });

  app.post('/api/stop', (_req, res) => {
    running?.abort();
    res.status(204).end();
  });

  app.post('/api/sample', async (_req, res) => {
    sample ??= startSampleApi();
    const { docs, baseUrl, bearer, otherIds } = await sample;
    res.json({ docs, baseUrl, bearer, otherIds });
  });

  app.get('/api/report/pdf', async (_req, res, next) => {
    if (!last) return next();
    res.type('application/pdf').attachment('report.pdf').send(await toPdf(last, { env: process.env }));
  });

  app.get('/api/report/:format', (req, res) => {
    const report = Object.hasOwn(REPORTS, req.params.format) ? REPORTS[req.params.format as keyof typeof REPORTS] : undefined;
    if (!report || !last) return void res.status(404).json({ error: 'There is no such report yet.' });
    res.type(report.type).attachment(report.file).send(buildReports(last)[report.format]);
  });

  app.use(express.static(uiDir));
  app.use((_req, res) => void res.status(404).json({ error: 'There is nothing at this address.' }));

  const onError: ErrorRequestHandler = (error: Error & { status?: number }, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof UsageError || error instanceof LoaderError) return void res.status(400).json({ error: error.message, suggestion: error.suggestion });
    if (error instanceof LatexError) return void res.status(500).json({ error: error.message, suggestion: 'Save the web page instead. Its print option makes a PDF too.' });
    if (error.status === 413) return void res.status(413).json({ error: 'This file is too large.', suggestion: 'The limit is 45 MB.' });
    if (error.status && error.status < 500) return void res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: 'Faultline itself failed. The terminal shows the details.' });
  };
  app.use(onError);

  const server = await new Promise<ReturnType<typeof app.listen>>((started, failed) => {
    const listening = app.listen(port, '127.0.0.1', (error?: Error) => (error ? failed(error) : started(listening)));
  });
  const address = (server.address() as AddressInfo).port;
  hosts = [`127.0.0.1:${address}`, `localhost:${address}`];
  return {
    url: `http://127.0.0.1:${address}/#token=${token}`,
    async close() {
      running?.abort();
      await (await sample)?.close();
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}
