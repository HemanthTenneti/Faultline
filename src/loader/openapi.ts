import { bundle, type LoaderPlugin } from '@scalar/json-magic/bundle';
import { upgrade, validate } from '@scalar/openapi-parser';
import { parse as parseYaml } from 'yaml';
import { METHODS, type ApiModel, type Endpoint, type Method, type Param, type RequestBody, type Schema, type SecurityScheme } from '../types.ts';
import { isUrl, LoaderError, readLocalFile, type DocsFetcher, type SourceText } from './source.ts';

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export const DOC_PREFIX = 'faultline:doc#/';

export function parseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return parseYaml(text, { logLevel: 'silent' });
    } catch {
      return undefined;
    }
  }
}

/** Returns the document if the text is an OpenAPI or Swagger spec. */
export function parseSpec(text: string): Json | undefined {
  if (!/(openapi|swagger)["']?\s*:/.test(text)) return undefined;
  const value = parseText(text);
  if (!isObject(value) || !isObject(value.paths) || !(value.openapi || value.swagger)) return undefined;
  // YAML reads an unquoted 2.0 as the number 2, which the converter would not recognise.
  for (const key of ['openapi', 'swagger']) {
    if (typeof value[key] === 'number') value[key] = Number.isInteger(value[key]) ? `${value[key]}.0` : String(value[key]);
  }
  return value;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part; // A literal "%" in a name.
  }
}

function resolvePointer(document: Json, ref: string): unknown {
  const path = ref.slice(ref.indexOf('#/') + 2).split('/');
  return path.reduce<any>((node, part) => node?.[decoded(part).replaceAll('~1', '/').replaceAll('~0', '~')], document);
}

/** Follows local references until it reaches a value that is not one. */
function deref(document: Json, value: unknown): any {
  for (let i = 0; i < 20 && isObject(value) && typeof value.$ref === 'string'; i++) value = resolvePointer(document, value.$ref);
  return value;
}

function walk(node: unknown, visit: (object: Json) => void, seen = new Set<unknown>()): void {
  if (typeof node !== 'object' || node === null || seen.has(node)) return;
  seen.add(node);
  if (!Array.isArray(node)) visit(node as Json);
  for (const child of Object.values(node)) walk(child, visit, seen);
}

const operationsOf = (pathItem: unknown): [string, Json][] =>
  isObject(pathItem) ? Object.entries(pathItem).filter((entry): entry is [string, Json] => /^(get|head|post|put|patch|delete|options|trace|query)$/.test(entry[0]) && isObject(entry[1])) : [];

async function bundleReferences(document: Json, source: SourceText, fetcher: DocsFetcher, warnings: string[]): Promise<Json> {
  const load = (read: (value: string) => Promise<SourceText>): LoaderPlugin['exec'] => async (value) => {
    try {
      const { text } = await read(value);
      return { ok: true, data: parseText(text), raw: text };
    } catch (error) {
      warnings.push(`Could not follow the reference to ${value}: ${(error as Error).message}`);
      return { ok: false };
    }
  };
  const plugins: LoaderPlugin[] = [{ type: 'loader', validate: isUrl, exec: load((value) => fetcher.fetch(value)) }];
  // A document from the web never gets a plugin that can open files.
  if (!source.isRemote) plugins.push({ type: 'loader', validate: (value) => !isUrl(value) && !value.startsWith('#'), exec: load(readLocalFile) });
  return (await bundle(document, { origin: source.location, treeShake: false, plugins })) as Json;
}

function dropBrokenParts(document: Json, warnings: string[]): void {
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [name, holder] of [['', item], ...operationsOf(item)] as [string, unknown][]) {
      if (!isObject(holder)) continue;
      const where = `${name.toUpperCase()} ${path}`.trim();
      if (holder.parameters !== undefined && !Array.isArray(holder.parameters)) {
        warnings.push(`${where}: ignored the parameters, because they are not a list.`);
        delete holder.parameters;
      }
      if (name && holder.responses !== undefined && !isObject(holder.responses)) {
        warnings.push(`${where}: ignored the responses, because they are not described by status.`);
        delete holder.responses;
      }
    }
  }
  walk(document.paths, (node) => {
    if (!Array.isArray(node.parameters)) return;
    node.parameters = node.parameters.filter((param: unknown) => {
      if (isObject(param) && (typeof param.$ref === 'string' || (param.name && param.in))) return true;
      warnings.push(`Ignored a parameter without a name or location: ${JSON.stringify(param)}`);
      return false;
    });
  });
}

