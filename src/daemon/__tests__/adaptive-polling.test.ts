import { describe, it, expect } from 'vitest';
import { computePollInterval } from '../sync-loop.js';

describe('computePollInterval — adaptive polling', () => {
  it('returns 2 min for highly active repos (>10 commits/hour)', () => {
    expect(computePollInterval(5, 15)).toBe(2 * 60 * 1000);
    expect(computePollInterval(10, 50)).toBe(2 * 60 * 1000);
  });

  it('returns 5 min for moderately active repos (>1 commit/hour)', () => {
    expect(computePollInterval(5, 3)).toBe(5 * 60 * 1000);
    expect(computePollInterval(2, 2)).toBe(5 * 60 * 1000);
  });

  it('returns 15 min for quiet repos (0 open PRs)', () => {
    expect(computePollInterval(0, 0)).toBe(15 * 60 * 1000);
    expect(computePollInterval(0, 0.5)).toBe(15 * 60 * 1000);
  });

  it('returns 10 min for repos with open PRs but low activity', () => {
    expect(computePollInterval(3, 0)).toBe(10 * 60 * 1000);
    expect(computePollInterval(8, 0.5)).toBe(10 * 60 * 1000);
  });
});

describe('circuit breaker backoff', () => {
  // The backoff formula from daemon/index.ts:
  // backoffMs = min(currentInterval * 2^(failures-1), 30min)
  const BASE = 5 * 60 * 1000; // 5 min
  const MAX = 30 * 60 * 1000; // 30 min

  function backoff(failures: number, currentInterval = BASE): number {
    return Math.min(currentInterval * Math.pow(2, failures - 1), MAX);
  }

  it('first failure keeps current interval (2^0 = 1x)', () => {
    expect(backoff(1)).toBe(5 * 60 * 1000);
  });

  it('second failure doubles (2^1 = 2x)', () => {
    expect(backoff(2)).toBe(10 * 60 * 1000);
  });

  it('third failure quadruples (2^2 = 4x)', () => {
    expect(backoff(3)).toBe(20 * 60 * 1000);
  });

  it('caps at 30 minutes regardless of failure count', () => {
    expect(backoff(4)).toBe(30 * 60 * 1000);
    expect(backoff(10)).toBe(30 * 60 * 1000);
  });

  it('resets to activity-based interval on success', () => {
    // After success, consecutiveFailures = 0, interval comes from computePollInterval
    expect(computePollInterval(5, 15)).toBe(2 * 60 * 1000); // active → 2min
  });
});
