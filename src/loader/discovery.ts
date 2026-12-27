import { MAX_LINE } from './examples.ts';

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Limits are written as text, and formats such as "uint32" are not known to JSON Schema. */
function toSchema(node: unknown): Json {
  if (!isObject(node)) return {};
  if (typeof node.$ref === 'string') return { $ref: `#/components/schemas/${node.$ref}` };
  const schema: Json = {};
  if (node.type && node.type !== 'any') schema.type = node.type;
  if (/^(?:date|date-time|byte|int32|float|double)$/.test(node.format ?? '')) schema.format = node.format;
  if (/int64$/.test(node.format ?? '') && node.type === 'string') schema.pattern = '^-?\\d+$';
  if (node.pattern) schema.pattern = node.pattern;
  if (Array.isArray(node.enum)) schema.enum = node.enum;
  for (const limit of ['minimum', 'maximum']) if (node[limit] !== undefined && Number.isFinite(Number(node[limit])) && node.type !== 'string') schema[limit] = Number(node[limit]);
  if (node.items) schema.items = toSchema(node.items);
  if (isObject(node.properties)) {
    schema.type = 'object';
    schema.properties = Object.fromEntries(Object.entries(node.properties).map(([name, field]) => [name, toSchema(field)]));
    const required = Object.entries(node.properties).filter(([, field]) => isObject(field) && field.required === true).map(([name]) => name);
    if (required.length) schema.required = required;
  }
  if (isObject(node.additionalProperties)) schema.additionalProperties = toSchema(node.additionalProperties);
  return schema;
}

/** Turns a Google API Discovery document into OpenAPI. */
export function convertDiscovery(source: unknown): Json | undefined {
  if (!isObject(source) || !/^discovery#restDescription$/.test(String(source.kind ?? '')) || !(isObject(source.resources) || isObject(source.methods))) return undefined;
  const paths: Json = {};
  const schemas = isObject(source.schemas) ? source.schemas : {};

  const add = (method: Json) => {
    const raw = String(method.flatPath ?? method.path ?? '');
    if (raw.length > MAX_LINE) return;
    const path = `/${raw.replace(/\{\+?([^}]+)\}/g, '{$1}').replace(/^\//, '')}`;
    const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name!);
    const known = Object.entries(isObject(method.parameters) ? method.parameters : {}).filter((entry): entry is [string, Json] => isObject(entry[1]));
    const parameters = [
      // The flat path has names of its own for the parts of one parameter.
      ...inPath.map((name) => ({ name, in: 'path', required: true, schema: known.some(([own]) => own === name) ? toSchema(Object.fromEntries(known)[name]) : { type: 'string' } })),
      ...known.filter(([, param]) => param.location === 'query').map(([name, param]) => ({ name, in: 'query', required: param.required === true, schema: param.repeated ? { type: 'array', items: toSchema(param) } : toSchema(param) })),
    ];
    const needed = isObject(method.request) && isObject(schemas[method.request.$ref]?.properties) ? Object.entries<any>(schemas[method.request.$ref].properties).filter(([, field]) => field?.annotations?.required?.includes?.(method.id)).map(([name]) => name) : [];
    const body = isObject(method.request) ? toSchema(method.request) : undefined;
    const operation = {
      ...(method.description ? { summary: String(method.description).split('\n')[0]!.slice(0, 200) } : {}),
      parameters,
      ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: needed.length ? { allOf: [body, { type: 'object', required: needed }] } : body } } } } : {}),
      ...(Array.isArray(method.scopes) && method.scopes.length ? { security: [{ oauth2: [] }] } : {}),
      responses: { 200: { description: '', ...(isObject(method.response) ? { content: { 'application/json': { schema: toSchema(method.response) } } } : {}) } },
    };
    (paths[path] ??= {})[String(method.httpMethod ?? 'GET').toLowerCase()] ??= operation;
  };
  const visit = (node: Json, level = 0) => {
    for (const method of Object.values(isObject(node.methods) ? node.methods : {})) if (isObject(method)) add(method);
    if (level < 20) for (const child of Object.values(isObject(node.resources) ? node.resources : {})) if (isObject(child)) visit(child, level + 1);
  };
  visit(source);

  const url = source.rootUrl ? `${source.rootUrl}${source.servicePath ?? ''}` : source.baseUrl;
  return {
    openapi: '3.1.0',
    info: { title: String(source.title ?? source.name ?? 'Untitled API'), version: String(source.version ?? '') },
    ...(url ? { servers: [{ url: String(url) }] } : {}),
    paths,
    components: { schemas: Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, toSchema(schema)])), securitySchemes: { oauth2: { type: 'oauth2', flows: {} } } },
  };
}
