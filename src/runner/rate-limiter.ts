import { setTimeout as sleep } from 'node:timers/promises';

/** Spaces requests evenly, so a scan never sends more than `rate` per second. */
export class RateLimiter {
  readonly #gap: number;
  #next = 0;

  constructor(rate: number) {
    this.#gap = 1000 / rate;
  }

  async wait(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.#next);
    this.#next = at + this.#gap;
    if (at > now) await (signal ? sleep(at - now, undefined, { signal }) : new Promise<void>((done) => setTimeout(done, at - now)));
  }
}
