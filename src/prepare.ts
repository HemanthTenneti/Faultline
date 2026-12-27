import { buildBaseline } from './generator/baseline.ts';
import { collectionOf, valueFor } from './generator/context.ts';
import { loadApi } from './loader/index.ts';
import { SchemaRegistry } from './schema/registry.ts';
import { credentialsFor } from './runner/credentials.ts';
import { collectionFor, shapeOf } from './runner/resource-pool.ts';
import { listFields } from './schema/fields.ts';
import type { ApiModel, Credentials, Endpoint, Method, ScanOptions } from './types.ts';

/** The scan was asked for in a way that cannot work. */
export class UsageError extends Error {
  readonly suggestion: string;
  constructor(message: string, suggestion: string) {
    super(message);
    this.suggestion = suggestion;
  }
}

export interface Prepared {
  api: ApiModel;
  registry: SchemaRegistry;
  /** The chosen endpoints, in the order they are scanned. */
  endpoints: Endpoint[];
  /** Create endpoints that are not tested, but may make the records that the chosen ones need. */
  setup: Endpoint[];
  /** Documented ways to delete a record, for clean-up. */
  removers: Endpoint[];
  notTested: string[];
}

export const isRead = (method: Method): boolean => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
/** Whether a test may send this method at all. */
export const allows = (method: Method, { readOnly, methods }: Pick<ScanOptions, 'readOnly' | 'methods'>): boolean => (!readOnly || isRead(method)) && (!methods.length || methods.includes(method));
const paramCount = (path: string): number => path.split('{').length - 1;

/** Why an endpoint is never sent a request, as far as that can be known in advance. */
export function skipReason(endpoint: Endpoint, options: Pick<ScanOptions, 'readOnly'>): string | undefined {
  if (endpoint.unsupported) return endpoint.unsupported;
  if (options.readOnly && endpoint.method !== 'GET' && endpoint.method !== 'HEAD') return 'Not sent, because this is a read-only scan.';
  if (['PUT', 'PATCH', 'DELETE'].includes(endpoint.method) && !endpoint.path.includes('{')) return `Not sent: ${endpoint.method} ${endpoint.path} would change existing data, not a record that this scan made.`;
  return undefined;
}

/** Every documented method of a path. The first is the one that also checks undocumented methods. */
export function pathMethods({ api, endpoints }: Prepared, endpoint: Endpoint, options: Pick<ScanOptions, 'readOnly'>): Method[] {
  const same = (e: Endpoint) => e.path.replace(/\{[^}]+\}/g, '{}') === endpoint.path.replace(/\{[^}]+\}/g, '{}');
  const sent = endpoints.filter((e) => same(e) && !skipReason(e, options)).map((e) => e.method);
  return [...new Set([...sent, ...api.endpoints.filter(same).map((e) => e.method)])];
}

/** Lists and creates first, so that IDs are known; then reads, updates and, deepest first, deletes. */
function scanOrder(endpoints: Endpoint[]): Endpoint[] {
  const words = endpoints.map((e) => e.path.split('/').filter((part) => part && !part.startsWith('{')).pop()?.toLowerCase().replace(/ies$|s$/, '') ?? '');
  /** How many other collections the body names, as "productId" does. Those must exist first. */
  const references = (e: Endpoint) => {
    const text = JSON.stringify(e.body?.schema ?? '').toLowerCase();
    return new Set(words.filter((word) => word.length > 2 && new RegExp(`"${word}[a-z]?[_-]?id"`).test(text))).size;
  };
  const rank = (e: Endpoint): number[] => {
    const depth = paramCount(e.path);
    if (e.method === 'DELETE') return [4, -depth];
    if (e.method === 'PUT' || e.method === 'PATCH') return [3, depth];
    if (isRead(e.method) && e.path.endsWith('}')) return [2, depth];
    return [0, depth, isRead(e.method) ? 0 : 1, references(e)];
  };
  return endpoints
    .map((e, i) => ({ e, key: [...rank(e), 0, 0].slice(0, 4).concat(i) }))
    .sort((a, b) => a.key.map((value, i) => value - b.key[i]!).find((difference) => difference !== 0) ?? 0)
    .map(({ e }) => e);
}

