import { HTMLElement, NodeType, parse } from 'node-html-parser';
import { METHODS, type ApiModel, type Endpoint, type Method, type Param, type Schema } from '../types.ts';

const METHOD = `(${METHODS.join('|')})`;
const PATH = String.raw`(?:(https?://[^/\s]+))?(/[^\s?#]*)(\?[^\s#]*)?`;
const ENDPOINT = new RegExp(`^${METHOD}\\s*:?\\s*${PATH}(?:\\s+HTTP/[\\d.]+)?$`);
const ONLY_METHOD = new RegExp(`^${METHOD}$`);
const ONLY_PATH = new RegExp(`^${PATH}$`);
const RESPONSE_LABEL = /\b(response|returns?|output|result)\b|\b[1-5]\d\d\b/i;

const FIELD_NAME = /^[A-Za-z_$][\w.$[\]-]*$/;
const FIELD_TYPE = /^(string|str|integer|int|int32|int64|long|number|float|double|decimal|boolean|bool|object|array|list|enum|uuid|date|date-?time|timestamp|email|ur[il]|map|dict|json)\b/i;
const LIMITS = /^(?:(?:max|min)(?:imum)?(?: (?:items|length))?: *-?[\d.]+[\s•·,;|]*)+$/i;
const MEDIA_TYPE = /^(?:application|multipart|text|image)\/[\w.+*-]+$/;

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
  const text = words.toLowerCase().trim();
  const union = text.split(/\s*\|\s*|\s+or\s+/);
  if (union.length > 1 && union.every((part) => FIELD_TYPE.test(part))) {
    const schemas = union.map((part) => schemaFromWords(part) as { type?: string });
    return schemas.every(({ type }) => type) ? { type: [...new Set(schemas.map(({ type }) => type!))] } : {};
  }
  const item = /^(\w+)\[\]$/.exec(text)?.[1] ?? /^(?:array|list) of (\w+?)s?$/.exec(text)?.[1] ?? /^array<(\w+)>$/.exec(text)?.[1];
  if (item && FIELD_TYPE.test(item)) return { type: 'array', items: schemaFromWords(item) };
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
  nullable?: boolean;
  /** Limits and allowed values, as JSON Schema keywords. */
  rules?: Record<string, unknown>;
}

const elements = (node: HTMLElement): HTMLElement[] => node.childNodes.filter((child): child is HTMLElement => child.nodeType === NodeType.ELEMENT_NODE);

/** Reads "limit integer required", where the name and the type are elements of their own. */
function readFieldLine(line: HTMLElement): Row | undefined {
  const [name, type, ...rest] = elements(line);
  if (!name || !type || !/^(code|strong|b|span|dt|a|em)$/i.test(name.tagName)) return undefined;
  const words = clean(type.text);
  if (!FIELD_NAME.test(clean(name.text)) || words.length > 60 || !FIELD_TYPE.test(words)) return undefined;
  const flags = rest.map((flag) => clean(flag.text).toLowerCase());
  const ownText = clean(line.childNodes.filter((child) => child.nodeType === NodeType.TEXT_NODE).map((child) => child.text).join(' ')).slice(0, 40);
  const says = (word: RegExp) => word.test(words) || word.test(ownText) || flags.some((flag) => flag.length < 20 && word.test(flag));
  const row: Row = { name: clean(name.text), type: words, required: says(/\brequired\b/i) && !says(/\bnot required\b/i) };
  const where = flags.find((flag) => /^(header|path|query|body)$/.test(flag));
  if (where) row.in = where;
  if (says(/\bnullable\b/i)) row.nullable = true;
  return row;
}

/** Reads a field: its line, or a box that starts with the line and goes on with a description and limits. */
function readField(box: HTMLElement): Row | undefined {
  const line = readFieldLine(box);
  if (line) return line;
  const [first, ...about] = elements(box);
  const row = first && readFieldLine(first);
  // Two lines in one box make it a list of fields.
  if (!row || about.some(readField)) return undefined;
  const rules: Record<string, unknown> = {};
  for (const element of about) {
    const text = clean(element.text);
    if (LIMITS.test(text)) {
      for (const [, end, what, value] of text.matchAll(/(max|min)(?:imum)?(?: (items|length))?: *(-?[\d.]+)/gi)) rules[what ? `${end!.toLowerCase()}${what[0]!.toUpperCase()}${what.slice(1).toLowerCase()}` : `${end!.toLowerCase()}imum`] = Number(value);
    } else if (/^(allowed|possible|accepted) values|^one of\b/i.test(text)) {
      const values = element.querySelectorAll('code').map((code) => clean(code.text).replace(/^"(.*)"$/, '$1'));
      if (values.length) rules.enum = values;
    }
  }
  return { ...row, rules };
}

