# Faultline

*   **Author:** HemanthTenneti
*   **Status:** Approved
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

Faultline reads an API's documentation, sends each endpoint one valid request and many deliberately bad ones, and reports what broke and why. It runs as a command-line tool and as a browser interface opened with `faultline ui`. Both use the same engine and give the same results. This is a new project; there is no existing code.

## The Problem

Most APIs are tested on the inputs their authors expected. The failures users hit come from the other inputs: a missing field, a `null`, a string where a number belongs, an ID that does not exist. Writing those tests by hand for every endpoint is slow, so it rarely happens.

The documentation already lists every endpoint and the shape of its input, so the bad inputs can be worked out from it. Two things make that hard:

1.  **Documentation comes in many forms.** Swagger 2.0, OpenAPI 3.0, 3.1 and 3.2 describe the same ideas differently, and many teams only publish a web page. Faultline must read all of these with ordinary parsing, without an AI model.
2.  **A wrong accusation is costly.** If the tool reports a bug that is not there, people stop trusting it. Accepted input may be called a bug only when the documentation shows it is invalid.

Some readers of the results are not developers, so every finding needs a plain-English sentence next to the raw request and response.

## Goals

*   Read OpenAPI 3.0, 3.1 and 3.2 and Swagger 2.0 from a file or URL. Given a docs page URL, find the spec behind it, and fall back to extracting endpoints from the HTML.
*   For each endpoint, send one valid baseline request, then failure cases from twelve generators (listed under Case generator design).
*   Judge every response against the documentation and give each finding a severity, an expected result and a one-line explanation.
*   Write Markdown, HTML and JSON reports. Exit non-zero when confirmed high-severity failures exist.
*   Offer the same scan in a browser interface that a non-developer can finish without a terminal command beyond `faultline ui`.
*   Refuse to scan without a base URL, limit request rate (5 per second by default), and warn when the target looks like production.

## Non-Goals

*   A desktop app or a Rust interface.
*   Running a headless browser. A docs page that is empty until its JavaScript runs, and that links to no spec Faultline can find, is reported as unreadable with advice to pass the spec URL.
*   GraphQL, gRPC, WebSocket or SOAP.
*   Multipart file uploads. Those endpoints are listed as skipped with the reason.
*   Load testing, OAuth login flows, or confirming exploits. Injection and access-control probes point a person at something to check.

## Open Questions

None.

## Critical User Journeys (CUJs)

1.  **Developer in CI**
    *   **Given** an OpenAPI file and a test server, **when** they run `faultline scan openapi.yaml --base-url http://localhost:3000`, **then** three report files appear in `faultline-report/` and the exit code is 1 if a confirmed high-severity failure was found, 2 for bad usage or a scan that could not do its job (see Judging), otherwise 0.
2.  **Cautious developer**
    *   **Given** an unfamiliar spec, **when** they add `--dry-run`, **then** every planned request is listed and nothing is sent to the API. `--base-url` is still required. Path IDs that a real scan would discover are shown as sample values with a note.
3.  **Developer with only a docs page**
    *   **Given** a docs page URL, **when** they run `faultline routes <url>`, **then** they see which endpoints were found, how each was found, and how certain the reading is.
4.  **Less technical user**
    *   **Given** a running `faultline ui`, **when** they paste a docs link or drop in a file, tick the endpoints, enter the server address and press Start, **then** they watch progress and read results grouped by severity, and can download the same three report files.
5.  **Curious user**
    *   **Given** no API at all, **when** they press "Try the sample API", **then** Faultline starts the bundled buggy API on their machine and fills in the form.

## Technical Plan (Architecture)

One npm package in TypeScript. The engine is a library with no knowledge of terminals or browsers. The CLI and the UI server are thin callers.

```text
 docs (file | URL | HTML page)
            |
        [ loader ] ----> ApiModel (one internal format)
            |
        [ generator ] --> TestCase[]      <---- schema tools
            |                                   (sample, mutate, validate)
        [ runner ] -----> Exchange (request + response)
            |
        [ judge ] ------> Finding[]
            |
        [ reporter ] ---> report.md / report.html / report.json

 engine.ts joins these and emits progress events
   ^                      ^
   |                      |
  CLI                 UI server (127.0.0.1) <--> browser UI
```

### Folder structure

```text
src/
  types.ts            shared types: ApiModel, Endpoint, TestCase, Exchange, Finding, ScanResult
  engine.ts           inspect(), plan(), scan()
  loader/             source.ts, discover.ts, openapi.ts, html.ts, index.ts
  schema/             registry.ts, sample.ts, fields.ts
  generator/          index.ts, context.ts, baseline.ts, generators/<one file per kind>
  runner/             http.ts, rate-limiter.ts, credentials.ts, resource-pool.ts
  judge/              index.ts, leaks.ts, explain.ts
  reporter/           summary.ts, markdown.ts, html.ts, json.ts, index.ts
  cli/                index.ts, safety.ts
  server/             index.ts
  sample-api/         app.ts, openapi.ts, start.ts   (Express, deliberate bugs)
ui/                   React app, built by Vite into dist/ui
test/                 unit/, e2e/, fixtures/
docs/designs/         this document
```

### Reading documentation without AI

Every source is converted to one `ApiModel`. Nothing after the loader knows which format the input was. The loader tries sources from most to least reliable and stops at the first that works:

| Step | Source | How | Certainty |
| :--- | :--- | :--- | :--- |
| 1 | The input is a spec | Parse as JSON or YAML; accept if it has `openapi` or `swagger` and `paths` | `spec` |
| 2 | A docs page that names its spec | Read the known markup of Swagger UI, swagger-ui-express, Redoc, Scalar, RapiDoc and Stoplight Elements, `<link rel="service-desc">`, links that look like spec files, and specs embedded in script tags | `spec` |
| 3 | Usual addresses | Request a fixed list on the docs host, such as `/openapi.json`, `/swagger/v1/swagger.json`, `/v3/api-docs` | `spec` |
| 4 | Plain HTML | Match `METHOD /path` text, method badges beside paths, curl examples, parameter tables and JSON examples | `guessed` |

