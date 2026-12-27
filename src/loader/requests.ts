import { basename } from 'node:path';
import { isSecretHeader, isSecretName } from '../runner/redact.ts';
import { METHODS, type ApiModel, type Endpoint, type Method, type Param, type RequestBody, type Schema, type SecurityScheme } from '../types.ts';
import { generalisePath, shape } from './examples.ts';

export type Pair = [name: string, value: string];

/** One request from a Postman collection, a recording or a similar file. Any text may hold `{{variables}}`. */
export interface ExampleRequest {
  name?: string;
  method: string;
  url: string;
  /** Added to the query in the address. */
  query?: Pair[];
  headers?: Pair[];
  /** Values for `:name` in the address. */
  pathValues?: Record<string, string>;
  body?: { type?: string; text?: string; fields?: Pair[] };
  /** Leave out if the file does not say. */
  auth?: SecurityScheme | 'none';
}

export interface Examples {
  /** Empty if the file has no name for itself. */
  title: string;
  /** Completes "found via …". */
  foundBy: string;
  requests: ExampleRequest[];
  variables?: Record<string, string>;
  warnings?: string[];
}

const FORM = 'application/x-www-form-urlencoded';
const SLOT = /\{\{\s*([^{}]*?)\s*\}\}|\{%[\s\S]*?%\}/g;
const hasSlot = (text: string): boolean => text.search(SLOT) >= 0;
/** `_.ids.paper`, `_['paper']` and `addPaper.response.body.id` as a plain name. */
export const slotName = (inside = ''): string => {
  const path = inside.replace(/^\s*_\s*(?=[.[])/, '').replace(/^process\.env\./, '').replace(/\[\s*['"]?([^\]'"]*)['"]?\s*\]/g, '.$1').replace(/^[.$]+/, '');
  const name = /\.response\./.test(path) ? path.split('.').at(-1)! : path;
  return name.trim().replace(/\W+/g, '_').replace(/^_+|_+$/g, '') || 'value';
};

const LOGIN_QUERY = /^(?:key|auth|sig|signature|appid)$/i;
/** Tokens are recognised by their shape too, because they turn up under ordinary names. */
const looksSecret = (value: string): boolean => /\beyJ[\w-]{8,}|^(?:sk|pk|rk|gh[a-z]|github_pat|xox[a-z]|AKIA|AIza)[-_\w]{12,}/.test(value);
const isLongToken = (part: string): boolean => part.length >= 20 && /\d/.test(part) && /[A-Za-z]/.test(part) && /^[\w.~-]+$/.test(part) && !/^[a-z]+(?:[-_.][a-z0-9]+)+$/.test(part);
const NOISE = /^(?::|sec-|accept(?:-|$)|if-|access-control-|x-client-data$|x-(?:csrf|xsrf)|(?:content-(?:type|length)|host|origin|referer|user-agent|connection|cache-control|pragma|priority|dnt|te|upgrade-insecure-requests|authorization|proxy-authorization|cookie|traceparent|tracestate|postman-token)$)/i;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
};

/** The value a text in a URL or form stands for. */
function typed(text: string): { schema: Schema; value: unknown } {
  if (/^-?(?:0|[1-9]\d{0,14})$/.test(text)) return { schema: { type: 'integer' }, value: Number(text) };
  if (/^-?(?:0|[1-9]\d{0,14})\.\d{1,10}$/.test(text)) return { schema: { type: 'number' }, value: Number(text) };
  if (text === 'true' || text === 'false') return { schema: { type: 'boolean' }, value: text === 'true' };
  return { schema: { type: 'string' }, value: text };
}

/** Where the value of an example has to be left out: it is a secret, or a variable nobody gave a value. */
const LEFT_OUT = Symbol('left out');
const UNQUOTED = '\u0000slot';
type Json = Record<string, unknown>;

