import type { Endpoint, RequestPlan } from '../types.ts';
import type { SchemaRegistry } from '../schema/registry.ts';
import { sample } from '../schema/sample.ts';
import { toEntries } from '../schema/wire.ts';

export interface BaselineOptions {
  /** Leave optional body fields out. */
  requiredOnly?: boolean;
  /** Use the documented examples word for word. */
  documented?: boolean;
}

export const FORM = 'application/x-www-form-urlencoded';

/** The valid request that every failure case is a small change to. */
export function buildBaseline(endpoint: Endpoint, registry: SchemaRegistry, options: BaselineOptions = {}): { plan: RequestPlan } | { reason: string } {
  const plan: RequestPlan = { method: endpoint.method, path: endpoint.path, pathParams: {}, query: [], headers: {}, credentials: 'valid' };
  for (const param of endpoint.params) {
    // Optional filters would hide records whose IDs are needed later.
    if (!param.required && !(options.documented && param.example !== undefined)) continue;
    const built = sample(param.schema, registry, { name: param.name, documented: true, ...(param.example === undefined ? {} : { example: param.example }) });
    if ('reason' in built) return { reason: `No valid value could be built for "${param.name}": ${built.reason}.` };
    const entries = toEntries(param, built.value);
    if (param.in === 'path') plan.pathParams[param.name] = { value: entries[0]?.[1] ?? '' };
    else if (param.in === 'query') plan.query.push(...entries);
    else plan.headers[param.name] = entries[0]?.[1] ?? '';
  }
  if (endpoint.body && (endpoint.body.required || !options.requiredOnly)) {
    const { schema, mediaType, example } = endpoint.body;
    const built = sample(schema, registry, { requiredOnly: options.requiredOnly ?? false, documented: options.documented ?? false, ...(example === undefined ? {} : { example }) });
    if ('reason' in built) return { reason: `No valid body could be built: ${built.reason}.` };
    plan.body = { kind: mediaType === FORM ? 'form' : 'json', mediaType, value: built.value };
  }
  return { plan };
}
