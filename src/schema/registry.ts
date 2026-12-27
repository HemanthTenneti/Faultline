import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { Schema } from '../types.ts';

type Json = Record<string, unknown>;
export type Direction = 'request' | 'response';
export type Validation = { valid: true } | { valid: false; errors: string[] } | { valid?: undefined; unknown: string };

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
const DOC = 'faultline:doc#';
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Compiles a documented pattern. Many are written for engines without JavaScript's strict "u" mode. */
export function toRegExp(pattern: string): RegExp {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(pattern, flags);
    } catch {
      // Try the next, more forgiving, mode.
    }
  }
  // Written for another language. Accepting everything means it can never cause a false report.
  return /(?:)/;
}
const regExpEngine = Object.assign((pattern: string) => toRegExp(pattern), { code: 'new RegExp' });

const intersectTypes = (a: unknown, b: unknown): unknown => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const [left, right] = [[a].flat() as string[], [b].flat() as string[]];
  const both = left.filter((t) => right.includes(t) || (t === 'integer' && right.includes('number')));
  if (left.includes('number') && right.includes('integer')) both.push('integer');
  return both.length === 1 ? both[0] : both;
};
const pick = (choose: (...values: number[]) => number) => (a: unknown, b: unknown) => (typeof a === 'number' && typeof b === 'number' ? choose(a, b) : (b ?? a));
const COMBINE: Record<string, (a: unknown, b: unknown) => unknown> = {
  type: intersectTypes,
  required: (a, b) => [...new Set([...((a as string[]) ?? []), ...((b as string[]) ?? [])])],
  enum: (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.filter((v) => b.some((w) => JSON.stringify(v) === JSON.stringify(w))) : (b ?? a)),
  properties: (a, b) => {
    const merged: Json = { ...(a as Json) };
    for (const [key, schema] of Object.entries((b as Json) ?? {})) merged[key] = key in merged ? { allOf: [merged[key], schema] } : schema;
    return merged;
  },
  ...Object.fromEntries(['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'].map((key) => [key, pick(Math.max)])),
  ...Object.fromEntries(['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'].map((key) => [key, pick(Math.min)])),
};
function merge(a: Json, b: Json): Json {
  const result: Json = { ...a };
  for (const [key, value] of Object.entries(b)) result[key] = COMBINE[key] ? COMBINE[key](a[key], value) : value;
  return result;
}

/** Looks up and checks the schemas of one API document. */
export class SchemaRegistry {
  readonly #document: Json;
  readonly #ajv = new Map<Direction, Ajv2020>();
  readonly #compiled = { request: new WeakMap<object, ValidateFunction | string>(), response: new WeakMap<object, ValidateFunction | string>() };

  constructor(document: Json) {
    this.#document = document;
  }

  #lookup(ref: string): Schema | undefined {
    if (!ref.startsWith(DOC)) return undefined;
    let node: unknown = this.#document;
    for (const part of ref.slice(DOC.length).split('/').slice(1)) {
      let key = part;
      try {
        key = decodeURIComponent(part);
      } catch {
        // A literal "%" in a name.
      }
      node = (node as Json | undefined)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    return node as Schema | undefined;
  }

