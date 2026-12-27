import type { Endpoint, EndpointResult, ScanResult } from '../types.ts';

export type SlimEndpoint = Pick<Endpoint, 'id' | 'method' | 'path' | 'summary' | 'auth' | 'certainty'>;
export type SlimEndpointResult = Omit<EndpointResult, 'endpoint'> & { endpoint: SlimEndpoint };
export type SlimResult = Omit<ScanResult, 'endpoints'> & { endpoints: SlimEndpointResult[] };

/** Leaves the schemas out: they are long and are in the docs already. */
export const slim = (result: ScanResult): SlimResult => ({
  ...result,
  endpoints: result.endpoints.map(({ endpoint: { id, method, path, summary, auth, certainty }, ...rest }) => ({ endpoint: { id, method, path, ...(summary ? { summary } : {}), auth, certainty }, ...rest })),
});

/** The result for other programs. */
export const toJson = (result: ScanResult): string => `${JSON.stringify(slim(result), null, 2)}\n`;
