import { METHODS, type ApiModel, type Method } from '../types.ts';
import { looseJson, MAX_LINE } from './examples.ts';
import { Collector, toWrittenApi, type Row } from './html.ts';
import { parseText } from './openapi.ts';

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Adds the parts of `from` that `into` does not have yet, level by level. */
function add(into: Json, from: Json, depth = 0): void {
  for (const [key, value] of Object.entries(from)) {
    if (key === '__proto__') continue;
    if (!Object.hasOwn(into, key)) into[key] = value;
    else if (depth < 3 && isObject(into[key]) && isObject(value)) add(into[key], value, depth + 1);
  }
}

/** Puts a spec together from `@openapi` and `@swagger` comments, as swagger-jsdoc does. */
export function specInComments(text: string): Json | undefined {
  if (!/^[ \t]*\*[ \t]*@(?:openapi|swagger)\b/m.test(text)) return undefined;
  const spec: Json = { paths: {} };
  for (const [, comment] of text.matchAll(/\/\*\*([\s\S]*?)\*\//g)) {
    const lines = comment!.split(/\r?\n/).map((line) => line.replace(/^[ \t]*\*/, ''));
    const starts = lines.flatMap((line, i) => (/^\s*@(?:openapi|swagger)\b/.test(line) ? [i] : []));
    for (const start of starts) {
      const end = lines.findIndex((line, i) => i > start && /^\s*@\w/.test(line));
      const part = parseText(lines.slice(start + 1, end < 0 ? undefined : end).join('\n').replaceAll('\t', '  '));
      if (!isObject(part)) continue;
      const { paths, ...rest } = part;
      if (isObject(paths)) add(spec.paths, paths, 1);
      for (const [key, value] of Object.entries(rest)) add(key.startsWith('/') ? spec.paths : spec, { [key]: value }, key.startsWith('/') ? 1 : 0);
    }
  }
  if (!Object.keys(spec.paths).length) return undefined;
  const isOld = spec.swagger !== undefined || (spec.openapi === undefined && (isObject(spec.definitions) || /#\/definitions\/|\bin:\s*(?:body|formData)\b/.test(text)));
  spec.info ??= { title: 'API in code comments', version: '' };
  return { ...(isOld ? { swagger: '2.0' } : { openapi: String(spec.openapi ?? '3.0.3') }), ...spec, ...(isOld ? { swagger: '2.0' } : {}) };
}

/** One field, in the words of apiDoc: `{String{2..40}="a","b"} [name=default]`. */
function toRow(field: { type?: string; size?: string; allowed?: string[]; name: string; optional: boolean }, place: string | undefined): Row {
  const type = field.type || 'string';
  const row: Row = { name: field.name, type: type.replace(/^(\w+)\[\]$/, 'array of $1'), required: !field.optional };
  if (place) row.in = place;
  const rules: Record<string, unknown> = {};
  const range = /^(-?\d+)?(\.\.|-)(-?\d+)?$/.exec(field.size ?? '');
  if (range) {
    const isText = range[2] === '..';
    if (range[1] !== undefined) rules[isText ? 'minLength' : 'minimum'] = Number(range[1]);
    if (range[3] !== undefined) rules[isText ? 'maxLength' : 'maximum'] = Number(range[3]);
  }
  if (field.allowed?.length) rules.enum = field.allowed.map((value) => value.trim().replace(/^["'](.*)["']$/, '$1'));
  if (Object.keys(rules).length) row.rules = rules;
  return row;
}

interface Doc {
  method: string;
  url: string;
  title: string;
  /** The place is undefined for `@apiParam`, which older docs use for everything. */
  fields: { row: Row; place?: string }[];
  examples: string[];
}

function toApi(docs: Doc[], location: string): ApiModel {
  const out = new Collector();
  for (const doc of docs) {
    const match = /^(https?:\/\/[^/]+)?\/?([^?#]*)(\?.*)?$/.exec(doc.url.trim());
    const method = doc.method.toUpperCase();
    if (!match || !(METHODS as readonly string[]).includes(method)) continue;
    const before = out.endpoints.size;
    const endpoint = out.endpoint(method as Method, match[1], `/${match[2]}`, match[3]?.replace(/=:?\w*/g, '='));
    // The newest version comes first. Older ones describe the same endpoint.
    if (out.endpoints.size === before) continue;
    if (doc.title) endpoint.summary = doc.title;
    const inBody = ['POST', 'PUT', 'PATCH'].includes(method);
    for (const { row, place } of doc.fields) {
      if (place === 'header' && /^authorization$/i.test(row.name)) Object.assign(endpoint, { auth: 'required', security: [[{ type: 'bearer' }]] });
      else out.table([{ ...row, in: place ?? (inBody ? 'body' : 'query') }]);
    }
    for (const example of inBody ? doc.examples : []) {
      const value = looseJson(example.replace(/^[^{[]*/, ''));
      if (typeof value === 'object' && value !== null) out.json(value, true);
    }
  }
  return toWrittenApi(out, 'API in code comments', location, 'reading apiDoc comments');
}

const PLACES: Record<string, string | undefined> = { header: 'header', query: 'query', body: 'body', parameter: undefined };

/** The `api_data.json` and `api_data.js` that apiDoc writes. */
function readApiDocData(text: string): Doc[] | undefined {
  if (!/^\s*(?:define\(|\[|\{\s*"api")/.test(text) || !/"type"\s*:/.test(text)) return undefined;
  const data = looseJson(text.replace(/^\s*define\(/, '').replace(/\)\s*;?\s*$/, ''));
  const entries: unknown = isObject(data) ? data.api : data;
  if (!Array.isArray(entries) || !entries.some((e) => isObject(e) && typeof e.url === 'string' && typeof e.type === 'string')) return undefined;
  return entries.filter((e): e is Json => isObject(e) && typeof e.url === 'string' && typeof e.type === 'string').map((entry) => ({
    method: entry.type,
    url: entry.url,
    title: String(entry.title ?? ''),
    fields: Object.entries(PLACES).flatMap(([key, place]) => {
      const rows = Array.isArray(entry[key]) ? entry[key] : Object.values(isObject(entry[key]?.fields) ? entry[key].fields : {}).flat();
      return rows.filter((row): row is Json => isObject(row) && typeof row.field === 'string').map((row) => ({
        row: toRow({ type: String(row.type ?? ''), size: String(row.size ?? ''), name: row.field, optional: row.optional === true, ...(Array.isArray(row.allowedValues) ? { allowed: row.allowedValues.map(String) } : {}) }, place),
        ...(place ? { place } : {}),
      }));
    }),
    examples: (Array.isArray(entry.parameter?.examples) ? entry.parameter.examples : []).filter(isObject).map((example: Json) => String(example.content ?? '')),
  }));
}

const FIELD = /^@api(Param|Query|Body|Header)\s+(?:\([^)]*\)\s*)?(?:\{\s*([^\s{}=]*)\s*(?:\{([^}]*)\})?\s*(?:=\s*([^}]*))?\}\s*)?(?:\[([^\]=\s]+(?:\[\])?[^\]=]*)(?:=[^\]]*)?\]|([^\s=]+))/i;

function readApiDocComments(text: string): Doc[] | undefined {
  if (!/@api\s+\{\w+\}\s*\S/.test(text)) return undefined;
  const lines = text.split(/\r?\n/).map((line) => line.replace(/^\s*(?:\/?\*+(?!\/)|#+|--|%+|\/\/)? ?/, ''));
  const docs: Doc[] = [];
  const shared = new Map<string, string[]>();
  let block: string[] | undefined;
  const blocks: string[][] = [];
  for (const line of lines) {
    const define = /^\s*@apiDefine\s+(\w+)/.exec(line)?.[1];
    if (define) shared.set(define, (block = []));
    else if (/^\s*@api\s+\{/.test(line)) blocks.push((block = [line.trim()]));
    else if (/\*\/|^\s*(?:"""|''')|^=(?:end|cut)/.test(line)) block = undefined;
    else block?.push(line);
  }
  for (const lines of blocks) {
    const first = lines[0]!.length > MAX_LINE ? null : /^@api\s+\{(\w+)\}\s+(\S+)\s*(.*)$/.exec(lines[0]!);
    if (!first) continue;
    const doc: Doc = { method: first[1]!, url: first[2]!, title: first[3]!.trim(), fields: [], examples: [] };
    const all = lines.slice(1).flatMap((line) => { const name = /^\s*@apiUse\s+(\w+)/.exec(line)?.[1]; return name ? (shared.get(name) ?? []) : [line]; });
    for (const [i, line] of all.entries()) {
      const match = line.length > MAX_LINE ? null : FIELD.exec(line.trim());
      if (match) {
        const place = PLACES[match[1]!.toLowerCase()];
        const row = toRow({ type: match[2] ?? '', size: match[3] ?? '', name: (match[5] ?? match[6]!).trim(), optional: match[5] !== undefined, ...(match[4] ? { allowed: match[4].split(',') } : {}) }, place);
        doc.fields.push({ row, ...(place ? { place } : {}) });
      } else if (/^\s*@apiParamExample\b/.test(line)) {
        const end = all.findIndex((next, at) => at > i && /^\s*@\w/.test(next));
        doc.examples.push(all.slice(i + 1, end < 0 ? undefined : end).join('\n'));
      }
    }
    docs.push(doc);
  }
  return docs;
}

export function readApiDoc(text: string, location: string): ApiModel | undefined {
  const docs = readApiDocData(text) ?? readApiDocComments(text);
  return docs && toApi(docs, location);
}
