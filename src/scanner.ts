import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { buildBaseline, type BaselineOptions } from './generator/baseline.ts';
import { createContext, looksLikeId, typeOf } from './generator/context.ts';
import { generateCases } from './generator/index.ts';
import { caseKey, failedCases } from './compare.ts';
import { judge } from './judge/index.ts';
import { expectedFor, explain } from './judge/explain.ts';
import { allows, isRead, pathMethods, skipReason, type Prepared } from './prepare.ts';
import { summarise } from './reporter/summary.ts';
import { hasCredentials, secretsOf } from './runner/credentials.ts';
import { buildRequest, send, type BuiltRequest } from './runner/http.ts';
import { RateLimiter } from './runner/rate-limiter.ts';
import { redactResponse, redactText } from './runner/redact.ts';
import { ResourcePool, shapeOf, type MadeRecord } from './runner/resource-pool.ts';
import { fill } from './schema/sample.ts';
import type { CaseResult, Endpoint, EndpointResult, Exchange, Finding, Outcome, Leftover, ReceivedResponse, RequestPlan, ScanEvent, ScanOptions, ScanResult, SentRequest, TestCase, TestData } from './types.ts';

const EXCERPT = 4096;
const FAILURES_BEFORE_CHECK = 3;
const MAX_WAIT_MS = 30_000;

export type Sleep = (ms: number) => Promise<void>;
class Stopped extends Error {}
class NotSent extends Error {}

interface State {
  endpoint: Endpoint;
  result: EndpointResult;
  /** The valid request that worked. */
  plan?: RequestPlan;
  /** Set when the valid request was refused: passing cases then prove little. */
  doubt?: string;
  /** Statuses and mismatches already reported for this endpoint. */
  reported: Set<string>;
}

export class Scanner {
  readonly #prepared: Prepared;
  readonly #options: ScanOptions;
  readonly #emit: (event: ScanEvent) => void;
  readonly #signal: AbortSignal | undefined;
  readonly #sleep: Sleep;
  readonly #limiter: RateLimiter;
  readonly #pool: ResourcePool;
  readonly #secrets: string[];
  /** Keeps values of separate scans apart: "f" and three random hex digits. */
  readonly #tag = `f${randomBytes(2).toString('hex').slice(1)}`;
  readonly #states: State[];
  /** Set for a retest: the only cases to send. */
  readonly #again: Set<string> | undefined;
  /** Endpoints that are only used to create records. */
  readonly #setup: State[];
  /** Creates that were accepted, or may have been, without showing which record they made. */
  readonly #unclear = new Map<string, string>();
  /** Clean-up goes on after a scan is cancelled. */
  #cleaning = false;
  readonly #missing = new Map<string, boolean>();
  #counter = 0;
  /** Requests in a row that got no answer. */
  #silent: { state: State; testCase: TestCase; result: CaseResult }[] = [];
  /** How often the API went quiet and came back. */
  #lost = 0;
  #everAnswered = false;
  #lastGood: SentRequest | undefined;

  constructor(prepared: Prepared, options: ScanOptions, emit: (event: ScanEvent) => void, signal?: AbortSignal, sleep?: Sleep) {
    this.#prepared = prepared;
    this.#options = options;
    this.#emit = emit;
    this.#signal = signal;
    this.#sleep = sleep ?? ((ms) => delay(ms, undefined, signal && !this.#cleaning ? { signal } : {}));
    this.#limiter = new RateLimiter(options.rate);
    this.#pool = new ResourcePool(prepared.api.endpoints, options.params);
    this.#secrets = secretsOf(options.credentials);
    const toState = (endpoint: Endpoint): State => ({ endpoint, reported: new Set<string>(), result: { endpoint, baseline: 'skipped', cases: [], omittedCases: 0 } });
    this.#states = prepared.endpoints.map(toState);
    this.#setup = prepared.setup.map(toState);
    this.#again = options.retest && failedCases(options.retest);
  }

