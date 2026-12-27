import type { ScanEvent } from './types.ts';

export function roughly(seconds: number): string {
  if (seconds < 60) return 'less than a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  return hours < 10 && rest ? `about ${hours} h ${rest} min` : `about ${Math.round(minutes / 60)} h`;
}

/** Judging a speed takes a few seconds and a few answers. */
const LEAST_MS = 3000;
const LEAST_CASES = 10;

/** Follows a scan and says how long it still takes. */
export class Timing {
  judged = 0;
  #startedAt = 0;
  readonly #cases = new Map<string, number>();

  /** Takes the time as an argument, so that it needs no clock of its own. */
  add(event: Extract<ScanEvent, { type: 'started' | 'endpoint' }> | { type: Exclude<ScanEvent['type'], 'started' | 'endpoint'> }, now: number): void {
    if (event.type === 'started') {
      this.#startedAt = now;
      for (const [i, id] of event.endpoints.entries()) this.#cases.set(id, event.cases[i] ?? 0);
    }
    if (event.type === 'endpoint') this.#cases.set(event.id, event.plannedCases);
    if (event.type === 'case') this.judged++;
  }

  get total(): number {
    return [...this.#cases.values()].reduce((sum, n) => sum + n, 0);
  }

  left(now: number): string {
    const elapsed = now - this.#startedAt;
    const waiting = this.total - this.judged;
    if (elapsed < LEAST_MS || this.judged < LEAST_CASES || waiting <= 0) return '';
    return `${roughly((waiting * elapsed) / this.judged / 1000)} left`;
  }
}
