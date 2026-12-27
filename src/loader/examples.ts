import { METHODS, type Method, type Schema } from '../types.ts';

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
    if (!/^\d+$/.test(part) && !/^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24})$/i.test(part)) return part;
    const count = Object.keys(examples).length;
    const name = count ? `id${count + 1}` : 'id';
    examples[name] = part;
    return `{${name}}`;
  });
  return { path: parts.join('/'), examples };
}

export function schemaFromExample(value: unknown): Schema {
  if (value === null) return {};
  if (Array.isArray(value)) return value.length ? { type: 'array', items: schemaFromExample(value[0]) } : { type: 'array' };
  if (typeof value === 'object') return { type: 'object', properties: Object.fromEntries(Object.entries(value).map(([key, child]) => [key, schemaFromExample(child)])) };
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  return { type: typeof value };
}

export function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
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

