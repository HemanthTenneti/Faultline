export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export type Method = (typeof METHODS)[number];

/** A JSON Schema (2020-12). References look like `faultline:doc#/components/schemas/User`. */
export type Schema = Record<string, unknown> | boolean;

export interface Param {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schema: Schema;
  example?: unknown;
  style: 'simple' | 'form' | 'spaceDelimited' | 'pipeDelimited' | 'deepObject';
  explode: boolean;
}

export type SecurityScheme =
  | { type: 'bearer' }
  | { type: 'basic' }
  | { type: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string }
  | { type: 'other'; name: string };

export interface RequestBody {
  required: boolean;
  mediaType: string;
  schema: Schema;
  example?: unknown;
}

export interface Endpoint {
  /** For example "POST /users". */
  id: string;
  method: Method;
  path: string;
  summary?: string;
  params: Param[];
  body?: RequestBody;
  /** Why Faultline cannot test this endpoint. */
  unsupported?: string;
  auth: 'required' | 'optional' | 'none' | 'unknown';
  /** Alternatives. Every scheme inside one alternative is needed. */
  security: SecurityScheme[][];
  /** Keyed by status ("200"), range ("4XX") or "default", then by media type. */
  responses: Record<string, { mediaTypes: Record<string, Schema | undefined> }>;
  certainty: 'spec' | 'guessed';
}

export interface ApiModel {
  title: string;
  version: string;
  source: { kind: 'openapi' | 'html' | 'requests'; location: string; specVersion?: string; foundBy: string };
  servers: string[];
  endpoints: Endpoint[];
  warnings: string[];
  /** The upgraded spec that schema references point into. Empty for pages and example requests. */
  document: Record<string, unknown>;
}

export interface Field {
  in: 'path' | 'query' | 'header' | 'body';
  /** JSON Pointer inside the body, or "/name" for parameters. */
  pointer: string;
  /** For people: "address.city". */
  label: string;
  schema: Schema;
  required: boolean;
}

export type PlanBody =
  | { kind: 'json' | 'form'; value: unknown; mediaType: string }
  | { kind: 'raw'; text: string; mediaType: string; padTo?: number };

/** A request before unique values and credentials are filled in. */
export interface RequestPlan {
  method: Method;
  path: string;
  pathParams: Record<string, { value: string; fromPool?: boolean }>;
  query: [name: string, value: string][];
  headers: Record<string, string>;
  body?: PlanBody;
  credentials: 'valid' | 'none' | 'invalid';
}

export type Expectation =
  | 'reject'
  | 'accept'
  | 'no-crash'
  | 'not-found'
  | 'unauthorized'
  | 'forbidden'
  | 'method-not-allowed';

export interface CaseDraft {
  name: string;
  request: RequestPlan;
  field?: Field;
  /** Leave out to let the schema validator decide between "reject" and "no-crash". */
  expect?: Expectation;
}

export interface TestCase extends CaseDraft {
  id: string;
  generator: string;
  expect: Expectation;
  /** What the documentation says is wrong with the request, for a "reject" case. */
  violation?: string;
}

export interface SentRequest {
  method: Method;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ReceivedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  durationMs: number;
}

export interface Exchange {
  request: SentRequest;
  response?: ReceivedResponse;
  error?: { kind: 'timeout' | 'network' | 'not-sent'; message: string };
}

export type FindingKind =
  | 'server-error'
  | 'auth-bypass'
  | 'api-down'
  | 'no-response'
  | 'validation-gap'
  | 'contract-mismatch'
  | 'leak'
  | 'baseline-failed'
  | 'over-strict'
  | 'undocumented-status'
  | 'wrong-status'
  | 'undocumented-method'
  | 'injection'
  | 'possible-idor';

export type Severity = 'high' | 'medium' | 'low';

export interface Finding {
  kind: FindingKind;
  severity: Severity;
  status: 'confirmed' | 'needs-review';
  /** One plain-English sentence. */
  explanation: string;
  expected: string;
  evidence?: string;
}

export type Outcome = 'pass' | 'fail' | 'inconclusive';

