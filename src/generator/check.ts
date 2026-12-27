import type { Endpoint, RequestPlan, Schema } from '../types.ts';
import type { SchemaRegistry, Validation } from '../schema/registry.ts';
import { fill } from '../schema/sample.ts';
import { coerce, formEntries, fromText, toText } from '../schema/wire.ts';

/** The value a server would read from a form: text turned into the documented types, without what cannot be sent. */
function readForm(value: unknown, schema: Schema, registry: SchemaRegistry): unknown {
  if (typeof value !== 'object' || value === null) return coerce(toText(value), schema, registry);
  const resolved = registry.resolve(schema, value);
  if (Array.isArray(value)) return value.map((item) => readForm(item, (resolved.items as Schema | undefined) ?? {}, registry));
  const properties = (resolved.properties ?? {}) as Record<string, Schema>;
  return Object.fromEntries(Object.entries(value).filter(([, child]) => formEntries(child, 'x').length).map(([key, child]) => [key, readForm(child, properties[key] ?? {}, registry)]));
}

/** Checks a request against the documentation. This decides whether a server should refuse it. */
export function checkRequest(unfilled: RequestPlan, endpoint: Endpoint, registry: SchemaRegistry): Validation {
  const plan = fill(unfilled, 0);
  const errors: string[] = [];
  let unknown: string | undefined;
  const check = (schema: Schema, value: unknown, label: string) => {
    const result = registry.validate(schema, value, 'request');
    if ('unknown' in result) unknown ??= result.unknown;
    else if (!result.valid) errors.push(...result.errors.map((e) => (e.startsWith('"') ? e : `${label} ${e}`)));
  };

  for (const param of endpoint.params) {
    const entries: [string, string][] =
      param.in === 'query' ? plan.query : param.in === 'path' ? (plan.pathParams[param.name] ? [[param.name, plan.pathParams[param.name]!.value]] : []) : param.name in plan.headers ? [[param.name, plan.headers[param.name]!]] : [];
    const value = fromText(param, entries, registry);
    if (value !== undefined) check(param.schema, value, `"${param.name}"`);
    else if (param.required) errors.push(`"${param.name}" is required`);
  }

  if (endpoint.body) {
    const { schema, required, mediaType } = endpoint.body;
    const body = plan.body;
    if (!body) {
      if (required) errors.push('a request body is required');
    } else if (body.mediaType !== mediaType) {
      errors.push(`the body must be ${mediaType}`);
    } else if (body.kind === 'raw') {
      try {
        check(schema, JSON.parse(body.text), 'the body');
      } catch {
        errors.push('the body is not valid JSON');
      }
    } else if (body.kind === 'form' && typeof body.value === 'object' && body.value !== null) {
      check(schema, readForm(body.value, schema, registry), 'the body');
    } else {
      check(schema, body.value, 'the body');
    }
  }
  if (errors.length) return { valid: false, errors };
  return unknown === undefined ? { valid: true } : { unknown };
}