/** Learns the types of a value, and returns the value without its secrets and variables. */
function learn(value: unknown, name: string, isSecret = false): { schema: Schema; example: unknown } {
  const secret = isSecret || isSecretName(name);
  if (value === UNQUOTED) return { schema: { type: 'integer' }, example: LEFT_OUT };
  if (typeof value === 'string') {
    const isSlot = hasSlot(value);
    const isEmail = /e-?mail/i.test(isSlot ? `${value} ${name}` : '') || /^[^\s@{}]+@[^\s@{}]+\.[a-z]{2,}$/i.test(value);
    return { schema: { type: 'string', ...(isEmail ? { format: 'email' } : {}) }, example: isSlot || secret || looksSecret(value) ? LEFT_OUT : value };
  }
  if (value === null) return { schema: {}, example: null };
  if (Array.isArray(value)) {
    const items = value.map((item) => learn(item, name, secret));
    const kept = items.map((item) => item.example).filter((item) => item !== LEFT_OUT);
    return { schema: { type: 'array', ...(items.length ? { items: items.map((item) => item.schema).reduce(merge) } : {}) }, example: kept };
  }
  if (typeof value === 'object') {
    const fields = Object.entries(value).map(([key, child]) => [key, learn(child, key, secret)] as const);
    return {
      schema: { type: 'object', properties: Object.fromEntries(fields.map(([key, { schema }]) => [key, schema])) },
      example: Object.fromEntries(fields.filter(([, { example }]) => example !== LEFT_OUT).map(([key, { example }]) => [key, example])),
    };
  }
  return { schema: { type: typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'number') : typeof value }, example: secret ? LEFT_OUT : value };
}

/** One schema for two examples of the same thing. */
function merge(a: Schema, b: Schema): Schema {
  const [one, two] = [a as Json, b as Json];
  if (!Object.keys(one).length) return two;
  if (!Object.keys(two).length) return one;
  if (one.type === 'object' && two.type === 'object') {
    const properties = new Map(Object.entries((one.properties ?? {}) as Record<string, Schema>));
    for (const [key, schema] of Object.entries((two.properties ?? {}) as Record<string, Schema>)) properties.set(key, properties.has(key) ? merge(properties.get(key)!, schema) : schema);
    return { type: 'object', properties: Object.fromEntries(properties) };
  }
  if (one.type === 'array' && two.type === 'array') return { type: 'array', ...(one.items || two.items ? { items: merge((one.items ?? {}) as Schema, (two.items ?? {}) as Schema) } : {}) };
  if (one.type === two.type) return one.format === two.format ? one : { type: one.type };
  const types = [...new Set([one.type, two.type].flat() as string[])];
  // The parts of an object or list cannot be described together with other types here.
  if (types.includes('object') || types.includes('array')) return {};
  return { type: types.includes('number') && types.includes('integer') && types.length === 2 ? 'number' : types };
}

/** Reads JSON as people write it in request files: with comments, trailing commas and `{{variables}}` outside quotes. */
export function looseJson(text: string): unknown {
  const out: string[] = [];
  // One pass, so that text with thousands of unclosed quotes or comments stays quick.
  for (let i = 0; i < text.length; ) {
    const two = text.slice(i, i + 2);
    let end = i + 1;
    if (text[i] === '"') {
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out.push(text.slice(i, ++end));
    } else if (two === '//' || two === '/*') {
      const close = text.indexOf(two === '//' ? '\n' : '*/', i + 2);
      if (close < 0 && two === '/*') return undefined;
      end = close < 0 ? text.length : two === '//' ? close : close + 2;
    } else if (two === '{{' || two === '{%') {
      const close = text.indexOf(two === '{{' ? '}}' : '%}', i + 2);
      if (close < 0) return undefined;
      out.push(JSON.stringify(UNQUOTED));
      end = close + 2;
    } else if (/\s/.test(text[i]!)) {
      if (out.at(-1) !== ' ') out.push(' ');
    } else {
      if (text[i] === '}' || text[i] === ']') {
        if (out.at(-1) === ' ') out.pop();
        if (out.at(-1) === ',') out.pop();
      }
      out.push(text[i]!);
    }
    i = end;
  }
  try {
    return JSON.parse(out.join(''));
  } catch {
    return undefined;
  }
}

