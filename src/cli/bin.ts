#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from './index.ts';

const controller = new AbortController();
// The first Ctrl+C ends the scan and still writes the report. The second one quits.
process.once('SIGINT', () => {
  controller.abort();
  process.stderr.write('\nStopping. Press Ctrl+C again to quit at once.\n');
  process.once('SIGINT', () => process.exit(130));
});

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  env: process.env,
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  // hasColors is missing where output goes to a file, and it respects NO_COLOR.
  color: { out: process.stdout.hasColors?.() ?? false, err: process.stderr.hasColors?.() ?? false },
  cwd: process.cwd(),
  sleep: (ms) => sleep(ms, undefined, { signal: controller.signal }).catch(() => {}),
  signal: controller.signal,
  open: (url) => {
    const [command, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
    // The address is printed as well, so a missing browser is no problem.
    spawn(command!, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  },
});