export interface CaseResult {
  caseId: string;
  name: string;
  generator: string;
  request: SentRequest;
  curl: string;
  response?: ReceivedResponse;
  error?: string;
  outcome: Outcome;
  /** Why the outcome is inconclusive. */
  note?: string;
  findings: Finding[];
}

export interface EndpointResult {
  endpoint: Endpoint;
  baseline: 'passed' | 'failed' | 'skipped';
  note?: string;
  cases: CaseResult[];
  omittedCases: number;
}

export interface Summary {
  endpointsTested: number;
  endpointsSkipped: number;
  casesRun: number;
  inconclusive: number;
  /** Confirmed findings only. */
  high: number;
  medium: number;
  low: number;
  needsReview: number;
}

export interface TestData {
  /** Create requests that were sent only to have records to test with. */
  setup: { id: string; problem?: string }[];
  cleanUp?: { removed: number; left: Leftover[] };
}
/** Something the scan made, or may have made, and could not remove. */
export interface Leftover {
  /** The address of the record, or the create request if the record is not known. */
  what: string;
  why: string;
}

/** What changed since an earlier scan. */
export interface Comparison {
  /** When the earlier scan started. */
  with: string;
  fresh: ComparedFinding[];
  fixed: ComparedFinding[];
  remaining: number;
  /** Earlier findings whose case gave no clear answer this time, or did not run. */
  unchecked: number;
}
export interface ComparedFinding {
  endpoint: string;
  test: string;
  severity: Severity;
  status: Finding['status'];
  explanation: string;
}

export interface ScanResult {
  schemaVersion: 1;
  startedAt: string;
  durationMs: number;
  baseUrl: string;
  api: Omit<ApiModel, 'document' | 'endpoints'>;
  endpoints: EndpointResult[];
  /** Checks that did not run, and why. */
  notTested: string[];
  stoppedEarly?: string;
  /** Set when supplied credentials were refused by every endpoint that needs them. */
  credentialsRefused: boolean;
  /** Set when the scan was allowed to create test data or asked to remove it. */
  testData?: TestData;
  comparison?: Comparison;
  summary: Summary;
}

export type ScanEvent =
  /** `cases` holds, for each endpoint, how many are expected. The endpoint event has the real number. */
  | { type: 'started'; endpoints: string[]; cases: number[] }
  | { type: 'endpoint'; id: string; plannedCases: number }
  | { type: 'case'; endpointId: string; result: CaseResult }
  | { type: 'cleaning'; records: number }
  | { type: 'finished'; result: ScanResult };

export interface Credentials {
  bearer?: string;
  apiKey?: string;
  apiKeyHeader?: string;
  /** "user:password" */
  basic?: string;
}

export type DocsInput = string | { name: string; text: string };

export interface ScanOptions {
  docs: DocsInput;
  baseUrl: string;
  credentials: Credentials;
  /** Requests per second. */
  rate: number;
  timeoutMs: number;
  maxCases: number;
  readOnly: boolean;
  /** The only methods to send. Empty means all of them. */
  methods: Method[];
  /** Send create requests that the other options leave out, if a test needs a record. */
  createTestData: boolean;
  /** Delete every record the scan made, whatever `methods` says. */
  cleanUp: boolean;
  include: string[];
  exclude: string[];
  params: Record<string, string>;
  otherIds: Record<string, string>;
  /** Sends the valid requests, and of the other cases only those that failed in this earlier scan. */
  retest?: EarlierScan;
}

/** What is needed of an earlier scan. A report file may be older than this version. */
export interface EarlierScan {
  startedAt: string;
  stoppedEarly?: string;
  baseUrl: string;
  api: { title: string };
  endpoints: { endpoint: { id: string }; cases: Pick<CaseResult, 'name' | 'generator' | 'outcome' | 'findings'>[] }[];
}

export interface PlannedCase {
  name: string;
  generator: string;
  request: SentRequest;
  curl: string;
  note?: string;
}

export interface Plan {
  api: ApiModel;
  endpoints: { id: string; skipped?: string; omitted: number; cases: PlannedCase[] }[];
}