/** The Swagger 2.0 converter does not look inside content bundled from other files, so put it where it does. */
function prepareSwagger2(document: Json): void {
  const external = (value: unknown): boolean => isObject(value) && typeof value.$ref === 'string' && value.$ref.startsWith('#/x-ext/');
  const inline = (value: unknown): any => (external(value) ? structuredClone(deref(document, value)) : value);

  for (const [path, item] of Object.entries<any>(document.paths)) {
    const pathItem = (document.paths[path] = inline(item));
    if (!isObject(pathItem)) continue;
    if (Array.isArray(pathItem.parameters)) pathItem.parameters = pathItem.parameters.map(inline);
    for (const [, operation] of operationsOf(pathItem)) {
      if (Array.isArray(operation.parameters)) operation.parameters = operation.parameters.map(inline);
      for (const status of Object.keys(operation.responses ?? {})) operation.responses[status] = inline(operation.responses[status]);

      // Without this, plain forms would be converted to multipart uploads.
      const form = [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])].map((p) => deref(document, p)).filter((p) => p?.in === 'formData');
      const consumes: string[] = operation.consumes ?? document.consumes ?? [];
      if (form.length && !form.some((p) => p.type === 'file') && !consumes.some((type) => type.startsWith('multipart/'))) operation.consumes = ['application/x-www-form-urlencoded'];
    }
  }

  document.definitions ??= {};
  for (let found = true; found; ) {
    found = false;
    walk({ paths: document.paths, definitions: document.definitions, parameters: document.parameters, responses: document.responses }, (node) => {
      if (!external(node)) return;
      const name = node.$ref.slice('#/x-ext/'.length).replaceAll(/[^A-Za-z0-9]+/g, '_');
      if (!(name in document.definitions)) {
        document.definitions[name] = structuredClone(resolvePointer(document, node.$ref));
        found = true;
      }
      node.$ref = `#/definitions/${name}`;
    });
  }
}

function toScheme(name: string, scheme: any): SecurityScheme {
  if (scheme?.type === 'apiKey') return { type: 'apiKey', in: scheme.in, name: scheme.name };
  if (scheme?.type === 'http' && /^basic$/i.test(scheme.scheme)) return { type: 'basic' };
  if ((scheme?.type === 'http' && /^bearer$/i.test(scheme.scheme)) || scheme?.type === 'oauth2' || scheme?.type === 'openIdConnect') return { type: 'bearer' };
  return { type: 'other', name };
}

const firstExample = (holder: Json): { example?: unknown } => {
  if (holder.example !== undefined) return { example: holder.example };
  const first = Object.values<any>(isObject(holder.examples) ? holder.examples : {})[0];
  return first?.value === undefined ? {} : { example: first.value };
};

const IGNORED_HEADERS = new Set(['accept', 'content-type', 'authorization']);

function toEndpoint(document: Json, path: string, method: Method, pathItem: Json, operation: Json, warnings: string[]): Endpoint {
  const id = `${method} ${path}`;
  const endpoint: Endpoint = { id, method, path, params: [], auth: 'none', security: [], responses: {}, certainty: 'spec' };
  if (operation.summary) endpoint.summary = String(operation.summary);

  const merged = new Map<string, Json>();
  for (const raw of [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]) {
    const param = deref(document, raw);
    if (isObject(param)) merged.set(`${param.in}:${param.name}`, param);
  }
  for (const param of merged.values()) {
    if (param.in === 'header' && IGNORED_HEADERS.has(String(param.name).toLowerCase())) continue;
    const style = param.style ?? (param.in === 'query' ? 'form' : 'simple');
    if (!['path', 'query', 'header'].includes(param.in) || !param.schema || ['matrix', 'label'].includes(style)) {
      const what = `the ${param.in} parameter "${param.name}"${param.content ? ' (defined with content)' : ''}`;
      if (param.required) endpoint.unsupported ??= `It requires ${what}, which Faultline cannot build.`;
      else warnings.push(`${id}: left out ${what}.`);
      continue;
    }
    const known: Param = { name: param.name, in: param.in, required: param.in === 'path' || param.required === true, schema: param.schema, style, explode: param.explode ?? style === 'form', ...firstExample(param) };
    endpoint.params.push(known);
  }
  for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
    if (endpoint.params.some((p) => p.in === 'path' && p.name === name)) continue;
    warnings.push(`${id}: the path parameter "${name}" is not described; treated as text.`);
    endpoint.params.push({ name: name!, in: 'path', required: true, schema: { type: 'string' }, style: 'simple', explode: false });
  }

  const body = deref(document, operation.requestBody);
  if (isObject(body?.content)) {
    const types = Object.keys(body.content);
    const json = types.find((type) => /^application\/json\b|\+json\b/i.test(type)) ?? types.find((type) => type === '*/*');
    const chosen = json ?? types.find((type) => type.startsWith('application/x-www-form-urlencoded'));
    if (chosen) {
      const media = deref(document, body.content[chosen]) ?? {};
      const known: RequestBody = { required: body.required === true, mediaType: chosen === '*/*' ? 'application/json' : chosen, schema: (media.schema ?? {}) as Schema, ...firstExample(media) };
      endpoint.body = known;
    } else if (types.length) endpoint.unsupported ??= `It takes a ${types[0]} body, which Faultline cannot build.`;
  }

  const requirements: unknown[] = operation.security ?? document.security ?? [];
  const schemes = document.components?.securitySchemes ?? {};
  for (const requirement of requirements) {
    if (!isObject(requirement)) continue;
    const names = Object.keys(requirement);
    if (names.length) endpoint.security.push(names.map((name) => toScheme(name, deref(document, schemes[name]))));
    else endpoint.auth = 'optional';
  }
  if (endpoint.security.length && endpoint.auth !== 'optional') endpoint.auth = 'required';

  for (const [status, raw] of Object.entries(operation.responses ?? {})) {
    const response = deref(document, raw);
    const mediaTypes: Record<string, Schema | undefined> = {};
    for (const [type, media] of Object.entries<any>(response?.content ?? {})) mediaTypes[type.toLowerCase()] = deref(document, media)?.schema;
    endpoint.responses[/^[1-5]xx$/i.test(status) ? status.toUpperCase() : status] = { mediaTypes };
  }
  return endpoint;
}

