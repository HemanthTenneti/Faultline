import type { SecurityScheme } from '../types.ts';
import { slotName } from './examples.ts';
import type { ExampleRequest, Examples, Pair } from './requests.ts';

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
const isOn = (row: Json): boolean => row.disabled !== true && row.enabled !== false;
const pairs = (value: unknown, name = 'name'): Pair[] => list(value).filter((row) => isOn(row) && row[name]).map((row) => [text(row[name]), text(row.value)]);

/** The kind of login, never its secret. */
export function schemeFor(type: string, key: { in?: string; name?: string } = {}): SecurityScheme | 'none' {
  if (/^(?:no-?auth|none)$/i.test(type)) return 'none';
  if (/^(?:bearer|oauth2|jwt|singleToken)$/i.test(type)) return { type: 'bearer' };
  if (/^basic$/i.test(type)) return { type: 'basic' };
  if (/^api-?key$/i.test(type) && key.name) return { type: 'apiKey', in: /query/i.test(key.in ?? '') ? 'query' : /cookie/i.test(key.in ?? '') ? 'cookie' : 'header', name: key.name };
  return { type: 'other', name: type };
}

const withAuth = (auth: ExampleRequest['auth']): Pick<ExampleRequest, 'auth'> => (auth ? { auth } : {});

export function readPostman(file: Json): Examples | undefined {
  const root = isObject(file.collection) ? file.collection : file;
  if (!isObject(root.info) || !Array.isArray(root.item)) return undefined;
  const requests: ExampleRequest[] = [];
  const variables: Record<string, string> = {};

  const authOf = (auth: unknown): ExampleRequest['auth'] => {
    if (!isObject(auth) || !auth.type) return undefined;
    // Version 2.1 keeps a list of rows here, 2.0 an object.
    const settings = auth[auth.type];
    const setting = (name: string) => text(Array.isArray(settings) ? list(settings).find((row) => row.key === name)?.value : settings?.[name]);
    return schemeFor(text(auth.type), { in: setting('in'), name: setting('key') });
  };
  const visit = (items: unknown, inherited: ExampleRequest['auth']) => {
    for (const item of list(items)) {
      for (const row of list(item.variable)) if (row.key) variables[slotName(text(row.key))] ??= text(row.value);
      if (Array.isArray(item.item)) {
        visit(item.item, authOf(item.auth) ?? inherited);
        continue;
      }
      const request: Json = typeof item.request === 'string' ? { url: item.request } : item.request;
      if (!isObject(request)) continue;
      const address: Json = isObject(request.url) ? request.url : { raw: text(request.url) };
      const raw = text(address.raw) || `${address.protocol ? `${address.protocol}://` : ''}${[address.host].flat().join('.')}${address.port ? `:${address.port}` : ''}/${[address.path].flat().map((part) => text(isObject(part) ? part.value : part)).join('/')}`;
      const headers: Pair[] = typeof request.header === 'string' ? request.header.split('\n').filter((line) => line.includes(':')).map((line) => [line.split(':')[0]!.trim(), line.split(':').slice(1).join(':').trim()]) : pairs(request.header, 'key');
      const { mode, ...body } = isObject(request.body) && request.body.disabled !== true ? request.body : ({} as Json);
      requests.push({
        ...(item.name ? { name: text(item.name) } : {}),
        method: text(request.method) || 'GET',
        // The list of query parameters says which are switched off. The address does not.
        url: Array.isArray(address.query) ? raw.replace(/\?(?![^{]*\}\})[\s\S]*$/, '') : raw,
        query: pairs(address.query, 'key'),
        headers,
        pathValues: Object.fromEntries(pairs(address.variable, 'key')),
        ...(mode === 'raw' ? { body: { text: text(body.raw), ...(body.options?.raw?.language === 'json' ? { type: 'application/json' } : {}) } } : {}),
        ...(mode === 'urlencoded' ? { body: { type: 'application/x-www-form-urlencoded', fields: pairs(body.urlencoded, 'key') } } : {}),
        ...(mode === 'formdata' ? { body: { type: 'multipart/form-data', fields: [] } } : {}),
        ...(mode === 'file' ? { body: { type: 'application/octet-stream', fields: [] } } : {}),
        ...(mode === 'graphql' ? { body: { type: 'application/graphql', fields: [] } } : {}),
        ...withAuth(authOf(request.auth) ?? inherited),
      });
    }
  };
  for (const row of list(root.variable)) if (row.key) variables[slotName(text(row.key))] = text(row.value);
  visit(root.item, authOf(root.auth));
  return { title: text(root.info.name) || 'Postman collection', foundBy: 'reading a Postman collection', requests, variables };
}