function schemaOf(row: Row): Schema {
  const schema = { ...(schemaFromWords(row.type) as Record<string, unknown>), ...row.rules };
  if (Array.isArray(schema.enum)) {
    if (schema.type === 'integer' || schema.type === 'number') schema.enum = schema.enum.map(Number);
    // The values may be meant for the items of a list, or for only some of the types.
    if (schema.type !== 'string' && !(schema.enum as unknown[]).every((value) => typeof value === 'number' && !Number.isNaN(value))) delete schema.enum;
  }
  if (row.nullable && schema.type) {
    schema.type = [schema.type, 'null'].flat();
    if (Array.isArray(schema.enum)) schema.enum = [...(schema.enum as unknown[]), null];
  }
  return schema;
}

type Json = Record<string, unknown>;

/** Adds "address.city" or "tags[].name" to an object schema. The row of the parent may come before or after. */
function addField(object: Json, [part = '', ...rest]: string[], schema: Json, required: boolean): void {
  const name = part.replace(/\[[^\]]*\]$/, '') || part;
  const isList = name !== part;
  const properties = (object.properties ??= {}) as Record<string, Json>;
  const old = Object.hasOwn(properties, name) ? properties[name]! : {};
  if (rest.length) {
    const list = isList || old.type === 'array';
    const field: Json = list ? { ...old, type: 'array' } : { ...old, type: 'object' };
    const target: Json = list ? { ...(old.items as Json | undefined), type: 'object' } : field;
    if (list) field.items = target;
    addField(target, rest, schema, required);
    properties[name] = field;
    return;
  }
  const inside = old.properties ? { type: 'object', properties: old.properties, ...(old.required ? { required: old.required } : {}) } : undefined;
  if (isList) properties[name] = { ...old, type: 'array', items: { ...schema, ...(old.items as Json | undefined) } };
  else if (old.items || (inside && schema.type === 'array')) properties[name] = { ...schema, type: 'array', items: old.items ?? inside };
  else properties[name] = { ...schema, ...inside };
  const needed = (object.required ?? []) as string[];
  if (required && !isList && !needed.includes(name)) object.required = [...needed, name];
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

