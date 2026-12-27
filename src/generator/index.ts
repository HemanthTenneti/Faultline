import type { CaseDraft, Endpoint, RequestPlan, TestCase } from '../types.ts';
import { checkRequest } from './check.ts';
import { createContext, type CaseGenerator, type GeneratorOptions } from './context.ts';
import { auth } from './generators/auth.ts';
import { badFormats } from './generators/bad-formats.ts';
import { boundaries } from './generators/boundaries.ts';
import { emptyValues } from './generators/empty-values.ts';
import { injection } from './generators/injection.ts';
import { malformedBody } from './generators/malformed-body.ts';
import { missingRequired } from './generators/missing-required.ts';
import { missingResource } from './generators/missing-resource.ts';
import { nullValues } from './generators/null-values.ts';
import { unknownFields } from './generators/unknown-fields.ts';
import { wrongMethod } from './generators/wrong-method.ts';
import { wrongTypes } from './generators/wrong-types.ts';

/** To add a generator, write one file in `generators/` and list it here. */
export const GENERATORS: readonly CaseGenerator[] = [
  missingRequired,
  unknownFields,
  nullValues,
  wrongTypes,
  emptyValues,
  boundaries,
  badFormats,
  malformedBody,
  missingResource,
  auth,
  injection,
  wrongMethod,
];

export interface GenerateOptions extends GeneratorOptions {
  maxCases: number;
}

/** All failure cases for one endpoint. `omitted` counts those left out by the limit or for their size. */
export function generateCases(endpoint: Endpoint, baseline: RequestPlan, options: GenerateOptions): { cases: TestCase[]; omitted: number } {
  let omitted = 0;
  const context = createContext(endpoint, baseline, options, () => void omitted++);
  const seen = new Set([JSON.stringify(baseline)]);
  const queues = GENERATORS.map((generator) => ({
    generator,
    drafts: [...generator.generate(context)].filter((draft) => {
      // The same request asks another question here: whose record is it?
      if (draft.expect === 'forbidden') return true;
      const key = JSON.stringify(draft.request);
      return !seen.has(key) && seen.add(key);
    }),
  }));

  const total = queues.reduce((sum, { drafts }) => sum + drafts.length, 0);
  const allowed = queues.map(() => 0);
  let left = Math.min(options.maxCases, total);
  omitted += total - left;
  while (left > 0) {
    for (const [i, { drafts }] of queues.entries()) {
      if (left > 0 && allowed[i]! < drafts.length) {
        allowed[i]!++;
        left--;
      }
    }
  }

  const cases = queues.flatMap(({ generator, drafts }, i) => drafts.slice(0, allowed[i]).map((draft, n) => finish(draft, `${endpoint.id} ${generator.id} ${n + 1}`, generator.id)));
  return { cases, omitted };

  /** Lets the documentation decide what a server should do, unless the generator already knows. */
  function finish(draft: CaseDraft, id: string, generator: string): TestCase {
    if (draft.expect && draft.expect !== 'accept' && draft.expect !== 'reject') return { ...draft, id, generator, expect: draft.expect };
    const check = checkRequest(draft.request, endpoint, options.registry);
    if (check.valid === false) return { ...draft, id, generator, expect: 'reject', violation: check.errors[0]! };
    const expect = draft.expect === 'accept' && check.valid !== true ? 'no-crash' : (draft.expect ?? 'no-crash');
    return { ...draft, id, generator, expect };
  }
}
