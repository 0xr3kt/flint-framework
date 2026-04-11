import type Database from 'better-sqlite3';
import { getRateLimit, upsertRateLimit } from '../db/queries/rate_limit.js';

export class RateLimiter {
  private lastRequestTime = 0;
  private readonly minIntervalMs = 200;
  private circuitOpen = false;
  private circuitOpenUntil = 0;
  private consecutiveFailures = 0;
  private readonly maxFailures = 3;
  private readonly circuitBreakMs = 120_000;

  constructor(private db: Database.Database) {}

  async acquire(): Promise<void> {
    if (this.circuitOpen) {
      if (Date.now() < this.circuitOpenUntil) {
        const retryAt = new Date(this.circuitOpenUntil).toISOString();
        throw new Error(`GitHub API circuit breaker open. Retry after ${retryAt}`);
      }
      this.circuitOpen = false;
      this.consecutiveFailures = 0;
    }

    // Check DB-stored rate limit
    const rl = getRateLimit(this.db, 'graphql');
    if (rl) {
      const now = Math.floor(Date.now() / 1000);
      if (rl.remaining < 50 && rl.reset_at > now) {
        const resetIn = rl.reset_at - now;
        throw new Error(
          `GitHub API rate limit low (${rl.remaining} remaining). Resets in ${resetIn}s.`,
        );
      }
    }

    // Enforce minimum interval
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < this.minIntervalMs) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, this.minIntervalMs - elapsed),
      );
    }
    this.lastRequestTime = Date.now();
  }

  onSuccess(remaining: number, resetAt: number): void {
    this.consecutiveFailures = 0;
    upsertRateLimit(this.db, {
      resource: 'graphql',
      remaining,
      reset_at: resetAt,
      updated_at: Math.floor(Date.now() / 1000),
    });
  }

  onFailure(isSecondaryRateLimit = false): void {
    this.consecutiveFailures++;
    if (isSecondaryRateLimit || this.consecutiveFailures >= this.maxFailures) {
      this.circuitOpen = true;
      this.circuitOpenUntil = Date.now() + this.circuitBreakMs;
    }
  }

  isCircuitOpen(): boolean {
    return this.circuitOpen && Date.now() < this.circuitOpenUntil;
  }

  getStatus(): {
    circuitOpen: boolean;
    circuitOpenUntil: number | null;
    consecutiveFailures: number;
  } {
    return {
      circuitOpen: this.circuitOpen,
      circuitOpenUntil: this.circuitOpen ? this.circuitOpenUntil : null,
      consecutiveFailures: this.consecutiveFailures,
    };
  }
}

// Handle edge case where GitHub returns 0 remaining but reset is in the past
export function isRateLimitStale(remaining: number, resetAt: number): boolean {
  const now = Math.floor(Date.now() / 1000);
  return remaining === 0 && resetAt < now;
}
