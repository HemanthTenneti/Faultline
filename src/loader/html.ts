import { HTMLElement, NodeType, parse } from 'node-html-parser';
import { METHODS, type ApiModel, type Endpoint, type Method, type Param, type Schema } from '../types.ts';

const METHOD = `(${METHODS.join('|')})`;
const PATH = String.raw`(?:(https?://[^/\s]+))?(/[^\s?#]*)(\?[^\s#]*)?`;
const ENDPOINT = new RegExp(`^${METHOD}\\s*:?\\s*${PATH}(?:\\s+HTTP/[\\d.]+)?$`);
const ONLY_METHOD = new RegExp(`^${METHOD}$`);
const ONLY_PATH = new RegExp(`^${PATH}$`);
const RESPONSE_LABEL = /\b(response|returns?|output|result)\b|\b[1-5]\d\d\b/i;

const BLOCK = /^(address|article|blockquote|dd|div|dl|dt|h[1-6]|li|ol|p|section|table|tbody|td|th|thead|tr|ul)$/;
const clean = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Text as a reader sees it: blocks are separated, but "<code>/users/<b>{id}</b></code>" stays one word. */
function textOf(node: { nodeType: NodeType; text: string; childNodes: unknown[] }): string {
  if (node.nodeType !== NodeType.ELEMENT_NODE) return node.nodeType === NodeType.TEXT_NODE ? node.text : '';
  const element = node as HTMLElement;
  const text = element.childNodes.map(textOf).join('');
  return BLOCK.test(element.tagName?.toLowerCase() ?? '') ? `\n${text}\n` : text;
}

/** Turns `:id`, `<id>`, `<int:id>` and `[id]` into `{id}`. */
function normalisePath(path: string): string {
  const converted = path
    .replace(/<(?:[^<>:]+:)?([^<>]+)>/g, '{$1}')
    .replace(/\[([^\]/]+)\]/g, '{$1}')
    .replace(/\/:([A-Za-z_]\w*)/g, '/{$1}')
    .replace(/\/\$\{?([A-Za-z_]\w*)\}?(?=\/|$)/g, '/{$1}');
  return converted.length > 1 ? converted.replace(/\/$/, '') : converted;
}

/** Examples use real values: /users/123 means /users/{id}. In curl commands, OWNER is a placeholder too. */
function generalisePath(path: string, capitals: boolean): { path: string; examples: Record<string, string> } {
  const examples: Record<string, string> = {};
  const parts = normalisePath(path).split('/').map((part) => {
    if (capitals && /^[A-Z][A-Z0-9_]+$/.test(part)) return `{${part.toLowerCase()}}`;
    if (!/^\d+$/.test(part) && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(part)) return part;
    const count = Object.keys(examples).length;
    const name = count ? `id${count + 1}` : 'id';
    examples[name] = part;
    return `{${name}}`;
  });
  return { path: parts.join('/'), examples };
}

function schemaFromWords(words: string): Schema {
  const text = words.toLowerCase();
  const format = /e-?mail/.test(text) ? 'email' : /uuid|guid/.test(text) ? 'uuid' : /date-?time|timestamp/.test(text) ? 'date-time' : /\bdate\b/.test(text) ? 'date' : /\bur[il]\b/.test(text) ? 'uri' : undefined;
  if (/\[\]|array|list/.test(text)) return { type: 'array' };
  if (/\b(int|integer|long|int32|int64)\b/.test(text)) return { type: 'integer' };
  if (/\b(number|float|double|decimal)\b/.test(text)) return { type: 'number' };
  if (/\bbool(ean)?\b/.test(text)) return { type: 'boolean' };
  if (/\b(object|json|map|dict|hash)\b/.test(text)) return { type: 'object' };
  return format ? { type: 'string', format } : { type: 'string' };
}

function schemaFromExample(value: unknown): Schema {
  if (value === null) return {};
  if (Array.isArray(value)) return value.length ? { type: 'array', items: schemaFromExample(value[0]) } : { type: 'array' };
  if (typeof value === 'object') return { type: 'object', properties: Object.fromEntries(Object.entries(value).map(([key, child]) => [key, schemaFromExample(child)])) };
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  return { type: typeof value };
}

function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

