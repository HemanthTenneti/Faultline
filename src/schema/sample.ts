import RandExp from 'randexp';
import type { Schema } from '../types.ts';
import { toRegExp, typesOf, type SchemaRegistry } from './registry.ts';

type Json = Record<string, unknown>;

/** Filled in for each request, always with 8 characters. */
const UNIQUE = '{{unique}}';
const UNIQUE_LENGTH = 8;
const UUID = '{{uuid}}';
export const MAX_STRING = 100_000;
export const MAX_ITEMS = 1_000;
const MAX_DEPTH = 6;
/** Optional fields are left out once a value has this many parts. */
const MAX_PARTS = 500;

/** Replaces the placeholders. Each `n` gives different values; `tag` keeps separate scans apart. */
export function fill<T>(value: T, n: number, tag = 'f000'): T {
  if (value === undefined) return value;
  const text = JSON.stringify(value);
  if (!text.includes('{{u')) return value;
  const unique = tag + n.toString(36).padStart(UNIQUE_LENGTH - tag.length, '0');
  const uuid = `${tag}0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  return JSON.parse(text.replaceAll(UNIQUE, unique).replaceAll(UUID, uuid)) as T;
}

export interface SampleOptions {
  requiredOnly?: boolean;
  /** Use the documented examples exactly, even for values that are often unique. */
  documented?: boolean;
  /** An example for the whole value. */
  example?: unknown;
  name?: string;
}

class Impossible extends Error {}
class TooLong extends Error {}
/** How many choices one try may make while building a text for a pattern. */
const MAX_STEPS = 500;

const FORMATS: Record<string, string> = {
  date: '2024-06-15',
  'date-time': '2024-06-15T12:00:00Z',
  time: '12:00:00Z',
  duration: 'P1D',
  uri: 'https://example.com/faultline',
  url: 'https://example.com/faultline',
  'uri-reference': '/faultline',
  iri: 'https://example.com/faultline',
  hostname: 'example.com',
  'idn-hostname': 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
  byte: 'ZmF1bHRsaW5l',
  'json-pointer': '/faultline',
  regex: '^a$',
};

function numberSample(schema: Json, integer: boolean): number {
  const get = (key: string) => (typeof schema[key] === 'number' ? (schema[key] as number) : undefined);
  const [min, max, above, below, multiple] = [get('minimum'), get('maximum'), get('exclusiveMinimum'), get('exclusiveMaximum'), get('multipleOf')];
  const low = min ?? above;
  const high = max ?? below;
  const candidates = [
    1,
    ...(multiple ? [multiple, Math.ceil((low ?? 0) / multiple) * multiple, (Math.floor((low ?? 0) / multiple) + 1) * multiple, Math.floor((high ?? 0) / multiple) * multiple, 0] : []),
    ...(low === undefined ? [] : [low, Math.ceil(low), Math.floor(low) + 1, low + 0.01]),
    ...(low === undefined || high === undefined ? [] : [Math.round((low + high) / 2), (low + high) / 2]),
    ...(high === undefined ? [] : [high, Math.floor(high), Math.ceil(high) - 1, high - 0.01]),
  ];
  const found = candidates.find(
    (n) =>
      (!integer || Number.isInteger(n)) && !(min !== undefined && n < min) && !(max !== undefined && n > max) && !(above !== undefined && n <= above) && !(below !== undefined && n >= below) &&
      (!multiple || Math.abs(n / multiple - Math.round(n / multiple)) < 1e-9),
  );
  if (found === undefined) throw new Impossible('no number fits the documented limits');
  return found;
}

/** A string for `pattern` with a length between `min` and `max`. The same input always gives the same string. */
function patternSample(pattern: string, min: number, max: number): string | undefined {
  const regex = toRegExp(pattern);
  const fits = (text: string) => text.length >= min && text.length <= max && regex.test(text);
  for (let seed = 0; seed < 20; seed++) {
    try {
      const random = new RandExp(new RegExp(pattern));
      let state = seed + 1;
      // The first tries repeat as often as allowed, which is the way to reach an exact length.
      random.max = seed < 3 ? Math.max(0, min - seed) : Math.max(5, min);
      let steps = 0;
      random.randInt = (from, to) => {
        // A repeat inside a repeat grows with the square of the length. Such a text would be too long anyway.
        if (++steps > MAX_STEPS + 4 * min) throw new TooLong();
        if (seed < 3) return to;
        state = (state * 48271) % 2147483647;
        return from + (state % (to - from + 1));
      };
      const text = random.gen();
      if (fits(text)) return text;
    } catch (error) {
      if (!(error instanceof TooLong)) return undefined;
    }
  }
  return undefined;
}

function stringSample(schema: Json, name: string): string {
  const min = typeof schema.minLength === 'number' ? schema.minLength : 0;
  const max = typeof schema.maxLength === 'number' ? schema.maxLength : Infinity;
  if (min > max) throw new Impossible('its shortest allowed length is above its longest');
  if (min > MAX_STRING) throw new Impossible('it needs a very long text');
  /** `real` is the length once the placeholder is filled in. */
  const fitted = (text: string, real: number, pad: (extra: number) => string = () => '') => (real > max ? undefined : real >= min ? text : pad(min - real) || undefined);
  const format = typeof schema.format === 'string' ? schema.format : '';
  const plain = () => (max < UNIQUE_LENGTH ? 'a'.repeat(Math.max(min, Math.min(max, 3))) : UNIQUE + 'a'.repeat(Math.max(0, min - UNIQUE_LENGTH)));
  const looksLike = (word: RegExp) => !format && !schema.pattern && word.test(name);

  if (schema.pattern) {
    const text = plain();
    const regex = toRegExp(String(schema.pattern));
    if (!format && regex.test(fill(text, 0)) && regex.test(fill(text, 46655))) return text;
    const made = patternSample(String(schema.pattern), min, max);
    if (made === undefined) throw new Impossible(`no text could be built for the pattern ${String(schema.pattern)}`);
    return made;
  }
  if (format === 'email' || format === 'idn-email' || looksLike(/e-?mail$/i)) {
    const long = fitted(`faultline-${UNIQUE}@example.com`, 30, (extra) => (18 + extra <= 64 ? `faultline-${UNIQUE}${'a'.repeat(extra)}@example.com` : ''));
    const email = long ?? fitted(`${UNIQUE}@a.co`, 13) ?? fitted('a@b.co', 6);
    if (email) return email;
    if (format) throw new Impossible('no email address has the documented length');
  }
  if (format === 'uuid') return UUID;
  if (FORMATS[format]) {
    const text = fitted(FORMATS[format], FORMATS[format].length);
    if (!text) throw new Impossible(`no ${format} has the documented length`);
    return text;
  }
  const hint = looksLike(/password/i) ? fitted(`Faultline-1!${UNIQUE}`, 20) : looksLike(/phone|mobile/i) ? fitted('+14155550123', 12) : looksLike(/ur[li]$/i) ? fitted('https://example.com/faultline', 29) : undefined;
  return hint ?? plain();
}

/** Text that a server may refuse to store twice. */
const oftenUnique = (schema: Json): boolean => !schema.enum && !('const' in schema) && !schema.pattern && (!schema.format || ['email', 'idn-email', 'uuid', 'password'].includes(String(schema.format)));

/** Builds one valid value, or says why it cannot. The value may hold placeholders for `fill`. */
export function sample(schema: Schema, registry: SchemaRegistry, options: SampleOptions = {}): { value: unknown } | { reason: string } {
  let parts = 0;
  const isValid = (part: Schema, value: unknown) => registry.validate(part, fill(value, 0), 'request').valid !== false;

  function build(original: Schema, name: string, example: unknown, depth: number, parents: string[], extra?: Json): unknown {
    if (++parts > MAX_PARTS * 4) throw new Impossible('the schema is too large');
    if (depth > MAX_DEPTH) throw new Impossible('the schema refers to itself without end');
    const isEmpty = example === null || (Array.isArray(example) && !example.length);
    if (options.documented && isEmpty && isValid(original, example)) return example;
    const flat = registry.flatten(extra ? { allOf: [original, extra] } : original);
    if (flat.choices.length) {
      const [branches, ...rest] = flat.choices as [Schema[], ...Schema[][]];
      let first: { value: unknown } | undefined;
      let problem: unknown;
      for (const branch of branches) {
        try {
          const value = build({ allOf: [flat.schema, branch, ...rest.map((anyOf) => ({ anyOf }))] }, name, example, depth + 0.25, parents);
          if (value !== null && isValid(original, value)) return value;
          first ??= { value };
        } catch (error) {
          problem = error;
        }
      }
      if (first) return first.value;
      throw problem;
    }

    const s = flat.schema;
    const types = typesOf(s).filter((t) => t !== 'null');
    if (s.not && Object.keys(s.not).length === 0) throw new Impossible('no value is allowed');
    if ('const' in s) return s.const;

    const examples = [example, ...(Array.isArray(s.examples) ? (s.examples as unknown[]) : []), s.example, s.default].filter((v) => v !== undefined && v !== null);
    const type = types[0];
    const structured = (type === 'object' && s.properties) || type === 'array';
    const documented = () => (structured && !options.documented ? undefined : examples.find((v) => isValid(original, v)));

    if (Array.isArray(s.enum)) {
      const value = documented() ?? s.enum.find((v) => v !== null) ?? s.enum[0];
      if (value === undefined) throw new Impossible('its list of allowed values is empty');
      return value;
    }
    if (!type) {
      if (typesOf(s).includes('null')) return null;
      return documented() ?? UNIQUE;
    }
    if (type === 'string') {
      if (options.documented || !oftenUnique(s)) {
        const known = documented();
        if (known !== undefined) return known;
      }
      return stringSample(s, name);
    }
    if (type === 'object') return buildObject(s, examples.find((v): v is Json => typeof v === 'object' && !Array.isArray(v)), name, depth, parents, documented);
    if (type === 'array') return buildArray(s, examples.find(Array.isArray), name, depth, parents);
    const known = documented();
    if (known !== undefined) return known;
    if (type === 'boolean') return true;
    if (type === 'integer' || type === 'number') return numberSample(s, type === 'integer');
    throw new Impossible(`"${type}" is not a type Faultline knows`);
  }

  function buildObject(s: Json, example: Json | undefined, name: string, depth: number, parents: string[], documented: () => unknown): Json {
    const properties = (s.properties ?? {}) as Record<string, Schema>;
    if (!Object.keys(properties).length) {
      const known = documented();
      if (known !== undefined) return known as Json;
    }
    const required = new Set((s.required as string[] | undefined) ?? []);
    const result: Json = {};
    for (const [key, child] of Object.entries(properties)) {
      const target = typeof child === 'object' ? (child.$ref ?? (child.items as Json | undefined)?.$ref) : undefined;
      const repeats = typeof target === 'string' && parents.includes(target);
      if (!required.has(key) && (options.requiredOnly || repeats || parts > MAX_PARTS)) continue;
      if (options.documented && example && !required.has(key) && !(key in example)) continue;
      if (registry.flatten(child).schema.readOnly === true) continue;
      try {
        result[key] = build(child, key, example?.[key], depth + 1, typeof target === 'string' ? [...parents, target] : parents);
      } catch (error) {
        if (required.has(key)) throw error instanceof Impossible ? new Impossible(`"${key}": ${error.message.replace(/^"[^"]+": (?=")/, '')}`) : error;
      }
    }
    const extraKeys = typeof s.additionalProperties === 'object' ? (s.additionalProperties as Schema) : {};
    for (const key of required) if (!(key in properties)) result[key] = example?.[key] ?? build(extraKeys, key, undefined, depth + 1, parents);
    for (let i = 1; Object.keys(result).length < Number(s.minProperties ?? 0); i++) result[`key${i}`] = build(extraKeys, name, undefined, depth + 1, parents);
    return result;
  }

  function buildArray(s: Json, example: unknown[] | undefined, name: string, depth: number, parents: string[]): unknown[] {
    const [min, max] = [Number(s.minItems ?? 0), Number(s.maxItems ?? Infinity)];
    if (min > MAX_ITEMS) throw new Impossible('it needs a very long list');
    if (min > max) throw new Impossible('its shortest allowed length is above its longest');
    const prefix = Array.isArray(s.prefixItems) ? (s.prefixItems as Schema[]) : [];
    const result: unknown[] = [];
    for (let i = 0; i < Math.min(max, Math.max(1, min, prefix.length)); i++) {
      const items = prefix[i] ?? (s.items as Schema | undefined) ?? {};
      try {
        const value = build(items, name, example?.[i], depth + 1, parents);
        result.push(s.uniqueItems && i ? vary(value, i, registry.resolve(items)) : value);
      } catch (error) {
        if (min) throw error;
        break;
      }
    }
    return result;
  }

  try {
    const top = typeof schema === 'object' && typeof schema.$ref === 'string' ? [schema.$ref] : [];
    const value = build(schema, options.name ?? '', options.example, 0, top);
    const check = registry.validate(schema, fill(value, 0), 'request');
    // Optional fields can exclude each other, so try again without them.
    if (check.valid === false && !options.requiredOnly) return sample(schema, registry, { ...options, requiredOnly: true });
    if (check.valid === false) return { reason: `no valid example could be built (${check.errors[0]})` };
    return { value };
  } catch (error) {
    if (error instanceof Impossible) return { reason: error.message };
    throw error;
  }
}

function vary(value: unknown, index: number, schema: Json): unknown {
  if (Array.isArray(schema.enum)) return schema.enum[index] ?? value;
  if (typeof value === 'number') return value + index * (typeof schema.multipleOf === 'number' ? schema.multipleOf : 1);
  if (typeof value === 'string') return value + index;
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'object' && value) {
    const [key, child] = Object.entries(value)[0] ?? ['key', 0];
    return { ...value, [key]: vary(child, index, {}) };
  }
  return value;
}