const shape = (path: string): string => path.replace(/\{[^}]+\}/g, '{}');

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
  /** Endpoints known only from a command with a variable in place of the server, such as "$BASE/users". */
  readonly #shortened = new Set<string>();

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

  /** Removes "/users" from "$BASE/users" if the page describes "/v1/users". */
  dropShortened(): void {
    for (const id of this.#shortened) {
      const { method, path } = this.endpoints.get(id)!;
      if ([...this.endpoints.values()].some((e) => e.method === method && e.path !== path && shape(e.path).endsWith(shape(path)))) this.endpoints.delete(id);
    }
  }

  media(type: string): void {
    const endpoint = this.#current;
    if (endpoint && !this.#between && /\b(body|request)\b/i.test(this.#label) && !/json|x-www-form-urlencoded|\*/.test(type)) endpoint.unsupported ??= `It takes a ${type} body, which Faultline cannot build.`;
  }

  endpoint(method: Method, server: string | undefined, rawPath: string, query = '', isCommand = false, isShortened = false): Endpoint {
    if (server) this.servers.add(server);
    const general = generalisePath(rawPath, isCommand);
    // "/users/123" is an example of "/users/:userId" when the page already described that.
    const same = [...this.endpoints.values()].filter((e) => e.method === method);
    const known = same.find((e) => shape(e.path) === shape(general.path)) ?? (isShortened ? same.find((e) => shape(e.path).endsWith(shape(general.path))) : undefined);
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
      if (isShortened) this.#shortened.add(id);
    }
    if (!isShortened) this.#shortened.delete(id);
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
      const location = row.in === undefined && /\bbody\b/.test(where) && endpoint.method !== 'GET' ? 'body' : inPath || /\bpath\b/.test(where) ? 'path' : /\bheaders?\b/.test(where) ? 'header' : /\bquery\b/.test(where) ? 'query' : takesBody ? 'body' : 'query';
      const schema = schemaOf(row);
      if (location === 'path' && !inPath) continue;
      if (location === 'header' && /^authorization$/i.test(row.name) && row.required && endpoint.auth === 'unknown') Object.assign(endpoint, { auth: 'required', security: [[{ type: 'bearer' }]] });
      if (location === 'header' && /^(authorization|content-type|accept)$/i.test(row.name)) continue;
      if (location !== 'body') {
        this.#param(endpoint, { name: row.name, in: location, required: row.required || location === 'path', schema, style: location === 'query' ? 'form' : 'simple', explode: location === 'query' });
        continue;
      }
      endpoint.body ??= { required: false, mediaType: 'application/json', schema: { type: 'object', required: [], properties: {} } };
      addField(endpoint.body.schema as Json, row.name.split('.'), schema as Json, row.required);
      if (row.required) endpoint.body.required = true;
    }
  }

  json(value: unknown): void {
    const endpoint = this.#current;
    if (!endpoint || RESPONSE_LABEL.test(this.#label) || !['POST', 'PUT', 'PATCH'].includes(endpoint.method)) return;
    const fields = (endpoint.body?.schema as { properties?: object } | undefined)?.properties;
    // An example with other fields is more likely a response.
    if (fields && Object.keys(fields).length && !Object.keys(value as object).every((key) => key in fields)) return;
    if (endpoint.body) endpoint.body.example ??= value;
    else endpoint.body = { required: false, mediaType: 'application/json', schema: schemaFromExample(value), example: value };
  }

  curl(command: string): void {
    const curl = readCurl(command);
    if (!curl) return;
    const url = curl.url.replace(/^(\$\w+|\$?\{\w+\}|<[^>]+>)(?=\/)/, '');
    const match = new RegExp(`^${PATH}$`).exec(url);
    if (!match) return;
    this.endpoint(curl.method, match[1], match[2]!, match[3], true, url !== curl.url);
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

/** An endpoint inside a sentence, as in "get the ID from GET /users", does not start its description. */
function isMention(before: string, element: HTMLElement): boolean {
  return clean(before) !== '' && !/:\s*$/.test(before) && !BLOCK.test(element.tagName.toLowerCase());
}

function visit(element: HTMLElement, out: Collector, mentions: string[]): void {
  let method: Method | undefined;
  let before = '';
  for (const node of element.childNodes) {
    if (node.nodeType !== NodeType.ELEMENT_NODE) {
      if (node.nodeType === NodeType.TEXT_NODE) before += node.text;
      continue;
    }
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
    if (whole && isMention(before, child)) {
      mentions.push(text);
      continue;
    }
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
    if (MEDIA_TYPE.test(text)) {
      out.media(text);
      continue;
    }
    const field = readField(child);
    if (field) {
      out.table([field]);
      continue;
    }
    if (/^h[1-6]$|^(strong|b|dt|legend|caption|summary)$/.test(tag) || (text && text.length < 60 && !child.childNodes.some((n) => n.nodeType === NodeType.ELEMENT_NODE))) out.label(text, Number(/^h([1-6])$/.exec(tag)?.[1] ?? 0));
    visit(child, out, mentions);
  }
}

/** Finds endpoints in a hand-written documentation page. Everything it returns is marked as guessed. */
export function extractFromHtml(html: string, pageUrl: string): ApiModel {
  const root = parse(html, { blockTextElements: { script: true, style: true } });
  const read = (from: HTMLElement): Collector => {
    const found = new Collector();
    const mentions: string[] = [];
    visit(from, found, mentions);
    found.finish();
    found.dropShortened();
    for (const mention of found.endpoints.size ? [] : mentions) {
      const match = ENDPOINT.exec(mention)!;
      found.endpoint(match[1] as Method, match[2], match[3]!, match[4]);
    }
    return found;
  };
  // Menus, footers and try-it panels repeat endpoints in short forms.
  const main = root.querySelector('main');
  const inMain = main && read(main);
  const out = inMain?.endpoints.size ? inMain : read(root);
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