/** Nested settings such as `{ ids: { paper: 42 } }` are written `_.ids.paper`. */
function flatten(data: unknown, into: Record<string, string>, prefix = ''): void {
  if (!isObject(data)) return;
  for (const [key, value] of Object.entries(data)) {
    if (isObject(value)) flatten(value, into, `${prefix}${key}.`);
    else into[slotName(`${prefix}${key}`)] ??= text(value);
  }
}

function insomniaRequest(request: Json, inherited: ExampleRequest['auth']): ExampleRequest {
  const body: Json = isObject(request.body) ? request.body : {};
  return {
    ...(request.name ? { name: text(request.name) } : {}),
    method: text(request.method) || 'GET',
    url: text(request.url),
    query: pairs(request.parameters),
    headers: pairs(request.headers),
    pathValues: Object.fromEntries(pairs(request.pathParameters)),
    ...(body.mimeType || body.text ? { body: { ...(body.mimeType ? { type: text(body.mimeType) } : {}), ...(Array.isArray(body.params) ? { fields: pairs(body.params) } : { text: text(body.text) }) } } : {}),
    ...withAuth(insomniaAuth(request.authentication) ?? inherited),
  };
}

const insomniaAuth = (auth: unknown): ExampleRequest['auth'] => (isObject(auth) && auth.type && auth.disabled !== true ? schemeFor(text(auth.type), { in: text(auth.addTo), name: text(auth.key) }) : undefined);

export function readInsomnia(file: Json): Examples | { spec: string } | undefined {
  const variables: Record<string, string> = {};
  const requests: ExampleRequest[] = [];
  const foundBy = 'reading an Insomnia export';
  const isRequest = (item: Json) => typeof item.url === 'string' && !/^(?:wss?|grpcs?):/i.test(item.url) && !item.protoFileId;

  if (/^(?:collection|spec)\.insomnia\.rest\/5/.test(text(file.type))) {
    if (text(file.spec?.contents).trim()) return { spec: text(file.spec.contents) };
    for (const environment of [file.environments, ...list(file.environments?.subEnvironments)]) flatten(environment?.data, variables);
    const visit = (items: unknown, inherited: ExampleRequest['auth']) => {
      for (const item of list(items)) {
        flatten(item.environment, variables);
        if (Array.isArray(item.children)) visit(item.children, insomniaAuth(item.authentication) ?? inherited);
        else if (isRequest(item)) requests.push(insomniaRequest(item, inherited));
      }
    };
    visit(file.collection, insomniaAuth(file.authentication));
    return { title: text(file.name) || 'Insomnia collection', foundBy, requests, variables };
  }

  if (file._type !== 'export' || !Array.isArray(file.resources)) return undefined;
  const resources = list(file.resources);
  const spec = resources.find((r) => r._type === 'api_spec' && text(r.contents).trim());
  const wanted = resources.filter((r) => r._type === 'request' && isRequest(r));
  if (spec && !wanted.length) return { spec: text(spec.contents) };
  const byId = new Map(resources.map((r) => [r._id, r]));
  for (const resource of resources) flatten(resource._type === 'environment' ? resource.data : resource._type === 'request_group' ? resource.environment : undefined, variables);
  for (const request of wanted) {
    let inherited: ExampleRequest['auth'];
    for (let parent = byId.get(request.parentId), depth = 0; parent && !inherited && depth < 50; parent = byId.get(parent.parentId), depth++) inherited = insomniaAuth(parent.authentication);
    requests.push(insomniaRequest(request, inherited));
  }
  return { title: text(resources.find((r) => r._type === 'workspace')?.name) || 'Insomnia collection', foundBy, requests, variables };
}