interface Row {
  name: string;
  in?: string;
  type: string;
  required: boolean;
}

function readTable(table: HTMLElement, onCaption: (text: string) => void): Row[] {
  const caption = table.querySelector('caption');
  if (caption) onCaption(clean(caption.text));
  const rows = table.querySelectorAll('tr').map((row) => row.querySelectorAll('th, td').map((cell) => clean(cell.text)));
  const header = rows.shift()?.map((cell) => cell.toLowerCase()) ?? [];
  const column = (pattern: RegExp) => header.findIndex((cell) => pattern.test(cell));
  // GitHub's style: one column headed "Name, Type, Description".
  if (header.length === 1 && /name.*type/.test(header[0]!)) {
    return table.querySelectorAll('tr').flatMap((row) => {
      const code = row.querySelector('td code');
      if (!code) return [];
      const about = clean(textOf(row.querySelector('td')!).split('\n').find((line) => line.includes(code.text)) ?? '').slice(clean(code.text).length);
      return [{ name: clean(code.text), type: about, required: /\brequired\b/i.test(about) }];
    });
  }
  const name = column(/^(name|key|(query |path |body |request )?(parameter|param|field|property|attribute|argument)s?)( name)?$/);
  const type = column(/type|format/);
  const required = column(/required|optional|mandatory/);
  const location = column(/^(in|location|where|sent in)$/);
  const description = column(/description|details|notes?|meaning/);
  if (name < 0 || (type < 0 && required < 0)) return [];

  return rows.flatMap((cells) => {
    const label = cells[name] ?? '';
    const match = /^[\w.$[\]-]+/.exec(label);
    if (!match) return [];
    const flag = required >= 0 ? (cells[required] ?? '') : '';
    const text = `${label.slice(match[0].length)} ${cells[type] ?? ''} ${cells[description]?.slice(0, 40) ?? ''}`;
    const isRequired = required >= 0 ? /^(yes|y|true|required|mandatory|always|✓|✔|✅|x)\b/i.test(flag) || /^[✓✔✅]/.test(flag) : /\*|\brequired\b/i.test(text) && !/not required/i.test(text);
    const row: Row = { name: match[0], type: cells[type] ?? '', required: isRequired };
    const where = location >= 0 ? cells[location]?.toLowerCase() : undefined;
    if (where) row.in = where;
    return [row];
  });
}

/** Splits a shell command into words, honouring quotes and line continuations. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  const text = command.replace(/\\\r?\n/g, ' ');
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"') word += text[++i] ?? '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      if (char === '\n') break;
      word = '';
      started = false;
    } else {
      word += char === '\\' ? (text[++i] ?? '') : char;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

interface Curl {
  method: Method;
  url: string;
  body?: string;
}

function readCurl(command: string): Curl | undefined {
  const words = shellWords(command.replace(/^\s*\$?\s*/, ''));
  let method: string | undefined;
  let url: string | undefined;
  const data: string[] = [];
  let asQuery = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === '-X' || word === '--request') method = words[++i];
    else if (/^-X\w+$/.test(word)) method = word.slice(2);
    else if (/^(-d|--data(-raw|-binary|-urlencode)?|--json)$/.test(word)) data.push(words[++i] ?? '');
    else if (word === '-G' || word === '--get') asQuery = true;
    else if (/^(-H|--header|-u|--user|-o|--output|-F|--form|-A|-b|--cookie|--url)$/.test(word)) {
      const value = words[++i];
      if (word === '--url') url = value;
    } else if (!word.startsWith('-')) url ??= word;
  }
  if (!url) return undefined;
  const chosen = (method ?? (data.length && !asQuery ? 'POST' : 'GET')).toUpperCase();
  if (!(METHODS as readonly string[]).includes(chosen)) return undefined;
  if (asQuery && data.length) url += (url.includes('?') ? '&' : '?') + data.join('&');
  return { method: chosen as Method, url, ...(data.length && !asQuery ? { body: data.join('&') } : {}) };
}

class Collector {
  readonly endpoints = new Map<string, Endpoint>();
  readonly servers = new Set<string>();
  #current: Endpoint | undefined;
  #label = '';
  #headingLevel = 0;
  /** Heading level of the section the current endpoint was found in. */
  #sectionLevel = 0;
  /** True after a new section starts and before its endpoint line appears. */
  #between = false;
  #waiting: { rows: Row[]; label: string }[] = [];