export const matchesPattern = (pattern: string, endpoint: Endpoint): boolean => {
  const regex = new RegExp(`^${pattern.trim().split('*').map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*')}$`, 'i');
  return regex.test(endpoint.id) || regex.test(endpoint.path);
};

/** The create endpoints that make what the chosen endpoints need: parents in the path, records named in the body, and so on. */
function createsFor(chosen: Endpoint[], candidates: Endpoint[], registry: SchemaRegistry, params: Record<string, string>): Endpoint[] {
  const needed = new Set<Endpoint>();
  const queue = [...chosen];
  for (const endpoint of queue) {
    const collections = [...endpoint.path.matchAll(/\{([^}]+)\}/g)].filter(([, name]) => valueFor(params, endpoint.path, name!) === undefined).map(([, name]) => shapeOf(collectionOf(endpoint.path, name!)));
    const built = buildBaseline(endpoint, registry);
    const fields = 'plan' in built ? listFields(endpoint, registry, built.plan.body && 'value' in built.plan.body ? built.plan.body.value : undefined) : [];
    for (const { in: where, label } of fields) {
      const name = label.split('.').pop()!;
      if (where === 'path' || params[name] !== undefined) continue;
      const collection = collectionFor(name, candidates.map((e) => shapeOf(e.path)));
      if (collection !== undefined) collections.push(collection);
    }
    for (const create of candidates) {
      if (!collections.includes(shapeOf(create.path)) || needed.has(create)) continue;
      needed.add(create);
      queue.push(create);
    }
  }
  return [...needed];
}

/** Docs often list an API key as an ordinary parameter too. The login already sends it, so it is not input to test. */
function withoutLoginParams(endpoint: Endpoint, credentials: Credentials): Endpoint {
  const documented = endpoint.security.flat().flatMap((s) => (s.type === 'apiKey' && s.in !== 'cookie' ? [{ in: s.in, name: s.name }] : []));
  const login = [...credentialsFor(endpoint, credentials, 'valid'), ...documented];
  const isLogin = (param: Endpoint['params'][number]) => login.some((c) => c.in === param.in && (c.in === 'header' ? c.name.toLowerCase() === param.name.toLowerCase() : c.name === param.name));
  return endpoint.params.some(isLogin) ? { ...endpoint, params: endpoint.params.filter((p) => !isLogin(p)) } : endpoint;
}

function checkBaseUrl(baseUrl: string): URL {
  const suggestion = 'Pass the address of the API to test, for example --base-url http://localhost:3000';
  if (!baseUrl) throw new UsageError('No base URL was given, so there is nothing to test.', suggestion);
  let url: URL | undefined;
  try {
    url = new URL(baseUrl);
  } catch {
    // Reported below.
  }
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw new UsageError(`"${baseUrl}" is not a web address that starts with http:// or https://.`, suggestion);
  if (url.search || url.hash) throw new UsageError('The base URL must not contain "?" or "#".', suggestion);
  if (url.username || url.password) throw new UsageError('The base URL must not contain a user name or password, because it is shown in the reports.', 'Leave them out of the address and pass them with --basic or FAULTLINE_BASIC, or under "Login" in the browser.');
  return url;
}

/** "id" could mean a user or a shop. Guessing would aim writes at the wrong record. */
function checkAmbiguous(flag: string, values: Record<string, string>, endpoints: Endpoint[]): void {
  for (const name of Object.keys(values).filter((key) => !key.includes(':'))) {
    const collections = new Set(endpoints.filter((e) => e.path.includes(`/{${name}}`)).map((e) => collectionOf(e.path, name)).filter((c) => values[`${c}:${name}`] === undefined));
    if (collections.size > 1) {
      const examples = [...collections].slice(0, 3).map((c) => `${flag} ${c}:${name}=${values[name]}`);
      throw new UsageError(`${flag} ${name} could mean several things here, because "${name}" follows ${[...collections].slice(0, 5).join(', ')}.`, `Say which one, for example ${examples.join(' or ')}`);
    }
  }
}

