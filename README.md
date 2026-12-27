# Faultline

Faultline reads the docs of an API, sends every endpoint input it should refuse, and writes a report of what broke. Use it from the command line or in your browser.

![Results of a scan in the browser: ten high-severity failures, and a picture of the API as rock layers with a block dropped out for each failure](docs/images/results.png)

It finds things like:

- crashes (a 500 response) when a field is missing, null or of the wrong type
- input the docs forbid but the API accepts, such as an age of 17 where the minimum is 18
- responses that do not match the documented schema
- endpoints that work without a login although the docs require one
- stack traces and database errors that leak into responses

Reading docs and judging responses use parsers and fixed rules. No AI is involved, and nothing is sent anywhere except to your docs and your API.

## Install

You need Node.js 22.19 or newer.

```bash
git clone https://github.com/HemanthTenneti/Faultline.git
```

```bash
cd Faultline && npm install && npm link
```

`npm link` makes the `faultline` command available everywhere. Without it, run `node dist/cli/bin.js` in place of `faultline`.

## Use it in the browser

```bash
faultline ui
```

This opens a page that runs only on your computer. Paste the address of your docs or drop a file, check the settings, and start the scan. To look around first, choose "Try the sample API": it starts a small shop API with bugs planted in it.

## Use it on the command line

See which endpoints Faultline finds in your docs:

```bash
faultline routes https://example.com/openapi.json
```

List the requests a scan would send, and how long that takes, without sending any:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000 --dry-run
```

Run the scan:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000
```

The reports are written to `faultline-report/` as Markdown, HTML and JSON.

### Check a fix

After you fix something, send only what failed last time:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000 --retest
```

This also sends one valid request to each endpoint, and says what is fixed and what is still there. The browser has a "Retest failures" button for it. The report goes to `faultline-report/retest/`, so the full report stays and you can retest as often as you like.

A new full scan compares itself with the report it replaces: how many failures are new, how many are fixed, and which.

### PDF

Add `--pdf` to get the report as a PDF too, or choose PDF under "Save report" in the browser. This needs LaTeX. [Tectonic](https://tectonic-typesetting.github.io) is the smallest way to get it:

```bash
brew install tectonic
```

Tectonic downloads its fonts and packages the first time, so the first PDF needs a connection and can take a few minutes. XeLaTeX and LuaLaTeX work as well. Long texts are cut in the PDF; the web report has them in full.

### Logging in

Put credentials in environment variables, so that they stay out of your shell history:

| Variable | Flag | Sent as |
| :-- | :-- | :-- |
| `FAULTLINE_BEARER` | `--bearer` | `Authorization: Bearer …` |
| `FAULTLINE_API_KEY` | `--api-key` | the header the docs name, or `FAULTLINE_API_KEY_HEADER` |
| `FAULTLINE_BASIC` | `--basic` | basic auth, written as `user:password` |

### Useful options

| Option | What it does |
| :-- | :-- |
| `--read-only` | Sends only GET and HEAD requests |
| `--method POST,PUT` | Sends only these methods. `--exclude-method DELETE` sends all but these |
| `--create-test-data` | Creates the records that a test needs, even if `--method` leaves POST out |
| `--clean-up` | Deletes the records the scan made, even if `--method` leaves DELETE out |
| `--include "POST /users*"` | Tests only matching endpoints. `--exclude` leaves them out |
| `--param id=42` | Uses a real value for a parameter. `/users:id=42` applies to one path only |
| `--other-id /orders:id=7` | Names another user's record, to test whether your login can open it |
| `--rate 2` | Sends at most 2 requests per second. The default is 5 |
| `--fail-on medium` | Also exits with code 1 for medium findings |
| `--retest` | Sends only what failed in the last full scan |
| `--compare old/report.json` | Compares with an earlier scan, and exits with code 1 only for new failures |
| `--junit results.xml` | Also writes the result as JUnit XML |

`faultline scan --help` lists all of them.

### Choose what is sent, and tidy up after

`--method` is strict: no other method leaves Faultline, not even to look up an ID. Changing or deleting needs a record to work on, so a scan of DELETE alone needs either `--param id=42` or permission to create records:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000 --method DELETE --create-test-data
```

Only the valid create request is sent for this, and only to the endpoints the tests depend on.