  async run(): Promise<ScanResult> {
    const startedAt = new Date();
    const { api, notTested } = this.#prepared;
    this.#emit({ type: 'started', endpoints: this.#states.map((s) => s.endpoint.id) });
    let stoppedEarly: string | undefined;
    const later: { state: State; cases: TestCase[] }[] = [];
    const setup: TestData['setup'] = [];
    try {
      for (const state of this.#setup) setup.push(await this.#createTestData(state));
      for (const state of this.#states) {
        const authCases = await this.#endpoint(state);
        if (authCases.length) later.push({ state, cases: authCases });
      }
      // Last, in case the API locks an account after bad credentials.
      for (const { state, cases } of later) for (const testCase of cases) await this.#case(state, testCase);
    } catch (error) {
      if (!(error instanceof Stopped) && !this.#signal?.aborted) throw error;
      stoppedEarly = this.#signal?.aborted ? 'The scan was cancelled.' : (error as Error).message;
    }

    const testData: TestData | undefined = this.#options.createTestData || this.#options.cleanUp ? { setup, ...(this.#options.cleanUp ? { cleanUp: await this.#cleanUp() } : {}) } : undefined;

    for (const { result } of this.#states) if (stoppedEarly && result.baseline === 'skipped' && !result.note) result.note = 'Not reached before the scan stopped.';
    const endpoints = this.#states.map((s) => s.result);
    const { document: _document, endpoints: _endpoints, ...about } = api;
    const result: ScanResult = {
      schemaVersion: 1,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      baseUrl: this.#options.baseUrl,
      api: about,
      endpoints,
      notTested,
      ...(stoppedEarly ? { stoppedEarly } : {}),
      credentialsRefused: this.#credentialsRefused(),
      ...(testData ? { testData } : {}),
      summary: summarise(endpoints),
    };
    this.#emit({ type: 'finished', result });
    return result;
  }

  #credentialsRefused(): boolean {
    if (!hasCredentials(this.#options.credentials)) return false;
    const answers = this.#states.filter((s) => s.endpoint.auth === 'required' || s.endpoint.auth === 'unknown').flatMap((s) => s.result.cases.filter((c) => c.generator === 'baseline' && c.response).map((c) => c.response!.status));
    return answers.length > 0 && answers.every((status) => status === 401 || status === 403);
  }

  /** Sends only the valid create request, so that later tests have a record. */
  async #createTestData(state: State): Promise<TestData['setup'][number]> {
    const { id } = state.endpoint;
    const first = this.#baseline(state.endpoint, {});
    if ('reason' in first) return { id, problem: first.reason };
    const { testCase, exchange } = await this.#validRequest(state, first);
    const status = exchange.response?.status ?? 0;
    if (status < 200 || status >= 300) return { id, problem: status ? `It was refused with ${status}.` : 'It got no answer.' };
    state.plan = testCase.request;
    state.result.baseline = 'passed';
    return { id };
  }

  /** Deletes what the scan made, newest first, so that a record goes before the ones it refers to. */
  async #cleanUp(): Promise<NonNullable<TestData['cleanUp']>> {
    this.#cleaning = true;
    const left: Leftover[] = [];
    let waiting: { record: MadeRecord; remover: Endpoint; what: string; why: string }[] = [];
    for (const record of this.#pool.made()) {
      const shape = `${record.collection}/{}`;
      const known = this.#prepared.api.endpoints.filter((e) => shapeOf(e.path) === shape);
      const remover = this.#prepared.removers.find((e) => shapeOf(e.path) === shape);
      const what = record.values.reduce((path, value) => path.replace('{}', () => value), shape);
      if (remover) waiting.push({ record, remover, what, why: '' });
      else if (known.length) left.push({ what, why: known.some((e) => e.method === 'DELETE' && !e.unsupported) ? 'its DELETE endpoint was excluded from the scan' : 'the docs list no DELETE that Faultline can send for it' });
      // The answer to a login or a calculation has an ID as well.
      else this.#unclear.set(`POST ${this.#prepared.api.endpoints.find((e) => e.method === 'POST' && shapeOf(e.path) === record.collection)?.path ?? record.collection}`, 'it was accepted, and the docs show no way to remove what it may have made');
    }
    this.#emit({ type: 'cleaning', records: waiting.length });

    let removed = 0;
    let silent = 0;
    // A second round, because a refusal may be about a record that is gone by then.
    for (let round = 0; round < 2; round++) {
      const failed: typeof waiting = [];
      for (const item of waiting) {
        if (silent >= FAILURES_BEFORE_CHECK) {
          failed.push({ ...item, why: item.why || 'the API had stopped answering' });
          continue;
        }
        const { status, why } = await this.#remove(item.remover, item.record);
        silent = status || !why.startsWith('no answer') ? 0 : silent + 1;
        // Deleting a parent often deletes what is in it. A 404 on the first try may also mean that the ID was not the right one.
        const goneSince = status === 404 && round > 0 && !item.why.includes('404');
        if ((status >= 200 && status < 300) || status === 410 || goneSince) removed++;
        else failed.push({ ...item, why: status === 404 ? `${why}, so it is gone already or has another ID` : why });
      }
      waiting = failed;
    }
    left.push(...waiting.map(({ what, why }) => ({ what, why })), ...[...this.#unclear].map(([what, why]) => ({ what, why })));
    return { removed, left };
  }

  async #remove(endpoint: Endpoint, { values }: MadeRecord): Promise<{ status: number; why: string }> {
    const built = buildBaseline(endpoint, this.#prepared.registry);
    if ('reason' in built) return { status: 0, why: `its DELETE could not be built. ${built.reason}` };
    const names = [...endpoint.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name!);
    const plan = { ...built.plan, pathParams: Object.fromEntries(names.map((name, i) => [name, { value: values[i] ?? '' }])) };
    const { response, error } = await this.#send(buildRequest(fill(plan, ++this.#counter, this.#tag), endpoint, this.#options.baseUrl, this.#options.credentials));
    return response ? { status: response.status, why: `its DELETE was answered with ${response.status}` } : { status: 0, why: `no answer to its DELETE (${redactText(error?.message ?? 'unknown reason', this.#secrets)})` };
  }

  /** Scans one endpoint. Returns its auth cases, which run at the end of the scan. */
  async #endpoint(state: State): Promise<TestCase[]> {
    const { endpoint, result } = state;
    const skip = (note: string): TestCase[] => {
      result.note = note;
      this.#emit({ type: 'endpoint', id: endpoint.id, plannedCases: 0 });
      return [];
    };
    const reason = skipReason(endpoint, this.#options);
    if (reason) return skip(reason);

    const first = this.#baseline(endpoint, {});
    if ('reason' in first) return skip(first.reason);
    const { testCase, outcome, exchange, guessedId } = await this.#validRequest(state, first);
    const status = exchange.response?.status ?? 0;
    const passed = status >= 200 && status < 300;
    const refused = status === 401 || status === 403;
    result.baseline = passed ? 'passed' : 'failed';
    state.plan = testCase.request;

    if (!passed) {
      state.doubt = 'The valid request failed, so passing this case means little.';
      if (guessedId && status === 404) {
        result.note = 'No real ID was known, so a made-up one was used and not found. Pass one with --param to test this endpoint properly.';
        this.#withdraw(outcome, 'baseline-failed', result.note);
      } else if (refused) {
        result.note = hasCredentials(this.#options.credentials) ? `The supplied credentials were refused (${status}), so only access was tested.` : `This endpoint needs credentials (it answered ${status}), so only access was tested. Supply them to test the rest.`;
        if (!hasCredentials(this.#options.credentials)) this.#withdraw(outcome, 'baseline-failed', result.note);
      } else if (status >= 300 && status < 400) {
        result.note = `The valid request was redirected to ${redactText(exchange.response!.headers.location ?? 'another address', this.#secrets)}. Check the base URL.`;
      } else if (status >= 500) {
        result.note = 'The valid request itself crashes, so nothing else was tried.';
      } else if (!status) {
        result.note = 'The valid request got no answer, so nothing else was tried.';
      } else {
        result.note = `The valid request was refused with ${status}, so the results below mean little. The docs may leave out a rule.`;
      }
    }

    const { cases: possible, omitted } = generateCases(endpoint, testCase.request, { registry: this.#prepared.registry, pathMethods: pathMethods(this.#prepared, endpoint, this.#options), otherIds: this.#options.otherIds, maxCases: this.#options.maxCases });
    const again = this.#again;
    const cases = again ? possible.filter((c) => again.has(caseKey(endpoint.id, c))) : possible;
    const dead = !status || status >= 500;
    const auth = dead ? [] : cases.filter((c) => c.generator === 'auth');
    const now = dead || refused ? [] : cases.filter((c) => c.generator !== 'auth' && allows(c.request.method, this.#options));
    result.omittedCases = dead || refused || again ? 0 : omitted;
    this.#emit({ type: 'endpoint', id: endpoint.id, plannedCases: 1 + now.length + auth.length });
    this.#record(state, outcome);

    for (const next of now) {
      const before = this.#lost;
      await this.#case(state, next);
      if (this.#lost > before) {
        for (const rest of now.slice(now.indexOf(next) + 1)) this.#record(state, this.#inconclusive(state, rest, 'Not sent, because the API had just stopped answering several requests in a row.'));
        break;
      }
    }
    return auth;
  }

  /** Sends the valid request. If it is refused, tries again with less, then with the documented examples. */
  async #validRequest(state: State, first: { plan: RequestPlan; guessedId: boolean }): Promise<{ testCase: TestCase; outcome: CaseResult; exchange: Exchange; guessedId: boolean }> {
    const attempt = async (built: { plan: RequestPlan; guessedId: boolean }) => {
      const testCase: TestCase = { id: `${state.endpoint.id} baseline`, name: 'valid request', generator: 'baseline', expect: 'accept', request: built.plan };
      // Only what the kept attempt showed counts as reported.
      const reported = (state.reported = new Set<string>());
      return { testCase, guessedId: built.guessedId, reported, ...(await this.#perform(state, testCase)) };
    };
    let best = await attempt(first);
    for (const options of [{ requiredOnly: true }, { documented: true }]) {
      // A made-up reference to another record is often refused with 404 or 409.
      if (![400, 404, 409, 422].includes(best.exchange.response?.status ?? 0)) break;
      const built = this.#baseline(state.endpoint, options);
      if ('reason' in built || JSON.stringify(built.plan) === JSON.stringify(first.plan)) continue;
      const next = await attempt(built);
      const status = next.exchange.response?.status ?? 0;
      if (status >= 200 && status < 300) best = next;
    }
    state.reported = best.reported;
    return best;
  }

  /** A valid request with real IDs, as far as they are known. */
  #baseline(endpoint: Endpoint, options: BaselineOptions): { plan: RequestPlan; guessedId: boolean } | { reason: string } {
    const { registry } = this.#prepared;
    const built = buildBaseline(endpoint, registry, options);
    if ('reason' in built) return built;
    let plan = built.plan;
    const generatorOptions = { registry, pathMethods: [], otherIds: {} };
    const own = !isRead(endpoint.method);
    let guessedId = false;

    if (endpoint.path.includes('{')) {
      const values = this.#pool.pathFor(endpoint, own);
      if (values) plan = { ...plan, pathParams: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value, fromPool: true }])) };
      else if (own) return { reason: `Not sent: this scan made no record that it could safely use here. ${this.#leavesOutCreate(endpoint) ? 'Let it make one with --create-test-data, or pass' : 'Pass'} the ID of a test record with --param.` };
      else guessedId = createContext(endpoint, plan, generatorOptions, () => {}).fields.some((f) => f.in === 'path' && (looksLikeId(f) || !(f.schema as Record<string, unknown>).enum));
    }

    for (const field of createContext(endpoint, plan, generatorOptions, () => {}).fields) {
      const name = field.label.split('.').pop()!;
      const type = typeOf(field);
      if (field.in === 'path' || !type || type === 'object' || type === 'array' || name.endsWith(']')) continue;
      const given = this.#options.params[name] !== undefined;
      if (!given && !this.#isPresent(plan, field.in, field.pointer, field.label)) continue;
      const id = this.#pool.reference(name);
      if (id === undefined) continue;
      const value = type === 'string' ? String(id) : type === 'boolean' ? String(id) === 'true' : Number(id);
      if (Number.isNaN(value)) continue;
      plan = createContext(endpoint, plan, generatorOptions, () => {}).set(field, value);
    }
    return { plan, guessedId };
  }

  /** Whether the docs have a create request for this kind of record that the options left out. */
  #leavesOutCreate(endpoint: Endpoint): boolean {
    const collection = shapeOf(endpoint.path.slice(0, endpoint.path.lastIndexOf('/{')));
    return !this.#options.createTestData && this.#prepared.api.endpoints.some((e) => e.method === 'POST' && shapeOf(e.path) === collection) && !this.#states.some((s) => s.endpoint.method === 'POST' && shapeOf(s.endpoint.path) === collection);
  }

  #isPresent(plan: RequestPlan, where: string, pointer: string, label: string): boolean {
    if (where === 'query') return plan.query.some(([name]) => name === label);
    if (where === 'header') return label in plan.headers;
    if (!plan.body || plan.body.kind === 'raw') return false;
    return pointer.split('/').slice(1).reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], plan.body.value) !== undefined;
  }

  async #case(state: State, testCase: TestCase): Promise<void> {
    const { outcome } = await this.#perform(state, testCase);
    this.#record(state, outcome);
  }

  #record(state: State, result: CaseResult): void {
    state.result.cases.push(result);
    this.#emit({ type: 'case', endpointId: state.endpoint.id, result });
  }

  #inconclusive(state: State, testCase: TestCase, note: string): CaseResult {
    const built = buildRequest(fill(testCase.request, 0, this.#tag), state.endpoint, this.#options.baseUrl, this.#options.credentials);
    return { caseId: testCase.id, name: testCase.name, generator: testCase.generator, request: built.shown, curl: built.curl, outcome: 'inconclusive', note, findings: [] };
  }

  /** Takes back a finding that turned out to have an ordinary cause. */
  #withdraw(result: CaseResult, kind: Finding['kind'], note: string): void {
    result.findings = result.findings.filter((f) => f.kind !== kind);
    if (!result.findings.length) Object.assign(result, { outcome: 'inconclusive', note });
  }

  /** Sends one case, judges it, and sends it again if the API crashed. */
  async #perform(state: State, testCase: TestCase): Promise<{ outcome: CaseResult; exchange: Exchange }> {
    const { endpoint } = state;
    let sent: { exchange: Exchange; built: BuiltRequest };
    try {
      sent = await this.#exchange(endpoint, testCase.request);
    } catch (error) {
      if (!(error instanceof NotSent)) throw error;
      const outcome = this.#inconclusive(state, testCase, error.message);
      return { outcome, exchange: { request: outcome.request, error: { kind: 'not-sent', message: error.message } } };
    }
    let { exchange } = sent;
    const { built } = sent;
    const judgement = judge(testCase, exchange, endpoint, this.#prepared.registry);
    let { verdict, note, findings } = judgement;

    if ((exchange.response?.status ?? 0) >= 500 && verdict === 'fail') {
      const again = await this.#exchange(endpoint, testCase.request).catch((error: unknown) => {
        if (error instanceof NotSent) return undefined;
        throw error;
      });
      const status = again?.exchange.response?.status ?? 500;
      if (status < 500) {
        findings = findings.map((f) => (f.kind === 'server-error' ? { ...f, status: 'needs-review', explanation: `${f.explanation} It did not happen again when the same request was repeated.` } : f));
        // The endpoint does work, so a crash that came and went should not end its test.
        if (testCase.generator === 'baseline') exchange = again!.exchange;
      }
    }

    // One undocumented status or wrong field shows up in many cases. Say it once.
    findings = findings.filter((f) => {
      if (!['undocumented-status', 'contract-mismatch', 'leak'].includes(f.kind)) return true;
      const key = `${f.kind} ${exchange.response?.status} ${f.kind === 'leak' ? f.evidence : f.explanation}`;
      return !state.reported.has(key) && state.reported.add(key);
    });
    let outcome: Outcome = findings.length ? 'fail' : verdict;
    if (state.doubt && testCase.generator !== 'baseline') {
      findings = findings.filter((f) => f.kind !== 'over-strict');
      if (outcome === 'pass' || (outcome === 'fail' && !findings.length)) [outcome, note] = ['inconclusive', state.doubt];
    }

    const response = exchange.response && this.#excerpt(redactResponse(exchange.response, this.#secrets), findings.find((f) => f.evidence)?.evidence);
    const result: CaseResult = {
      caseId: testCase.id,
      name: testCase.name,
      generator: testCase.generator,
      request: built.shown,
      curl: built.curl,
      ...(response ? { response } : {}),
      ...(exchange.error ? { error: redactText(exchange.error.message, this.#secrets) } : {}),
      outcome,
      ...(note && outcome === 'inconclusive' ? { note: redactText(note, this.#secrets) } : {}),
      findings: findings.map((f) => ({ ...f, explanation: redactText(f.explanation, this.#secrets), ...(f.evidence ? { evidence: redactText(f.evidence, this.#secrets) } : {}) })),
    };
    await this.#watch(state, testCase, result, exchange);
    return { outcome: result, exchange };
  }

  #excerpt(response: ReceivedResponse, evidence?: string): ReceivedResponse {
    if (response.body.length <= EXCERPT) return response;
    const at = evidence ? Math.max(0, response.body.indexOf(evidence)) : 0;
    const start = Math.max(0, Math.min(at - EXCERPT / 4, response.body.length - EXCERPT));
    return { ...response, body: response.body.slice(start, start + EXCERPT), truncated: true };
  }

  /** Notices when the API stops answering, and stops the scan if it stays silent. */
  async #watch(state: State, testCase: TestCase, result: CaseResult, exchange: Exchange): Promise<void> {
    if (exchange.response) {
      this.#everAnswered = true;
      this.#silent = [];
      return;
    }
    if (exchange.error?.kind === 'not-sent') return;
    this.#silent.push({ state, testCase, result });
    if (this.#silent.length < FAILURES_BEFORE_CHECK && this.#everAnswered) return;
    if (await this.#isAlive()) {
      this.#silent = [];
      this.#lost++;
      return;
    }

    if (!state.result.cases.includes(result)) state.result.cases.push(result);
    // Only the first request that failed says something. The rest met an API that was already down.
    for (const each of this.#silent) this.#withdraw(each.result, 'no-response', 'The API had stopped answering.');
    if (!this.#everAnswered) throw new Stopped(`Could not reach the API at ${this.#options.baseUrl} (${exchange.error?.message ?? 'no answer'}).`);
    const first = this.#silent[0]!;
    first.result.findings = [{ kind: 'api-down', severity: 'high', status: 'needs-review', explanation: explain('api-down', first.testCase, first.state.endpoint, 0), expected: expectedFor('no-crash') }];
    first.result.outcome = 'fail';
    delete first.result.note;
    throw new Stopped(`The API stopped answering during ${first.state.endpoint.id}, so the scan could not go on.`);
  }

  async #isAlive(): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      if (i) await this.#sleep(2500);
      this.#stopIfCancelled();
      if (this.#lastGood) {
        if ((await send(this.#lastGood, { timeoutMs: this.#options.timeoutMs })).response) return true;
      } else if (await canConnect(new URL(this.#options.baseUrl))) return true;
    }
    return false;
  }

  #stopIfCancelled(): void {
    if (this.#signal?.aborted && !this.#cleaning) throw new Stopped('The scan was cancelled.');
  }

  /** Points a request at a record that is safe to use and still exists, then sends it. */
  async #exchange(endpoint: Endpoint, plan: RequestPlan, depth = 0): Promise<{ exchange: Exchange; built: BuiltRequest }> {
    const target = await this.#aim(endpoint, plan, depth);
    const filled = fill(target, ++this.#counter, this.#tag);
    const built = buildRequest(filled, endpoint, this.#options.baseUrl, this.#options.credentials);
    const exchange = await this.#send(built);

    const status = exchange.response?.status ?? 0;
    if (plan.method === endpoint.method && status >= 200 && status < 300) {
      const values = Object.fromEntries(Object.entries(filled.pathParams).map(([name, { value }]) => [name, value]));
      const learned = this.#pool.learn(endpoint, values, exchange.response!);
      if (plan.method === 'POST' && !learned) this.#unclear.set(endpoint.id, 'it was accepted without an ID in the answer, so there is no way to remove what it may have made');
      if (plan.method === 'DELETE') this.#pool.forget(endpoint.path, values);
      if (plan.method === 'GET' && plan.credentials === 'valid') this.#lastGood ??= built.request;
    }
    return { exchange, built };
  }

  async #aim(endpoint: Endpoint, plan: RequestPlan, depth: number): Promise<RequestPlan> {
    const params = Object.values(plan.pathParams);
    if (!params.length) return plan;
    const write = !isRead(plan.method);
    if (params.every((p) => p.fromPool)) {
      const values = this.#pool.pathFor(endpoint, write) ?? (write ? await this.#replenish(endpoint, depth) : undefined);
      if (values) return { ...plan, pathParams: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value, fromPool: true }])) };
      if (write) throw new NotSent('Not sent: the records this scan made are used up, and no new one could be made.');
      return plan;
    }
    if (write && !(await this.#doesNotExist(endpoint, plan))) throw new NotSent('Not sent: Faultline only writes to an unusual ID after a GET has shown that it does not exist.');
    return plan;
  }

  /** Makes a new record with the collection's own create request. */
  async #replenish(endpoint: Endpoint, depth: number): Promise<Record<string, string> | undefined> {
    const collection = shapeOf(endpoint.path.slice(0, endpoint.path.lastIndexOf('/{')));
    const create = [...this.#setup, ...this.#states].find((s) => s.endpoint.method === 'POST' && shapeOf(s.endpoint.path) === collection && s.result.baseline === 'passed');
    if (!create?.plan || depth > 2) return undefined;
    await this.#exchange(create.endpoint, create.plan, depth + 1);
    return this.#pool.pathFor(endpoint, true);
  }

  async #doesNotExist(endpoint: Endpoint, plan: RequestPlan): Promise<boolean> {
    if (!allows('GET', this.#options)) return false;
    const probe: RequestPlan = { method: 'GET', path: plan.path, pathParams: plan.pathParams, query: [], headers: {}, credentials: 'valid' };
    const built = buildRequest(fill(probe, 0, this.#tag), endpoint, this.#options.baseUrl, this.#options.credentials);
    let missing = this.#missing.get(built.request.url);
    if (missing === undefined) {
      missing = (await this.#send(built)).response?.status === 404;
      this.#missing.set(built.request.url, missing);
    }
    return missing;
  }

  async #send(built: BuiltRequest): Promise<Exchange> {
    const signal = this.#cleaning ? undefined : this.#signal;
    for (let attempt = 0; ; attempt++) {
      this.#stopIfCancelled();
      await this.#limiter.wait(signal);
      const exchange = await send(built.request, { timeoutMs: this.#options.timeoutMs, ...(built.padTo ? { padTo: built.padTo } : {}), ...(signal ? { signal } : {}) });
      if (signal?.aborted && built.request.method === 'POST') this.#unclear.set(`POST ${new URL(built.request.url).pathname}`, 'the scan was cancelled before its answer was read, so it may have made a record');
      this.#stopIfCancelled();
      if (exchange.response?.status !== 429 || attempt === 2) return exchange;
      const asked = exchange.response.headers['retry-after'];
      const wait = asked === undefined ? 1000 * 2 ** attempt : /^\d+$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
      await this.#sleep(Math.min(MAX_WAIT_MS, Math.max(0, wait || 0)));
    }
  }
}

function canConnect(url: URL): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80), timeout: 3000 });
    const finish = (alive: boolean) => {
      socket.destroy();
      done(alive);
    };
    socket.once('connect', () => finish(true)).once('error', () => finish(false)).once('timeout', () => finish(false));
  });
}