/** The JSON that Bruno exports. Its own files are read in text-requests.ts. */
export function readBrunoJson(file: Json): Examples | undefined {
  if (!Array.isArray(file.items) || !list(file.items).some((item) => isObject(item.request) || Array.isArray(item.items))) return undefined;
  const variables: Record<string, string> = {};
  for (const environment of list(file.environments)) for (const [name, value] of pairs(environment.variables)) variables[slotName(name)] ??= value;
  const requests: ExampleRequest[] = [];
  const authOf = (auth: unknown): ExampleRequest['auth'] => (isObject(auth) && auth.mode && auth.mode !== 'inherit' ? schemeFor(text(auth.mode), { in: text(auth.apikey?.placement), name: text(auth.apikey?.key) }) : undefined);
  const visit = (items: unknown, inherited: ExampleRequest['auth']) => {
    for (const item of list(items)) {
      if (Array.isArray(item.items)) visit(item.items, authOf(item.root?.request?.auth) ?? inherited);
      const request = item.request;
      if (!isObject(request) || !request.url) continue;
      const body: Json = isObject(request.body) ? request.body : {};
      const params = list(request.params);
      requests.push({
        ...(item.name ? { name: text(item.name) } : {}),
        method: text(request.method) || 'GET',
        url: params.length ? text(request.url).replace(/\?(?![^{]*\}\})[\s\S]*$/, '') : text(request.url),
        query: pairs(params.filter((row) => row.type !== 'path')),
        pathValues: Object.fromEntries(pairs(params.filter((row) => row.type === 'path'))),
        headers: pairs(request.headers),
        ...brunoBody(text(body.mode), (mode) => text(body[mode]), pairs(body.formUrlEncoded)),
        ...withAuth(authOf(request.auth) ?? inherited),
      });
    }
  };
  visit(file.items, authOf(file.root?.request?.auth));
  return { title: text(file.name) || 'Bruno collection', foundBy: 'reading a Bruno collection', requests, variables };
}

export function brunoBody(mode: string, textOf: (mode: string) => string, fields: Pair[]): Pick<ExampleRequest, 'body'> {
  if (!mode || mode === 'none') return {};
  if (mode === 'json') return { body: { type: 'application/json', text: textOf('json') } };
  if (/^form-?url-?encoded$/i.test(mode)) return { body: { type: 'application/x-www-form-urlencoded', fields } };
  const type = { graphql: 'application/graphql', xml: 'application/xml', text: 'text/plain', sparql: 'application/sparql-query', file: 'application/octet-stream' }[mode] ?? 'multipart/form-data';
  return { body: { type, fields: [] } };
}

/** A recording from the network panel of a browser, or from a proxy. */
export function readHar(file: Json): Examples | undefined {
  if (!isObject(file.log) || !Array.isArray(file.log.entries)) return undefined;
  const isCall = ({ request, response, _resourceType: kind }: Json): boolean => {
    if (!isObject(request) || !request.url || !/^https?:/i.test(text(request.url)) || /^(?:OPTIONS|CONNECT)$/i.test(text(request.method))) return false;
    if (kind !== undefined) return kind === 'xhr' || kind === 'fetch';
    return /json/i.test(text(response?.content?.mimeType)) || /json|x-www-form-urlencoded/i.test(text(request.postData?.mimeType)) || !/^GET$/i.test(text(request.method));
  };
  const entries = list(file.log.entries);
  const requests = entries.filter(isCall).map(({ request }): ExampleRequest => {
    const data = request.postData;
    const params = pairs(data?.params);
    return {
      method: text(request.method),
      url: text(request.url),
      headers: pairs(request.headers),
      ...(isObject(data) && (data.text || params.length) ? { body: { type: text(data.mimeType), ...(params.length ? { fields: params } : { text: text(data.text) }) } } : {}),
    };
  });
  return { title: '', foundBy: 'reading a browser recording (HAR)', requests, warnings: entries.length > requests.length ? [`${entries.length - requests.length} recorded pages, images, scripts and similar were left out.`] : [] };
}
