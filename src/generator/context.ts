import type { CaseDraft, Endpoint, Field, Method, RequestPlan } from '../types.ts';
import { listFields, removeAt, setAt } from '../schema/fields.ts';
import type { SchemaRegistry } from '../schema/registry.ts';
import { typesOf } from '../schema/registry.ts';
import { toEntries } from '../schema/wire.ts';

export interface GeneratorOptions {
  registry: SchemaRegistry;
  /** Every documented method on this path, this endpoint's included. */
  pathMethods: Method[];
  /** IDs of records that belong to another user, by parameter name or as "/users:id". */
  otherIds: Record<string, string>;
}

export interface GeneratorContext {
  endpoint: Endpoint;
  /** The valid request. */
  baseline: RequestPlan;
  /** Every place input can go. */
  fields: Field[];
  /** The valid request with one value changed. */
  set(field: Field, value: unknown): RequestPlan;
  /** The valid request without one value. */
  remove(field: Field): RequestPlan;
  /** Counts a case that was too large to build. */
  omit(): void;
  options: GeneratorOptions;
}

export interface CaseGenerator {
  id: string;
  title: string;
  generate(context: GeneratorContext): Iterable<CaseDraft>;
}

/** The first documented type of a field that is not null. */
export const typeOf = (field: Field): string | undefined => typesOf(field.schema as Record<string, unknown>).find((t) => t !== 'null');

/** True for fields where every value is sent as text: URLs, headers and forms. */
export const isText = (field: Field, baseline: RequestPlan): boolean => field.in !== 'body' || baseline.body?.kind === 'form';

/** The path before a parameter: "/users" for "id" in "/users/{id}/posts". */
export const collectionOf = (path: string, name: string): string => path.slice(0, Math.max(0, path.indexOf(`/{${name}}`)));

/** Finds the value given for a parameter, as "id" or, when several paths use the same name, "/users:id". */
export const valueFor = (values: Record<string, string>, path: string, name: string): string | undefined => values[`${collectionOf(path, name)}:${name}`] ?? values[name];

/** Whether a path parameter names a record, rather than a word such as a category. */
export const looksLikeId = (field: Field): boolean => {
  const schema = field.schema as Record<string, unknown>;
  return typeOf(field) === 'integer' || schema.format === 'uuid' || /(^|[^a-z])id$|Id$|ID$/.test(field.label) || field.label.toLowerCase() === 'uuid';
};

/** An ID of the right type that no real record is likely to have. */
export function missingId(field: Field): string {
  const type = typeOf(field);
  if (type === 'integer' || type === 'number') return '2147483000';
  return (field.schema as Record<string, unknown>).format === 'uuid' ? '00000000-0000-4000-8000-000000000000' : 'faultline-missing';
}

export function createContext(endpoint: Endpoint, baseline: RequestPlan, options: GeneratorOptions, omit: () => void): GeneratorContext {
  const body = baseline.body && baseline.body.kind !== 'raw' ? baseline.body : undefined;
  const nameOf = (field: Field) => field.label;
  const paramOf = (field: Field) => endpoint.params.find((p) => p.in === field.in && p.name === nameOf(field))!;
  /** Without the entries that belong to this query parameter. */
  const queryWithout = (field: Field) => {
    const param = paramOf(field);
    const spread = param.explode && param.style === 'form' ? Object.keys(((field.schema as Record<string, unknown>).properties as object | undefined) ?? {}) : [];
    return baseline.query.filter(([name]) => name !== param.name && !(param.style === 'deepObject' && name.startsWith(`${param.name}[`)) && !spread.includes(name));
  };

  const withBody = (value: unknown): RequestPlan => ({ ...baseline, body: { ...body!, value } });
  return {
    endpoint,
    baseline,
    fields: listFields(endpoint, options.registry, body?.value),
    options,
    omit,
    set(field, value) {
      if (field.in === 'body') return withBody(setAt(body!.value, field.pointer, value));
      const entries = toEntries(paramOf(field), value);
      if (field.in === 'query') return { ...baseline, query: [...queryWithout(field), ...entries] };
      const text = entries[0]?.[1] ?? '';
      if (field.in === 'path') return { ...baseline, pathParams: { ...baseline.pathParams, [nameOf(field)]: { value: text } } };
      return { ...baseline, headers: { ...baseline.headers, [nameOf(field)]: text } };
    },
    remove(field) {
      if (field.in === 'body') {
        if (field.pointer) return withBody(removeAt(body!.value, field.pointer));
        const { body: _removed, ...rest } = baseline;
        return rest;
      }
      if (field.in === 'query') return { ...baseline, query: queryWithout(field) };
      const { [nameOf(field)]: _removed, ...headers } = baseline.headers;
      return { ...baseline, headers };
    },
  };
}
