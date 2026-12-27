import { METHODS } from '../types.ts';
import { brunoBody, schemeFor } from './collections.ts';
import { readCurl } from './examples.ts';
import { slotName, type ExampleRequest, type Examples, type Pair } from './requests.ts';

const METHOD = `(?:${METHODS.join('|')})`;
/** Text without spaces, except inside `{{ … }}`. */
const REST = String.raw`(?:\{\{[^{}]*\}\}|\{(?!\{)|[^\s{])*`;
const ADDRESS = String.raw`(?:(?:https?:\/\/|\/|(?=\{\{)|localhost\b|[\w-]+(?:\.[\w-]+)+)${REST})`;
/** "GET https://…", "POST {{host}}/users HTTP/1.1", or only an address. */
const REQUEST_LINE = new RegExp(`^(?:(${METHOD})\\s+(${ADDRESS})|((?:https?:\\/\\/|(?=\\{\\{))${REST}))(?:\\s+HTTP\\/[\\d.]+)?\\s*$`);
const HEADER = /^([\w-]+)\s*:\s*(.*)$/;

const toHeaders = (lines: string[]): Pair[] => lines.flatMap((line): Pair[] => { const match = HEADER.exec(line.trim()); return match ? [[match[1]!, match[2]!]] : []; });
const lines = (text: string): string[] => text.split(/\r?\n/);
/** The first line that is not blank, a comment, a separator or a variable. */
const firstLine = (text: string): string => lines(text).find((line) => line.trim() && !/^\s*(?:#|\/\/|@)/.test(line)) ?? '';

/** The `.http` and `.rest` files of VS Code, JetBrains and Visual Studio. */
export function readHttpFile(text: string): Examples | undefined {
  if (!REQUEST_LINE.test(firstLine(text)) && !(/^###/m.test(text) && /^\s*curl\s/.test(firstLine(text)))) return undefined;
  const variables: Record<string, string> = {};
  for (const [, name, value] of text.matchAll(/^@([\w.-]+)\s*=\s*(.*?)\s*$/gm)) variables[slotName(name)] = value!;
  const requests: ExampleRequest[] = [];

  // Scripts run before and after a request. Faultline does not run them.
  const blocks = text.replace(/^[<>]\s*\{%[\s\S]*?%\}[ \t]*$/gm, '').split(/^(?=###)/m);
  for (const block of blocks) {
    const all = lines(block);
    const named = all.map((line) => /^\s*(?:#|\/\/)\s*@name\s*=?\s*(.+?)\s*$/.exec(line)?.[1]).find(Boolean) ?? /^###\s*(.+?)[\s#]*$/.exec(all[0] ?? '')?.[1];
    const start = all.findIndex((line) => line.trim() && !/^\s*(?:#|\/\/|@)/.test(line));
    if (start < 0) continue;
    const name = named ? { name: named } : {};
    if (/^\s*curl\s/.test(all[start]!)) {
      requests.push(...curlRequests(all.slice(start).join('\n')).map((request) => ({ ...name, ...request })));
      continue;
    }
    const match = REQUEST_LINE.exec(all[start]!.trim());
    if (!match) continue;
    let at = start + 1;
    let url = match[2] ?? match[3]!;
    // A long query may go on over the next lines.
    for (; /^\s+[?&/]/.test(all[at] ?? ''); at++) url += all[at]!.trim();
    const blank = all.findIndex((line, i) => i >= at && !line.trim());
    const headers = toHeaders(all.slice(at, blank < 0 ? undefined : blank).filter((line) => !/^\s*(?:#|\/\/)/.test(line)));
    const body = blank < 0 ? '' : all.slice(blank + 1).filter((line) => !/^(?:<>|>>)/.test(line)).join('\n').trim();
    const isFile = /^<\s*\S/.test(body) && !/^<[\w?!]/.test(body);
    requests.push({ ...name, method: match[1] ?? 'GET', url, headers, ...(body ? { body: isFile ? {} : { text: body } } : {}) });
  }
  return { title: '', foundBy: 'reading a request file (.http)', requests, variables };
}

const HURL_SECTION = /^\[(QueryStringParams|Query|FormParams|Form|MultipartFormData|Multipart|Cookies|Options|BasicAuth|Captures|Asserts)\]\s*$/;

export function readHurl(text: string): Examples | undefined {
  if (!/^HTTP(?:\/[\d.]+)?\s+(?:\d{3}|\*)\s*$/m.test(text) || !REQUEST_LINE.test(firstLine(text))) return undefined;
  const requests: ExampleRequest[] = [];
  let request: ExampleRequest | undefined;
  let mode: 'headers' | 'body' | 'response' = 'response';
  let section = '';
  const body: string[] = [];
  const finish = () => {
    const content = body.splice(0).join('\n').trim();
    if (!request || !content) return;
    const fence = /^```(\w*)[^\n]*\n([\s\S]*?)\n?```$/.exec(content);
    request.body = /^(?:file|hex|base64),/.test(content) ? { type: 'application/octet-stream', fields: [] } : { text: fence?.[2] ?? content, ...(fence?.[1] === 'graphql' ? { type: 'application/graphql' } : {}) };
  };
  for (const line of lines(text)) {
    const start = REQUEST_LINE.exec(line);
    if (start?.[1] && mode !== 'body') {
      request = { method: start[1], url: start[2]!, headers: [], query: [] };
      requests.push(request);
      [mode, section] = ['headers', ''];
      continue;
    }
    if (/^HTTP(?:\/[\d.]+)?\s+(?:\d{3}|\*)\s*$/.test(line)) {
      finish();
      mode = 'response';
      continue;
    }
    if (mode === 'response' || !request) continue;
    if (mode === 'body') {
      // Without an expected answer, the next request ends the body.
      if (start?.[1]) {
        finish();
        request = { method: start[1], url: start[2]!, headers: [], query: [] };
        requests.push(request);
        [mode, section] = ['headers', ''];
      } else body.push(line);
      continue;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const name = HURL_SECTION.exec(line.trim())?.[1];
    if (name) {
      section = name;
      if (/^Multipart/.test(name)) request.body = { type: 'multipart/form-data', fields: [] };
      if (/^Form/.test(name)) request.body = { type: 'application/x-www-form-urlencoded', fields: [] };
      if (name === 'BasicAuth') request.auth = { type: 'basic' };
      continue;
    }
    const pair = /^([^:{["]+?)\s*:\s*(.*)$/.exec(line.trim());
    if (!pair) {
      mode = 'body';
      body.push(line);
    } else if (!section) request.headers!.push([pair[1]!, pair[2]!]);
    else if (/^Query/.test(section)) request.query!.push([pair[1]!, pair[2]!]);
    else if (/^Form/.test(section)) request.body!.fields!.push([pair[1]!, pair[2]!]);
    else if (section === 'Cookies') request.headers!.push(['Cookie', `${pair[1]}=${pair[2]}`]);
  }
  finish();
  return { title: '', foundBy: 'reading a Hurl file', requests };
}

/** The blocks of a `.bru` file, such as `headers { … }`. Each ends with a brace at the start of a line. */
function bruBlocks(text: string): Map<string, string> {
  return new Map([...text.matchAll(/^([a-z][\w:-]*)\s*\{[ \t]*\r?\n([\s\S]*?)^\}/gm)].map(([, name, inside]) => [name!, inside!]));
}

function bruPairs(block = ''): Pair[] {
  return lines(block).flatMap((line): Pair[] => {
    const match = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^\s~:"][^:]*?))\s*:\s*(.*)$/.exec(line);
    return match ? [[(match[1] ?? match[2]!).replace(/\\"/g, '"'), match[3]!.trim()]] : [];
  });
}

/** One Bruno file: a request, an environment, or the settings of a folder. */
export function readBru(text: string): Examples | undefined {
  const blocks = bruBlocks(text);
  const variables = Object.fromEntries(['vars', 'vars:pre-request'].flatMap((name) => bruPairs(blocks.get(name))).map(([name, value]) => [slotName(name), value]));
  const found = [...blocks].find(([name]) => (METHODS as readonly string[]).includes(name.toUpperCase()) || name === 'http');
  if (!found) return blocks.has('vars') || (blocks.has('meta') && blocks.size > 1) ? { title: '', foundBy: 'reading a Bruno collection', requests: [], variables } : undefined;
  const settings = Object.fromEntries(bruPairs(found[1]));
  if (!settings.url) return undefined;
  const key = Object.fromEntries(bruPairs(blocks.get('auth:apikey')));
  const auth = settings.auth && settings.auth !== 'inherit' ? schemeFor(settings.auth, { in: key.placement ?? '', name: key.key ?? '' }) : undefined;
  const name = Object.fromEntries(bruPairs(blocks.get('meta'))).name;
  const query = blocks.get('params:query') ?? blocks.get('query');
  const request: ExampleRequest = {
    ...(name ? { name } : {}),
    method: found[0] === 'http' ? (settings.method ?? 'GET') : found[0],
    url: query === undefined ? settings.url : settings.url.replace(/\?(?![^{]*\}\})[\s\S]*$/, ''),
    query: bruPairs(query),
    pathValues: Object.fromEntries(bruPairs(blocks.get('params:path'))),
    headers: bruPairs(blocks.get('headers')),
    ...brunoBody(settings.body ?? '', (mode) => blocks.get(`body:${mode}`) ?? blocks.get('body') ?? '', bruPairs(blocks.get('body:form-urlencoded'))),
    ...(auth ? { auth } : {}),
  };
  return { title: name ?? '', foundBy: 'reading a Bruno collection', requests: [request], variables };
}

export function curlRequests(text: string): ExampleRequest[] {
  return text.split(/^(?=[ \t]*\$?[ \t]*curl\s)/m).flatMap((command): ExampleRequest[] => {
    const curl = /^\s*\$?\s*curl\s/.test(command) ? readCurl(command) : undefined;
    if (!curl) return [];
    // $BASE and ${BASE} are what {{BASE}} is in other files.
    const slots = (value: string) => value.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a?: string, b?: string) => `{{${a ?? b}}}`);
    return [{
      method: curl.method,
      url: slots(curl.url),
      headers: curl.headers.map(([name, value]) => [name, slots(value)]),
      ...(curl.isUpload ? { body: { type: 'multipart/form-data', fields: [] } } : curl.body === undefined ? {} : { body: { text: slots(curl.body), ...(curl.headers.some(([name]) => /^content-type$/i.test(name)) || /^\s*[{[]/.test(curl.body) ? {} : { type: 'application/x-www-form-urlencoded' }) } }),
      ...(curl.hasUser ? { auth: { type: 'basic' as const } } : {}),
    }];
  });
}

export function readCurlFile(text: string): Examples | undefined {
  // In a document, commands stand between sentences. Those are read as Markdown.
  if (/^(?:```|~~~|#{2,6}\s|\s*<)/m.test(text)) return undefined;
  const requests = curlRequests(text);
  if (!requests.length) return undefined;
  const variables = Object.fromEntries([...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)=["']?([^"'\s]*)["']?\s*$/gm)].map(([, name, value]) => [name!, value!]));
  return { title: '', foundBy: 'reading curl commands', requests, variables };
}
