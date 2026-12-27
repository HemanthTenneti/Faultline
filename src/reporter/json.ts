import type { ScanResult } from '../types.ts';

/** The result for other programs. Schemas are left out: they are long and are in the docs already. */
export function toJson(result: ScanResult): string {
  const endpoints = result.endpoints.map(({ endpoint: { id, method, path, summary, auth, certainty }, ...rest }) => ({ endpoint: { id, method, path, summary, auth, certainty }, ...rest }));
  return `${JSON.stringify({ ...result, endpoints }, null, 2)}\n`;
}
