import { totp } from '../../services/api/src/index.js';
import { sleep } from './harness.js';

const STEP_MS = 30_000;

/**
 * Authenticator codes for tests, the way a person would get them: the API
 * accepts each 30-second step only once per user (SDD 10.3), so a second login
 * in the same step takes the next step's code, which the API also accepts
 * (one step of clock drift). Only a third login within a step has to wait.
 * Call reset() when the database is reset.
 */
export class TotpCodes {
  private readonly last = new Map<string, number>();

  reset(): void {
    this.last.clear();
  }

  async next(user: string, secret: Buffer): Promise<string> {
    for (;;) {
      const current = Math.floor(Date.now() / STEP_MS);
      const step = Math.max(current, (this.last.get(user) ?? -1) + 1);
      if (step <= current + 1) {
        this.last.set(user, step);
        return totp(secret, step * STEP_MS);
      }
      await sleep((current + 1) * STEP_MS - Date.now() + 50);
    }
  }
}
