import { setImmediate as breathe } from 'node:timers/promises';
import { caseKey, failedCases } from './compare.ts';
import { buildBaseline } from './generator/baseline.ts';
import { generateCases } from './generator/index.ts';
import { allows, pathMethods, skipReason, type Prepared } from './prepare.ts';
import type { Endpoint, RequestPlan, ScanOptions, TestCase } from './types.ts';

/** Chooses the cases of each endpoint: what the generators make, less what the options leave out. */
export class CaseList {
  readonly #prepared: Prepared;
  readonly #options: ScanOptions;
  /** Set for a retest: the only cases to send. */
  readonly #again: Set<string> | undefined;

  constructor(prepared: Prepared, options: ScanOptions) {
    this.#prepared = prepared;
    this.#options = options;
    this.#again = options.retest && failedCases(options.retest);
  }

  of(endpoint: Endpoint, valid: RequestPlan): { cases: TestCase[]; omitted: number } {
    const { registry } = this.#prepared;
    const { otherIds, maxCases } = this.#options;
    const { cases, omitted } = generateCases(endpoint, valid, { registry, pathMethods: pathMethods(this.#prepared, endpoint, this.#options), otherIds, maxCases });
    const again = this.#again;
    return { cases: cases.filter((c) => allows(c.request.method, this.#options) && (!again || again.has(caseKey(endpoint.id, c)))), omitted: again ? 0 : omitted };
  }

  /** How many cases each endpoint probably gets, the valid request included. */
  async count(): Promise<number[]> {
    const counts: number[] = [];
    for (const endpoint of this.#prepared.endpoints) {
      const built = skipReason(endpoint, this.#options) ? undefined : buildBaseline(endpoint, this.#prepared.registry);
      counts.push(built && 'plan' in built ? 1 + this.of(endpoint, built.plan).cases.length : 0);
      // A large API takes seconds, and the browser interface has to answer in the meantime.
      await breathe();
    }
    return counts;
  }
}
