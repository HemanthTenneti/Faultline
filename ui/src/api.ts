import type { DocsInput, ScanOptions } from '../../src/types.ts';
import type { Inspected, Planned, Progress, Sample } from './types.ts';

export class ApiError extends Error {
  readonly suggestion: string | undefined;
  constructor(message: string, suggestion?: string) {
    super(message);
    this.suggestion = suggestion;
  }
}

/** The token comes in the address once. After that it lives in this tab only, so that a reload still works. */
function takeToken(): string {
  const given = new URLSearchParams(location.hash.slice(1)).get('token');
  if (given) {
    sessionStorage.setItem('faultline-token', given);
    history.replaceState(null, '', location.pathname);
  }
  return given ?? sessionStorage.getItem('faultline-token') ?? '';
}
const token = takeToken();
// After a restart, the new address differs only in its token, and that alone does not reload an open page.
addEventListener('hashchange', () => location.hash.includes('token=') && location.reload());

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { 'content-type': 'application/json', 'x-faultline-token': token } });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError('Faultline is not running any more.', 'Run "faultline ui" in the terminal again and open the address it prints.');
  }
  if (response.ok) return response;
  const { error, suggestion } = (await response.json().catch(() => ({ error: `Faultline answered with status ${response.status}.` }))) as { error: string; suggestion?: string };
  throw new ApiError(error, suggestion);
}
const post = (path: string, body: unknown = {}, signal?: AbortSignal) => request(path, { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) });

export const inspect = async (docs: DocsInput): Promise<Inspected> => (await post('/api/inspect', { docs })).json();
export const plan = async (options: ScanOptions): Promise<Planned> => (await post('/api/plan', options)).json();
export const startSample = async (): Promise<Sample> => (await post('/api/sample')).json();
export const stopScan = async (): Promise<void> => void (await post('/api/stop'));

/** Calls `onEvents` with the events of each chunk, so that a fast scan does not cause a render per request. */
export async function runScan(options: ScanOptions, { confirmed, retest }: { confirmed: boolean; retest: boolean }, onEvents: (events: Progress[]) => void, signal: AbortSignal): Promise<void> {
  const response = await post('/api/scan', { ...options, confirmedProduction: confirmed, retest }, signal);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (rest + value).split('\n');
    rest = lines.pop()!;
    if (lines.length) onEvents(lines.map((line) => JSON.parse(line) as Progress));
  }
}

export async function downloadReport(format: 'html' | 'pdf' | 'md' | 'json'): Promise<void> {
  const url = URL.createObjectURL(await (await request(`/api/report/${format}`)).blob());
  Object.assign(document.createElement('a'), { href: url, download: `faultline-report.${format}` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
