import { METHODS, type ApiModel, type Endpoint, type Method } from '../types.ts';
import { looseJson, MAX_LINE, typed } from './examples.ts';
import { Collector, toWrittenApi, UNKNOWN, type Row } from './html.ts';

const METHOD = `(${METHODS.join('|')})`;
/** "## Papers [/papers]", "### Add a paper [POST]", "### Read [GET /papers/{id}]" and "# GET /papers". */
const RESOURCE = /^(.*?)\s*\[(\/[^\]]*)\]$/;
const ACTION = new RegExp(`^(.*?)\\s*\\[${METHOD}(?:\\s+(\\/[^\\]]*))?\\]$`);
const SHORT = new RegExp(`^${METHOD}\\s+(\\/\\S*)$`);
const KEYWORD = /^(Parameters|Attributes|Request|Response|Headers|Body|Schema|Model|Members|Values|Items|Relation)\b(.*)$/i;

interface Section {
  indent: number;
  kind: string;
  /** For the fields of an object: "size.". */
  prefix?: string;
  /** The field this section belongs to. */
  row?: Row;
}

/** Splits "/papers{?page,colour}" into a path and the names in its query. */
function readTemplate(uri: string): { path: string; query: string[] } {
  const query: string[] = [];
  const path = uri
    .replace(/\{[?&]([^}]*)\}/g, (_, names: string) => { query.push(...names.split(',').map((name) => name.trim().replace(/[*%].*$/, '')).filter(Boolean)); return ''; })
    .replace(/\{#[^}]*\}/g, '')
    .replace(/\{\+?([^}]*)\}/g, (_, name: string) => `{${name.replace(/[*%].*$/, '')}}`);
  return { path: path.split('?')[0]!, query };
}