**Version differences** are handled by upgrading. `@scalar/openapi-parser` converts Swagger 2.0 and OpenAPI 3.0 to the 3.1 form, including `nullable`, boolean `exclusiveMinimum`, body parameters, `definitions` and `collectionFormat`. OpenAPI 3.2 keeps the same schema language; its new `query` method, `additionalOperations` and `querystring` parameters are listed as skipped. One normaliser then builds the `ApiModel`. The Swagger 2.0 and OpenAPI 3.0 conversions, circular references and a two-file spec were tried with `@scalar/openapi-parser` 0.29.38 while writing this plan; 3.2 input is still to be tested in Phase 2.

A spec with mistakes is still used if its paths can be read; validation errors become warnings in the report. References to other files are followed. When the spec came from a URL, references may only be fetched over HTTP, so a remote document cannot make Faultline read local files. A document from a public address may not lead Faultline, by reference, link or redirect, to a private, loopback or link-local address.

**Guessed endpoints** come from step 4. Their required flags and types may be wrong, so any finding that depends on the schema is marked "needs review". A server crash does not depend on the schema, so it is judged as usual.

### Schema tools

All schemas stay in the upgraded document and are compiled by Ajv (JSON Schema 2020-12, with `ajv-formats`), so circular references work. Two copies of the document are registered: one for requests, where `readOnly` properties are not required, and one for responses, where `writeOnly` properties are not required.

`sample(schema)` builds one valid value: a documented example if it validates, then `default`, `const`, the first `enum` value, then a constructed value that honours type, format, length, range and pattern (patterns through `randexp`, made deterministic). `fields(endpoint)` lists every path, query, header and body field, nested ones included, with its schema and location.

### Case generator design

A generator proposes requests. It does not decide what is valid.

```ts
interface CaseGenerator {
  id: string;            // "missing-required"
  title: string;         // "Missing required fields"
  generate(ctx: GeneratorContext): Iterable<CaseDraft>;
}

interface GeneratorContext {
  endpoint: Endpoint;
  baseline: RequestPlan;               // the valid request
  fields: Field[];                     // every place input can go
  set(field: Field, value: unknown): RequestPlan;   // baseline with one change
  remove(field: Field): RequestPlan;
  options: GeneratorOptions;
}

interface CaseDraft {
  name: string;                        // "email: missing"
  request: RequestPlan;
  field?: Field;
  expect?: Expectation;                // omitted for value changes
}

type Expectation = 'reject' | 'accept' | 'no-crash' | 'not-found' | 'unauthorized' | 'forbidden' | 'method-not-allowed';
```

