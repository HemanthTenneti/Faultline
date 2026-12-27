import type { RequestPlan } from '../../types.ts';
import { looksLikeId, missingId, type CaseGenerator } from '../context.ts';

export const wrongMethod: CaseGenerator = {
  id: 'wrong-method',
  title: 'Methods the docs do not list',
  *generate({ endpoint, baseline, fields, options }) {
    // Once per path is enough.
    if (options.pathMethods[0] !== endpoint.method) return;
    const id = fields.findLast((field) => field.in === 'path' && looksLikeId(field));
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      if (options.pathMethods.includes(method)) continue;
      // An undocumented write could do anything, so it is only aimed at a record that does not exist.
      if (method !== 'GET' && !id) continue;
      const pathParams = method === 'GET' ? baseline.pathParams : { ...baseline.pathParams, [id!.label]: { value: missingId(id!) } };
      const request: RequestPlan = { method, path: endpoint.path, pathParams, query: [], headers: {}, credentials: 'valid' };
      yield { name: `${method}, which the docs do not list for this path`, request, expect: 'method-not-allowed' };
    }
  },
};