/** Reads "name: Laid (string, required) - the name", and the older "name (required, string, `Laid`) ... the name". */
function readField(text: string, isParameter: boolean): Row | undefined {
  const match = /^`?([\w.$[\]%-]+)`?\s*(?::\s*(.*?))?\s*(?:\(([^)]*)\))?\s*(?:(?:-|\.\.\.)\s.*)?$/.exec(text);
  if (!match) return undefined;
  const [, name, value = '', inside = ''] = match;
  const parts = inside.split(',').map((part) => part.trim());
  const type = parts.find((part) => part && !/^(?:required|optional|fixed|fixed-type|nullable|sample|default)$/i.test(part) && !/^`|=/.test(part)) ?? (isParameter ? 'string' : UNKNOWN);
  const sample = value.replace(/^`|`$/g, '') || (parts.find((part) => /^`.*`$/.test(part))?.slice(1, -1) ?? '');
  const row: Row = { name: name!, type: type.replace(/^(array|enum)\s*\[(.*)\]$/i, (_, kind: string, item: string) => (/enum/i.test(kind) ? item : `array of ${item}`)), required: parts.includes('required') || (isParameter && !parts.includes('optional')) };
  if (parts.includes('nullable')) row.nullable = true;
  if (isParameter && sample) row.example = typed(sample).value;
  return row;
}

export function readBlueprint(text: string, location: string): ApiModel | undefined {
  if (!/^\s*FORMAT:\s*1A\b/m.test(text.slice(0, 2000)) && !(/^#{1,4} .*\[(?:\/|GET|POST|PUT|PATCH|DELETE)/m.test(text) && /^\s*\+ Response\b/m.test(text))) return undefined;
  const out = new Collector();
  const server = /^HOST:\s*(https?:\/\/\S+?)\/?\s*$/m.exec(text.slice(0, 2000))?.[1];
  if (server) out.servers.add(server);

  let title = '';
  let resource: { uri: string; rows: Row[] } | undefined;
  let endpoint: Endpoint | undefined;
  /** Fields of the types under "Data Structures", and who uses them. */
  const structures = new Map<string, Row[]>();
  const uses: { endpoint: Endpoint; type: string }[] = [];
  /** Attached at the end, because the allowed values of a field stand below it. */
  const pending: { endpoint: Endpoint; row: Row }[] = [];
  let structure: Row[] | undefined;
  let inStructures = false;
  let sections: Section[] = [];
  let content: string[] = [];

  const inside = (kind: string) => sections.some((section) => section.kind === kind);
  const attach = (target: Endpoint, rows: Row[]) => {
    if (!rows.length) return;
    out.select(target);
    out.table(rows);
  };
  const flush = () => {
    const lines = content.splice(0);
    const kind = sections.at(-1)?.kind;
    if (!endpoint || !inside('request')) return;
    if (kind === 'headers') {
      for (const line of lines) {
        const [name = '', value = ''] = line.trim().split(/:\s*/, 2);
        if (/^authorization$/i.test(name) && endpoint.auth === 'unknown') Object.assign(endpoint, { auth: 'required', security: [[{ type: /^basic\b/i.test(value) ? 'basic' : 'bearer' }]] });
      }
    } else if (kind === 'body' || kind === 'request') {
      const value = looseJson(lines.join('\n'));
      if (typeof value !== 'object' || value === null) return;
      out.select(endpoint);
      out.json(value, true);
    }
  };
  const start = (method: string, uri: string, name: string) => {
    const { path, query } = readTemplate(uri);
    endpoint = out.endpoint(method as Method, undefined, path || '/');
    if (name) endpoint.summary ??= name;
    attach(endpoint, query.map((field) => ({ name: field, in: 'query', type: 'string', required: false })));
    const known = endpoint.params;
    attach(endpoint, (resource?.rows ?? []).filter((row) => known.some((param) => param.name === row.name)));
  };

  for (const line of text.split(/\r?\n/)) {
    const isShort = line.length <= MAX_LINE;
    const heading = !isShort ? undefined : /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)?.[2];
    if (heading !== undefined) {
      flush();
      sections = [];
      endpoint = undefined;
      structure = undefined;
      const action = ACTION.exec(heading);
      const short = SHORT.exec(heading);
      const named = RESOURCE.exec(heading);
      if (/^data structures$/i.test(heading)) inStructures = true;
      else if (action) start(action[2]!, action[3] ?? resource?.uri ?? '/', action[1]!);
      else if (short) start(short[1]!, short[2]!, '');
      else if (named) resource = { uri: named[2]!, rows: [] };
      else if (/^\/\S*$/.test(heading)) resource = { uri: heading, rows: [] };
      else if (inStructures) structures.set(heading.replace(/\s*\(.*$/, ''), (structure = []));
      else if (!/^group\b/i.test(heading)) title ||= heading;
      if (action || short || named) inStructures = false;
      continue;
    }

    const item = !isShort ? null : /^(\s*)[+*-]\s+(.*?)\s*$/.exec(line.replace(/\t/g, '    '));
    const indent = item?.[1]!.length ?? 0;
    const isContent = ['body', 'schema', 'headers'].includes(sections.at(-1)?.kind ?? '') && item && indent > sections.at(-1)!.indent + 4;
    if (!item || isContent) {
      if (sections.length) content.push(line);
      continue;
    }
    flush();
    while (sections.length && sections.at(-1)!.indent >= indent) sections.pop();
    const parent = sections.at(-1);
    const words = item[2]!;
    const keyword = KEYWORD.exec(words);
    const isFields = parent?.kind === 'attributes' || parent?.kind === 'parameters' || parent?.kind === 'field';

    if (parent?.row && (parent.kind === 'members' || parent.kind === 'values')) {
      const value = /^`?([^`(]+?)`?\s*(?:\(.*|-\s.*)?$/.exec(words)?.[1];
      if (value) ((parent.row.rules ??= {}).enum = [...((parent.row.rules.enum as unknown[] | undefined) ?? []), value]);
      continue;
    }
    // The older form puts these below a parameter. They are not fields.
    if (parent?.kind === 'field' && inside('parameters') && /^(?:default|sample|type)\b/i.test(words)) continue;
    // "+ Body" is a part of a request, but a field may have the same name.
    if (keyword && (!isFields || /^(?:members|values|items)$/i.test(keyword[1]!))) {
      const kind = keyword[1]!.toLowerCase();
      sections.push({ indent, kind, ...(parent?.row ? { row: parent.row } : {}) });
      const type = /^\s*\(([\w -]+)\)/.exec(keyword[2]!)?.[1];
      if (kind === 'attributes' && endpoint && type && (inside('request') || !inside('response'))) uses.push({ endpoint, type });
      continue;
    }
    if (!isFields && !(structure && !parent)) continue;

    const isParameter = inside('parameters');
    const row = readField(words, isParameter);
    if (!row) continue;
    row.name = `${parent?.prefix ?? ''}${row.name}`;
    const isList = /^array/i.test(row.type);
    sections.push({ indent, kind: 'field', prefix: `${row.name}${isList ? '[]' : ''}.`, row });
    if (structure) structure.push(row);
    else if (isParameter) {
      row.in = 'query';
      if (endpoint) pending.push({ endpoint, row });
      else resource?.rows.push(row);
    } else if (endpoint && !inside('response')) pending.push({ endpoint, row });
  }
  flush();
  for (const { endpoint: target, row } of pending) attach(target, [row]);
  for (const { endpoint: target, type } of uses) attach(target, structures.get(type) ?? []);
  return toWrittenApi(out, title || 'Untitled API', location, 'reading an API Blueprint');
}
