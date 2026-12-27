import { Agent, request as httpRequest } from 'undici';
import type { Credentials, Endpoint, Exchange, RequestPlan, SentRequest } from '../types.ts';
import { formEntries } from '../schema/wire.ts';
import { credentialsFor, inDoubleQuotes, secretsOf } from './credentials.ts';
import { redactText } from './redact.ts';

const MAX_BODY = 1024 * 1024;
/** The longest time a timer can hold, about 24 days. */
const MAX_TIMEOUT = 2 ** 31 - 1;
// A new connection for each request: reusing one that the server is about to close looks like a dropped request.
const agent = new Agent({ pipelining: 0 });

export interface BuiltRequest {
  /** What is sent, credentials included. Never put this in a report. */
  request: SentRequest;
  padTo?: number;
  /** The same request, safe to show. */
  shown: SentRequest;
  curl: string;
}

const encode = (text: string) => encodeURIComponent(text);
const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
/** Stands for a secret until the rest of the address is escaped. */
const MARK = '\0';
/** Long runs of one character come from Faultline's size tests. */
const RUN = /([^'\\])\1{999,}/g;

/** Turns a plan, whose placeholders are already filled, into an HTTP request. */
export function buildRequest(plan: RequestPlan, endpoint: Endpoint, baseUrl: string, credentials: Credentials): BuiltRequest {
  const base = baseUrl.replace(/\/+$/, '');
  const path = plan.path.replace(/\{([^}]+)\}/g, (whole, name: string) => (plan.pathParams[name] ? encode(plan.pathParams[name].value) : whole));
  const identity = credentialsFor(endpoint, credentials, plan.credentials);
  const keys = identity.filter((c) => c.in === 'query');
  const url = (key: (c: (typeof keys)[number]) => string) => {
    const query = [...plan.query.map(([name, value]) => `${encode(name)}=${encode(value)}`), ...keys.map((c) => `${encode(c.name)}=${key(c)}`)].join('&');
    return `${base}${path}${query ? `?${query}` : ''}`;
  };

  const headers: Record<string, string> = { accept: 'application/json, */*;q=0.5', 'user-agent': 'faultline', ...plan.headers };
  let body: string | undefined;
  let padTo: number | undefined;
  if (plan.body) {
    headers['content-type'] = plan.body.mediaType;
    if (plan.body.kind === 'raw') {
      body = plan.body.text;
      padTo = plan.body.padTo;
    } else {
      body = plan.body.kind === 'form' ? new URLSearchParams(formEntries(plan.body.value)).toString() : JSON.stringify(plan.body.value);
    }
  }
  const withIdentity = (value: (c: (typeof identity)[number]) => string) => ({ ...headers, ...Object.fromEntries(identity.filter((c) => c.in === 'header').map((c) => [c.name, value(c)])) });

  const secrets = secretsOf(credentials);
  const hide = (text: string) => redactText(text, secrets);
  const shownBody = body === undefined ? undefined : hide(body.replace(RUN, (run, char: string) => `${char.repeat(20)}… [${run.length.toLocaleString('en-US')} characters]`)) + (padTo ? `… [spaces up to ${padTo.toLocaleString('en-US')} bytes]` : '');

  // In double quotes, so that the shell fills in the variable.
  const secretHeaders = identity.filter((c) => c.in === 'header' && c.secret).map((c) => `-H "${inDoubleQuotes(c.name)}: ${c.shell}"`);
  const plainHeaders = Object.entries(headers).filter(([name]) => name !== 'user-agent').concat(identity.filter((c) => c.in === 'header' && !c.secret).map((c) => [c.name, c.value]));
  const address = keys.some((c) => c.secret) ? `"${inDoubleQuotes(url((c) => (c.secret ? MARK : encode(c.value)))).replaceAll(MARK, () => keys.find((c) => c.secret)!.shell)}"` : quote(url((c) => encode(c.value)));
  const data = body === undefined ? [] : padTo ? ['--data-binary @-'] : [`--data-raw ${quote(hide(body)).replace(RUN, (run, char: string) => `'"$(head -c ${run.length} /dev/zero | tr '\\0' '${char}')"'`)}`];
  const command = [`curl -i${plan.method === 'GET' ? '' : plan.method === 'HEAD' ? ' --head' : ` -X ${plan.method}`} ${address}`, ...plainHeaders.map(([name, value]) => `-H ${quote(`${name}: ${hide(value!)}`)}`), ...secretHeaders, ...data].join(' \\\n  ');
  const curl = padTo && body !== undefined ? `(printf %s ${quote(hide(body))}; head -c ${padTo - Buffer.byteLength(body)} /dev/zero | tr '\\0' ' ') | ${command}` : command;

  return {
    request: { method: plan.method, url: url((c) => encode(c.value)), headers: withIdentity((c) => c.value), ...(body === undefined ? {} : { body }) },
    ...(padTo ? { padTo } : {}),
    shown: { method: plan.method, url: hide(url((c) => (c.secret ? '***' : encode(c.value)))), headers: Object.fromEntries(Object.entries(withIdentity((c) => (c.secret ? '***' : c.value))).map(([name, value]) => [name, hide(value)])), ...(shownBody === undefined ? {} : { body: shownBody }) },
    curl,
  };
}

export interface SendOptions {
  timeoutMs: number;
  /** Adds spaces to the body until it has this many bytes. */
  padTo?: number;
  signal?: AbortSignal;
}

/** Sends one request. HTTP and network errors are returned, never thrown. Redirects are not followed. */
export async function send(request: SentRequest, { timeoutMs, padTo, signal }: SendOptions): Promise<Exchange> {
  const timeout = AbortSignal.timeout(Math.min(MAX_TIMEOUT, Math.max(1, Math.round(timeoutMs))));
  const started = performance.now();
  try {
    const body = request.body === undefined ? undefined : padTo ? request.body + ' '.repeat(Math.max(0, padTo - Buffer.byteLength(request.body))) : request.body;
    const response = await httpRequest(request.url, { method: request.method, headers: request.headers, ...(body === undefined ? {} : { body }), signal: signal ? AbortSignal.any([timeout, signal]) : timeout, dispatcher: agent });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) break;
    }
    const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : (value ?? '')]));
    return { request, response: { status: response.statusCode, headers, body: Buffer.concat(chunks).subarray(0, MAX_BODY).toString('utf8'), truncated: size > MAX_BODY, durationMs: Math.round(performance.now() - started) } };
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    if (timeout.aborted) return { request, error: { kind: 'timeout', message: `No answer within ${timeoutMs / 1000} seconds` } };
    if (code === 'UND_ERR_INVALID_ARG' || code === 'ERR_INVALID_URL' || code === 'UND_ERR_NOT_SUPPORTED') return { request, error: { kind: 'not-sent', message } };
    return { request, error: { kind: 'network', message: code && !message.includes(code) ? `${message} (${code})` : message || code || 'The connection failed' } };
  }
}
