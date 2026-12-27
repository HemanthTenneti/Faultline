#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from './index.ts';

const controller = new AbortController();
// The first Ctrl+C ends the scan and still writes the report. The second one quits.
process.once('SIGINT', () => {
  controller.abort();
  process.stderr.write('\nStopping. Press Ctrl+C again to quit without a report.\n');
  process.once('SIGINT', () => process.exit(130));
});

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  env: process.env,
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  cwd: process.cwd(),
  sleep: (ms) => sleep(ms, undefined, { signal: controller.signal }).catch(() => {}),
  signal: controller.signal,
});