To test POST and leave nothing behind:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000 --method POST --clean-up
```

Clean-up also runs if you stop the scan with Ctrl+C. It deletes the newest records first, and only records that this scan created: never ones it saw in a list or that you named with `--param`. The report names every record it could not remove, for example because the docs have no DELETE for it. Endpoints you leave out with `--exclude` are not used for either option.

If your API answers a create request with a record that already existed, Faultline can mistake it for a new one. It notices when the same ID comes back twice, but use a test server all the same.

### In CI

| Exit code | Meaning |
| :-- | :-- |
| 0 | No failures at or above `--fail-on`, which is `high` by default |
| 1 | Failures found |
| 2 | The scan could not do its job, for example because the login was refused |

`--json` prints the full result to standard output and messages to standard error. `--junit results.xml` writes a file that GitLab, Jenkins and most other CI services can show as test results. A test fails there exactly when it would give exit code 1.

An API that already has failures would fail every build. To stop only new ones, keep the `report.json` of a scan you accept in your repository and pass it with `--compare`:

```bash
faultline scan openapi.yaml --base-url http://localhost:3000 --compare accepted.json --junit results.xml
```

`report.json` holds real responses, so read it before you commit it.

## Before you scan

**Use a test server.** A scan sends broken and hostile input, creates records, and calls DELETE endpoints. Faultline refuses to run without a base URL, and stops to ask when the address looks like production.

Only scan APIs you are allowed to test.

Reports contain real responses. Faultline hides credentials and fields that look like secrets, but it cannot recognise all of them, so read a report before you share it.

## How it reads docs

Faultline tries these in order and uses the first that works:

1. **A spec.** OpenAPI 3.x or Swagger 2.0 in JSON or YAML, RAML 0.8 or 1.0 with the files it includes, and Google API Discovery documents. OpenAPI in `@openapi` or `@swagger` comments in code counts too.
2. **A docs page that has a spec behind it.** It looks at the page's tags, links and scripts, then at the addresses that common frameworks use. This covers Swagger UI, Redoc, Scalar, RapiDoc and Stoplight Elements.
3. **Example requests.** They show how the API is called, so Faultline learns the endpoints and types from them:
   - Postman collections (v2.0 and v2.1), Insomnia exports (v4 and v5) and Bruno collections or single `.bru` files
   - `.http` and `.rest` files from VS Code, JetBrains and Visual Studio, Hurl files, and scripts with `curl` commands
   - browser recordings: in the network panel of your browser, choose "Save all as HAR"
4. **The text itself**, on a web page or in a Markdown file such as a README. It looks for endpoints such as `GET /users/{id}`, parameter tables and field lists, `curl` commands and example bodies. API Blueprint, Sphinx (`.. http:get::`) and apiDoc (`@api {get}`) have their own rules for this, so Faultline reads them more exactly.

Links to a file on GitHub, GitLab or Bitbucket work as they are. On the command line you can also give a folder, such as your project: Faultline uses the spec in it, or else puts together what it finds in comments, request files and written docs.

```bash
faultline routes .
```

Pages and example requests say less than a spec, so results from steps 3 and 4 are marked as guesses. Tokens, passwords and cookies in these files are never copied: Faultline only notes which kind of login they use. Other values, such as names, are used as test input. Run `faultline routes` first to see whether it understood the page.

Faultline does not run JavaScript. If a docs page is empty without it, or only lets browsers in, open the page in your browser, save it as "Webpage, Complete", and give Faultline the saved file.

## How a scan works

Each endpoint first gets one valid request. If that fails, the report says so and the other cases are skipped, because their results would mean little. Then come the failure cases, each of which changes one thing in the valid request.

| Severity | Meaning |
| :-- | :-- |
| High | The API crashed, or let someone in without a login |
| Medium | The API accepted input its docs forbid, answered in a form the docs do not describe, or showed internal details |
| Low | A small difference between the API and its docs |

When three or more failures are of the same kind, such as null values that crash the server, the report counts them together at the top. They often have one cause.

Findings that Faultline cannot be sure about are marked **needs review**. Injection probes and access to other users' records always are, because only a person can tell whether they are real.

### What it does not test

- endpoints that need a file upload or another body that is neither JSON nor a form
- OAuth sign-in flows (pass a token instead)
- GraphQL, gRPC and SOAP services
- load, or anything that needs several calls in a certain order

## Add a failure case

Each kind of failure case is a generator: one file in `src/generator/generators/`. This one sends emoji to every text field:

```ts
// src/generator/generators/emoji.ts
import { typeOf, type CaseGenerator } from '../context.ts';

export const emoji: CaseGenerator = {
  id: 'emoji',
  title: 'Emoji',
  *generate({ fields, set }) {
    for (const field of fields) {
      if (typeOf(field) === 'string' && field.in === 'body') {
        yield { name: `${field.label}: emoji`, field, request: set(field, '🦊🦊🦊') };
      }
    }
  },
};
```

Add it to the `GENERATORS` list in `src/generator/index.ts`, and add a test to `test/unit/generator.test.ts`. That is all: the runner, the judge, the reports and the browser interface need no change.

A generator gets these helpers:

| Name | What it is |
| :-- | :-- |
| `fields` | Every place input can go: path, query, headers and body, with its schema |
| `set(field, value)` | The valid request with one value changed |
| `remove(field)` | The valid request without one value |
| `baseline` | The valid request itself, for changes that are not about a field |
| `endpoint` | The endpoint as the docs describe it |

You do not have to say what the API should answer. Faultline checks each request against the documented schema: if it breaks a rule, the API must refuse it, and if not, the API must not crash. Set `expect` on a case only when you know better.

## Work on Faultline

```bash
npm test
```

This runs the unit tests and an end-to-end test that scans the sample API and checks that every planted bug is found. The end-to-end test uses the built code, so run `npm run build` after a change. `npm run typecheck` checks the types.

| Folder | Job |
| :-- | :-- |
| `src/loader` | Turns docs into a list of endpoints |
| `src/generator` | Builds the valid request and the failure cases |
| `src/runner` | Sends requests at the chosen speed |
| `src/judge` | Decides what each response means |
| `src/reporter` | Writes the reports |
| `src/cli`, `src/server`, `ui` | The command line, the local server and the browser interface |
| `src/sample-api` | The shop API with planted bugs |

The design is described in [docs/designs/faultline.md](docs/designs/faultline.md).

The interface uses the fonts Archivo and JetBrains Mono, both under the SIL Open Font License.