  label(text: string, headingLevel = 0): void {
    this.#label = text;
    if (!headingLevel) return;
    this.#headingLevel = headingLevel;
    // Once a section has started, only a heading of the same rank or higher ends it.
    if (headingLevel <= this.#sectionLevel && !/param|header|query|body|request|response|example|argument|field|return/i.test(text)) {
      this.finish();
      this.#between = true;
      this.#sectionLevel = headingLevel;
    }
  }

  /** Tables that no later endpoint claimed belong to the one before them. */
  finish(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const { rows, label } of waiting) if (this.#current) this.#attach(this.#current, rows, label);
  }

  endpoint(method: Method, server: string | undefined, rawPath: string, query = '', isCommand = false): Endpoint {
    if (server) this.servers.add(server);
    const general = generalisePath(rawPath, isCommand);
    // "/users/123" is an example of "/users/:userId" when the page already described that.
    const shape = (value: string) => value.replace(/\{[^}]+\}/g, '{}');
    const known = [...this.endpoints.values()].find((e) => e.method === method && shape(e.path) === shape(general.path));
    const { path, examples } = known ? { path: known.path, examples: {} as Record<string, string> } : general;
    const id = `${method} ${path}`;
    let endpoint = this.endpoints.get(id);
    if (!endpoint) {
      endpoint = { id, method, path, params: [], auth: 'unknown', security: [], responses: {}, certainty: 'guessed' };
      for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
        const example = examples[name!];
        this.#param(endpoint, { name: name!, in: 'path', required: true, schema: { type: example && /^\d+$/.test(example) ? 'integer' : 'string' }, style: 'simple', explode: false, ...(example ? { example } : {}) });
      }
      this.endpoints.set(id, endpoint);
    }
    for (const [name, value] of new URLSearchParams(query)) this.#param(endpoint, { name, in: 'query', required: false, schema: { type: 'string' }, style: 'form', explode: true, ...(value && !/[{<$]/.test(value) ? { example: value } : {}) });
    this.#current = endpoint;
    this.#sectionLevel = this.#headingLevel;
    this.#between = false;
    this.finish();
    this.#label = '';
    return endpoint;
  }

  #param(endpoint: Endpoint, param: Param): void {
    const at = endpoint.params.findIndex((p) => p.in === param.in && p.name === param.name);
    if (at < 0) endpoint.params.push(param);
    else endpoint.params[at] = { ...endpoint.params[at]!, ...param };
  }

  table(rows: Row[]): void {
    if (RESPONSE_LABEL.test(this.#label)) return;
    if (!this.#current || this.#between) this.#waiting.push({ rows, label: this.#label });
    else this.#attach(this.#current, rows, this.#label);
  }

  #attach(endpoint: Endpoint, rows: Row[], label: string): void {
    for (const row of rows) {
      const where = `${row.in ?? ''} ${row.in ? '' : label}`.toLowerCase();
      const takesBody = ['POST', 'PUT', 'PATCH'].includes(endpoint.method);
      const inPath = endpoint.params.some((p) => p.in === 'path' && p.name === row.name);
      const location = inPath || /\bpath\b/.test(where) ? 'path' : /\bheaders?\b/.test(where) ? 'header' : /\bquery\b/.test(where) ? 'query' : takesBody ? 'body' : 'query';
      const schema = schemaFromWords(row.type);
      if (location === 'path' && !inPath) continue;
      if (location === 'header' && /^(authorization|content-type|accept)$/i.test(row.name)) continue;
      if (location !== 'body') {
        this.#param(endpoint, { name: row.name, in: location, required: row.required || location === 'path', schema, style: location === 'query' ? 'form' : 'simple', explode: location === 'query' });
        continue;
      }
      endpoint.body ??= { required: false, mediaType: 'application/json', schema: { type: 'object', required: [], properties: {} } };
      const body = endpoint.body.schema as { required?: string[]; properties: Record<string, Schema> };
      body.properties[row.name] = schema;
      if (row.required && !body.required?.includes(row.name)) (body.required ??= []).push(row.name);
      if (row.required) endpoint.body.required = true;
    }
  }

  json(value: unknown): void {
    const endpoint = this.#current;
    if (!endpoint || RESPONSE_LABEL.test(this.#label) || !['POST', 'PUT', 'PATCH'].includes(endpoint.method)) return;
    if (endpoint.body) endpoint.body.example ??= value;
    else endpoint.body = { required: false, mediaType: 'application/json', schema: schemaFromExample(value), example: value };
  }

  curl(command: string): void {
    const curl = readCurl(command);
    if (!curl) return;
    const match = new RegExp(`^${PATH}$`).exec(curl.url.replace(/^(\$\w+|\$?\{\w+\}|<[^>]+>)(?=\/)/, ''));
    if (!match) return;
    this.endpoint(curl.method, match[1], match[2]!, match[3], true);
    const body = curl.body === undefined ? undefined : parseJson(curl.body);
    if (body !== undefined) this.json(body);
  }
}

/** Reads one block of code. Returns true if it was understood. */
function readCode(text: string, out: Collector): boolean {
  if (/^\s*\$?\s*curl\s/m.test(text)) {
    for (const command of text.split(/^(?=\s*\$?\s*curl\s)/m)) if (/^\s*\$?\s*curl\s/.test(command)) out.curl(command);
    return true;
  }
  const [firstLine = '', ...rest] = text.trim().split('\n');
  const match = ENDPOINT.exec(clean(firstLine));
  if (match) {
    out.endpoint(match[1] as Method, match[2], match[3]!, match[4]);
    const body = parseJson(rest.join('\n').replace(/^[\s\S]*?(?=[{[])/, ''));
    if (body !== undefined) out.json(body);
    return true;
  }
  const value = parseJson(text);
  if (value === undefined) return false;
  out.json(value);
  return true;
}

function visit(element: HTMLElement, out: Collector): void {
  let method: Method | undefined;
  for (const node of element.childNodes) {
    if (node.nodeType !== NodeType.ELEMENT_NODE) continue;
    const child = node as HTMLElement;
    const tag = child.tagName?.toLowerCase() ?? '';
    if (['script', 'style', 'noscript', 'svg', 'head'].includes(tag)) continue;
    if (tag === 'table') {
      const rows = readTable(child, (text) => out.label(text));
      if (rows.length) {
        out.table(rows);
        continue;
      }
    }
    if ((tag === 'pre' || (tag === 'code' && /^\s*\$?\s*curl\s/.test(child.text))) && readCode(child.text, out)) continue;

    const text = child.text.length < 400 ? clean(textOf(child)) : '';
    const whole = ENDPOINT.exec(text);
    if (whole) {
      out.endpoint(whole[1] as Method, whole[2], whole[3]!, whole[4]);
      continue;
    }
    if (ONLY_METHOD.test(text.toUpperCase())) {
      method = text.toUpperCase() as Method;
      continue;
    }
    const path = method && ONLY_PATH.exec(text);
    if (method && path) {
      out.endpoint(method, path[1], path[2]!, path[3]);
      method = undefined;
      continue;
    }
    if (/^h[1-6]$|^(strong|b|dt|legend|caption|summary)$/.test(tag) || (text && text.length < 60 && !child.childNodes.some((n) => n.nodeType === NodeType.ELEMENT_NODE))) out.label(text, Number(/^h([1-6])$/.exec(tag)?.[1] ?? 0));
    visit(child, out);
  }
}

/** Finds endpoints in a hand-written documentation page. Everything it returns is marked as guessed. */
export function extractFromHtml(html: string, pageUrl: string): ApiModel {
  const root = parse(html, { blockTextElements: { script: true, style: true } });
  const out = new Collector();
  visit(root, out);
  out.finish();
  const endpoints = [...out.endpoints.values()];
  return {
    title: clean(root.querySelector('title')?.text ?? root.querySelector('h1')?.text ?? 'Untitled API'),
    version: '',
    source: { kind: 'html', location: pageUrl, foundBy: 'reading the page text' },
    servers: [...out.servers],
    endpoints,
    warnings: endpoints.length ? ['No spec was found, so the endpoints were read from the page text. Check the list before scanning: types and required fields may be wrong.'] : [],
    document: {},
  };
}