| Expectation | Passes on | Fails on |
| :--- | :--- | :--- |
| `reject` | 4xx except those below; also 404 when a path parameter was changed | 2xx: `validation-gap` |
| `accept` | 2xx | 400, 422: `over-strict` |
| `no-crash` | below 500 | |
| `not-found` | 4xx except 429 | 2xx: `wrong-status` |
| `unauthorized` (no or invalid credentials) | 401, 403 | 2xx: `auth-bypass` |
| `forbidden` (another user's ID) | 401, 403, 404 | 2xx: `possible-idor` |
| `method-not-allowed` | 405, 501, 401, 403 | 2xx: `undocumented-method`; 404 on a path without an ID: `wrong-status` |

Every other status below 500 is inconclusive. For `reject` that means 401, 403, 404, 409 and 429, because the server may have refused for a reason unrelated to the bad input. Redirects are inconclusive everywhere except `no-crash`. If a baseline is redirected, the report suggests correcting the base URL.

A 5xx is a failure under every expectation, apart from 501 in the last row. It is sent once more: if the repeat does not crash, the finding becomes "needs review" and is described as intermittent.

Removing or emptying a path parameter would address a different route, so `missing-required` and `empty-values` leave path parameters alone.

**One change per case.** Each case is the baseline with a single difference, so a failure has one cause. The baseline is a template: fields that are often unique (emails, UUIDs, unconstrained strings) hold a placeholder that is filled with a fresh value when the request is sent. The placeholder is used even if the documentation gives an example or default, unless the schema allows only fixed values. Without this, every create request after the first could be refused as a duplicate, and a missing check would look like a correct refusal. A 409 on a `reject` case is inconclusive.

**The validator decides the expectation.** If a draft has no `expect`, Faultline checks the changed request against the documentation: the schema, whether a body is required, and its media type. Invalid becomes `reject`: a 4xx is correct and a 2xx is a validation gap. Valid becomes `no-crash`: anything but a 5xx is correct. An empty string sent to a field with no `minLength` is therefore not reported as a gap, because the documentation allows it. This rule avoids reporting input the documentation allows, and means a new generator only has to propose values.

Path, query, header and form fields are always strings on the wire. They are converted to the documented type before checking, so `"5"` is a valid integer and `"abc"` is not.

| Generator | Proposes | Expectation |
| :--- | :--- | :--- |
| `missing-required` | Each required field removed, except path parameters | validator |
| `unknown-fields` | One extra field in each body object | validator |
| `null-values` | `null` in each body field | validator |
| `wrong-types` | A value of another type | validator |
| `empty-values` | `""`, `[]`, `{}`, except in path parameters | validator |
| `boundaries` | On, just below and just above each documented limit; zero, negative and huge numbers. Path parameters only for GET | validator; `accept` for values on the limit |
| `bad-formats` | Invalid email, date, UUID, URI; values outside an enum; pattern breaks | validator |
| `malformed-body` | Broken JSON; an undocumented Content-Type; no body; a body padded to 2 MB | `reject`; validator for no body; `no-crash` for the padded body |
| `missing-resource` | An ID of the right type that does not exist, for parameters that look like IDs (integer or UUID type, or a name ending in `id`) | `not-found` |
| `auth` | No credentials; an expired-looking or invalid credential; other users' IDs if given | `unauthorized`, or `forbidden` for other users' IDs |
| `injection` | SQL, NoSQL and script probes in string fields | `no-crash`, always "needs review" |
| `wrong-method` | Methods the path does not document, except HEAD and OPTIONS | `method-not-allowed` |

Generators sit in an ordered array in `generator/index.ts`. Adding one means writing one file, adding it to the array and adding a test. Identical requests are sent once. Each endpoint is limited to 200 cases by default (`--max-cases`), taken in turn from each generator, and the report states how many were left out.

### Running

Requests go out one at a time, at least `1000 / rate` ms apart, through `undici`, without following redirects so credentials never leave the target host. The order is chosen so that real IDs exist before they are needed: list and create endpoints first, then read, update, and delete.

*   **Real IDs.** The resource pool collects IDs from successful list and create responses and uses them for path parameters below that collection. In a response object, or in each object of a list (at the top level or under a single array property), the ID is the property named like the path parameter, then `id`, `_id` or `uuid`; failing that, the last segment of a `Location` header. IDs are stored under the path before the parameter, so `/users/{userId}` uses IDs from `/users`. The pool remembers which ones this scan created. `--param name=value` overrides the pool. If the same name follows different paths, the value must say which one, as in `--param /users:id=5`; Faultline refuses an ambiguous value. `--other-id` accepts the same form. An ID that was deleted is replaced by the next one. When a write needs an ID this scan created and none is left, Faultline sends the collection's POST baseline again; if that fails, the case is inconclusive.
*   **Existing records are left alone.** An endpoint that cannot follow these rules is skipped, and the report says why.
    *   POST, PUT, PATCH and DELETE with a path parameter only use an ID that this scan created or that was given with `--param`.
    *   PUT, PATCH and DELETE without a path parameter, such as `DELETE /users` or `PUT /settings`, are not sent.
    *   A write to an ID that should not exist is only sent after a GET on that ID returned 404.
    *   Undocumented methods other than GET are only tried on such an ID, with an empty body. On a path without an ID they are not tried.
    *   POST without a path parameter is sent as documented, so a scan does add records.
*   **References between records.** A body or query field named like another collection, such as `productId` for `/products`, is filled from the pool. `--param` also applies to fields.
*   **Baseline.** If the full valid request is refused with 400 or 422, Faultline retries with only required fields. If that fails too, the endpoint is marked "baseline failed" and its passing cases are reported as inconclusive. Crashes and leaks found there still count. On 401 or 403 the remaining cases, except auth, are skipped, with a hint to supply credentials. If the valid request itself gives a 5xx, that is one finding and the endpoint stops there. Auth cases for all endpoints run at the end of the scan, in case bad credentials lock the account.
*   **Throttling.** On 429, Faultline waits as told (at most 30 seconds) and retries twice, then marks the case inconclusive.
*   **Lost API.** After three network failures in a row, Faultline repeats a GET that worked earlier, or opens a connection if there was none, three times over five seconds. If all fail, the scan stops, the first request that failed is reported as the possible cause, and partial reports are written. If one works, the endpoint's remaining cases are marked inconclusive.
*   **Harm limits.** `--read-only` sends only GET and HEAD. Another user's IDs are only tried with GET. `--include` and `--exclude` select endpoints, and `--method` limits every request, lookups included. `--create-test-data` and `--clean-up` are the only exceptions to `--method`: one sends valid create requests, the other deletes records that this scan made.
*   **Access to other users' records.** Another user's IDs come from `--other-id`. A success there is reported as a possible IDOR, marked "needs review" because the record may be public. Without the flag the check does not run, and the report lists it as not tested. Guessing neighbouring IDs was dropped: a success would say nothing about who owns the record.

### Judging

| Observation | Kind | Severity | Status |
| :--- | :--- | :--- | :--- |
| 5xx, except the rows below, 501 for a wrong method, and any 5xx after an injection probe | `server-error` | high | confirmed |
| 502, 503 or 504, which may come from a proxy | `server-error` | medium | needs review |
| 2xx without valid credentials where the docs require them | `auth-bypass` | high | confirmed |
| The API stopped answering during the scan | `api-down` | high | needs review |
| One request dropped or timed out while the API still answers | `no-response` | medium | confirmed |
| 2xx for invalid input | `validation-gap` | medium | confirmed |
| Body does not match the documented schema or media type | `contract-mismatch` | medium | confirmed |
| Stack trace or database error in the body, unless the request contained the same text | `leak` | medium | confirmed |
| Server file path in the body, same exception | `leak` | low | needs review |
| Baseline refused with a 4xx | `baseline-failed` | medium | needs review |
| Valid boundary value refused with 400 or 422 | `over-strict` | low | confirmed |
| Undocumented status; 404 instead of 405 on a path without an ID | `undocumented-status`, `wrong-status` | low | confirmed |
| Crash or database error after an injection probe | `injection` | high | needs review |
| Script probe returned unescaped in an HTML response | `injection` | medium | needs review |
| Another user's resource returned | `possible-idor` | high | needs review |
| 2xx for an ID that does not exist: GET, with the ID last in the path | `wrong-status` | medium | confirmed |
| 2xx for an ID that does not exist: other cases, such as a DELETE that returns 204 when there is nothing to delete | `wrong-status` | low | needs review |
| 2xx from a method the docs do not list | `undocumented-method` | medium | needs review |

A finding is "confirmed" or "needs review". Only confirmed findings affect the exit code: 0 for none at or above `--fail-on` (default `high`), 1 for at least one, 2 for a scan that could not do its job. That means bad usage, an API that is unreachable or stopped answering, no successful baseline, or supplied credentials that no endpoint requiring them accepted. The last condition stops an expired token from turning CI green. If both 1 and 2 apply, 1 wins. A schema that cannot be compiled produces a warning, never a finding.

### Reports

All three formats come from one `ScanResult`. Each starts with a summary: endpoints tested, cases run, failures by severity, needs review, inconclusive and skipped. Then comes one section per endpoint, with each failing case showing the request (and a curl command), the response, what was expected and the explanation. The HTML file is self-contained. JSON has a `schemaVersion`.

### Browser interface

`faultline ui` starts a server on `127.0.0.1`, prints its address and opens it. The React interface has four steps: choose docs, choose endpoints and settings, watch, read results. It sends the same options the CLI builds, reads progress as a stream, and keeps results in memory only.

## Alternatives Considered

### Alternative A: Desktop app with a Rust shell (Tauri)

*   **Pros**: Opens with a double-click; no Node install.
*   **Cons**: Three platform builds, code signing to avoid security warnings, and a bundled Node runtime because the engine is TypeScript.
*   **Reason for Rejection**: A browser interface gives the same screens with one build and no signing.

### Alternative B: Pure Rust interface (egui)

*   **Pros**: Small native program.
*   **Cons**: Weaker accessibility and text layout; still needs the TypeScript engine beside it.
*   **Reason for Rejection**: The same reasons as A, plus the extra interface code.

### Alternative C: Generate values with `json-schema-faker` or a property-testing library

*   **Pros**: Less code; wide coverage of random inputs.
*   **Cons**: Random cases differ between runs, are hard to name in plain English, and often change several things at once.
*   **Reason for Rejection**: Reports need named, repeatable, single-cause cases.

### Alternative D: Each generator states its own expected result

*   **Pros**: No validator needed when generating.
*   **Cons**: Every generator must re-implement schema rules such as `anyOf` and nullable unions. Each mistake becomes a false report.
*   **Reason for Rejection**: The validator already knows the answer.

### Alternative E: Build on an existing API fuzzer (Schemathesis or CATS)

*   **Pros**: Mature negative testing from OpenAPI documents.
*   **Cons**: They run on Python and Java, start from a spec rather than a docs page, and write for developers. Faultline would still need its own loader, judge wording, reports and interface, and users would install a second runtime.
*   **Reason for Rejection**: The parts that could be reused are smaller than the parts that could not.

### Alternative F: `@apidevtools/swagger-parser`

*   **Pros**: Long-established.
*   **Cons**: Version 13.1.0 accepts OpenAPI 3.0 and 3.1 only up to 3.1.2, has no 3.2 support and does not convert between versions.
*   **Reason for Rejection**: Faultline would need its own Swagger 2.0 and 3.0 converters.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Secrets.** Credentials can come from environment variables. They, the values of `Authorization`, `Cookie`, `Set-Cookie` and API key headers, and JSON fields named like a password, token or secret are replaced with `***` in reports, logs, progress events and echoed response bodies. Curl commands refer to the environment variable.
*   **Local server.** A web page the user visits must not be able to drive the UI server. It binds to `127.0.0.1`, rejects unexpected `Host` and `Origin` headers, and requires a random token that is passed in the URL fragment. The page removes the fragment from the address bar after reading it and sends the token as a header.
*   **Untrusted content.** Spec text and API responses are escaped in both HTML outputs. The HTML report contains no scripts.
*   **Production guard.** A URL is treated as production unless its host is local, private, or has a marker such as `dev`, `test`, `staging`, `qa` or `sandbox` as a whole word in a label before the domain name, so `latest.example.com` does not count. The CLI prints a prominent warning and waits five seconds. Without a terminal it stops unless `--yes` is given. The UI requires a ticked confirmation.
*   **Limits.** Response bodies are read up to 1 MB and each request times out after 10 seconds. A cut-off body is checked for leaks but not against its schema. Results keep at most 4 KB of each body, taken around the evidence.

## Risks and Mitigations

| Risk | Mitigation |
| :--- | :--- |
| A scan damages data | The rules for existing records, `--read-only`, `--dry-run`, and the production guard |
| False reports | Expectations come from the validator, uncertain results are "needs review" or inconclusive, crashes are repeated |
| HTML extraction misses or misreads endpoints | `faultline routes` and the endpoint list in the interface show what was read before anything is sent |
| A large API takes long (about 20 seconds per 100 cases at the default rate) | `--rate`, `--include`, `--max-cases` |
| A hostile spec asks for huge values | Generated strings over 100,000 characters and arrays over 1,000 items are not built; the case is left out and counted. A pathological `pattern` can still slow a scan |
| Reports hold real response data | Redaction by name, 4 KB excerpts, and a notice at the top of each report |
| Business rules cannot be checked from documentation | Stated in the README |

## Future Improvements

*   A second set of credentials, for stronger access-control checks.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each phase ends with passing tests, a commit and a push. Node 22.19 or later; ES modules; TypeScript strict mode; Vitest.

### Target Files to Create/Modify

#### Phase 1: Project setup and shared types

*   `package.json` (Create): name `faultline`, `bin.faultline` pointing to `dist/cli/index.js`, `files: ["dist"]`, `engines.node: ">=22.19"`, scripts `build`, `typecheck`, `test`, `test:unit`, `test:e2e`, and `prepare` running the build so a GitHub install works. `build` runs `tsc`; Phase 7 adds `vite build`. Runtime dependencies: `@scalar/openapi-parser`, `@scalar/json-magic`, `ajv`, `ajv-formats`, `node-html-parser`, `commander`, `express`, `randexp`, `undici`, `yaml`. Development: `typescript`, `vitest`, `vite`, `@vitejs/plugin-react`, `react`, `react-dom`, type packages.
*   `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `.gitignore` (Create). No licence file until the author picks a licence.
*   `src/types.ts` (Create). Main shapes:

```ts
interface ApiModel {
  title: string; version: string;
  source: { kind: 'openapi' | 'html'; location: string; specVersion?: string; foundBy: string };
  servers: string[]; endpoints: Endpoint[]; warnings: string[];
  document: object;                     // upgraded spec, or {} for HTML
}
interface Endpoint {
  id: string;                           // "POST /users"
  method: Method; path: string; summary?: string;
  params: Param[];
  body?: { required: boolean; mediaType: string; schema: Schema; example?: unknown };
  unsupported?: string;                 // reason the endpoint is skipped
  auth: 'required' | 'optional' | 'none' | 'unknown';
  security: SecurityScheme[][];         // alternatives; each may need several schemes
  responses: Record<string, { mediaTypes: Record<string, Schema | undefined> }>;
  certainty: 'spec' | 'guessed';
}
type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
type Schema = Record<string, unknown> | boolean;
interface Param {
  name: string; in: 'path' | 'query' | 'header'; required: boolean; schema: Schema; example?: unknown;
  style: 'simple' | 'form' | 'spaceDelimited' | 'pipeDelimited' | 'deepObject'; explode: boolean;
}
type SecurityScheme =
  | { type: 'bearer' } | { type: 'basic' } | { type: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string }
  | { type: 'other'; name: string };
interface Field {
  in: 'path' | 'query' | 'header' | 'body'; pointer: string; label: string;   // "/address/city", "address.city"
  schema: Schema; required: boolean;
}
interface ScanOptions {
  docs: string | { name: string; text: string }; baseUrl: string;
  credentials: { bearer?: string; apiKey?: string; apiKeyHeader?: string; basic?: string };
  rate: number; timeoutMs: number; maxCases: number; readOnly: boolean;
  include: string[]; exclude: string[]; params: Record<string, string>; otherIds: Record<string, string>;
}
interface Plan {
  api: ApiModel;
  endpoints: { id: string; skipped?: string; omitted: number;
               cases: { name: string; generator: string; request: SentRequest; curl: string; note?: string }[] }[];
}
interface Summary {
  endpointsTested: number; endpointsSkipped: number; casesRun: number; inconclusive: number;
  high: number; medium: number; low: number; needsReview: number;     // the first three count confirmed findings
}
type FindingKind = /* the names in the Kind column under Judging */ string;
interface RequestPlan {
  method: Method; path: string;
  pathParams: Record<string, { value: string; fromPool?: boolean }>;
  query: [string, string][]; headers: Record<string, string>;
  body?: { kind: 'json' | 'form'; value: unknown } | { kind: 'raw'; text: string; note?: string };
  credentials: 'valid' | 'none' | 'invalid';
}
interface Finding {
  kind: FindingKind; severity: 'high' | 'medium' | 'low'; status: 'confirmed' | 'needs-review';
  explanation: string; expected: string; evidence?: string;
}
interface TestCase extends CaseDraft {       // a draft after duplicate removal and checking
  id: string; generator: string; expect: Expectation;
}
interface SentRequest { method: Method; url: string; headers: Record<string, string>; body?: string }
interface ReceivedResponse {
  status: number; headers: Record<string, string>; body: string; truncated: boolean; durationMs: number;
}
interface Exchange { request: SentRequest; response?: ReceivedResponse; error?: { kind: 'timeout' | 'network' | 'not-sent'; message: string } }
interface EndpointResult {
  endpoint: Endpoint; baseline: 'passed' | 'failed' | 'skipped'; note?: string;
  cases: CaseResult[]; omittedCases: number;
}
interface ScanResult {
  schemaVersion: 1; startedAt: string; durationMs: number; baseUrl: string;
  api: Omit<ApiModel, 'document' | 'endpoints'>;
  endpoints: EndpointResult[]; notTested: string[]; stoppedEarly?: string; summary: Summary;
}
type ScanEvent =
  | { type: 'started'; endpoints: string[] }
  | { type: 'endpoint'; id: string; plannedCases: number }
  | { type: 'case'; endpointId: string; result: CaseResult }
  | { type: 'finished'; result: ScanResult };
interface CaseResult {
  caseId: string; name: string; generator: string; request: SentRequest; curl: string;
  response?: ReceivedResponse; error?: string; outcome: 'pass' | 'fail' | 'inconclusive';
  findings: Finding[];
}
```

#### Phase 2: Loader

*   `src/loader/source.ts` (Create): `readSource(input)` returns `{ text, location, isRemote, contentType }`. All documentation fetching goes through one `guardedFetch`: 20 MB limit, 15 second timeout, at most 5 redirects followed by hand, and the public-to-private address check on each hop after resolving the name.
*   `src/loader/openapi.ts` (Create): `toModel(document, location)`. Steps, in order:
    1.  Turn an unquoted version number into a string (`2` becomes `"2.0"`). Drop parameters without `name` or `in`, with a warning; the converter would otherwise reject the whole spec.
    2.  Bundle references with `@scalar/json-magic`, passing `origin: location` and loader plugins built on `readSource` and `guardedFetch`. The file plugin is only present for local input. For Swagger 2.0, external path items, parameters and responses are put inline and external schemas are moved to `definitions`, because the converter does not look inside bundled content.
    3.  Validate a copy, and turn errors into warnings.
    4.  `upgrade`. Swagger 2.0 form fields become `multipart/form-data` unless `consumes` says otherwise; if the source did not declare multipart and has no `file` field, treat the body as URL-encoded.
    5.  Rewrite each `#/` reference to `faultline:doc#/`, then build endpoints. The registry makes the request and response copies by replacing `doc` with `request` or `response` in the document and in any schema it is asked to check. 

    Path-level parameters merge with operation parameters. Examples are read from both `example` and `examples`. Cookie parameters, `matrix` and `label` styles and `content` parameters are left out with a warning, or make the endpoint `unsupported` if required. JSON is preferred over form bodies; other media types set `unsupported`. `security: []` gives `none`; an empty requirement object beside others gives `optional`.
*   `src/loader/discover.ts` (Create): `findSpec(html, pageUrl, fetchText)` returns the first candidate that parses as a spec, in the order of steps 2 and 3 under Reading documentation without AI. At most 40 candidates are fetched. The usual addresses are `openapi.json`, `openapi.yaml`, `openapi.yml`, `swagger.json`, `swagger.yaml`, `v3/api-docs`, `v2/api-docs`, `api-docs`, `api-docs.json`, `docs-json`, `docs/openapi.json`, `api/openapi.json`, `api/swagger.json`, `api/docs-json`, `api/schema/`, `swagger/v1/swagger.json`, `swagger/doc.json` and `.well-known/openapi.json` at the host root, then the first five in the docs page's directory. Linked scripts named like `swagger-initializer.js` or `swagger-ui-init.js` are read too.
*   `src/loader/html.ts` (Create): `extractFromHtml(html, pageUrl)`. Find the innermost elements whose text is `METHOD /path`, then curl commands. Convert `:id`, `<id>` and `<int:id>` to `{id}`. Assign each parameter table and JSON example to the nearest preceding endpoint. Table columns are matched by header words (name, type, required, in, description). A JSON example is a response if the nearest label or heading contains "response", "returns" or a status code. Otherwise the first one under POST, PUT or PATCH is the request body. It becomes a schema with types and no required fields.
*   `src/loader/index.ts` (Create): `loadApi(input)` where input is a path, URL or `{ name, text }`. Errors are `LoaderError` with a plain message and a suggested next step.
*   `test/unit/loader.test.ts`, `test/fixtures/` (Create, one file per item here): one small API written in Swagger 2.0, OpenAPI 3.0, 3.1 and 3.2 must give the same endpoints; a multi-file spec in 2.0 and 3.0; a circular schema; an unquoted version number; a parameter without `in`; one HTML page per docs tool; two hand-written docs pages; a page that needs JavaScript; a remote spec that refers to a local file must not read it.

#### Phase 3: Schema tools and case generator

*   `src/schema/registry.ts` (Create): `SchemaRegistry` with `resolve(schema)`, `validate(schema, value, 'request' | 'response')` returning `{ valid, errors }` or `{ unknown: reason }`. Ajv runs with `strict: false`, `logger: false` and `allErrors: true`. Patterns that are invalid with the regular expression `u` flag are compiled without it.
*   `src/schema/sample.ts` (Create): `sample(schema, registry, { requiredOnly })`. Pattern values come from `randexp` with a seeded generator; each is checked and up to 20 seeds are tried. If no valid value can be built, the endpoint is skipped with the reason. Merges `allOf`, uses the first `anyOf`/`oneOf` branch that validates, stops at depth 6. Emails and unconstrained strings contain the marker `{{unique}}`; UUIDs are the marker `{{uuid}}`. `fill(plan, n)` replaces them with a value built from a random tag chosen once per scan and the counter `n`, always giving a valid email or UUID. The runner calls it with a new `n` for each request. Validation uses `fill(plan, 0)`; duplicate removal compares unfilled plans.
*   `src/schema/fields.ts` (Create): `listFields(endpoint, registry)`, and immutable `setAt`/`removeAt` by JSON Pointer. Array items are represented by index 0.
*   `src/generator/baseline.ts`, `context.ts`, `index.ts`, and one file in `generators/` per row of the generator table, named after its id (Create): as designed above, with the values listed below. `generateCases(endpoint, baseline, options)` returns `{ cases, omitted }`.

| Generator | Values |
| :--- | :--- |
| `unknown-fields` | `faultlineUnexpected: "unexpected"` |
| `wrong-types` | For string: `12345`, `{}`. Number or integer: `"not-a-number"`, and `1.5` for integer. Boolean: `"not-a-boolean"`. Array: `{}`. Object: `[]` |
| `boundaries` | Length and item limits: limit, limit - 1, limit + 1. Number limits: limit, limit ± 1 (± 0.01 for number). Numbers without limits: `0`, `-1`, `9007199254740993`, `1e308`. Strings without a limit: 10,000 characters |
| `bad-formats` | email `not-an-email`; date `2024-02-30`; date-time `2024-13-01T25:00:00Z`; uuid `not-a-uuid`; uri `not a uri`; ipv4 `999.1.1.1`; enum `faultline-invalid-value`; pattern `!` and an empty string, whichever breaks it |
| `malformed-body` | The baseline JSON without its last character; the same body as `text/plain`; no body; the body followed by spaces up to 2 MB |
| `missing-resource` | Integer `2147483000`; UUID `00000000-0000-4000-8000-000000000000`; string `faultline-missing` |
| `injection` | `' OR '1'='1`, `'`, `{"$ne": null}` sent as an object in JSON and as text elsewhere, `<script>alert(1)</script>` |

*   `test/unit/sample.test.ts`, `test/unit/generator.test.ts` (Create): each generator has a test of the exact cases for a small endpoint; every `reject` case chosen by the validator fails validation; every case differs from the baseline in one place; the number left out by the limit is reported.

#### Phase 4: Runner and judge

*   `src/runner/rate-limiter.ts`, `http.ts`, `credentials.ts`, `resource-pool.ts` (Create). `send(plan)` returns an `Exchange` and never throws for HTTP or network errors. A request the client itself refuses to send, for example because of a character that headers cannot carry, is `not-sent`: inconclusive, and not counted as a network failure. The base URL is used exactly as given and the endpoint path is appended; if the spec's server has a path such as `/v1` that the base URL lacks, a warning says so. Credentials: the first security alternative fully covered by what was supplied is used. Within it, an explicit header name wins, then the scheme's documented location, then `Authorization` for bearer and basic and `X-API-Key` for keys. The expired-looking bearer token is a JWT whose `exp` is in 2001.
*   `src/judge/index.ts`, `leaks.ts`, `explain.ts` (Create): `judge(testCase, exchange, endpoint, registry)` is a pure function returning findings and outcome. The engine, not the judge, decides `api-down`, repeats crashes, and applies the effect of a failed baseline. Leak patterns cover stack traces from Node, Python, Java, .NET, PHP, Go and Ruby; errors from PostgreSQL, MySQL, SQLite, SQL Server, Oracle and MongoDB; and paths under `/home`, `/Users`, `/var/www`, `/usr/src/app`, `/app` and `C:\`. Response lookup is exact status, then range such as `4XX`, then `default`.
*   `src/engine.ts` (Create): `inspect(input)`, `plan(options)`, `scan(options, onEvent, signal)`.
*   `test/unit/judge.test.ts`, `test/unit/runner.test.ts` (Create): one test per row of the judging table, with `api-down` tested through the engine; injection and guessed-schema findings are never confirmed, except crashes on guessed endpoints; limiter spacing with fake timers; secrets masked; redirects not followed.

#### Phase 5: Reports and CLI

*   `src/reporter/summary.ts`, `markdown.ts`, `html.ts`, `json.ts`, `index.ts` (Create). `buildReports(result)` returns the three texts.
*   `src/cli/safety.ts` (Create): `looksLikeProduction(url)`.
*   `src/cli/index.ts` (Create): commands `scan <docs>` and `routes <docs>`; Phase 7 adds `ui`. Commander's own usage errors are mapped to exit code 2, since it uses 1. Scan flags: `--base-url`, `--bearer`, `--api-key`, `--api-key-header`, `--basic`, `--rate`, `--dry-run`, `--read-only`, `--include`, `--exclude`, `--param`, `--other-id`, `--max-cases`, `--timeout`, `--out`, `--json`, `--fail-on`, `--yes`. Environment: `FAULTLINE_BEARER`, `FAULTLINE_API_KEY`, `FAULTLINE_API_KEY_HEADER`, `FAULTLINE_BASIC`. Flags win over the environment. `--include` and `--exclude` can be repeated and are patterns with `*`, matched against `METHOD /path` or the path alone; exclude wins. `--param` and `--other-id` can be repeated. `--timeout` is in seconds. `--fail-on` takes `high`, `medium`, `low` or `never`. `--json` also prints the result to standard output, with messages on standard error.
*   `test/unit/reporter.test.ts`, `test/unit/safety.test.ts` (Create): escaping of hostile text, summary counts, host classification.

#### Phase 6: Sample API and end-to-end test

*   `src/sample-api/app.ts`, `openapi.ts`, `start.ts` (Create): users, products, orders and search. Deliberate bugs: a crash with a stack trace when `email` is missing; `age` limits not enforced; an unknown user ID gives 500; `age` returned as a string; any user can read any order; user deletion works without a token; a quote in search gives a database error; one endpoint returns 500 to every request. `POST /products` is written properly and must produce no medium or high finding.
*   `test/e2e/scan.test.ts` (Create): run the built CLI against the sample API; check exit codes, each planted bug by endpoint and kind, the clean endpoint, the three files, `--dry-run` sending nothing, refusal without `--base-url`, exit code 2 with a bad token, and no change to the records that existed before the scan.

#### Phase 7: Browser interface

*   `src/server/index.ts` (Create): Express, JSON bodies up to 45 MB. The token travels in `X-Faultline-Token`. Errors are `{ error, suggestion? }`. The docs input is a URL or `{ name, text }`, never a path on this machine.

    | Route | Body | Response |
    | :--- | :--- | :--- |
    | `POST /api/inspect` | `{ docs }` | title, source, servers, warnings, and per endpoint: id, summary, auth, certainty, unsupported |
    | `POST /api/plan` | `ScanOptions` | `Plan` without `api.document` |
    | `POST /api/scan` | `ScanOptions` and `confirmedProduction` | `ScanEvent`s, one JSON object per line. Closing the request stops the scan. 409 if one is running |
    | `POST /api/sample` | none | `{ docs, baseUrl, bearer, otherIds }` for the sample API, started on a free local port |
    | `GET /api/report/:format` | none | The last result as `md`, `html`, `json` or `pdf`; 404 if none. A PDF without LaTeX gives 400 with advice |

*   `ui/index.html`, `ui/vite.config.ts`, `ui/src/main.tsx`, `App.tsx`, `api.ts`, `styles.css`, and `steps/Docs.tsx`, `steps/Setup.tsx`, `steps/Progress.tsx`, `steps/Results.tsx` (Create). Setup shows the endpoint list, base URL, credentials and read-only. Speed, timeout, case limit, `--param` and `--other-id` values sit under "Advanced".
*   `test/unit/server.test.ts` (Create): requests without the token, with a foreign `Host` or with a foreign `Origin` are refused.

#### Phase 8: Documentation and CI

*   `README.md` (Create): install, CLI and UI usage, how docs are read, reading a report, adding a generator.
*   `.github/workflows/ci.yml` (Create): typecheck, build, unit and end-to-end tests on Node 22 and 26.

### Changes made while building

*   **More kinds of documentation.** The author asked for more than OpenAPI and web pages. The kinds were picked by how often they appear in public GitHub code. All of them end in the same `ApiModel`, in one of three ways:
    *   *Converted to OpenAPI* and then treated as a spec: RAML (`raml.ts`), Google Discovery (`discovery.ts`), and `@openapi` comments (`code-comments.ts`).
    *   *Example requests* (`requests.ts`, with readers in `collections.ts` and `text-requests.ts`): Postman, Insomnia, Bruno, HAR, `.http`, Hurl and curl. Types come from the values, `source.kind` is `requests`, and every endpoint is `guessed`. Secrets are dropped while reading, and only the login type stays. Requests to servers other than the most used one are left out, with a note.
    *   *Written text*, which drives the same `Collector` as web pages: Markdown (`markdown.ts`, through `marked`, the one new dependency), API Blueprint (`blueprint.ts`), Sphinx (`sphinx.ts`) and apiDoc (`code-comments.ts`).
    *   `folder.ts` picks the spec nearest to the top of a folder, or else combines comments, request files or written files. Only the command line can pass a folder. An uploaded or fetched document can never open files on the computer, RAML includes among them.
*   **Comparing scans** (`src/compare.ts`). A finding is the same in two scans if endpoint, generator, case name and kind agree. Case names are used, not case numbers, because numbers shift when the docs change. Undocumented statuses, mismatches and leaks are reported once per endpoint on whichever case shows them first, so they are matched by their explanation. An earlier finding counts as fixed only if its case ran again and gave a clear answer. A scan compares itself with the report it replaces if that one was complete and of the same API at the same address. `--compare` names another report, and then only new findings set the exit code.
*   **Retest.** `ScanOptions.retest` holds an earlier scan. The scanner sends the valid requests, which it needs for real IDs, and the cases that had findings. The command line writes the result to `retest/` inside the report folder, and the server keeps the last full scan, so repeated retests start from the same list.
*   **Failures of the same kind** (`src/reporter/patterns.ts`) are counted by what was sent and what happened. Three or more are listed at the top of every report, and in the interface they filter the findings.
*   **Time left** (`src/timing.ts`, `src/cases.ts`). At 5 requests a second a scan of 30 endpoints can take 20 minutes, so the dry run, the preview and the start of a scan say how long it takes. The `started` event carries the expected number of cases for each endpoint, and the time left follows the measured speed. `CaseList` chooses the cases for the plan, the estimate and the scan, so that they cannot differ.
*   **Connection problems** are said in words (`src/network.ts`).
*   **JUnit** (`src/reporter/junit.ts`). A case is a failure exactly when it would give exit code 1. Other findings are kept as the output of a test that passed, and inconclusive cases are skipped tests.
*   **More files.** `src/generator/check.ts`, `src/schema/wire.ts`, `src/runner/redact.ts`, `src/scanner.ts`, `src/prepare.ts`, `src/cli/bin.ts`, `src/reporter/common.ts`, `src/reporter/trace.ts`, `src/server/options.ts`, `ui/src/settings.ts`, `ui/src/types.ts`, `ui/src/Problem.tsx`. Each splits off something that had grown a second use or its own tests.
*   **Valid request.** Optional query and header parameters are left out, because filters hide records whose IDs are needed later. If it is refused with 400, 404, 409 or 422, a second attempt sends only the required fields and a third uses the documented examples word for word, with their nulls and empty lists and without the optional fields they leave out. 404 and 409 count because a made-up reference to another record is often refused that way.
*   **Access checks are never dropped as duplicates.** The end-to-end test showed that "another user's record" can be the same request as a boundary case.
*   **Oversized bodies.** A network error during a very large upload is inconclusive, not a crash.
*   **Request bodies in reports** are shown as sent. Only credentials are hidden in requests.
*   **`POST /api/stop`** (added). It ends a scan and keeps the partial results. Closing the request still discards them.
*   **Docs pages.** Field lists without tables are read, with limits and allowed values. Endpoints named in sentences count only if the page names no others. If the page has a `<main>` with endpoints, the rest of the page is ignored.
*   **Local files** may be up to 45 MB, because pages saved from a browser are large. The limit for downloads is still 20 MB.
*   **API keys listed as parameters.** A header or query parameter that the login already fills in is not tested as input. Otherwise the "missing" case would still send the real key.
*   **Base URL.** An address that holds a user name or password is refused, because reports show the address.
*   **Secret names in responses.** Every text and number below a name such as `tokens` or `secret` is hidden, also inside lists and objects.
*   **Method filter, test data and clean-up** were added after the first release. `ResourcePool` keeps the records that a create request made, in order. It leaves out IDs that a list showed earlier, and IDs that a second create returned with a status other than 201, because such an API returns existing records. Clean-up runs in `src/scanner.ts` after the scan, also after a cancelled one. It makes two rounds, so that a record refused because of a dependent one gets a second try, and stops after three requests without an answer.

*   **Brand.** `src/reporter/brand.ts` holds the logo and three colour sets (light, dark, and the deep green result block), and both the web report and the interface take their CSS variables from it. The idea is rock layers with a fault through them: `src/reporter/trace.ts` draws one layer per endpoint and one block per request, and a block drops further the worse the finding is. Hollow blocks need review. `ui/src/Layers.tsx`, `Strata.tsx`, `Mark.tsx` and `Tally.tsx` draw it in the browser. Tests check the contrast of every text colour. The interface ships its own fonts (Archivo and JetBrains Mono); the web report uses system fonts, so that it stays one small file. The terminal uses its own red, yellow, blue and magenta, and none if `NO_COLOR` is set or the output goes to a file.

*   **PDF report.** `src/reporter/latex.ts` turns a result into LaTeX, and `src/reporter/pdf.ts` compiles it with the first of `tectonic`, `xelatex` and `lualatex` on the `PATH`. Text from the API and the docs is hostile input here: only letters, digits, spaces and a few signs reach LaTeX as they are, and every other character is written as its number, so none can act as a command. LaTeX also runs with shell commands off, in a temporary folder, without Faultline's credentials in its environment, and for at most five minutes. A character that the font lacks appears as `[U+1F600]`.

### Verification Plan

*   **Compilation/Build**: `npm run typecheck`, `npm run build`
*   **Unit Tests**: `npm run test:unit`
*   **E2E/Integration**: `npm run test:e2e`
*   **Manual**: complete a scan of the sample API in the browser interface at 375 px and 1280 px wide, by keyboard, and check the console for errors. Run `faultline routes` on public Swagger 2.0 and OpenAPI 3.0 and 3.1 specs and a public docs page.

--------------------------------------------------------------------------------

*Drafted with EGM*
