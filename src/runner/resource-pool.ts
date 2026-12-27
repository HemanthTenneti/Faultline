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

const paramsOf = (path: string): string[] => [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name!);
/** "/users/{userId}/orders" and "/users/{id}/orders" are the same collection. */
const shapeOf = (path: string): string => path.replace(/\{[^}]+\}/g, '{}').replace(/\/$/, '');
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

  /** Takes the IDs out of a successful list or create response. */
  learn(endpoint: Endpoint, pathValues: Record<string, string>, response: ReceivedResponse): void {
    const created = endpoint.method === 'POST';
    if (response.status < 200 || response.status >= 300 || !(created || (endpoint.method === 'GET' && !endpoint.path.endsWith('}')))) return;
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
    else if (list && !created) ids = list.slice(0, 20).map((item) => this.#idOf(item, collection));
    else ids = [own ?? inside.map((v) => this.#idOf(v, collection)).find((id) => id !== undefined)];
    const location = response.headers.location?.split(/[?#]/)[0]?.split('/').filter(Boolean).pop();
    if (created && ids[0] === undefined && location) ids = [decoded(location)];

    const records = this.#records.get(collection) ?? [];
    const parents = paramsOf(endpoint.path).map((name) => pathValues[name] ?? '');
    for (const id of ids) {
      if (id === undefined || records.some((r) => r.id === id && r.parents.join() === parents.join())) continue;
      records.push({ id, created, parents });
    }
    this.#records.set(collection, records);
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
    const records = this.#records.get(shapeOf(path.slice(0, path.indexOf(`/{${last}}`)))) ?? [];
    const at = records.findIndex((r) => String(r.id) === values[last] && names.every((name, i) => r.parents[i] === values[name]));
    if (at >= 0) records.splice(at, 1);
  }

  /** An ID for a field named after another collection: "productId" for "/products". */
  reference(field: string): string | number | undefined {
    if (this.#params[field] !== undefined) return this.#params[field];
    const collection = this.collectionFor(field, [...this.#records.keys()]);
    const records = collection === undefined ? [] : this.#records.get(collection)!;
    return (records.find((r) => r.created) ?? records[0])?.id;
  }

  /** Which of `collections` a field such as "productId" points to. */
  collectionFor(field: string, collections: string[]): string | undefined {
    const match = /^(.+?)[_-]?(?:id|uuid)$/i.exec(field);
    if (!match) return undefined;
    const word = plain(match[1]!);
    return collections.find((path) => {
      const segment = plain(path.split('/').pop() ?? '');
      return segment === word || singular(segment) === word;
    });
  }
}