function toBody({ type = '', text, fields }: NonNullable<ExampleRequest['body']>): RequestBody | { unsupported: string } | undefined {
  const mediaType = type.split(';')[0]!.trim().toLowerCase();
  if (!fields && !text?.trim()) return undefined;
  const value = fields ? undefined : looseJson(text!);
  if (/json/.test(mediaType) || (!mediaType && value !== undefined)) {
    if (value === undefined) return { required: false, mediaType: mediaType || 'application/json', schema: {} };
    const { schema, example } = learn(value, '');
    return { required: false, mediaType: mediaType || 'application/json', schema, ...(example === LEFT_OUT ? {} : { example }) };
  }
  if (mediaType !== FORM) return { unsupported: `It takes a ${mediaType || 'plain text'} body, which Faultline cannot build.` };
  const pairs = fields ?? text!.replace(/\s*\n\s*/g, '').split('&').filter(Boolean).map((part): Pair => [decoded(part.split('=')[0]!), decoded(part.split('=').slice(1).join('='))]);
  const { schema, example } = learn(Object.fromEntries(pairs.map(([name, field]) => [name, typed(field).value])), '');
  return { required: false, mediaType: FORM, schema, example };
}

const isIdLike = (value: string): boolean => /^\d+$|^[0-9a-f-]{16,}$/i.test(value);
/** The part of an address before its path. It may be a variable. */
const SERVER = /^(?:(?:[a-z][a-z\d+.-]*|\{\{[^{}]*\}\}):\/\/)?(?:\{\{[^{}]*\}\}|\{%[\s\S]*?%\}|[^/?#{])*/i;

interface Address {
  /** "https://api.example.com", the variable that stands for it, or empty. */
  origin: string;
  parts: string[];
  query: Pair[];
  hasLogin: boolean;
}

function readAddress(url: string, variables: Record<string, string>): Address {
  const expand = (text: string) => {
    let result = text;
    for (let i = 0; i < 5 && hasSlot(result); i++) result = result.replace(SLOT, (slot, inside?: string) => variables[slotName(inside)] ?? slot);
    return result;
  };
  let whole = url.trim();
  const first = SERVER.exec(whole)![0];
  if (!first.startsWith('/')) whole = expand(first) + whole.slice(first.length);
  let origin = whole.startsWith('/') ? '' : SERVER.exec(whole)![0];
  let rest = whole.slice(origin.length);
  let hasLogin = false;
  if (origin && !hasSlot(origin)) {
    const isHost = /^[a-z][a-z\d+.-]*:\/\//i.test(origin) || /^localhost\b|[.:]/i.test(origin);
    const address = isHost ? (origin.includes('://') ? origin : `${/^(?:localhost|127\.)/i.test(origin) ? 'http' : 'https'}://${origin}`) : '';
    if (URL.canParse(address)) {
      const parsed = new URL(address);
      hasLogin = parsed.username !== '';
      origin = parsed.origin;
    } else {
      rest = `/${origin}${rest}`;
      origin = '';
    }
  }
  const [beforeHash = ''] = rest.split(/#(?![^{]*\}\})/);
  const cut = beforeHash.search(/\?(?![^{]*\}\})/);
  const path = cut < 0 ? beforeHash : beforeHash.slice(0, cut);
  const query = (cut < 0 ? '' : beforeHash.slice(cut + 1)).split('&').filter(Boolean).map((part): Pair => [decoded(part.split('=')[0]!), decoded(part.split('=').slice(1).join('='))]);
  const parts = path.split('/').filter(Boolean).map((part) => {
    // A version or prefix is part of the path. An ID is an example of a parameter.
    const value = /^\{\{[^{}]*\}\}$/.test(part) ? expand(part) : part;
    return value !== part && !hasSlot(value) && !isIdLike(value) && !/(?:id|key|slug|name|uuid)$/i.test(slotName(part.slice(2, -2))) ? value.replace(/^\/|\/$/g, '') : part;
  });
  return { origin, parts, query, hasLogin };
}

interface Route {
  path: string;
  /** Text for each parameter in the path, in order, where the file gives one. */
  values: (string | undefined)[];
}

function toRoute(parts: string[], pathValues: Record<string, string>, variables: Record<string, string>): Route {
  const known: Record<string, string | undefined> = {};
  const named = parts.map((part) => {
    if (isLongToken(part) && !/^[0-9a-f]{24}$|^[0-9a-f-]{36}$/i.test(part)) return '{token}';
    const text = part.replace(SLOT, (_slot, inside?: string) => {
      const name = slotName(inside);
      known[name] = variables[name];
      return `{${name}}`;
    });
    const name = /^:([A-Za-z_][\w-]*)$/.exec(text)?.[1];
    if (!name) return text;
    known[name] = pathValues[name];
    return `{${name}}`;
  });
  const { path, examples } = generalisePath(`/${named.join('/')}`, false);
  // A token gets no name of its own, so that it looks like any other ID.
  const tidy = path.replace(/\{token\}/g, path.includes('{id}') ? '{token}' : '{id}');
  return { path: tidy, values: [...tidy.matchAll(/\{([^}]+)\}/g)].map(([, name]) => examples[name!] ?? known[name!]) };
}

/** The login a request shows, without its secret. */
function schemesOf(request: ExampleRequest, address: Address, query: Pair[]): SecurityScheme[] {
  const found: SecurityScheme[] = request.auth && request.auth !== 'none' ? [request.auth] : [];
  const usesHeader = found.some(({ type }) => type === 'bearer' || type === 'basic');
  if (address.hasLogin && !usesHeader) found.push({ type: 'basic' });
  for (const [name, value] of request.headers ?? []) {
    if (/^authorization$/i.test(name)) {
      if (!usesHeader) found.push(/^basic\b/i.test(value) ? { type: 'basic' } : /^bearer\b/i.test(value) ? { type: 'bearer' } : { type: 'apiKey', in: 'header', name: 'Authorization' });
    } else if (/^cookie$/i.test(name)) {
      const session = value.split(';').map((part) => part.split('=')[0]!.trim()).find((cookie) => /sess|sid|token|auth|jwt/i.test(cookie));
      if (session) found.push({ type: 'apiKey', in: 'cookie', name: session });
    } else if (!NOISE.test(name) && isSecretHeader(name)) found.push({ type: 'apiKey', in: 'header', name });
  }
  for (const [name] of query) if (isSecretName(name) || LOGIN_QUERY.test(name)) found.push({ type: 'apiKey', in: 'query', name });
  return [...new Map(found.map((scheme) => [JSON.stringify(scheme), scheme])).values()];
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** Turns example requests into endpoints. Everything is marked as guessed: an example shows what works, not what is allowed. */
export function modelFromRequests({ title, foundBy, requests, variables = {}, warnings = [] }: Examples, location: string): ApiModel {
  const notes = [...warnings];
  const read = requests.map((request) => ({ request, address: readAddress(request.url, variables) }));

  // A file can hold calls to several servers, but a scan has one address.
  const tally = new Map<string, number>();
  for (const { address } of read) if (address.origin) tally.set(address.origin, (tally.get(address.origin) ?? 0) + 1);
  const [main, ...others] = [...tally].sort((a, b) => b[1] - a[1]).map(([origin]) => origin);
  if (others.length) notes.push(`Only the requests to ${main} are listed. The file also has requests to ${others.slice(0, 5).join(', ')}${others.length > 5 ? ` and ${count(others.length - 5, 'more server')}` : ''}.`);
  if (main && hasSlot(main)) notes.push(`The file does not say what ${main} stands for. Give its value as the address of the API.`);

  const endpoints: Endpoint[] = [];
  const skipped = { graphql: 0, methods: new Set<string>() };
  for (const { request, address } of read) {
    if (address.origin && address.origin !== main) continue;
    const method = request.method.toUpperCase();
    if (!(METHODS as readonly string[]).includes(method)) {
      skipped.methods.add(method);
      continue;
    }
    const { path, values } = toRoute(address.parts, request.pathValues ?? {}, variables);
    if (/graphql/i.test(request.body?.type ?? '') || (/\/graphql$/.test(path) && method === 'POST')) {
      skipped.graphql++;
      continue;
    }
    const query = [...address.query, ...(request.query ?? [])];
    const schemes = schemesOf(request, address, query);

    let endpoint = endpoints.find((e) => e.method === method && shape(e.path) === shape(path));
    if (!endpoint) {
      endpoint = { id: `${method} ${path}`, method: method as Method, path, params: [], auth: 'unknown', security: [], responses: {}, certainty: 'guessed' };
      if (request.name) endpoint.summary = request.name;
      endpoints.push(endpoint);
    }
    if (schemes.length && !endpoint.security.length) Object.assign(endpoint, { auth: 'required', security: [schemes] });
    else if (request.auth === 'none' && endpoint.auth === 'unknown') endpoint.auth = 'none';

    const add = (where: Param['in'], name: string, text: string | undefined) => {
      const value = text === undefined ? undefined : text.replace(SLOT, (slot, inside?: string) => variables[slotName(inside)] ?? slot);
      const isKnown = value !== undefined && value !== '' && !hasSlot(value) && !looksSecret(value) && !isSecretName(name);
      const { schema, value: example } = isKnown ? typed(value) : { schema: { type: 'string' }, value: undefined };
      const old = endpoint.params.find((p) => p.in === where && p.name === name);
      if (old) {
        if (old.example === undefined && isKnown) Object.assign(old, { schema, example });
        else if (isKnown) old.schema = merge(old.schema, schema);
        return;
      }
      endpoint.params.push({ name, in: where, required: where === 'path', schema, style: where === 'query' ? 'form' : 'simple', explode: where === 'query', ...(isKnown ? { example } : {}) });
    };
    [...endpoint.path.matchAll(/\{([^}]+)\}/g)].forEach(([, name], i) => add('path', name!, values[i]));
    for (const [name, value] of query) if (name && !hasSlot(name) && !isSecretName(name) && !LOGIN_QUERY.test(name)) add('query', name, value);
    for (const [name, value] of request.headers ?? []) if (name && !hasSlot(name) && !NOISE.test(name) && !isSecretHeader(name)) add('header', name, value);

    const body = request.body && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? toBody({ ...request.body, type: request.body.type ?? request.headers?.find(([name]) => /^content-type$/i.test(name))?.[1] ?? '' }) : undefined;
    if (!body) continue;
    if ('unsupported' in body) {
      if (!endpoint.body) endpoint.unsupported ??= body.unsupported;
    } else if (!endpoint.body) {
      endpoint.body = body;
      delete endpoint.unsupported;
    } else if (endpoint.body.mediaType === body.mediaType) {
      endpoint.body.schema = merge(endpoint.body.schema, body.schema);
      if (endpoint.body.example === undefined && body.example !== undefined) endpoint.body.example = body.example;
    }
  }
  if (skipped.graphql) notes.push(`${count(skipped.graphql, 'GraphQL request')} left out: Faultline tests REST endpoints.`);
  if (skipped.methods.size) notes.push(`Requests with the method ${[...skipped.methods].slice(0, 5).join(', ')} were left out.`);
  return { title: title || basename(location).replace(/\.\w+$/, '') || 'Example requests', version: '', source: { kind: 'requests', location, foundBy }, servers: main && !hasSlot(main) ? [main] : [], endpoints, warnings: notes, document: {} };
}