function serverUrls(document: Json, source: SourceText): string[] {
  const urls: string[] = [];
  for (const server of Array.isArray(document.servers) ? document.servers : []) {
    if (typeof server?.url !== 'string') continue;
    const filled = server.url.replace(/\{([^}]+)\}/g, (_: string, name: string) => server.variables?.[name]?.default ?? name);
    try {
      urls.push(new URL(filled, isUrl(source.location) ? source.location : undefined).href.replace(/\/$/, ''));
    } catch {
      // A relative server in a local file has no host to suggest.
    }
  }
  return urls;
}

/** `from` is given for a document that was converted from another format. */
export async function toModel(original: Json, source: SourceText, foundBy: string, fetcher: DocsFetcher, from?: { version: string; warnings?: string[] }): Promise<ApiModel> {
  const warnings: string[] = [...(from?.warnings ?? [])];
  const specVersion = from?.version ?? String(original.openapi ?? original.swagger);
  let document = structuredClone(original);
  dropBrokenParts(document, warnings);
  document = await bundleReferences(document, source, fetcher, warnings);
  if (document.swagger) prepareSwagger2(document);

  try {
    const { errors } = await validate(structuredClone(document));
    for (const error of (errors ?? []).slice(0, 10)) warnings.push(`The spec has a mistake${error.path?.length ? ` at ${error.path}` : ''}: ${error.message}.`);
    if ((errors?.length ?? 0) > 10) warnings.push(`The spec has ${errors!.length - 10} more mistakes.`);
  } catch (error) {
    warnings.push(`The spec could not be checked for mistakes: ${(error as Error).message}`);
  }

  try {
    document = (upgrade(document) as { specification: Json }).specification;
  } catch (error) {
    throw new LoaderError(`This spec says it is version ${specVersion}, but it could not be converted: ${(error as Error).message}`, 'Check it with an OpenAPI validator and fix the errors it lists.');
  }
  walk(document, (node) => {
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) node.$ref = DOC_PREFIX + node.$ref.slice(2);
  });

  const endpoints: Endpoint[] = [];
  for (const [path, raw] of Object.entries(document.paths ?? {})) {
    const pathItem = deref(document, raw);
    if (!path.startsWith('/') || !isObject(pathItem)) continue;
    for (const [name, operation] of operationsOf(pathItem)) {
      const method = name.toUpperCase();
      if ((METHODS as readonly string[]).includes(method)) endpoints.push(toEndpoint(document, path, method as Method, pathItem, operation, warnings));
      else warnings.push(`${method} ${path} was skipped: Faultline does not test ${method} requests.`);
    }
    for (const name of Object.keys(isObject(pathItem.additionalOperations) ? pathItem.additionalOperations : {})) warnings.push(`${name} ${path} was skipped: Faultline does not test ${name} requests.`);
  }

  return {
    title: String(document.info?.title ?? 'Untitled API'),
    version: String(document.info?.version ?? ''),
    source: { kind: 'openapi', location: source.location, specVersion, foundBy },
    servers: serverUrls(document, source),
    endpoints,
    warnings: [...new Set(warnings)],
    document,
  };
}
