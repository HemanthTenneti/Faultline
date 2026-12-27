import { isSecretName } from '../runner/redact.ts';
import { METHODS, type Method, type Schema } from '../types.ts';

export const FORM = 'application/x-www-form-urlencoded';
export type Pair = [name: string, value: string];

/** No heading, field or directive is longer. Patterns that look for them could take minutes on longer lines. */
export const MAX_LINE = 1000;

export const shape = (path: string): string => path.replace(/\{[^}]+\}/g, '{}');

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
export function generalisePath(path: string, capitals: boolean): { path: string; examples: Record<string, string> } {
  const examples: Record<string, string> = {};
  const parts = normalisePath(path).split('/').map((part) => {
    if (capitals && /^[A-Z][A-Z0-9_]+$/.test(part)) return `{${part.toLowerCase()}}`;
    if (!/^\d+$/.test(part) && !/^(?:[0-9a-f]{8}-[0-9a-f-]{27}|(?:sha\d+:)?[0-9a-f]{24,})$/i.test(part)) return part;
    const count = Object.keys(examples).length;
    const name = count ? `id${count + 1}` : 'id';
    examples[name] = part;
    return `{${name}}`;
  });
  return { path: parts.join('/'), examples };
}

export const SLOT = /\{\{\s*([^{}]*?)\s*\}\}|\{%[\s\S]*?%\}/g;
export const hasSlot = (text: string): boolean => text.search(SLOT) >= 0;
/** `_.ids.paper`, `_['paper']` and `addPaper.response.body.id` as a plain name. */
export const slotName = (inside = ''): string => {
  const path = inside.replace(/^\s*_\s*(?=[.[])/, '').replace(/^process\.env\./, '').replace(/\[\s*['"]?([^\]'"]*)['"]?\s*\]/g, '.$1').replace(/^[.$]+/, '');
  const name = /\.response\./.test(path) ? path.split('.').at(-1)! : path;
  return name.trim().replace(/\W+/g, '_').replace(/^_+|_+$/g, '') || 'value';
};

/** Tokens are recognised by their shape too, because they turn up under ordinary names. */
export const looksSecret = (value: string): boolean => /\beyJ[\w-]{8,}|^(?:sk|pk|rk|gh[a-z]|github_pat|xox[a-z]|AKIA|AIza)[-_\w]{12,}/.test(value);

export const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
};

/** The value a text in a URL or form stands for. */
export function typed(text: string): { schema: Schema; value: unknown } {
  if (/^-?(?:0|[1-9]\d{0,14})$/.test(text)) return { schema: { type: 'integer' }, value: Number(text) };
  if (/^-?(?:0|[1-9]\d{0,14})\.\d{1,10}$/.test(text)) return { schema: { type: 'number' }, value: Number(text) };
  if (text === 'true' || text === 'false') return { schema: { type: 'boolean' }, value: text === 'true' };
  return { schema: { type: 'string' }, value: text };
}

/** Where the value of an example has to be left out: it is a secret, or a variable nobody gave a value. */
export const LEFT_OUT = Symbol('left out');
const UNQUOTED = '\u0000slot';
type Json = Record<string, unknown>;

/** Learns the types of a value, and returns the value without its secrets and variables. */
export function learn(value: unknown, name: string, isSecret = false): { schema: Schema; example: unknown } {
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
export function merge(a: Schema, b: Schema): Schema {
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

/** Reads "a=1&b=2", or its pairs. */
export function fromForm(form: string | Pair[]): { schema: Schema; example: unknown } {
  const pairs = typeof form === 'string' ? form.replace(/\s*\n\s*/g, '').split('&').filter(Boolean).map((part): Pair => [decoded(part.split('=')[0]!), decoded(part.split('=').slice(1).join('='))]) : form;
  return learn(Object.fromEntries(pairs.map(([name, field]) => [name, typed(field).value])), '');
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
  headers: [string, string][];
  body?: string;
  /** True for `-F`, which sends files. */
  isUpload: boolean;
  hasUser: boolean;
}

export function readCurl(command: string): Curl | undefined {
  const words = shellWords(command.replace(/^\s*\$?\s*/, ''));
  let method: string | undefined;
  let url: string | undefined;
  const data: string[] = [];
  const headers: [string, string][] = [];
  let asQuery = false;
  let isUpload = false;
  let hasUser = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === '-X' || word === '--request') method = words[++i];
    else if (/^-X\w+$/.test(word)) method = word.slice(2);
    else if (/^(-d|--data(-raw|-binary|-urlencode)?|--json)$/.test(word)) data.push(words[++i] ?? '');
    else if (word === '-G' || word === '--get') asQuery = true;
    else if (/^(-H|--header|-u|--user|-o|--output|-F|--form|--form-string|-A|--user-agent|-b|--cookie|--url)$/.test(word)) {
      const value = words[++i] ?? '';
      const [, name = '', content = ''] = /^([^:]+):\s*([\s\S]*)$/.exec(value) ?? [];
      if (word === '--url') url = value;
      else if (/^(-H|--header)$/.test(word) && name) headers.push([name.trim(), content]);
      else if (/^(-b|--cookie)$/.test(word) && value.includes('=')) headers.push(['Cookie', value]);
      else if (/^(-F|--form)/.test(word)) isUpload = true;
      else if (/^(-u|--user)$/.test(word)) hasUser = true;
    } else if (!word.startsWith('-')) url ??= word;
  }
  if (!url) return undefined;
  const chosen = (method ?? ((data.length && !asQuery) || isUpload ? 'POST' : 'GET')).toUpperCase();
  if (!(METHODS as readonly string[]).includes(chosen)) return undefined;
  if (asQuery && data.length) url += (url.includes('?') ? '&' : '?') + data.join('&');
  return { method: chosen as Method, url, headers, isUpload, hasUser, ...(data.length && !asQuery ? { body: data.join('&') } : {}) };
}

