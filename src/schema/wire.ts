import type { Param, Schema } from '../types.ts';
import { typesOf, type SchemaRegistry } from './registry.ts';

type Json = Record<string, unknown>;
const SEPARATOR: Partial<Record<Param['style'], string>> = { spaceDelimited: ' ', pipeDelimited: '|' };
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export const toText = (value: unknown): string => (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

/** How a parameter value is written: one entry for most, several for repeated lists and objects. */
export function toEntries(param: Param, value: unknown): [string, string][] {
  const { name, style, explode } = param;
  const inQuery = param.in === 'query';
  if (Array.isArray(value)) {
    if (inQuery && explode) return value.map((item) => [name, toText(item)]);
    return [[name, value.map(toText).join(SEPARATOR[style] ?? ',')]];
  }
  if (isObject(value) && typesOf(param.schema as Json).includes('object')) {
    const pairs = Object.entries(value).map(([key, child]): [string, string] => [key, toText(child)]);
    if (style === 'deepObject') return pairs.map(([key, text]) => [`${name}[${key}]`, text]);
    if (inQuery && explode) return pairs;
    return [[name, pairs.map(([key, text]) => (explode ? `${key}=${text}` : `${key},${text}`)).join(',')]];
  }
  return [[name, toText(value)]];
}

/** How a form body is written: `a=1&home[city]=Oslo`. Empty lists and objects cannot be sent. */
export function formEntries(value: unknown, name = ''): [string, string][] {
  if (Array.isArray(value)) return value.flatMap((item, i) => (typeof item === 'object' && item !== null ? formEntries(item, `${name}[${i}]`) : [[name, toText(item)] as [string, string]]));
  if (isObject(value)) return Object.entries(value).flatMap(([key, child]) => formEntries(child, name ? `${name}[${key}]` : key));
  return [[name, toText(value)]];
}

/** Everything is text in a URL, header or form. Reads it as the documented type where that is possible. */
export function coerce(text: string, schema: Schema, registry: SchemaRegistry): unknown {
  const types = typesOf(registry.resolve(schema));
  const candidates: unknown[] = [];
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(text)) candidates.push(Number(text));
  if (text === 'true' || text === 'false') candidates.push(text === 'true');
  const valid = [...candidates, text].find((value) => registry.validate(schema, value, 'request').valid);
  if (valid !== undefined) return valid;
  // Not valid either way. Keep the documented type, so the reason given is the useful one.
  return candidates.find((value) => types.includes(typeof value) || (typeof value === 'number' && types.includes('integer'))) ?? text;
}

/** The value a server would read for `param`, or undefined if it was not sent. */
export function fromText(param: Param, entries: [string, string][], registry: SchemaRegistry): unknown {
  const schema = registry.resolve(param.schema);
  const types = typesOf(schema);
  const own = entries.filter(([name]) => name === param.name).map(([, text]) => text);
  if (types.includes('array')) {
    if (!own.length) return undefined;
    const items = param.in === 'query' && param.explode ? own : own[0]! === '' ? [] : own[0]!.split(SEPARATOR[param.style] ?? ',');
    return items.map((text) => coerce(text, (schema.items as Schema | undefined) ?? {}, registry));
  }
  if (types.includes('object')) {
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    let pairs: [string, string][];
    if (param.style === 'deepObject') pairs = entries.flatMap(([name, text]) => (name.startsWith(`${param.name}[`) ? [[name.slice(param.name.length + 1, -1), text]] : []));
    else if (param.in === 'query' && param.explode) pairs = entries.filter(([name]) => name in properties);
    else {
      const parts = own[0]?.split(',') ?? [];
      pairs = param.explode
        ? parts.map((part) => [part.split('=')[0]!, part.split('=').slice(1).join('=')])
        : parts.flatMap((part, i) => (i % 2 ? [] : [[part, parts[i + 1] ?? '']]));
    }
    if (!pairs.length) return own.length ? own[0] : undefined;
    return Object.fromEntries(pairs.map(([key, text]) => [key, coerce(text, properties[key] ?? {}, registry)]));
  }
  return own.length ? coerce(own[0]!, param.schema, registry) : undefined;
}
