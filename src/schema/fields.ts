import type { Endpoint, Field, Schema } from '../types.ts';
import { typesOf, type SchemaRegistry } from './registry.ts';

type Json = Record<string, unknown>;
const escape = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const unescape = (key: string) => key.replace(/~1/g, '/').replace(/~0/g, '~');

/** Every place input can go. Nested fields are listed where `body` has a value to change. */
export function listFields(endpoint: Endpoint, registry: SchemaRegistry, body?: unknown): Field[] {
  const fields: Field[] = endpoint.params.map((p) => ({ in: p.in, pointer: `/${escape(p.name)}`, label: p.name, schema: registry.resolve(p.schema), required: p.required }));
  if (!endpoint.body || body === undefined) return fields;

  const visit = (schema: Schema, value: unknown, pointer: string, label: string, required: boolean): void => {
    const resolved = registry.resolve(schema, value);
    if (resolved.readOnly === true) return;
    fields.push({ in: 'body', pointer, label: label || 'body', schema: resolved, required });
    if (Array.isArray(value)) {
      if (value.length) visit((resolved.prefixItems as Schema[] | undefined)?.[0] ?? (resolved.items as Schema) ?? {}, value[0], `${pointer}/0`, `${label}[0]`, false);
    } else if (typeof value === 'object' && value !== null && (typesOf(resolved).includes('object') || resolved.properties)) {
      const needed = (resolved.required as string[] | undefined) ?? [];
      for (const [key, child] of Object.entries((resolved.properties ?? {}) as Record<string, Schema>)) {
        visit(child, (value as Json)[key], `${pointer}/${escape(key)}`, label ? `${label}.${key}` : key, needed.includes(key));
      }
    }
  };
  visit(endpoint.body.schema, body, '', '', endpoint.body.required);
  return fields;
}

function change(value: unknown, pointer: string, edit: (parent: Json | unknown[], key: string) => void): unknown {
  const keys = pointer.split('/').slice(1).map(unescape);
  const last = keys.pop()!;
  const root = Array.isArray(value) ? [...value] : { ...(value as Json) };
  let node = root as Json;
  for (const key of keys) {
    const child = node[key];
    node[key] = Array.isArray(child) ? [...child] : { ...(child as Json) };
    node = node[key] as Json;
  }
  edit(node, last);
  return root;
}

export function setAt(value: unknown, pointer: string, next: unknown): unknown {
  if (!pointer) return next;
  return change(value, pointer, (parent, key) => void ((parent as Json)[key] = next));
}

export function removeAt(value: unknown, pointer: string): unknown {
  return change(value, pointer, (parent, key) => {
    if (Array.isArray(parent)) parent.splice(Number(key), 1);
    else delete parent[key];
  });
}