/** Reads the documentation and checks the options. Sends nothing to the API under test. */
export async function prepare(options: ScanOptions): Promise<Prepared> {
  const base = checkBaseUrl(options.baseUrl);
  const loaded = await loadApi(options.docs);
  const api: ApiModel = { ...loaded, warnings: [...loaded.warnings] };

  if (options.readOnly && (options.createTestData || options.cleanUp)) {
    throw new UsageError('A read-only scan cannot create or delete records.', 'Leave out --read-only, or leave out --create-test-data and --clean-up.');
  }

  const kept = api.endpoints.filter((e) => !options.exclude.some((p) => matchesPattern(p, e)));
  const matching = kept.filter((e) => !options.include.length || options.include.some((p) => matchesPattern(p, e)));
  const chosen = matching.filter((e) => !options.methods.length || options.methods.includes(e.method));
  if (matching.length && !chosen.length) {
    throw new UsageError(`No endpoint uses ${options.methods.join(' or ')}, so nothing is left after --method and --exclude-method.`, `The docs use ${[...new Set(matching.map((e) => e.method))].join(', ')}.`);
  }
  if (!chosen.length) {
    throw api.endpoints.length
      ? new UsageError('No endpoint is left after --include and --exclude.', `Patterns are matched against "GET /users" or "/users", with * for any text. The docs list, for example, "${api.endpoints[0]!.id}".`)
      : new UsageError('The documentation lists no endpoints.', 'Check that it is the right document, or pass the spec itself.');
  }
  const registry = new SchemaRegistry(api.document);
  const setup = options.createTestData ? createsFor(chosen, kept.filter((e) => e.method === 'POST' && !e.unsupported && !chosen.includes(e)), registry, options.params) : [];
  checkAmbiguous('--param', options.params, [...chosen, ...setup]);
  checkAmbiguous('--other-id', options.otherIds, chosen);

  const prefixes = api.servers.flatMap((server) => {
    try {
      return [new URL(server, 'http://localhost').pathname.replace(/\/$/, '')];
    } catch {
      return [];
    }
  });
  const path = base.pathname.replace(/\/$/, '');
  if (prefixes.length && prefixes.every((prefix) => prefix && !path.endsWith(prefix))) api.warnings.push(`The docs say the API is under "${prefixes[0]}", but the base URL does not end with it. If most requests give 404, use ${options.baseUrl.replace(/\/$/, '')}${prefixes[0]}`);

  const notTested: string[] = [];
  if (options.retest) notTested.push('Everything that passed last time. Only the cases that failed were sent again, with one valid request per endpoint.');
  const left = api.endpoints.length - chosen.length;
  if (left) notTested.push(`${left} endpoint${left === 1 ? '' : 's'} left out by --include, --exclude or --method.`);
  if (options.readOnly) notTested.push('Requests that change data, because this is a read-only scan.');
  if (!Object.keys(options.otherIds).length && chosen.some((e) => e.method === 'GET' && e.auth === 'required' && e.path.includes('{'))) {
    notTested.push("Whether one user can read another user's records. To test it, pass the ID of a record that the credentials should not reach, with --other-id.");
  }
  const ready = (endpoints: Endpoint[]) => endpoints.map((e) => withoutLoginParams(e, options.credentials));
  return {
    api,
    registry,
    endpoints: scanOrder(ready(chosen)),
    setup: scanOrder(ready(setup)),
    removers: ready(kept.filter((e) => e.method === 'DELETE' && e.path.endsWith('}') && !e.unsupported)),
    notTested,
  };
}
