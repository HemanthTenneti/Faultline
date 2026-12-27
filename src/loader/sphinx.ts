import type { ApiModel, Endpoint, Method } from '../types.ts';
import { looseJson, MAX_LINE } from './examples.ts';
import { Collector, toWrittenApi, type Row } from './html.ts';

const DIRECTIVE = /^([ \t]*)\.\. http:(get|post|put|patch|delete|head|options)::[ \t]*(?:https?:\/\/[^/\s]+)?(\/\S*)/i;
const FIELD = /^\s*:(query|queryparam|qparam|param|parameter|arg|argument|<json|<jsonarr|jsonparam|reqjson|reqjsonobj|reqjsonarr|json|form|formparam|fparam|reqheader|<header|requestheader)\s+(?:([^:]*?)\s+)?([\w.$[\]-]+)\s*:\s*(.*)$/;

/** Documentation written with Sphinx and its HTTP domain, as many Python projects do. */
export function readSphinx(text: string, location: string): ApiModel | undefined {
  if (!/^[ \t]*\.\. http:\w+::/m.test(text)) return undefined;
  const out = new Collector();
  const lines = text.split(/\r?\n/);
  let endpoint: Endpoint | undefined;
  let indent = 0;
  /** The request in a code block, which stands before the fields that explain it. */
  let example: string[] | undefined;
  let exampleIndent = 0;

  const finishExample = () => {
    const block = example;
    example = undefined;
    const at = block?.findIndex((line) => line.trim()) ?? -1;
    if (!endpoint || !block || !new RegExp(`^\\s*${endpoint.method}\\s+\\S+`).test(block[at] ?? '')) return;
    const blank = block.findIndex((line, i) => i > at && !line.trim());
    const login = block.slice(at, blank < 0 ? undefined : blank).map((line) => /^\s*authorization:\s*(\w*)/i.exec(line)).find(Boolean);
    if (login) requireLogin(endpoint, /^basic$/i.test(login[1]!));
    const value = blank < 0 ? undefined : looseJson(block.slice(blank).join('\n'));
    if (typeof value === 'object' && value !== null) out.json(value, true);
  };

  for (const [i, line] of lines.entries()) {
    const directive = line.length > MAX_LINE ? null : DIRECTIVE.exec(line);
    if (directive) {
      finishExample();
      indent = directive[1]!.length;
      const types: Row[] = [];
      const path = directive[3]!.replace(/\((?:(\w+):)?([\w-]+)\)/g, (_, type: string | undefined, name: string) => {
        types.push({ name, in: 'path', type: type ?? 'string', required: true });
        return `{${name}}`;
      });
      const [plain = '/', query = ''] = path.split('?');
      endpoint = out.endpoint(directive[2]!.toUpperCase() as Method, undefined, plain, query);
      if (types.length) out.table(types);
      continue;
    }
    if (!endpoint || !line.trim()) {
      example?.push(line);
      continue;
    }
    if (line.search(/\S/) <= indent) {
      // The text of the directive is over.
      finishExample();
      endpoint = undefined;
      continue;
    }
    if (example && line.search(/\S/) <= exampleIndent) finishExample();
    if (/^\s*\.\. (?:sourcecode|code-block|code)::/.test(line)) {
      finishExample();
      example = [];
      exampleIndent = line.search(/\S/);
      continue;
    }
    const field = line.length > MAX_LINE ? null : FIELD.exec(line);
    if (!field) {
      if (example) example.push(line);
      else if (!/^\s*(?::|\.\.|\*\*)/.test(line)) endpoint.summary ??= line.trim();
      continue;
    }
    finishExample();
    const [, kind = '', type = '', name = '', about = ''] = field;
    if (/header/i.test(kind) && /^authorization$/i.test(name)) {
      requireLogin(endpoint, /\bbasic\b/i.test(about));
      continue;
    }
    const start = `${about} ${/^\s{2,}\S/.test(lines[i + 1] ?? '') && !FIELD.test(lines[i + 1]!) ? lines[i + 1]!.trim() : ''}`.slice(0, 80);
    const place = /header/i.test(kind) ? 'header' : /json/i.test(kind) ? 'body' : /^f/i.test(kind) ? 'form' : /^q/i.test(kind) ? 'query' : undefined;
    // A plain ":param" is a part of the path. Anything else it names is in the query.
    out.table([{ name, in: place ?? 'query', type: type || 'string', required: /\brequired\b/i.test(start) && !/\bnot required\b/i.test(start) }]);
  }
  finishExample();
  const title = lines.find((line, i) => line.trim() && /^([=\-~^"*#])\1{2,}\s*$/.test(lines[i + 1] ?? ''))?.trim();
  return toWrittenApi(out, title ?? 'Untitled API', location, 'reading Sphinx HTTP docs');
}

function requireLogin(endpoint: Endpoint, isBasic: boolean): void {
  if (endpoint.auth === 'unknown') Object.assign(endpoint, { auth: 'required', security: [[{ type: isBasic ? 'basic' : 'bearer' }]] });
}