  /**
   * Follows references and merges `allOf`, giving one plain object. Alternatives (`anyOf`, `oneOf`) are
   * returned separately, because which one applies depends on the value.
   */
  flatten(schema: Schema | undefined, depth = 0): { schema: Json; choices: Schema[][] } {
    if (schema === false) return { schema: { not: {} }, choices: [] };
    if (!isObject(schema) || depth > 40) return { schema: {}, choices: [] };
    const { $ref, allOf, anyOf, oneOf, ...own } = schema;
    const parts = [...(typeof $ref === 'string' ? [this.#lookup($ref)] : []), ...(Array.isArray(allOf) ? (allOf as Schema[]) : [])].map((part) => this.flatten(part, depth + 1));
    return {
      schema: parts.reduceRight((merged, part) => merge(part.schema, merged), own as Json),
      choices: [...parts.flatMap((part) => part.choices), ...[anyOf, oneOf].filter((c): c is Schema[] => Array.isArray(c) && c.length > 0)],
    };
  }

  /** One plain object, with the alternatives that match `value` merged in. */
  resolve(schema: Schema | undefined, value?: unknown, depth = 0): Json {
    const flat = this.flatten(schema);
    let result = flat.schema;
    if (depth > 10) return result;
    for (const branches of flat.choices) {
      const matching = value === undefined ? undefined : branches.find((branch) => this.validate(branch, value, 'request').valid);
      const usable = matching ?? branches.find((branch) => this.flatten(branch).schema.type !== 'null') ?? branches[0];
      result = merge(result, this.resolve(usable, value, depth + 1));
    }
    return result;
  }

  /** A copy of `node` for one direction: read-only fields are never required in requests, nor write-only ones in responses. */
  #forDirection(node: unknown, direction: Direction): unknown {
    if (Array.isArray(node)) return node.map((child) => this.#forDirection(child, direction));
    if (!isObject(node)) return node;
    const copy: Json = {};
    for (const [key, child] of Object.entries(node)) {
      copy[key] = key === '$ref' && typeof child === 'string' && child.startsWith(DOC) ? `faultline:${direction}#${child.slice(DOC.length)}` : this.#forDirection(child, direction);
    }
    if (Array.isArray(node.required) && isObject(node.properties)) {
      const hidden = direction === 'request' ? 'readOnly' : 'writeOnly';
      const properties = node.properties;
      copy.required = node.required.filter((name: string) => this.flatten(properties[name] as Schema).schema[hidden] !== true);
    }
    return copy;
  }

  #compile(schema: Json, direction: Direction): ValidateFunction | string {
    const cached = this.#compiled[direction].get(schema);
    if (cached) return cached;
    let result: ValidateFunction | string;
    try {
      let ajv = this.#ajv.get(direction);
      if (!ajv) {
        ajv = new Ajv2020({ strict: false, logger: false, allErrors: true, validateSchema: false, code: { regExp: regExpEngine } });
        addFormats(ajv);
        ajv.addSchema(this.#forDirection(this.#document, direction) as Json, `faultline:${direction}`, undefined, false);
        this.#ajv.set(direction, ajv);
      }
      result = ajv.compile(this.#forDirection(schema, direction) as Json);
    } catch (error) {
      result = error instanceof Error ? error.message : String(error);
    }
    this.#compiled[direction].set(schema, result);
    return result;
  }

  validate(schema: Schema, value: unknown, direction: Direction): Validation {
    if (typeof schema === 'boolean') return schema ? { valid: true } : { valid: false, errors: ['no value is allowed here'] };
    const check = this.#compile(schema, direction);
    if (typeof check === 'string') return { unknown: check };
    if (check(value)) return { valid: true };
    return {
      valid: false,
      errors: (check.errors ?? []).map((e) => {
        const where = e.instancePath.slice(1).replace(/~1/g, '/').replace(/~0/g, '~').split('/').join('.');
        const extra = e.keyword === 'enum' ? `: ${(e.params.allowedValues as unknown[]).slice(0, 8).join(', ')}` : e.keyword === 'additionalProperties' ? `: ${e.params.additionalProperty as string}` : '';
        return `${where ? `"${where}" ` : ''}${e.message ?? 'is not valid'}${extra}`;
      }),
    };
  }
}

/** The JSON types a flattened schema allows. Works out the type from other keywords if none is given. */
export function typesOf(schema: Json): string[] {
  if (schema.type !== undefined) return [schema.type].flat() as string[];
  if (Array.isArray(schema.enum) || 'const' in schema) {
    const values = Array.isArray(schema.enum) ? schema.enum : [schema.const];
    return [...new Set(values.map((v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)))];
  }
  if (schema.properties || schema.required || schema.additionalProperties !== undefined) return ['object'];
  if (schema.items || schema.minItems !== undefined || schema.maxItems !== undefined) return ['array'];
  if (schema.pattern || schema.format || schema.minLength !== undefined || schema.maxLength !== undefined) return ['string'];
  if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].some((key) => schema[key] !== undefined)) return ['number'];
  return [];
}
