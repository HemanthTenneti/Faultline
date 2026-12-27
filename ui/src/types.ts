import type { SlimResult } from '../../src/reporter/json.ts';
import type { ApiModel, Endpoint, Plan, ScanEvent } from '../../src/types.ts';

export type Inspected = Omit<ApiModel, 'document' | 'endpoints'> & { endpoints: Pick<Endpoint, 'id' | 'summary' | 'auth' | 'certainty' | 'unsupported'>[] };
export type Planned = Pick<Plan, 'endpoints'>;
export type Progress = Exclude<ScanEvent, { type: 'finished' }> | { type: 'finished'; result: SlimResult } | { type: 'error'; error: string };
export interface Sample {
  docs: { name: string; text: string };
  baseUrl: string;
  bearer: string;
  otherIds: Record<string, string>;
}
