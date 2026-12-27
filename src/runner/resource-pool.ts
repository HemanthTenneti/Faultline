import type { Endpoint, ReceivedResponse } from '../types.ts';
import { valueFor } from '../generator/context.ts';

type Json = Record<string, unknown>;
interface Resource {
  id: string | number;
  /** Made by this scan, so it may be changed or deleted. */
  created: boolean;
  /** Values of the path parameters before this one. */
  parents: string[];
}
export interface MadeRecord {
  /** "/users/{}/orders" */
  collection: string;
  /** Values for every path parameter, the record's own last. */
  values: string[];
}

const paramsOf = (path: string): string[] => [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name!);
/** "/users/{userId}/orders" and "/users/{id}/orders" are the same collection. */
export const shapeOf = (path: string): string => path.replace(/\{[^}]+\}/g, '{}').replace(/\/$/, '');
const plain = (name: string): string => name.toLowerCase().replace(/[_-]/g, '');
const singular = (word: string): string => word.replace(/ies$/, 'y').replace(/(s|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Remembers the IDs of real records, so that later requests can use them. */
export class ResourcePool {
  readonly #params: Record<string, string>;
  readonly #names = new Map<string, Set<string>>();
  readonly #records = new Map<string, Resource[]>();
  /** Records that a list showed before the scan could have made them. */
  readonly #before = new Set<string>();
  readonly #made: MadeRecord[] = [];

  constructor(endpoints: Endpoint[], params: Record<string, string>) {
    this.#params = params;
    for (const { path } of endpoints) {
      for (const name of paramsOf(path)) {
        const collection = shapeOf(path.slice(0, path.indexOf(`/{${name}}`)));
        this.#names.set(collection, (this.#names.get(collection) ?? new Set()).add(name));
      }
    }
  }

  #idOf(record: unknown, collection: string): string | number | undefined {
    if (!isObject(record)) return undefined;
    const word = plain(singular(collection.split('/').pop() ?? ''));
    for (const wanted of [...(this.#names.get(collection) ?? []), 'id', '_id', 'uuid', `${word}id`]) {
      const key = Object.keys(record).find((k) => k === wanted) ?? Object.keys(record).find((k) => plain(k) === plain(wanted));
      const value = key === undefined ? undefined : record[key];
      if (typeof value === 'number' || (typeof value === 'string' && value !== '')) return value;
    }
    return undefined;
  }

  /** Takes the IDs out of a successful list or create response. Returns how many it found. */
  learn(endpoint: Endpoint, pathValues: Record<string, string>, response: ReceivedResponse): number {
    const created = endpoint.method === 'POST';
    if (response.status < 200 || response.status >= 300 || !(created || (endpoint.method === 'GET' && !endpoint.path.endsWith('}')))) return 0;
    const collection = shapeOf(endpoint.path);
    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      body = undefined;
    }

    let ids: (string | number | undefined)[] = [];
    const inside = isObject(body) ? Object.values(body) : [];
    const list = Array.isArray(body) ? body : inside.find((v): v is unknown[] => Array.isArray(v) && this.#idOf(v[0], collection) !== undefined);
    const own = this.#idOf(body, collection);
    if (created && own !== undefined) ids = [own];
    else if (list && !created) ids = list.map((item) => this.#idOf(item, collection));
    else ids = [own ?? inside.map((v) => this.#idOf(v, collection)).find((id) => id !== undefined)];
    const location = response.headers.location?.split(/[?#]/)[0]?.split('/').filter(Boolean).pop();
    if (created && ids[0] === undefined && location) ids = [decoded(location)];

    const records = this.#records.get(collection) ?? [];
    const parents = paramsOf(endpoint.path).map((name) => pathValues[name] ?? '');
    const known = new Map(records.filter((r) => r.parents.join() === parents.join()).map((r) => [r.id, r]));
    let kept = 0;
    for (const id of ids) {
      if (id === undefined) continue;
      const record = known.get(id);
      const key = JSON.stringify([collection, ...parents, String(id)]);
      if (!created) {
        if (!record) this.#before.add(key);
      } else if (record && response.status !== 201) {
        // Two creates with different content gave the same ID, so this API returns records that exist.
        record.created = false;
        this.#unmake(collection, [...parents, String(id)]);
      }
      if (record || (!created && kept++ >= 20)) continue;
      const own = created && !this.#before.has(key);
      const added = { id, created: own, parents };
      records.push(added);
      known.set(id, added);
      if (own) this.#made.push({ collection, values: [...parents, String(id)] });
    }
    this.#records.set(collection, records);
    return ids.filter((id) => id !== undefined).length;
  }

  #unmake(collection: string, values: string[]): void {
    const at = this.#made.findIndex((r) => r.collection === collection && r.values.join('\n') === values.join('\n'));
    if (at >= 0) this.#made.splice(at, 1);
  }

  /** Every record that this scan made and has not deleted, newest first. */
  made(): MadeRecord[] {
    return this.#made.toReversed();
  }

  /** Values for every path parameter, or undefined if a real record is not known. `own` asks for one that may be changed. */
  pathFor(endpoint: Pick<Endpoint, 'path'>, own: boolean): Record<string, string> | undefined {
    const names = paramsOf(endpoint.path);
    const last = names.pop();
    if (last === undefined) return {};
    const parentPath = endpoint.path.slice(0, endpoint.path.indexOf(`/{${last}}`));
    const given = valueFor(this.#params, endpoint.path, last);
    if (given !== undefined) {
      const parents = this.pathFor({ path: parentPath }, false);
      return parents && { ...parents, [last]: given };
    }
    const record = this.#records.get(shapeOf(parentPath))?.find((r) => (r.created || !own) && names.every((name, i) => [undefined, r.parents[i]].includes(valueFor(this.#params, endpoint.path, name))));
    return record && { ...Object.fromEntries(names.map((name, i) => [name, record.parents[i] ?? ''])), [last]: String(record.id) };
  }

  /** Stops using a record that was deleted. */
  forget(path: string, values: Record<string, string>): void {
    const names = paramsOf(path);
    const last = names.pop();
    if (last === undefined) return;
    const collection = shapeOf(path.slice(0, path.indexOf(`/{${last}}`)));
    this.#unmake(collection, [...names, last].map((name) => values[name] ?? ''));
    const records = this.#records.get(collection) ?? [];
    const at = records.findIndex((r) => String(r.id) === values[last] && names.every((name, i) => r.parents[i] === values[name]));
    if (at >= 0) records.splice(at, 1);
  }

  /** An ID for a field named after another collection: "productId" for "/products". */
  reference(field: string): string | number | undefined {
    if (this.#params[field] !== undefined) return this.#params[field];
    const collection = collectionFor(field, [...this.#records.keys()]);
    const records = collection === undefined ? [] : this.#records.get(collection)!;
    return (records.find((r) => r.created) ?? records[0])?.id;
  }
}

/** Which of `collections` a field such as "productId" points to. */
export function collectionFor(field: string, collections: string[]): string | undefined {
  const match = /^(.+?)[_-]?(?:id|uuid)$/i.exec(field);
  if (!match) return undefined;
  const word = plain(match[1]!);
  return collections.find((path) => {
    const segment = plain(path.split('/').pop() ?? '');
    return segment === word || singular(segment) === word;
  });
}
