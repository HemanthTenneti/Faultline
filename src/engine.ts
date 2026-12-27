import { caseKey, failedCases } from './compare.ts';
import { buildBaseline } from './generator/baseline.ts';
import { generateCases } from './generator/index.ts';
import { loadApi } from './loader/index.ts';
import { allows, isRead, pathMethods, prepare, skipReason } from './prepare.ts';
import { buildRequest } from './runner/http.ts';
import { Scanner, type Sleep } from './scanner.ts';
import { fill } from './schema/sample.ts';
import type { ApiModel, DocsInput, Endpoint, Plan, RequestPlan, ScanEvent, ScanOptions, ScanResult } from './types.ts';

export { LoaderError } from './loader/index.ts';
export { UsageError } from './prepare.ts';

/** Reads documentation. Sends nothing to the API itself. */
export const inspect = (docs: DocsInput): Promise<ApiModel> => loadApi(docs);

/** Lists every request a scan would send, without sending any. */
export async function plan(options: ScanOptions): Promise<Plan> {
  const prepared = await prepare(options);
  const again = options.retest && failedCases(options.retest);
  let n = 0;
  const show = (endpoint: Endpoint, name: string, generator: string, request: RequestPlan, note?: string) => {
    const { shown, curl } = buildRequest(fill(request, ++n), endpoint, options.baseUrl, options.credentials);
    return { name, generator, request: shown, curl, ...(note ? { note } : {}) };
  };
  const setup = prepared.setup.map((endpoint) => {
    const built = buildBaseline(endpoint, prepared.registry);
    if ('reason' in built) return { id: endpoint.id, skipped: built.reason, omitted: 0, cases: [] };
    return { id: endpoint.id, omitted: 0, cases: [show(endpoint, 'create test data', 'setup', built.plan, 'Only creates records for the other tests. It may be sent more than once.')] };
  });
  const endpoints = prepared.endpoints.map((endpoint) => {
    const skipped = skipReason(endpoint, options);
    if (skipped) return { id: endpoint.id, skipped, omitted: 0, cases: [] };
    const built = buildBaseline(endpoint, prepared.registry);
    if ('reason' in built) return { id: endpoint.id, skipped: built.reason, omitted: 0, cases: [] };
    const { cases, omitted } = generateCases(endpoint, built.plan, { registry: prepared.registry, pathMethods: pathMethods(prepared, endpoint, options), otherIds: options.otherIds, maxCases: options.maxCases });
    const note = !endpoint.path.includes('{') ? undefined : isRead(endpoint.method) ? 'The ID is an example. A real scan uses one it finds in the API.' : 'The ID is an example. A real scan uses a record it made itself, or one given with --param.';
    const sent = cases.filter((c) => allows(c.request.method, options) && (!again || again.has(caseKey(endpoint.id, c))));
    return { id: endpoint.id, omitted: again ? 0 : omitted, cases: [show(endpoint, 'valid request', 'baseline', built.plan, note), ...sent.map((c) => show(endpoint, c.name, c.generator, c.request, note))] };
  });
  return { api: prepared.api, endpoints: [...setup, ...endpoints] };
}

/** Runs a scan. Problems with the API become part of the result; only bad options and unreadable docs throw. */
export async function scan(options: ScanOptions, onEvent: (event: ScanEvent) => void = () => {}, signal?: AbortSignal, { sleep }: { sleep?: Sleep } = {}): Promise<ScanResult> {
  return new Scanner(await prepare(options), options, onEvent, signal, sleep).run();
}
